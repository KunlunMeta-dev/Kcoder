"""Offline Studio workspace scheduling in real, isolated app-server processes.

Run with python3 -I -B crates/kcoder_cli/tests/team_workspace_studio.py target/debug/kcoder.
Pass --handoff-samples 100 --handoff-workers 4 for isolated Q13 and Q14 timing samples only.
This exercises the native scheduler with loopback responses. It does not drive a browser.
"""

import argparse
import hashlib
import json
import math
import re
import runpy
import subprocess
import tempfile
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from queue import Empty, SimpleQueue

studio = runpy.run_path(str(Path(__file__).with_name("team_work_studio.py")))
create = studio["create"]
configure, wait_for = (studio["helpers"][name] for name in ("configure", "wait_for"))


class WorkspaceProvider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        content = body["messages"][-1]["content"]
        if isinstance(content, list):
            content = "\n".join(part.get("text", "") for part in content)
        keys = re.findall(r"(?:Your assignment|本会话任务) · fixture-([A-Z])\b", content)
        if "fixture-manual-followup" in content:
            keys = ["M"]
        if not keys and not body.get("tools") and "priorReports" in content:
            keys = [studio["role"]["role_content"](body)["node"]]
        if len(keys) != 1 or keys[0] not in self.server.started:
            self.server.unexpected.set()
            self.send_error(400, "unexpected fixture request")
            return
        key = keys[0]
        with self.server.lock:
            self.server.calls.append(key)
            self.server.briefs[key] = content
            self.server.received[key] = time.monotonic_ns()
            self.server.started[key].set()
        if not self.server.release[key].wait(35):
            self.server.unexpected.set()
            self.send_error(408)
            return
        if key == self.server.fail:
            self.send_error(400, "controlled member failure")
            return
        answer = {
            "index": 0,
            "delta": {"role": "assistant", "content": "checked-" + key},
            "finish_reason": None,
        }
        end = {"index": 0, "delta": {}, "finish_reason": "stop"}
        events = "".join(f"data: {json.dumps({'choices': [choice]})}\n\n" for choice in [answer, end])
        stream = (events + "data: [DONE]\n\n").encode()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(stream)))
            self.end_headers()
            self.wfile.write(stream)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            # Stopping an owned member can close the upstream connection first.
            pass


@contextmanager
def host(binary, base, *, experts=False, events=None, verification=False, layout=False, revised=False):
    # Keep draining native notifications even during periods without RPCs.
    # Otherwise a full subprocess pipe can mask a working background scheduler.
    responses = SimpleQueue()
    reader = None
    try:
        with studio["host"](
            binary, base, workspace_runs=True, experts=experts, verification=verification, layout=layout, revised=revised
        ) as client:

            def drain():
                try:
                    for line in client.child.stdout:
                        timestamp = time.monotonic_ns()
                        frame = json.loads(line)
                        if "method" not in frame:
                            responses.put(frame)
                        elif events is not None and frame["method"] in (
                            "turn/started",
                            "turn/completed",
                            "approval/request",
                        ):
                            params = frame.get("params", {})
                            turn = params.get("turn", {})
                            events.append(
                                (frame["method"], params.get("threadId"), turn.get("id"), timestamp)
                            )
                finally:
                    responses.put(None)

            def take(matches):
                frame = responses.get(timeout=25)
                assert frame is not None and matches(frame), "unexpected app-server response"
                return frame

            client.take = take
            reader = threading.Thread(target=drain)
            reader.start()
            yield client
    finally:
        if reader:
            reader.join(timeout=5)
            assert not reader.is_alive()


@contextmanager
def fixture(keys, *, hold=(), fail=None):
    with (
        tempfile.TemporaryDirectory(prefix="kcproj-workspace-") as folder,
        ThreadingHTTPServer(("127.0.0.1", 0), WorkspaceProvider) as server,
    ):
        base = Path(folder).resolve()
        configure(base, server.server_port)
        server.daemon_threads = False
        server.started = {key: threading.Event() for key in keys}
        server.release = {key: threading.Event() for key in keys}
        server.lock = threading.Lock()
        server.unexpected = threading.Event()
        server.calls, server.briefs, server.received, server.fail = [], {}, {}, fail
        for key in keys:
            if key not in hold:
                server.release[key].set()
        worker = threading.Thread(target=server.serve_forever, args=(0.05,))
        worker.start()
        try:
            yield base, server
            assert not server.unexpected.is_set()
        finally:
            for gate in server.release.values():
                gate.set()
            server.shutdown()
            worker.join()


def deny(client, method, *, reason=None, **params):
    try:
        client.call(method, **params)
    except RuntimeError as exc:
        assert exc.args[0] == method and exc.args[1]["code"] != -32601, exc
        if reason:
            assert exc.args[1] == {"code": -32602, "message": reason}, exc
    else:
        raise AssertionError(f"{method} accepted an invalid transition")


def plan(client, label, dependencies, *, expert=None, root=None):
    if root is None:
        root = create(client, "project-" + label)
    nodes = [
        {
            "nodeId": key,
            "title": "fixture-" + key,
            "workId": "slot-" + key,
            "sourceThreadId": "slot-" + key,
            "scopeRef": "prepare",
            "dependsOn": prior,
        }
        for key, prior in dependencies.items()
    ]
    if expert is not None:
        nodes[0]["expert"] = expert
    draft = client.call("team/plan/save", **root, requestId="draft-" + label, title=label, nodes=nodes)[
        "graph"
    ]
    graph = dict(**root, graphId=draft["graphId"])
    before = client.call("team/run/read", **graph)
    assert before["graphRevision"] == draft["graphRevision"] and not before.get("runId"), before
    return root, graph, draft["graphRevision"]


def launch(graph, revision, english=True, strict=False):
    return dict(
        **graph, requestId="run", graphRevision=revision, confirmed=True, english=english, strict=strict
    )


def control(graph, prior, action):
    return dict(
        **graph,
        action=action,
        requestId="control-" + action,
        graphRevision=prior["graphRevision"],
        runId=prior["runId"],
        confirmed=True,
    )


