"""Synthetic local project handoff to a real, owner-scoped terminal."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import tempfile
import threading

role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))
git = runpy.run_path(str(Path(__file__).with_name("team_workspace_contend.py")))["git"]


def denied(client, method, **params):
    try:
        client.call(method, **params)
    except RuntimeError as error:
        assert error.args[1]["code"] in (-32601, -32602), error
    else:
        raise AssertionError("Unexpected authorization of " + method)


def check(binary, managed=False, detached=False):
    with tempfile.TemporaryDirectory(prefix="project-handoff-") as folder, ThreadingHTTPServer(
        ("127.0.0.1", 0), role["Provider"]
    ) as provider:
        base = Path(folder)
        role["configure"](base, provider.server_port)
        repo = base / "workspace"
        git(repo, "init", "-q", "-b", "main")
        git(repo, "config", "user.name", "Fixture")
        git(repo, "config", "user.email", "test@example.invalid")
        target = repo / "tracked.txt"
        target.write_text("base\n")
        git(repo, "add", "tracked.txt")
        git(repo, "commit", "-qm", "baseline")
        original = git(repo, "rev-parse", "HEAD")
        initial_index = git(repo, "write-tree")
        provider.requests = []
        thread = threading.Thread(target=provider.serve_forever, args=(0.05,))
        thread.start()
        try:
            with role["app_server"](binary, base, site=True) as client:
                tree, site_id, branch = repo, "workspace", "main"
                if managed:
                    site_id, branch = "site-branch", "isolated-feature"
                    if detached:
                        branch = "HEAD"
                    prepared = client.call("runtime.worktrees.prepare", deviceId="local", worktreeId=site_id,
                                           sourcePath=str(repo), **({} if detached else {"branch":branch}))
                    assert prepared["success"]
                    tree = Path(prepared["path"])
                    assert tree != repo and tree.resolve().is_relative_to(base.resolve())
                    assert git(tree, "rev-parse", "HEAD") == original
                    target = tree / "tracked.txt"
                root = role["binding"](client, "root")
                worker = role["binding"](client, "z-urgent")
                node = dict(nodeId="first", workId=worker["workId"], sourceThreadId=worker["threadId"], dependsOn=[])
                draft = client.call("team/plan/save", **root, title="Takeover", nodes=[node], requestId="draft")["graph"]
                graph = dict(**root, graphId=draft["graphId"])
                client.call("team/start", **graph, requestId="go", graphRevision=draft["graphRevision"])
                candidate = role["wait_for"](lambda: client.call("team/read", **graph)["graph"],
                                             lambda g: g["state"] == "waiting_review", 20)
                expected = dict(**graph, nodeId="first", attemptId=candidate["attempts"][0]["attemptId"],
                                worktreeId=site_id, graphRevision=candidate["graphRevision"])
                denied(client, "team/site/read", **expected, directory="/tmp")
                denied(client, "team/site/read", **dict(expected, attemptId="unowned"))
                denied(client, "team/site/read", **dict(expected, worktreeId="not-registered"))
                preview = client.call("team/site/read", **expected)["site"]
                assert preview["branch"] == branch and preview["head"] == original
                assert not preview["dirty"] and not preview["history"]
                if managed:
                    assert preview["baseCommit"] == original
                    assert {o["worktreeId"] for o in preview["options"]} == {"workspace", site_id}
                assert not client.call("terminal/list")["sessions"]
                target.write_text("outside change\n")
                request = dict(**expected, expectedToken=preview["token"], requestId="take")
                denied(client, "team/site/take", **request)
                assert client.call("team/operation/read", **root, method="team/site/take",
                                   requestId="take") == {"operation": None}
                target.write_text("base\n")
                request["expectedToken"] = client.call("team/site/read", **expected)["site"]["token"]
                claim = client.call("team/site/take", **request)
                assert claim["graph"]["state"] == "paused"
                session = claim["session_id"]
                if managed:
                    locked = client.call("runtime.worktrees.archive.preview", path=str(tree))["preview"]
                    assert not locked["archiveAllowed"] and locked["blockingReasons"]
                assert claim["testPort"] >= 1024
                assert len(client.call("terminal/list")["sessions"]) == 1
                replay = client.call("team/site/take", **request)
                assert replay["operation"] == claim["operation"] and "session_id" not in replay
                assert len(client.call("terminal/list")["sessions"]) == 1
                active = dict(expected, graphRevision=claim["graph"]["graphRevision"])
                denied(client, "team/control", **graph, graphRevision=active["graphRevision"],
                       requestId="resume", action="resume")
                denied(client, "team/review/record", **graph, action="approve", requestId="stale",
                       graphRevision=candidate["graphRevision"], resultId=candidate["resultId"])
                denied(client, "team/site/return", **active, expectedToken=preview["token"], requestId="return")
                client.call("terminal/write", session_id=session,
                            data="printf 'manual edit\\n' > tracked.txt; printf 'mine' > untracked.txt\n")
                role["wait_for"](lambda: (tree / "untracked.txt").exists(), bool)
                if managed:
                    # An out-of-band branch switch cannot inherit the original
                    # interactive write permission, including at the same commit.
                    git(tree, "switch", "-c", "external-change")
                    denied(client, "terminal/write", session_id=session,
                           data="echo unexpected > wrong-owner.txt\n")
                    assert not (tree / "wrong-owner.txt").exists()
                assert client.call("terminal/close", session_id=session)["closed"]
                role["wait_for"](lambda: client.call("terminal/list")["sessions"], lambda a: not a)
                if managed:
                    preview_archive = client.call("runtime.worktrees.archive.preview", path=str(tree))["preview"]
                    assert preview_archive["requiresConfirmation"] and preview_archive["dirty"]
                    assert preview_archive["revision"] and preview_archive["contentToken"]
                observation = client.call("team/site/read", **active)["site"]
                assert observation["dirty"] and "manual edit" in observation["diff"]
                assert any("untracked.txt" in name for name in observation["files"])
                assert len(observation["history"]) == 1
                assert observation["history"][0].get("changed") is None
                denied(client, "team/site/return", **active, expectedToken=preview["token"], requestId="return")
                handback = dict(**active, expectedToken=observation["token"], requestId="return")
                returned = client.call("team/site/return", **handback)
                assert returned["graph"]["state"] == "stopped"
                assert len(provider.requests) == 5
            with role["app_server"](binary, base, site=True) as restored:
                restored.call("thread/resume", threadId=root["threadId"])
                proof = restored.call("team/site/read", **dict(active, graphRevision=returned["graph"]["graphRevision"]))
                assert proof["site"]["history"][0]["changed"] is True
                assert restored.call("team/site/return", **handback)["operation"] == returned["operation"]
                assert restored.call("team/site/take", **request)["operation"] == claim["operation"]
                assert not restored.call("terminal/list")["sessions"]
                assert len(provider.requests) == 5
            with role["app_server"](binary, base) as old:
                old.call("thread/resume", threadId=root["threadId"])
                denied(old, "team/site/take", **request)
                assert old.call("team/read", **graph)["graph"] == returned["graph"]
            assert git(repo, "write-tree") == initial_index and git(repo, "rev-parse", "HEAD") == original
            assert target.read_text() == "manual edit\n" and (tree / "untracked.txt").read_text() == "mine"
            if managed:
                assert (repo / "tracked.txt").read_text() == "base\n"
                assert not (repo / "untracked.txt").exists()
                assert git(tree, "write-tree") == initial_index
            print(json.dumps(dict(managed=managed, detached=detached, terminalStarts=1, staleApprovals=0, replayStarts=0, staleReturns=0,
                                  changed=True, filesKept=2, oldClient="read-only", project="stopped")))
        finally:
            provider.shutdown()
            thread.join()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--managed", action="store_true")
    parser.add_argument("--detached", action="store_true")
    args = parser.parse_args()
    check(args.binary.resolve(strict=True), args.managed or args.detached, args.detached)
