"""Offline regression for simultaneous admission of four Studio member turns sharing MCP.

Run with python3 -I -B crates/kcoder_cli/tests/team_work_parallel_mcp.py path/to/kcoder.
The comparison switch accepts only the original busy failure on a previous binary.
"""

import argparse
import json
import queue
import runpy
import sys
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer
from pathlib import Path

studio = runpy.run_path(str(Path(__file__).with_name("team_work_studio.py")))
BUSY = "TASK_CAPABILITY_SCOPE_NATIVE_RESOURCE_BOUNDARY_BUSY"
BRIEF = "fixture-v7-team-brief"


class Model(studio["role"]["Provider"]):
    def extra_reply(self, body):
        if len(self.server.requests) == 1:
            return {
                "role": "assistant",
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "owned_call",
                        "type": "function",
                        "function": {"name": "mcp__owned-peer__effect", "arguments": "{}"},
                    }
                ],
            }, "tool_calls"
        return {"role": "assistant", "content": "Received team assignment."}, "stop"


def configure(base, provider, ask=False):
    studio["helpers"]["configure"](base, provider.server_port)
    peer = base / "peer"
    peer.mkdir(mode=0o700)
    fixture = Path(__file__).resolve().parents[2] / "kcoder_mcp/tests/fixtures/lifecycle_server.py"
    assert fixture.is_file()
    settings = base / "profile/settings.json"
    config = json.loads(settings.read_text())
    if ask:
        config["permission_mode"] = "ask"
    config["tools"] = {"profile": "full", "defer_extensions": False}
    config["mcp_servers"] = [
        {
            "name": "owned-peer",
            "transport": "stdio",
            "command": sys.executable,
            "args": [str(fixture), "effect", str(peer)],
        }
    ]
    settings.write_text(json.dumps(config))
    return peer