def status(client, graph, condition):
    return wait_for(lambda: client.call("team/run/read", **graph), condition, timeout=25)


def states(run):
    return {m["nodeId"]: m["state"] for m in run["members"]}


def check_autonomous_dispatch(binary):
    dependencies = {"A": [], "B": [], "C": ["B"], "D": ["A", "B"]}
    with fixture([*dependencies, "M"], hold=["A"]) as (base, provider):
        with host(binary, base) as owner:
            root, graph, revision = plan(owner, "automatic", dependencies)
            params = launch(graph, revision)
            deny(owner, "team/run/start", **{**params, "confirmed": False})
            deny(owner, "team/run/start", **{**params, "graphRevision": revision + 1})
            assert not provider.calls
            accepted = owner.call("team/run/start", **params)
            assert accepted["runId"] and accepted["state"] == "running", accepted
            # Do not read the run or issue a second start to wake the scheduler.
            assert provider.started["C"].wait(15), ("C not scheduled", provider.calls)
            assert sorted(provider.calls) == ["A", "B", "C"]
            assert owner.call("team/run/start", **params)["runId"] == accepted["runId"]
            deny(owner, "team/run/start", **{**params, "strict": True})
            archive = dict(**root, requestId="archive", confirmed=True, archived=True)
            deny(owner, "team/project/archive", **archive)
            with host(binary, base) as observer:
                seen = status(observer, graph, lambda r: states(r).get("C") == "completed")
                assert seen["runId"] == accepted["runId"] and states(seen)["A"] == "running", seen
                assert not seen["canStart"] and seen["scheduled"]
                # A stale renderer must not create a waiting member before its dependencies.
                slot = json.dumps([root["workId"], graph["graphId"], "D"], separators=(",", ":"))
                key = "node-" + hashlib.sha256(slot.encode()).hexdigest()[:40]
                deny(observer, "thread/start", reason="team_assignment_unavailable", clientRequestId=key)
                assert observer.call("thread/creation/read", clientRequestId=key)["receipt"] is None
                assert sorted(provider.calls) == ["A", "B", "C"]
            # Closing the read-only host must leave the original scheduler intact.
            provider.release["A"].set()
            assert provider.started["D"].wait(15), provider.calls
            done = status(owner, graph, lambda r: r["state"] == "completed")
            assert sorted(provider.calls) == sorted(dependencies)
            assert states(done) == dict.fromkeys(dependencies, "completed")
            members = {m["nodeId"]: m for m in done["members"]}
            assert len({m["threadId"] for m in done["members"]}) == 4
            for key, member in members.items():
                assert member["turnId"] and member["threadId"] != root["threadId"]
                assert f"Your thread ID · {member['threadId']}" in provider.briefs[key]
                for prior in dependencies[key]:
                    assert f"fixture-{prior} ({members[prior]['threadId']})" in provider.briefs[key]
            direct = provider.briefs["C"].split("Direct inputs ·", 1)[1].split("\n\n", 1)[0]
            assert "fixture-B" in direct and "fixture-A" not in direct
            archived = owner.call("team/project/archive", **archive)
            assert archived["archived"] and owner.call("team/project/archive", **archive) == archived
            deny(owner, "team/project/archive", **{**archive, "archived": False})
        with host(binary, base) as reopened:
            reopened.call("thread/resume", threadId=root["threadId"])
            page = reopened.call("team/project/listArchived", **root)
            assert page["archivedWorkIds"] == [root["workId"]]
            assert reopened.call("team/run/read", **graph)["runId"] == done["runId"]
            restored = reopened.call(
                "team/project/archive", **root, requestId="restore", archived=False, confirmed=True
            )
            assert not restored["archived"]
            # Replaying the older receipt must not undo the later restore.
            assert reopened.call("team/project/archive", **archive) == archived
            assert reopened.call("team/project/listArchived", **root)["archivedWorkIds"] == []
            after = reopened.call("team/run/read", **graph)
            assert after["members"] == done["members"] and after["runId"] == done["runId"]
            assert reopened.call("team/run/start", **params)["runId"] == done["runId"]
            assert len(provider.calls) == 4
        # A client without teamRunV2 can still send a normal message to the
        # original conversation, but cannot act as the workspace scheduler.
        with studio["host"](binary, base, receipts=True) as legacy:
            legacy.call("thread/resume", threadId=root["threadId"])
            turn = dict(threadId=root["threadId"], clientMessageId="project-run-" + graph["graphId"])
            deny(legacy, "turn/start", reason="team_assignment_unavailable", **turn,
                 input=[{"type": "text", "text": "fixture-manual-followup"}])
            assert legacy.call("turn/receipt/read", **turn)["receipt"] is None
            thread = members["C"]["threadId"]
            legacy.call("thread/resume", threadId=thread)
            key = f"project-member-{graph['graphId']}-{thread}"
            previous = legacy.call("turn/receipt/read", threadId=thread, clientMessageId=key)["receipt"]
            assert previous["turnId"] == members["C"]["turnId"] and previous["status"] == "completed"
            try:
                legacy.call(
                    "turn/start",
                    threadId=thread,
                    clientMessageId=key,
                    input=[{"type": "text", "text": "old member send"}],
                )
            except RuntimeError as exc:
                assert exc.args[1]["message"] == "team_assignment_unavailable", exc
            else:
                raise AssertionError("legacy member send accepted after scheduler takeover")
            manual = {"threadId": thread, "clientMessageId": "manual-input"}
            legacy.call("turn/start", **manual, input=[{"type": "text", "text": "fixture-manual-followup"}])
            wait_for(
                lambda: legacy.call("turn/receipt/read", **manual)["receipt"],
                lambda r: r and r["status"] == "completed",
            )
            assert (
                legacy.call("turn/receipt/read", threadId=thread, clientMessageId=key)["receipt"] == previous
            )
            assert len(provider.calls) == 5 and provider.calls[-1] == "M"
    print(
        "automatic handoff, second read-only host, archive and restore, four unique team turns, one manual turn"
    )


