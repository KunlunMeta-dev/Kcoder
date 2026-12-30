"""Read-only target/model preview and strict refusal of external session adoption."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import tempfile
import threading

role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))


def refuse(client, method, **params):
    try:
        client.call(method, **params)
    except RuntimeError as exc:
        assert exc.args[1]["code"] in (-32601, -32602), exc
    else:
        raise AssertionError("Unexpected approval of " + method)


def check(binary):
    with tempfile.TemporaryDirectory(prefix="team-executor-") as directory, ThreadingHTTPServer(
        ("127.0.0.1", 0), role["Provider"]
    ) as provider:
        base = Path(directory)
        role["configure"](base, provider.server_port)
        provider.requests = []
        thread = threading.Thread(target=provider.serve_forever, args=(0.05,))
        thread.start()
        try:
            with role["app_server"](binary, base, executor="native") as client:
                root, leaf = (role["binding"](client, key) for key in ["root", "z-urgent"])
                node = dict(nodeId="member", workId=leaf["workId"], sourceThreadId=leaf["threadId"], dependsOn=[])
                draft = client.call("team/plan/save", **root, nodes=[node], requestId="draft", title="first")["graph"]
                graph = dict(**root, graphId=draft["graphId"])
                preview = client.call("team/executor/read", **graph)
                assert preview["graph"] == draft
                details = preview["executor"]
                assert details["program"] == "native" and details["status"] == "configured"
                assert details["models"] == [{"nodeId": "member", "provider": "fixture", "model": "fixture"}]
                assert details["sessionResume"] is False and details["tools"] is False
                assert "127.0.0.1" not in str(details) and str(base) not in str(details)
                assert len(details["token"]) == 64
                assert client.call("team/executor/read", **graph) == preview
                before = dict(**graph, graphRevision=draft["graphRevision"], requestId="run")
                refuse(client, "team/start", **before)
                refuse(client, "team/start", **before, executorToken="0"*64)
                refuse(client, "team/start", **before, executorToken=details["token"], sessionId="external")
                assert client.call("team/operation/read", **root, requestId="run", method="team/start") == {"operation": None}
                assert len(provider.requests) == 4
            settings = base / "profile/settings.json"
            original = settings.read_bytes()
            changed = json.loads(original)
            changed["providers"]["fixture"]["endpoint"] += "/changed"
            settings.write_text(json.dumps(changed))
            for program in ["native", "codex", "claude", "unsupported"]:
                with role["app_server"](binary, base, executor=program) as other:
                    for work in [root, leaf]:
                        other.call("thread/resume", threadId=work["threadId"])
                    view = other.call("team/executor/read", **graph)["executor"]
                    if program == "native":
                        assert view["token"] != details["token"]
                    else:
                        assert view["program"] == (program if program != "unsupported" else "other")
                        assert view["status"] != "configured" and not view.get("token")
                        assert not view["models"]
                    refuse(other, "team/start", **before, executorToken=details["token"])
                    refuse(other, "team/control", **graph, graphRevision=1, action="resume",
                           requestId="resume", sessionId="previous")
                    assert other.call("team/read", **graph)["graph"] == draft
                    assert len(provider.requests) == 4
            settings.write_bytes(original)
            with role["app_server"](binary, base, executor="native") as owner:
                for work in [root, leaf]:
                    owner.call("thread/resume", threadId=work["threadId"])
                receipt = owner.call("team/start", **before, executorToken=details["token"])["operation"]
                done = role["wait_for"](lambda:owner.call("team/read", **graph)["graph"],
                                        lambda g:g["state"] == "waiting_review")
                assert len(done["attempts"]) == 1 and len(provider.requests) == 5
                assert owner.call("team/start", **before, executorToken=details["token"])["operation"] == receipt
                refuse(owner, "team/start", **before, executorToken="1"*64)
                assert len(provider.requests) == 5
                print(json.dumps({"paidPreviews":0, "foreignSends":0, "automaticFallbacks":0,
                                  "confirmedLaunches":1, "sessionAdoptions":0, "replayNewCalls":0}))
        finally:
            provider.shutdown()
            thread.join()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    check(parser.parse_args().binary.resolve(strict=True))
