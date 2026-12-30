"""Local complementary branches, real Node checks, stale review and reopen."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import shutil
import tempfile
import threading

role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))
git = runpy.run_path(str(Path(__file__).with_name("team_workspace_contend.py")))["git"]
denied = runpy.run_path(str(Path(__file__).with_name("team_work_site.py")))["denied"]
TEST = """const test=require('node:test'),fs=require('node:fs'),assert=require('node:assert/strict')
test('independent and combined',()=>{
  assert.equal(fs.existsSync('user-local'),false)
  assert(Number(fs.readFileSync('a')) + Number(fs.readFileSync('b')) <= 1)
})
"""


def state(repository):
    return (git(repository, "rev-parse", "HEAD"), git(repository, "write-tree"),
            git(repository, "for-each-ref", "--format=%(refname) %(objectname)"),
            git(repository, "status", "--porcelain"))


def check(binary, retain=False):
    node = Path(shutil.which("node")).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="combine-branches-") as folder, ThreadingHTTPServer(
        ("127.0.0.1", 0), role["Provider"]
    ) as model:
        base = Path(folder)
        role["configure"](base, model.server_port)
        repo = base / "workspace"
        git(repo, "init", "-q", "-b", "main")
        git(repo, "config", "user.name", "Test owner")
        git(repo, "config", "user.email", "test@example.invalid")
        (repo / "combined.test.js").write_text(TEST)
        for key in ("a", "b"):
            (repo / key).write_text("0\n")
        git(repo, "add", "a", "b", "combined.test.js")
        git(repo, "commit", "-qm", "common")
        model.requests = []
        server = threading.Thread(target=model.serve_forever, args=(0.05,))
        server.start()
        try:
            original_repo = repo
            retained = None
            before_main = git(repo, "rev-parse", "main")
            if retain:
                with role["app_server"](binary, base, integration=node) as setup:
                    prepared = setup.call("runtime.worktrees.prepare", deviceId="local", worktreeId="integrator",
                                          sourcePath=str(original_repo), branch="kcoder/integration/demo")
                    retained = repo = Path(prepared["path"]).resolve(strict=True)
                    assert repo.is_relative_to(base) and repo != original_repo
            with role["app_server"](binary, base, integration=node, retained_workspace=retained) as client:
                root = role["binding"](client, "root")
                nodes = []
                trees = {}
                for key, label in [("a", "z-urgent"), ("b", "a-later")]:
                    item = role["binding"](client, label)
                    nodes.append(dict(nodeId=key, workId=item["workId"],
                                      sourceThreadId=item["threadId"], dependsOn=[]))
                    prepared = client.call("runtime.worktrees.prepare", deviceId="local", worktreeId="src-" + key,
                                           sourcePath=str(repo), branch="dev-" + key)
                    tree = Path(prepared["path"])
                    assert tree.resolve().is_relative_to(base)
                    trees[key] = tree
                    (tree / key).write_text("1\n")
                    git(tree, "commit", "-qam", key)
                (original_repo / "user-local").write_text("keep private")
                saved = client.call("team/plan/save", **root, nodes=nodes, title="Candidate",
                                    requestId="save")["graph"]
                ref = dict(**root, graphId=saved["graphId"])
                client.call("team/start", **ref, requestId="run", graphRevision=saved["graphRevision"])
                ready = role["wait_for"](lambda: client.call("team/read", **ref)["graph"],
                                         lambda g: g["state"] == "waiting_review", 20)
                assert len(model.requests) == 8
                choices = [dict(nodeId=a["nodeId"], attemptId=a["attemptId"], worktreeId="src-" + a["nodeId"])
                           for a in ready["attempts"]]
                originals = state(repo)

                def plan(graph):
                    return dict(**ref, graphRevision=graph["graphRevision"], sources=choices)

                def inspect(graph):
                    return client.call("team/integration/preview", **plan(graph))["candidate"]

                def verify(graph, candidate, request):
                    sent = client.call("team/integration/check", **plan(graph),
                                       candidateId=candidate["id"], requestId=request)
                    if sent["candidate"]["state"] != "checking":
                        return sent
                    read = role["wait_for"](lambda: client.call("team/integration/read", **ref),
                        lambda r: r["history"][-1]["state"] != "checking", 60)
                    return dict(**read, candidate=read["history"][-1])

                def review(graph, proof, request):
                    return dict(**ref, graphRevision=graph["graphRevision"], candidateId=proof["id"],
                                checkRequestId=proof["requestId"], requestId=request)

                denied(client, "team/integration/preview", **plan(ready), command="arbitrary")
                denied(client, "team/integration/preview", **dict(plan(ready), sources=[choices[0], choices[0]]))
                denied(client, "team/integration/preview", **dict(plan(ready), sources=[
                    dict(choices[0], attemptId="not-original"), choices[1]]))
                if not retain:
                    # Overlapping edits must stop the candidate before any
                    # runner executes. Keep the original checkout untouched.
                    (trees["b"] / "a").write_text("2\n")
                    git(trees["b"], "commit", "-qam", "competing interface edit")
                    conflict = inspect(ready)
                    assert conflict["state"] == "conflict" and conflict["conflicts"] == ["a"]
                    assert not conflict["checks"] and not conflict.get("requestId")
                    blocked = verify(ready, conflict, "conflict")
                    assert blocked["candidate"]["state"] == "conflict"
                    assert not blocked["candidate"]["checks"]
                    assert verify(ready, conflict, "conflict")["operation"] == blocked["operation"]
                    ready = blocked["graph"]
                    denied(client, "team/integration/accept",
                           **review(ready, blocked["candidate"], "accept-conflict"))
                    assert (repo / "a").read_text() == "0\n"
                    assert (repo / "user-local").read_text() == "keep private"
                    assert git(repo, "rev-parse", "main") == before_main
                    (trees["b"] / "a").write_text("0\n")
                    git(trees["b"], "commit", "-qam", "hand back conflicting change")
                    originals = state(repo)
                proof = inspect(ready)
                assert proof["state"] == "preview" and not proof["checks"]
                assert proof["test"] == "combined.test.js" and len(proof["id"]) == 64
                assert state(repo) == originals
                failed = verify(ready, proof, "first")
                assert failed["candidate"]["state"] == "failed"
                assert [c["passed"] for c in failed["candidate"]["checks"]] == [True, True, False]
                assert failed["candidate"]["checks"][2]["failedLines"] == [2]
                assert failed["candidate"]["checks"][2]["events"] == [{"kind": "test:fail", "line": 2}]
                assert verify(ready, proof, "first")["operation"] == failed["operation"]
                assert state(repo) == originals
                current = failed["graph"]
                denied(client, "team/review/record", **ref, resultId=ready["resultId"], action="approve",
                       requestId="skip-check", graphRevision=current["graphRevision"])
                denied(client, "team/integration/accept", **review(current, failed["candidate"], "accept-failure"))
                feedback = dict(**review(current, failed["candidate"], "note"), attemptId=choices[1]["attemptId"],
                                path="b", line=1, text="Investigate the combined total.")
                for invalid in [dict(path="../b"), dict(line=2), dict(attemptId=choices[0]["attemptId"])]:
                    denied(client, "team/integration/feedback", **{**feedback, **invalid})
                current = client.call("team/integration/feedback", **feedback)["graph"]
                (trees["b"] / "b").write_text("-1\n")
                git(trees["b"], "commit", "-qam", "repair")
                denied(client, "team/integration/check", **plan(current),
                       candidateId=proof["id"], requestId="old-candidate")
                preview = inspect(current)
                assert preview["id"] != proof["id"]
                good = verify(current, preview, "second")
                assert good["candidate"]["state"] == "verified"
                assert all(c["passed"] and c["matched"] == 1 for c in good["candidate"]["checks"])
                git(trees["b"], "commit", "--amend", "-qm", "amend after check")
                denied(client, "team/integration/accept", **review(good["graph"], good["candidate"], "stale"))
                updated = inspect(good["graph"])
                before = state(repo)
                latest = verify(good["graph"], updated, "third")
                # Idempotency keys are scoped by method. An earlier failed
                # check used the same key as this approval.
                approve = review(latest["graph"], latest["candidate"], "first")
                accepted = client.call("team/integration/accept", **approve)
                assert accepted["graph"]["state"] == "completed"
                assert accepted["candidate"]["state"] == "accepted"
                assert accepted["candidate"]["id"] == latest["candidate"]["id"]
                assert state(repo) == before
                assert (original_repo / "user-local").read_text() == "keep private"
            with role["app_server"](binary, base, integration=node, retained_workspace=retained) as reader:
                reader.call("thread/resume", threadId=root["threadId"])
                history = reader.call("team/integration/read", **ref)
                expected = ["failed", "verified", "accepted"]
                if not retain:
                    expected.insert(0, "conflict")
                    assert history["history"][0]["conflicts"] == ["a"] and not history["history"][0]["checks"]
                assert [row["state"] for row in history["history"]] == expected
                assert history["history"][-3]["notes"][0]["text"] == feedback["text"]
                assert history["history"][-1]["notes"] == []
                replay = reader.call("team/integration/accept", **approve)
                assert replay["operation"] == accepted["operation"]
                assert replay["candidate"] == accepted["candidate"]
                denied(reader, "team/integration/accept", **dict(approve, candidateId=proof["id"]))
                original = reader.call("team/integration/check", **plan(ready),
                                       candidateId=proof["id"], requestId="first")
                assert original["candidate"] == history["history"][-3]
                assert len(model.requests) == 8 and state(repo) == before
                if retain:
                    offer = history["retention"]
                    assert offer["state"] == "ready" and offer["branch"] == "kcoder/integration/demo"
                    assert offer["base"] == "main" and not offer.get("commit")
                    assert offer["worktreeId"] == "integrator" and offer["threadId"] == root["threadId"]
                    keep = {**approve, "requestId": "commit", "graphRevision": history["graph"]["graphRevision"],
                            "approvalId": approve["requestId"], "token": offer["token"]}
                    for patch in [{"branch": "main"}, {"approvalId": "other"}, {"token": "0" * 64}]:
                        denied(reader, "team/integration/retain", **{**keep, **patch})
                    (repo / "user-local").write_text("manual")
                    denied(reader, "team/integration/retain", **keep)
                    assert (repo / "user-local").read_text() == "manual"
                    (repo / "user-local").unlink()
                    assert state(repo) == before
                    reply = reader.call("team/integration/retain", **keep)
                    expected = reply["retention"]["commit"]
                    assert reply["retention"]["state"] == "stored" and git(repo, "rev-parse", "HEAD") == expected
                    assert git(repo, "rev-parse", "HEAD^{tree}") == accepted["candidate"]["tree"]
                    parents = [p["commit"] for p in accepted["candidate"]["parts"]]
                    assert git(repo, "show", "-s", "--format=%P", "HEAD").split() == parents
                    assert git(repo, "status", "--porcelain") == ""
                    assert git(original_repo, "rev-parse", "main") == before_main
                    assert (original_repo / "user-local").read_text() == "keep private"
                    assert len(model.requests) == 8
                else:
                    assert not history.get("retention")
                    denied(reader, "team/integration/retain", **approve)
            if retain:
                with role["app_server"](binary, base, integration=node, retained_workspace=retained) as reader:
                    reader.call("thread/resume", threadId=root["threadId"])
                    receipt = reader.call("team/integration/retain", **keep)
                    assert receipt["operation"] == reply["operation"] and receipt["retention"]["commit"] == expected
                    (repo / "a").write_text("keep my edits")
                    assert reader.call("team/integration/read", **ref)["retention"]["state"] == "stale"
                    assert reader.call("team/integration/retain", **keep)["retention"]["state"] == "stale"
                    assert (repo / "a").read_text() == "keep my edits" and git(repo, "rev-parse", "HEAD") == expected
                    assert git(original_repo, "rev-parse", "main") == before_main
                    print(json.dumps(dict(mergeCommits=1, primaryBranchMoves=0, unknownRepeats=0, staleAfterEdit=True,
                                          reopened=True, modelCalls=len(model.requests), remoteSends=0)))
            else:
                print(json.dumps(dict(checks=9, conflictRuns=0, changedCandidates=2, historicalNotes=1, staleAccepts=0,
                                      reopened=True, approved="local", gitChanges=0, remoteSends=0)))
        finally:
            model.shutdown()
            server.join()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--retain", action="store_true")
    args = parser.parse_args()
    check(args.binary.resolve(strict=True), args.retain)
