"""Exercise the single-operator boundary with a cold host and a second model."""
import argparse
from http.server import ThreadingHTTPServer
import json
import os
import subprocess
from pathlib import Path
import runpy
import tempfile
import threading

role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))
app_server = role["app_server"]


def deny(client, root, method, request, **params):
    try:
        client.call(method, **root, requestId=request, **params)
    except RuntimeError as error:
        assert error.args[1]["code"] == -32602, error
        assert error.args[1]["message"] == "team_independent_review_required", error
    else:
        raise AssertionError("Single operator passed the dual-review policy")
    assert client.call("team/operation/read", **root, method=method,
                       requestId=request) == {"operation": None}


def reject_unprotected_reopen(binary, base):
    env = {"PATH": "/usr/bin:/bin", "HOME": str(base / "home"), "TMPDIR": str(base / "tmp"),
           "KCODER_CONFIG_DIR": str(base / "profile"), "NO_PROXY": "127.0.0.1,localhost"}
    args = [binary, "--settings-file", base / "profile/settings.json", "--cwd", base / "workspace",
            "app-server", "--training-mode"]
    init = dict(jsonrpc="2.0", id=1, method="initialize",
                params=dict(protocolVersion="2026-07-27", clientInfo=dict(name="legacy", version="1")))
    for overrides in [{}, {"KCODER_TEAM_PILOT": "1"},
                      {"KCODER_TEAM_PILOT": "1", "KCODER_TEAM_PILOT_PARENT": str(os.getpid() + 1)}]:
        child = subprocess.run(args, env={**env, **overrides}, cwd=base / "workspace", capture_output=True,
                               input=json.dumps(init).encode() + b"\n", timeout=12)
        assert child.returncode != 0 and b"team_profile_requires_authorized_host" in child.stderr
        assert not child.stdout


def check(binary):
    with tempfile.TemporaryDirectory(prefix="team-reviews-") as directory, ThreadingHTTPServer(
        ("127.0.0.1", 0), role["Provider"]
    ) as provider:
        base = Path(directory)
        role["configure"](base, provider.server_port)
        provider.requests = []
        thread = threading.Thread(target=provider.serve_forever, args=(0.05,))
        thread.start()
        try:
            with app_server(binary, base, complete=True) as owner:
                root = role["binding"](owner, "root")
                leaf = role["binding"](owner, "m-normal")
                nodes = [dict(nodeId="report", workId=leaf["workId"],
                              sourceThreadId=leaf["threadId"], dependsOn=[])]
                saved = owner.call("team/plan/save", **root, title="One operator",
                                   nodes=nodes, requestId="save")["graph"]
                graph = dict(graphId=saved["graphId"])
                start = dict(**graph, graphRevision=saved["graphRevision"])
                initial = owner.call("team/start", **root, requestId="start", **start)["operation"]
                result = role["wait_for"](
                    lambda: owner.call("team/read", **root, **graph)["graph"],
                    lambda g: g["state"] == "waiting_review",
                )
                approval = dict(**graph, graphRevision=result["graphRevision"], resultId=result["resultId"])
                assert len(provider.requests) == 5
            path = base / "profile/settings.json"
            settings = json.loads(path.read_text())
            settings["providers"]["fixture"]["default_model"] = "different-review-model"
            settings["model"] = "different-review-model"
            path.write_text(json.dumps(settings))

            def reopen(client):
                for work in [root, leaf]:
                    client.call("thread/resume", threadId=work["threadId"])

            with app_server(binary, base, complete=True, review_policy="independent") as reviewer:
                reopen(reviewer)
                assert reviewer.call("team/start", **root, requestId="start", **start)["operation"] == initial
                assert reviewer.call("team/result/read", **root, **graph)["graph"] == result
                for action in ("approve", "approve_and_complete"):
                    deny(reviewer, root, "team/review/record", action, action=action, **approval)
                try:
                    reviewer.call("team/review/record", **root, **approval, requestId="forged",
                                  reviewerId="second-operator", action="approve")
                except RuntimeError as error:
                    assert error.args[1]["code"] == -32602
                else:
                    raise AssertionError("RPC must not accept a claimed review identity")
                assert reviewer.call("team/read", **root, **graph)["graph"] == result
                rejected = reviewer.call("team/review/record", **root, **approval,
                                         requestId="reject", action="reject")["graph"]
                assert rejected["state"] == "stopped"
                draft = reviewer.call("team/plan/save", **root, nodes=nodes,
                                      title="Protected", requestId="protected")["graph"]
                request = dict(graphId=draft["graphId"], graphRevision=draft["graphRevision"])
                deny(reviewer, root, "team/start", "blocked", **request)

            reject_unprotected_reopen(binary, base)
            with app_server(binary, base, complete=True) as old:
                reopen(old)
                edited = old.call("team/plan/save", **root, **request, title="Edited",
                                  nodes=nodes, requestId="edit")["graph"]
                deny(old, root, "team/start", "old-page", graphId=edited["graphId"],
                     graphRevision=edited["graphRevision"])
                copy = old.call("team/plan/save", **root, nodes=nodes, title="Copy",
                                requestId="copy")["graph"]
                deny(old, root, "team/start", "duplicate", graphId=copy["graphId"],
                     graphRevision=copy["graphRevision"])
                assert old.call("work/read", workId=root["workId"])["work"]["phase"] != "completed"
                assert len(provider.requests) == 5
                print(json.dumps(dict(replayedStart=True, blockedApprovals=2, forgedReviewer="rejected",
                                      allowedRejection=True, protectedStartCalls=0, permitsAfterRestart=0)))
        finally:
            provider.shutdown()
            thread.join()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    check(parser.parse_args().binary.resolve(strict=True))