def check_rolling_slots(binary):
    tasks = {key: [] for key in "ABCDE"}
    with fixture(tasks, hold=tasks) as (base, provider), host(binary, base) as client:
        _, graph, revision = plan(client, "slots", tasks)
        client.call("team/run/start", **launch(graph, revision))
        try:
            for key in "ABCD":
                assert provider.started[key].wait(15), provider.calls
            assert sorted(provider.calls) == list("ABCD")
            provider.release["B"].set()
            assert provider.started["E"].wait(15), provider.calls
            snapshot = status(client, graph, lambda r: states(r)["E"] == "running")
            active = [m for m in snapshot["members"] if m["state"] == "running"]
            assert len(active) == 4 and states(snapshot)["B"] == "completed"
            for m in active:
                if m["nodeId"] != "E":
                    assert f"({m['threadId']}) · Already running" in provider.briefs["E"]
            assert "fixture-B" not in provider.briefs["E"]
        finally:
            for gate in provider.release.values():
                gate.set()
        status(client, graph, lambda r: r["state"] == "completed")
        assert sorted(provider.calls) == list("ABCDE")
    print("five ready members shared four slots, E replaced B with three active peer references")


def check_partial_stop(binary, bound=False):
    # Isolate an unavailable receipt in A while B still has an owned live turn.
    # Only the disposable app-server's attempt record is obstructed.
    deps = {"A": [], "B": [], "C": ["B"]}
    with fixture(deps, hold=["A", "B"]) as (base, provider), host(binary, base, revised=True) as client:
        if bound:
            root = create(client, "project-bound-stop")
            nodes = []
            for key in deps:
                source = create(client, "node-stop-" + key)
                nodes.append(dict(nodeId=key, title="fixture-" + key, workId=source["workId"],
                                  sourceThreadId=source["threadId"], dependsOn=deps[key]))
            draft = client.call("team/plan/save", **root, requestId="draft", title="Bound", nodes=nodes)["graph"]
            graph, revision = dict(**root, graphId=draft["graphId"]), draft["graphRevision"]
        else:
            _, graph, revision = plan(client, "partial-stop", deps)
        run = client.call("team/run/start", **launch(graph, revision))
        assert all(provider.started[k].wait(15) for k in ("A", "B")), provider.calls
        current = status(client, graph, lambda r: states(r)["A"] == states(r)["B"] == "running")
        leaf = next(m for m in current["members"] if m["nodeId"] == "A")
        paths = list(base.glob(f'profile/**/{leaf["threadId"]}/turn-attempts/*.attempt.json'))
        record = next(path for path in paths if json.loads(path.read_text())["identity"]["turnId"] == leaf["turnId"])
        held = record.with_suffix(".held")
        record.rename(held)
        try:
            record.write_text("{")
            try:
                client.call("turn/receipt/read", threadId=leaf["threadId"],
                            clientMessageId=f'project-member-{graph["graphId"]}-{leaf["threadId"]}')
            except RuntimeError as e:
                assert e.args[1]["code"] == -32046, e
            else:
                raise AssertionError("fixture failed to simulate a missing receipt")
            if bound:
                # Reopen the directory with no cached graph or run id. Even if
                # full project access is unavailable, the exact stop remains.
                with host(binary,base,revised=True) as directory:
                    page = directory.call("team/project/overview", **root, projects=[root])
                    locator = page["items"][0]["run"]
                    assert locator["runId"] == run["runId"] and locator["canStop"]
                    assert set(locator) == {"graphId","graphRevision","runId","state","canStop"}
                limited = client.call("team/run/read", **graph)
                assert not limited["canStart"] and limited["runId"] == locator["runId"]
                assert not any(m.get("threadId") or m.get("verification") for m in limited["members"])
                run = locator
            ack = client.call("team/run/control", **control(graph, run, "stop"))
            assert ack["state"] == "stopping"
            progress = wait_for(lambda: client.call("team/run/read", **graph),
                                lambda r: states(r)["B"] == "interrupted", timeout=6)
            assert progress["state"] == "stopping" and states(progress)["A"] == "unknown", progress
        finally:
            held.replace(record)
        done = status(client, graph, lambda r: r["state"] == "stopped")
        assert states(done)["A"] == states(done)["B"] == "interrupted"
        assert sorted(provider.calls) == ["A", "B"]
    print("one unavailable member did not prevent stopping the other, both later reconciled")


def check_guarded_control(binary):
    deps = {"A": [], "B": [], "C": ["B"]}
    with fixture(deps, hold=["A", "B"], fail="A") as (base, provider), host(binary, base, revised=True) as client:
        root, graph, revision = plan(client, "guarded", deps)
        def overview():
            page = client.call("team/project/overview", **root,
                               projects=[root, {"threadId":"other","workId":"team-project-absent"}])
            assert len(page["items"]) == 1, page
            assert page["items"][0]["threadId"] == root["threadId"]
            return page["items"][0]

        assert overview()["mode"] == "draft"
        run = client.call("team/run/start", **launch(graph, revision, strict=True), revisionGuard=True)
        assert len(run["runRevision"]) == 64
        assert all(provider.started[k].wait(15) for k in ("A", "B"))
        status(client, graph, lambda r: states(r)["A"] == states(r)["B"] == "running")
        summary = overview()
        assert summary["active"] and summary["running"] == 2 and summary["total"] == 3
        assert summary["updatedAtMs"] and summary == overview()
        paused = client.call("team/run/control", **control(graph, run, "pause"),
                             expectedRunRevision=run["runRevision"])
        old = {**control(graph, paused, "resume"), "expectedRunRevision":paused["runRevision"]}
        provider.release["A"].set()
        provider.release["B"].set()
        late = status(client, graph, lambda r: states(r)["A"] == "failed" and states(r)["B"] == "completed")
        assert late["runRevision"] != paused["runRevision"] and late["state"] == "paused"
        assert overview()["attention"] and overview()["completed"] == 1
        deny(client, "team/run/control", **old, reason="stale_revision")
        deny(client, "team/run/control", **control(graph, late, "resume"), reason="stale_revision")
        assert not provider.started["C"].is_set()
        fresh = {**old, "expectedRunRevision":late["runRevision"], "requestId":"fresh"}
        client.call("team/run/control", **fresh)
        client.call("team/run/control", **fresh)
        done = status(client, graph, lambda r: r["state"] == "blocked")
        assert states(done)["C"] == "completed" and sorted(provider.calls) == ["A","B","C"]
        summary = overview()
        assert not summary["active"] and summary["completed"] == 2 and summary["attention"] == 1
    print("a late failure invalidated the old confirmation; one explicit resume and one C")