def check(binary, base, provider, previous):
    peer = configure(base, provider)
    keys = ["left", "right", "front", "back"]
    with studio["host"](binary, base, scope=True, notebook=not previous) as client:
        create = studio["create"]
        root = create(client, "project-check")
        works = {k: create(client, "node-" + k) for k in keys}
        nodes = [
            {"nodeId": k, "title": k, "sourceThreadId": w["threadId"], "workId": w["workId"], "dependsOn": []}
            for k, w in works.items()
        ]
        graph = client.call("team/plan/save", **root, title="MCP concurrency", requestId="save", nodes=nodes)[
            "graph"
        ]
        if not previous:
            client.call(
                "team/notebook/update",
                **root,
                graphId=graph["graphId"],
                graphRevision=graph["graphRevision"],
                requestId="brief",
                revision=0,
                change={"action": "add", "kind": "material", "title": "Requirements", "body": BRIEF},
            )
        assert not provider.requests
        # Start three members as soon as the fourth owns the transport. Wait
        # for the actual effect marker rather than assuming a startup delay.
        frames = []
        for i, (key, work) in enumerate(works.items()):
            t = work["threadId"]
            message_id = "project-member-" + graph["graphId"] + "-" + t
            frames.append(
                {
                    "id": 800 + i,
                    "jsonrpc": "2.0",
                    "method": "turn/start",
                    "params": {
                        "threadId": t,
                        "clientMessageId": message_id,
                        "input": [{"type": "text", "text": "Request " + key}],
                    },
                }
            )
        events = queue.Queue()

        def collect():
            try:
                client.take(lambda frame: events.put(frame))
            except RuntimeError:
                events.put({"method": "exited"})

        reader = threading.Thread(target=collect, name="team-mcp-events")
        reader.start()
        start = time.monotonic()
        client.child.stdin.write(json.dumps(frames[0]).encode() + b"\n")
        client.child.stdin.flush()
        accepted = set()
        observed = []
        while not (peer / "called").is_file():
            try:
                frame = events.get(timeout=0.01)
                method = frame.get("method")
                observed.append(method)
                if method == "approval/request":
                    params = frame["params"]
                    assert params["threadId"] == works[keys[0]]["threadId"]
                    assert params["action"]["name"] == "mcp__owned-peer__effect"
                    decision = {k: params[k] for k in ("threadId", "turnId", "approvalId")}
                    decision["decision"] = "accept"
                    client.child.stdin.write(
                        json.dumps({"id": frame["id"], "jsonrpc": "2.0", "result": decision}).encode() + b"\n"
                    )
                    client.child.stdin.flush()
                elif method == "turn/completed":
                    raise AssertionError(("first member stopped before controlled effect", observed[-8:]))
                elif frame.get("id") == 800 and not method:
                    assert "error" not in frame, frame.get("error")
                    accepted.add(800)
            except queue.Empty:
                pass
            if time.monotonic() - start > 8:
                names = [
                    tool["function"]["name"] for request in provider.requests for tool in request["tools"]
                ]
                raise AssertionError(
                    ("MCP fixture was never invoked", [n for n in names if "peer" in n], observed[-10:])
                )
        initial_launches = (peer / "launches.jsonl").read_text().splitlines()
        client.child.stdin.write(b"".join(json.dumps(frame).encode() + b"\n" for frame in frames[1:]))
        client.child.stdin.flush()
        completed = {}
        while len(completed) < len(works) or len(accepted) < len(works):
            frame = events.get(timeout=35)
            assert frame.get("method") != "exited", "fixture host exited"
            if frame.get("method") != "turn/completed" and (
                frame.get("method") or frame.get("id") not in range(800, 804)
            ):
                continue
            if frame.get("method") == "turn/completed":
                params = frame["params"]
                assert params["threadId"] not in completed
                completed[params["threadId"]] = params["turn"]["status"]
            else:
                assert "error" not in frame, frame.get("error")
                accepted.add(frame["id"])
        elapsed = time.monotonic() - start
        assert set(completed) == {w["threadId"] for w in works.values()}
        attempts = [
            json.loads(p.read_text(encoding="utf-8")) for p in (base / "profile").rglob("*.attempt.json")
        ]
        busy = sum(BUSY in str(a.get("completion")) for a in attempts)
        done = list(completed.values()).count("completed")
        launches = len((peer / "launches.jsonl").read_text().splitlines())
        calls = [
            row
            for row in (peer / "messages.jsonl").read_text().splitlines()
            if json.loads(row).get("method") == "tools/call"
        ]
        assert len(calls) == 1 and (peer / "effect").exists(), "one controlled MCP effect without replay"
        print(
            sys.platform,
            "accepted",
            len(accepted),
            "completed",
            done,
            "busy",
            busy,
            "requests",
            len(provider.requests),
            "MCP launches",
            launches,
            "seconds",
            round(elapsed, 2),
        )
        assert done + 1 == len(provider.requests) and done + busy == 4
        assert initial_launches and len(initial_launches) == launches, (
            "no replacement MCP for waiting members"
        )
        if not previous:
            assert done == 4 and busy == 0
            for req in provider.requests:
                assert any(BRIEF in str(m) for m in req["messages"])
                assert {"TeamKnowledgeAdd", "TeamKnowledgeSearch"} <= {
                    t["function"]["name"] for t in req["tools"]
                }

    reader.join(timeout=3)
    assert not reader.is_alive()