def check_cross_project_protection(binary):
    with fixture("ABC", hold=["A"]) as (base, provider), host(binary, base, layout=True) as client:
        for name in ("code", "code/api", "tests"):
            (base / "workspace" / name).mkdir()
        def start(label, paths):
            _, graph, revision = plan(client, label, {k: [] for k in paths})
            layout = {"mode":"protected","members":[
                {"nodeId":k, "readOnly":False, "directory":v} for k,v in paths.items()
            ]}
            client.call("team/run/start", **launch(graph, revision), layout=layout)
            return graph

        first = start("first", {"A":"code"})
        assert provider.started["A"].wait(15)
        try:
            second = start("second", {"B":"code/api", "C":"tests"})
            assert provider.started["C"].wait(15)
            assert not provider.started["B"].wait(0.4), provider.calls
        finally:
            provider.release["A"].set()
        assert provider.started["B"].wait(12)
        for graph in first, second:
            assert status(client, graph, lambda r: not r["scheduled"])["state"] == "completed"
        assert provider.calls == ["A","C","B"]
    print("two projects serialize overlapping writes while allowing an independent sibling")


def check_protected_edit(binary):
    with fixture("ABC", hold=["A"]) as (base, provider), host(binary, base, layout=True, revised=True) as client:
        (base / "workspace" / "new").mkdir()
        _, graph, revision = plan(client, "protected-edit", {"A": [], "B": ["A"]})
        original = {"mode":"protected", "members":[{"nodeId":k,"readOnly":False} for k in "AB"]}
        run = client.call("team/run/start", **launch(graph, revision), revisionGuard=True, layout=original)
        assert provider.started["A"].wait(15)
        client.call("team/run/control", **control(graph,run,"pause"),expectedRunRevision=run["runRevision"])
        provider.release["A"].set()
        status(client,graph,lambda r:states(r)["A"]=="completed")
        current = client.call("team/read", **graph)["graph"]
        nodes = [current["nodes"][0], {"nodeId":"C","title":"fixture-C","scopeRef":"prepare",
                 "workId":"slot-C","sourceThreadId":"slot-C","dependsOn":["A"]}]
        changed = client.call("team/plan/save",**graph,title=current["title"],graphRevision=revision,
                              requestId="replace-future",nodes=nodes)["graph"]
        paused = client.call("team/run/read", **graph)
        assert paused["state"] == "paused" and paused["graphRevision"] == changed["graphRevision"]
        prior, added = paused["layout"]["members"]
        assert prior == original["members"][0] and added == {"nodeId":"C","readOnly":True}
        request = dict(**control(graph,paused,"resume_scoped"),expectedRunRevision=paused["runRevision"])
        mutable = dict(added,readOnly=False,directory="new")
        deny(client, "team/run/control", **request,
             layout={"mode":"protected","members":[dict(prior,readOnly=True),mutable]})
        assert provider.calls == ["A"]
        client.call("team/run/control", **request, layout={"mode":"protected","members":[prior,mutable]})
        terminal = status(client,graph,lambda r:not r["scheduled"])
        assert terminal["state"] == "completed" and provider.calls == ["A","C"], terminal
        assert terminal["layout"]["members"] == [prior,mutable]
        declared = provider.briefs["C"].split("Approved execution directory · ", 1)[1].splitlines()[0]
        assert Path(json.loads(declared)) == base / "workspace" / "new"
    print("paused protected edit kept A and confirmed the new scope for C")


def check_control(binary, action):
    dependencies = {"A": [], "B": ["A"], "C": ["B"]}
    with fixture(dependencies, hold=["A"]) as (base, provider), host(binary, base) as client:
        _, graph, revision = plan(client, action, dependencies)
        run = client.call("team/run/start", **launch(graph, revision, english=False))
        assert provider.started["A"].wait(15), provider.calls
        request = control(graph, run, action)
        deny(client, "team/run/control", **{**request, "runId": "different"})
        ack = client.call("team/run/control", **request)
        assert ack["runId"] == run["runId"]
        assert client.call("team/run/control", **request)["runId"] == run["runId"]
        provider.release["A"].set()
        if action == "pause":
            paused = status(
                client, graph, lambda r: r["state"] == "paused" and states(r).get("A") == "completed"
            )
            assert provider.calls == ["A"]
            client.call("team/run/control", **control(graph, paused, "resume"))
            assert provider.started["C"].wait(15), provider.calls
            done = status(client, graph, lambda r: r["state"] == "completed")
            assert done["runId"] == run["runId"] and provider.calls == ["A", "B", "C"]
            assert "前置任务 · 先核对实际成果，再使用" in provider.briefs["C"]
        else:
            stopped = status(client, graph, lambda r: r["state"] == "stopped")
            assert not stopped["scheduled"] and not stopped["canStart"]
            again = {**request, "requestId": "stop-another-window"}
            try:
                another = client.call("team/run/control", **again)
            except RuntimeError as exc:
                assert exc.args[0] == "team/run/control" and exc.args[1]["code"] == -32602, exc
            else:
                assert another["state"] == "stopped", another
            assert client.call("team/run/read", **graph)["state"] == "stopped"
            deny(client, "team/run/control", **control(graph, stopped, "resume"))
            assert provider.calls == ["A"]
    print(f"{action} acknowledged and deduplicated, calls={provider.calls}")


def check_stop_ownership(binary):
    dependencies = {"A": [], "B": [], "C": ["A"]}
    with fixture([*dependencies, "M"], hold=["A", "M"]) as (base, provider), host(binary, base) as client:
        _, graph, revision = plan(client, "ownership", dependencies)
        run = client.call("team/run/start", **launch(graph, revision))
        try:
            assert provider.started["A"].wait(15), provider.calls
            seen = status(client, graph, lambda r: states(r).get("B") == "completed")
            b = next(m for m in seen["members"] if m["nodeId"] == "B")
            manual = {"threadId": b["threadId"], "clientMessageId": "independent-followup"}
            client.call("turn/start", **manual, input=[{"type": "text", "text": "fixture-manual-followup"}])
            assert provider.started["M"].wait(15)
            client.call("team/run/control", **control(graph, run, "stop"))
            provider.release["A"].set()
            stopped = status(client, graph, lambda r: r["state"] == "stopped")
            assert next(m for m in stopped["members"] if m["nodeId"] == "B") == b
            receipt = client.call("turn/receipt/read", **manual)["receipt"]
            assert receipt["status"] == "running" and receipt["turnId"] != b["turnId"]
        finally:
            provider.release["A"].set()
            provider.release["M"].set()
        wait_for(
            lambda: client.call("turn/receipt/read", **manual)["receipt"],
            lambda r: r and r["status"] == "completed",
        )
        assert sorted(provider.calls) == ["A", "B", "M"]
    print("stop left a separate manual turn in B running, C remained blocked")


def start_manual(client, provider, thread):
    manual = {"threadId": thread, "clientMessageId": "manual-before-dispatch"}
    client.call("turn/start", **manual, input=[{"type": "text", "text": "fixture-manual-followup"}])
    assert provider.started["M"].wait(15), provider.calls
    receipt = client.call("turn/receipt/read", **manual)["receipt"]
    assert receipt["status"] == "running" and receipt["threadId"] == thread
    return manual, receipt


def finish_manual(client, provider, manual, original):
    assert client.call("turn/receipt/read", **manual)["receipt"] == original
    provider.release["M"].set()
    finished = wait_for(
        lambda: client.call("turn/receipt/read", **manual)["receipt"],
        lambda r: r and r["status"] != "running",
    )
    assert finished["status"] == "completed" and finished["turnId"] == original["turnId"]


def check_busy_member(binary, action):
    with fixture("ABM", hold=["M"]) as (base, provider), host(binary, base) as client:
        root = create(client, "project-busy")
        source = create(client, "node-source")
        thread = source["threadId"]
        nodes = [
            {
                "nodeId": "A",
                "title": "fixture-A",
                "workId": source["workId"],
                "sourceThreadId": thread,
                "dependsOn": [],
            },
            {
                "nodeId": "B",
                "title": "fixture-B",
                "workId": "slot-B",
                "sourceThreadId": "slot-B",
                "scopeRef": "prepare",
                "dependsOn": ["A"],
            },
        ]
        draft = client.call("team/plan/save", **root, requestId="draft", title="Busy member", nodes=nodes)[
            "graph"
        ]
        graph = dict(**root, graphId=draft["graphId"])
        key = {"threadId": thread, "clientMessageId": f"project-member-{draft['graphId']}-{thread}"}
        try:
            manual, original = start_manual(client, provider, thread)
            run = client.call("team/run/start", **launch(graph, draft["graphRevision"]))
            busy = status(
                client,
                graph,
                lambda r: (
                    # A preparation in progress has no thread binding yet.
                    (states(r)["A"] == "busy" and r["members"][0]["threadId"] is not None)
                    or states(r)["A"] in ("unknown", "failed", "unavailable")
                    or not r["scheduled"]
                ),
            )
            assert busy["state"] == "running" and busy["scheduled"] and busy["canStop"], busy
            assert states(busy) == {"A": "busy", "B": "blocked"}, busy
            assert busy["members"][0]["threadId"] == thread and busy["members"][0]["turnId"] is None
            assert client.call("turn/receipt/read", **key)["receipt"] is None
            assert provider.calls == ["M"]
            if action == "stop":
                client.call("team/run/control", **control(graph, run, "stop"))
                stopped = status(client, graph, lambda r: r["state"] == "stopped")
                assert not stopped["scheduled"] and stopped["runId"] == run["runId"]
            elif action == "resume":
                paused = status(client, graph, lambda r: not r["scheduled"] or states(r)["A"] == "unknown")
                assert paused["state"] == "paused" and paused["canStart"] and paused["canStop"], paused
                assert states(paused) == {"A": "busy", "B": "blocked"}
                assert client.call("turn/receipt/read", **key)["receipt"] is None
                assert provider.calls == ["M"]
            finish_manual(client, provider, manual, original)
        finally:
            provider.release["M"].set()
        if action == "stop":
            assert client.call("team/run/read", **graph)["state"] == "stopped"
            assert client.call("turn/receipt/read", **key)["receipt"] is None
            assert provider.calls == ["M"]
        else:
            # Short contention needs no further launch or resume. After the
            # bounded wait expires, one resume must reuse the original key.
            if action == "resume":
                client.call("team/run/control", **control(graph, paused, "resume"))
            assert provider.started["B"].wait(15), provider.calls
            done = status(client, graph, lambda r: r["state"] == "completed")
            assert done["runId"] == run["runId"] and provider.calls == ["M", "A", "B"]
            member = done["members"][0]
            accepted = client.call("turn/receipt/read", **key)["receipt"]
            assert accepted["status"] == "completed" and accepted["threadId"] == member["threadId"] == thread
            assert accepted["turnId"] == member["turnId"] != original["turnId"]
            assert f"fixture-A ({thread})" in provider.briefs["B"]
    print(f"pre-bound busy member, {action}, manual turn preserved, calls={provider.calls}")


def check_busy_root(binary):
    with fixture("ABM", hold=["A", "M"]) as (base, provider), host(binary, base) as client:
        root, graph, revision = plan(client, "busy-root", {"A": [], "B": ["A"]})
        run = client.call("team/run/start", **launch(graph, revision))
        try:
            assert provider.started["A"].wait(15)
            manual, original = start_manual(client, provider, root["threadId"])
            paused = client.call("team/run/control", **control(graph, run, "pause"))
            assert paused["state"] == "paused" and paused["runId"] == run["runId"]
            assert client.call("turn/receipt/read", **manual)["receipt"] == original
            client.call("team/run/control", **control(graph, run, "stop"))
            provider.release["A"].set()
            stopped = status(client, graph, lambda r: r["state"] == "stopped")
            assert stopped["runId"] == run["runId"] and not stopped["scheduled"]
            finish_manual(client, provider, manual, original)
        finally:
            provider.release["A"].set()
            provider.release["M"].set()
        assert provider.calls == ["A", "M"]
    print("a busy root accepted pause and stop, its manual turn completed independently")