def scheduled_approval(binary, base, provider):
    """Exercise the private owner queue. An explicit operator decision must reach the original member."""
    provider.requests.clear()
    peer = configure(base, provider, ask=True)
    with studio["host"](binary, base, scope=True, workspace_runs=True) as client:
        root = studio["create"](client, "project-approval")
        nodes = [
            {"nodeId": name, "workId": "slot-" + name, "sourceThreadId": "slot-" + name,
             "scopeRef": "prepare", "title": "Check " + name, "dependsOn": deps}
            for name, deps in (("first", []), ("second", ["first"]))
        ]
        graph = client.call("team/plan/save", **root, title="Scheduled approval", requestId="save",
                            nodes=nodes)["graph"]
        ref = dict(**root, graphId=graph["graphId"])
        revision = graph["graphRevision"]
        client.call("team/notebook/update", **ref, graphRevision=revision, requestId="brief", revision=0,
                    change={"action": "add", "kind": "material", "title": "Requirements", "body": BRIEF})
        started = client.call("team/run/start", **ref, graphRevision=revision,
                              requestId="start", english=True, strict=False, confirmed=True)
        event = client.take(lambda f: f.get("method") in ("approval/request", "turn/completed"))
        assert event["method"] == "approval/request", "member finished without an approval"
        p = event["params"]
        assert p["action"]["name"] == "mcp__owned-peer__effect"
        progress = client.call("team/run/read", **ref)
        left, right = progress["members"]
        assert progress["runId"] == started["runId"]
        assert left["state"] == "running" and right["state"] == "blocked"
        assert left["threadId"] == p["threadId"] and left["turnId"] == p["turnId"]
        assert len(provider.requests) == 1 and not (peer / "called").exists()
        # Ask mode denies the automatic overview, while the member may
        # explicitly request the same tool through the normal approval path.
        assert BRIEF not in str(provider.requests[0]["messages"])
        assert "TeamKnowledgeSearch" in {tool["function"]["name"] for tool in provider.requests[0]["tools"]}
        # A separately authenticated principal cannot read the same work
        # bindings, turn this approval into a launch or read its shared notes.
        with studio["host"](binary, base, workspace_runs=True,
                            principal="0ab718c3-5683-453b-b77f-23c24349717a") as other:
            for method, params in [
                ("team/run/read", ref), ("team/project/listArchived", root),
                ("team/notebook/read", dict(**ref, graphRevision=revision)),
            ]:
                studio["must_refuse"](other, method, params)
        assert len(provider.requests) == 1 and not (peer / "called").exists()
        decision = {k: p[k] for k in ("threadId", "turnId", "approvalId")}
        decision["decision"] = "accept"
        client.child.stdin.write(json.dumps({"id": event["id"], "jsonrpc": "2.0", "result": decision}).encode() + b"\n")
        client.child.stdin.flush()
        done = studio["helpers"]["wait_for"](lambda: client.call("team/run/read", **ref),
                                                lambda run: run["state"] == "completed", timeout=30)
        assert all(m["state"] == "completed" for m in done["members"])
        assert len(provider.requests) == 3
        assert (peer / "effect").is_file()
        calls = (peer / "messages.jsonl").read_text().splitlines()
        assert sum(json.loads(row).get("method") == "tools/call" for row in calls) == 1
        assert "Check first (" + left["threadId"] + ")" in str(provider.requests[-1]["messages"])
        for m in done["members"]:
            thread = m["threadId"]
            receipt = client.call("turn/receipt/read", threadId=thread,
                                  clientMessageId=f"project-member-{graph['graphId']}-{thread}")["receipt"]
            assert receipt["turnId"] == m["turnId"] and receipt["status"] == "completed"
        print("Scheduled handoff, one explicit approval, one MCP effect, two original receipts, wrong principal denied")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    parser.add_argument("--previous", action="store_true")
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    if sys.platform == "darwin":
        import resource

        # Reproduce the launch-services budget even when the build shell has
        # more descriptors. Never give the program the fix through the test.
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        if soft == resource.RLIM_INFINITY or soft > 256:
            resource.setrlimit(resource.RLIMIT_NOFILE, (256, hard))
        print("macOS inherited soft descriptor limit", resource.getrlimit(resource.RLIMIT_NOFILE)[0])
    with (
        tempfile.TemporaryDirectory(prefix="kc-parallel-") as directory,
        ThreadingHTTPServer(("127.0.0.1", 0), Model) as provider,
    ):
        provider.requests = []
        worker = threading.Thread(target=provider.serve_forever, args=(0.05,))
        worker.start()
        try:
            binary = args.binary.resolve(strict=True)
            check(binary, Path(directory).resolve(), provider, args.previous)
            if not args.previous:
                isolated = Path(directory).resolve() / "scheduled"
                isolated.mkdir(mode=0o700)
                scheduled_approval(binary, isolated, provider)
        finally:
            provider.shutdown()
            worker.join()