def check_failure_policy(binary, strict):
    dependencies = {"A": [], "B": [], "C": ["B"], "D": ["A"]}
    with fixture(dependencies, hold=["A", "B"], fail="A") as (base, provider), host(binary, base) as client:
        _, graph, revision = plan(client, "failure", dependencies)
        client.call("team/run/start", **launch(graph, revision, strict=strict))
        assert provider.started["B"].wait(15)
        provider.release["A"].set()
        first = status(client, graph, lambda r: states(r).get("A") == "failed")
        assert first["strict"] == strict
        provider.release["B"].set()
        final = status(client, graph, lambda r: not r["scheduled"] and states(r).get("B") == "completed")
        assert sorted(provider.calls) == (["A", "B"] if strict else ["A", "B", "C"])
        if strict:
            assert final["state"] == "paused" and final["canStart"], final
            confirmed = control(graph, final, "resume")
            client.call("team/run/control", **confirmed)
            client.call("team/run/control", **confirmed)
            final = status(client, graph, lambda r: not r["scheduled"] and states(r).get("C") == "completed")
            assert sorted(provider.calls) == ["A", "B", "C"]
        assert final["state"] == "blocked" and "D" not in provider.calls
    print(f"strict={strict}, terminal failure isolated, calls={sorted(provider.calls)}")


def check_partial_preparation(binary):
    dependencies = {"A": [], "B": [], "C": ["B"], "D": ["A"]}
    role = studio["role"]
    with fixture(dependencies) as (base, provider), host(binary, base, experts=True) as client:
        scope = client.call("agentDefinitions/scope/read")
        _, expert = role["save_expert"](client, scope, role["definition"]("FIRST"), "auditor", version="1")
        _, graph, revision = plan(client, "withdrawn", dependencies, expert=expert)
        removed = role["expert_call"](
            client, scope, "archive", "withdraw-auditor", {"id": expert["id"], "version": expert["version"]}
        )
        assert removed["saved"]["archived"]
        client.call("team/run/start", **launch(graph, revision))
        observed = status(client, graph, lambda r: not r["scheduled"])
        assert observed["state"] == "paused" and states(observed)["A"] == "expert", observed
        assert states(observed)["C"] == "completed" and states(observed)["D"] == "blocked", observed
        assert provider.calls == ["B", "C"]
        assert "fixture-A" not in provider.briefs["B"]
        assert not any(m["turnId"] for m in observed["members"] if m["nodeId"] in ("A", "D"))
    print("archived expert in A did not block B or C, no turn for A or its dependent D")


def check_project_overlap(binary, report_first):
    with fixture(["A", "B"], hold=["A"]) as (base, provider), host(binary, base) as client:
        root, first, revision = plan(client, "main", {"A": []})
        _, other, other_revision = plan(client, "another", {"B": []}, root=root)
        workspace, report = (other, first) if report_first else (first, other)
        run = launch(workspace, other_revision if report_first else revision)
        generate = dict(
            **report, requestId="report", graphRevision=revision if report_first else other_revision
        )
        try:
            if report_first:
                client.call("team/start", **generate)
            else:
                started = client.call("team/run/start", **run)
            assert provider.started["A"].wait(15)
            if report_first:
                deny(client, "team/run/start", **run)
            else:
                deny(client, "team/start", reason="team_project_active", **generate)
                assert (
                    client.call(
                        "team/operation/read", **root, method="team/start", requestId=generate["requestId"]
                    )["operation"]
                    is None
                )
                client.call("team/run/control", **control(first, started, "pause"))
                client.call("team/run/control", **control(first, started, "resume"))
                current = client.call("team/read", **first)["graph"]
                deny(
                    client,
                    "team/plan/save",
                    reason="team_workspace_bound",
                    **first,
                    requestId="edit-after-resume",
                    graphRevision=revision,
                    title=current["title"],
                    nodes=current["nodes"],
                )
                assert client.call("team/read", **first)["graph"] == current
                assert (
                    client.call(
                        "team/operation/read", **root, method="team/plan/save", requestId="edit-after-resume"
                    )["operation"]
                    is None
                )
        finally:
            provider.release["A"].set()
        if report_first:
            assert studio["settled"](client, first)["state"] == "waiting_review"
        else:
            status(client, first, lambda r: r["state"] == "completed")
        assert provider.calls == ["A"]
    print(f"same project, distinct graphs, report first={report_first}, no concurrent second launch")


def check_paused_edit(binary):
    with fixture("ABCE", hold=["A"]) as (base, provider), host(binary, base) as client:
        _, graph, revision = plan(client, "changed", {"A": [], "B": ["A"]})
        started = client.call("team/run/start", **launch(graph, revision))
        assert provider.started["A"].wait(15)
        client.call("team/run/control", **control(graph, started, "pause"))
        provider.release["A"].set()
        paused = status(client, graph, lambda r: r["state"] == "paused" and states(r).get("A") == "completed")
        current = client.call("team/read", **graph)["graph"]
        old, pending = current["nodes"]
        save = dict(**graph, title=current["title"], graphRevision=revision)
        deny(
            client,
            "team/plan/save",
            **save,
            requestId="forbidden",
            nodes=[{**old, "title": "changed completed task"}, pending],
        )
        nodes = [
            old,
            {**pending, "title": "fixture-E"},
            {
                "nodeId": "C",
                "title": "fixture-C",
                "scopeRef": "prepare",
                "workId": "slot-C",
                "sourceThreadId": "slot-C",
                "dependsOn": ["B"],
            },
        ]
        edited = client.call("team/plan/save", **save, requestId="revise", nodes=nodes)["graph"]
        assert edited["graphRevision"] > revision and provider.calls == ["A"]
        deny(client, "team/run/control", **control(graph, started, "resume"))
        restored = client.call("team/run/read", **graph)
        assert restored["graphRevision"] == edited["graphRevision"] and restored["state"] == "paused"
        client.call("team/run/control", **control(graph, restored, "resume"))
        result = status(client, graph, lambda r: r["state"] == "completed")
        assert result["members"][0] == paused["members"][0]
        assert provider.calls == ["A", "E", "C"] and "fixture-E" in provider.briefs["C"]
    print("paused edit kept A's original receipt and used only the confirmed new revision for B and C")


def check_paused_edit_revocation(binary):
    role = studio["role"]
    deps = {"A": [], "B": ["A"], "C": ["B"]}
    with fixture(deps, hold=["A"]) as (base, provider), host(binary, base, experts=True, revised=True) as client:
        scope = client.call("agentDefinitions/scope/read")
        _, expert = role["save_expert"](client, scope, role["definition"]("FIRST"), "auditor", version="1")
        alias = {**role["definition"]("WRONG_PROVIDER", provider="openai"), "id": "personal.wrong-provider"}
        _, other = role["save_expert"](client, scope, alias, "wrong-provider", version="1")
        _, graph, revision = plan(client, "change-guards", deps)
        started = client.call("team/run/start", **launch(graph, revision), revisionGuard=True)
        try:
            assert provider.started["A"].wait(15)
            original = client.call("team/read", **graph)["graph"]
            a, b, c = original["nodes"]
            save = dict(**graph, title=original["title"], graphRevision=revision)

            def reject(label, nodes):
                deny(client, "team/plan/save", **save, requestId=label, nodes=nodes)
                assert client.call("team/read", **graph)["graph"]["graphRevision"] == revision
                assert provider.calls == ["A"]

            reject("live-edit", [a, dict(b, title="fixture-D"), c])
            client.call("team/run/control", **control(graph, started, "pause"),
                        expectedRunRevision=started["runRevision"])
            reject("active-edit", [dict(a, title="fixture-D"), b, c])
        finally:
            provider.release["A"].set()
        paused = status(client, graph, lambda r: r["state"] == "paused" and states(r)["A"] == "completed")
        reject("drop-pending-parent", [a, c])
        reject("cycle", [a, dict(b, dependsOn=["C"]), c])
        reject("wrong-provider", [a, dict(b, expert=other), c])
        edited = client.call("team/plan/save", **save, requestId="save-expert",
                             nodes=[a, dict(b, expert=expert), c])["graph"]
        assert edited["graphRevision"] > revision and provider.calls == ["A"]
        removed = role["expert_call"](
            client, scope, "archive", "withdraw-edit", {"id": expert["id"], "version": expert["version"]}
        )
        assert removed["saved"]["archived"]
        deny(client, "team/run/control", **control(graph, paused, "resume"),
             expectedRunRevision=paused["runRevision"])
        current = client.call("team/run/read", **graph)
        client.call("team/run/control", **control(graph, current, "resume"),
                    expectedRunRevision=current["runRevision"])
        final = status(client, graph, lambda r: not r["scheduled"])
        assert final["state"] == "paused" and provider.calls == ["A"], final
        assert states(final) == {"A": "completed", "B": "expert", "C": "blocked"}
        assert final["members"][0] == paused["members"][0]
    print("paused edit rejected invalid revisions and the withdrawn expert blocked B and C without replay")


def check_lost_launch_reply(binary):
    dependencies = {"A": [], "B": ["A"]}
    with (
        fixture(dependencies, hold=["A"]) as (base, provider),
        studio["host"](binary, base, workspace_runs=True) as client,
    ):
        _, graph, revision = plan(client, "lost", dependencies)
        request = launch(graph, revision)
        frame = {"jsonrpc": "2.0", "id": "discarded", "method": "team/run/start", "params": request}
        client.child.stdin.write(json.dumps(frame).encode() + b"\n")
        client.child.stdin.flush()
        assert provider.started["A"].wait(15), provider.calls
        # The ordinary client ignores the unmatched initial launch reply.
        observed = status(client, graph, lambda r: bool(r["members"][0]["turnId"]))
        prior = observed["members"][0]
        assert client.call("team/run/start", **request)["runId"] == observed["runId"]
        provider.release["A"].set()
        done = status(client, graph, lambda r: r["state"] == "completed")
        assert done["members"][0]["turnId"] == prior["turnId"]
        assert client.call("team/run/start", **request)["runId"] == observed["runId"]
        assert provider.calls == ["A", "B"]
    print("lost launch reply recovered from the original run, one send per member")


def check_restart(binary, launched, scoped=False):
    dependencies = {"A": [], "B": ["A"]}
    with fixture(dependencies, hold=["A"]) as (base, provider):
        with host(binary, base, revised=scoped, layout=scoped) as client:
            root, graph, revision = plan(client, "restart", dependencies)
            request = launch(graph, revision)
            if scoped:
                request.update(revisionGuard=True, layout={"mode":"protected", "members":[
                    {"nodeId":k,"readOnly":False} for k in dependencies]})
            accepted = client.call("team/run/start", **request)
            if launched:
                assert provider.started["A"].wait(15), provider.calls
                issued = status(client, graph, lambda r: bool(r["members"][0]["turnId"]))["members"][0]
            client.child.kill()
            assert client.child.wait(timeout=10) != 0
        provider.release["A"].set()
        assert provider.calls == (["A"] if launched else [])
        with host(binary, base, revised=scoped, layout=scoped) as reader:
            reader.call("thread/resume", threadId=root["threadId"])
            restored = reader.call("team/run/read", **graph)
            assert restored["runId"] == accepted["runId"] and not restored["scheduled"], restored
            replay = reader.call("team/run/start", **request)
            assert replay["runId"] == accepted["runId"] and not replay["scheduled"], replay
            assert provider.calls == (["A"] if launched else [])
            if scoped:
                assert restored.get("recoveryRequired") and restored["canStart"]
                original = restored["layout"]
                changed = dict(mode="protected",members=[dict(row, readOnly=True) for row in original["members"]])
                resume = control(graph, restored, "resume_scoped")
                deny(reader,"team/run/control", **resume, layout=changed,expectedRunRevision=restored["runRevision"])
                reader.call("team/run/control", **resume, layout=original, expectedRunRevision=restored["runRevision"])
            else:
                reader.call("team/run/control", **control(graph, restored, "resume"))
            terminal = status(reader, graph, lambda r: not r["scheduled"])
            if launched:
                after = terminal["members"][0]
                assert after["threadId"] == issued["threadId"] and after["turnId"] == issued["turnId"]
                assert after["state"] in ("unknown", "interrupted", "failed"), terminal
                assert provider.calls == ["A"]
            else:
                assert terminal["state"] == "completed" and provider.calls == ["A", "B"], terminal
    print(f"host terminated after send={launched}, original run retained, calls={provider.calls}")


def handoff_sample(binary, sample):
    # The first five tasks are ready, and only four can run at once.
    # B's released slot admits Z. Z then unlocks C while D still waits on A.
    dependencies = {key: [] for key in "ABXYZ"}
    dependencies.update(C=["Z"], D=["A", "Z"])
    events = []
    with (
        fixture(dependencies, hold=dependencies) as (base, provider),
        host(binary, base, events=events) as client,
    ):
        _, graph, revision = plan(client, "timing", dependencies)
        run = client.call("team/run/start", **launch(graph, revision))
        try:
            for key in "ABXY":
                assert provider.started[key].wait(15), provider.calls
            assert sorted(provider.calls) == list("ABXY")
            # No read, control or polling requests during either measurement.
            provider.release["B"].set()
            assert provider.started["Z"].wait(15), provider.calls
            provider.release["Z"].set()
            assert provider.started["C"].wait(15), provider.calls
            assert provider.calls[-2:] == ["Z", "C"] and "D" not in provider.calls
        finally:
            for release in provider.release.values():
                release.set()
        done = status(client, graph, lambda r: r["state"] == "completed")
        assert run["runId"] == done["runId"]
        assert sorted(provider.calls) == sorted(dependencies)
        members = {row["nodeId"]: row for row in done["members"]}
        assert states(done) == dict.fromkeys(dependencies, "completed")
    assert not any(method == "approval/request" for method, *_ in events)

    def observed(key, method):
        row = members[key]
        matches = [
            stamp
            for name, thread, turn, stamp in events
            if (name, thread, turn) == (method, row["threadId"], row["turnId"])
        ]
        assert len(matches) == 1, (key, method, len(matches))
        return matches[0]

    result = {"sample": sample, "runId": done["runId"], "calls": provider.calls}
    for case, previous, successor in [("Q13", "B", "Z"), ("Q14", "Z", "C")]:
        before = observed(previous, "turn/completed")
        after = observed(successor, "turn/started")
        assert before <= after
        result[case] = {
            "previous": members[previous]["turnId"],
            "next": members[successor]["turnId"],
            "previousThread": members[previous]["threadId"],
            "nextThread": members[successor]["threadId"],
            "turnStartMs": round((after - before) / 1e6, 3),
            "providerMs": round((provider.received[successor] - before) / 1e6, 3),
        }
    return result


def measure_handoffs(binary, count, workers):
    def one(index):
        try:
            return handoff_sample(binary, index)
        except (
            AssertionError,
            RuntimeError,
            Empty,
            OSError,
            KeyError,
            ValueError,
            subprocess.SubprocessError,
        ) as exc:
            location = traceback.extract_tb(exc.__traceback__)[-1]
            return {
                "sample": index,
                "failed": type(exc).__name__,
                "source": f"{Path(location.filename).name}:{location.lineno}",
                "detail": str(exc)[:300],
            }

    rows = []
    # Each sample owns a fresh app-server, profile and loopback provider.
    with ThreadPoolExecutor(max_workers=workers) as executor:
        for row in executor.map(one, range(count)):
            print(json.dumps({"workers": workers, **row}), flush=True)
            if "failed" not in row:
                rows.append(row)
    measured = len(rows)
    print(
        json.dumps({"workers": workers, "total": count, "passed": measured, "failed": count - measured}),
        flush=True,
    )
    if not measured:
        return 1
    for key in ("Q13", "Q14"):
        for metric in ("turnStartMs", "providerMs"):
            values = sorted(row[key][metric] for row in rows)
            print(
                json.dumps(
                    {
                        "case": key,
                        "metric": metric,
                        "workers": workers,
                        "count": measured,
                        "p50": values[math.ceil(measured * 0.50) - 1],
                        "p95": values[math.ceil(measured * 0.95) - 1],
                        "worst": values[-1],
                    }
                ),
                flush=True,
            )
    return int(measured != count)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--handoff-samples", type=int, default=0)
    parser.add_argument("--handoff-workers", type=int, default=1, choices=range(1, 5))
    args = parser.parse_args()
    if not __debug__ or not 0 <= args.handoff_samples <= 1000:
        parser.error("enable assertions and request at most 1000 samples")
    binary = args.binary.resolve(strict=True)
    if args.handoff_samples:
        raise SystemExit(measure_handoffs(binary, args.handoff_samples, args.handoff_workers))
    check_autonomous_dispatch(binary)
    check_rolling_slots(binary)
    for action in ("pause", "stop"):
        check_control(binary, action)
    check_stop_ownership(binary)
    check_partial_stop(binary)
    check_partial_stop(binary, bound=True)
    check_guarded_control(binary)
    check_cross_project_protection(binary)
    check_protected_edit(binary)
    for action in ("automatic", "stop", "resume"):
        check_busy_member(binary, action)
    check_busy_root(binary)
    check_partial_preparation(binary)
    check_lost_launch_reply(binary)
    check_paused_edit(binary)
    check_paused_edit_revocation(binary)
    for report_first in (False, True):
        check_project_overlap(binary, report_first)
    for launched in (False, True):
        check_restart(binary, launched)
    check_restart(binary,False,scoped=True)
    for strict in (False, True):
        check_failure_policy(binary, strict)
