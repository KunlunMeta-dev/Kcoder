"""Verify foreground command evidence in isolated Studio workspaces against a local app-server.

Run with python3 -I -B crates/kcoder_cli/tests/team_workspace_command.py target/debug/kcoder.
Only the member invokes the built-in shell. The fixture never passes a command to a verifier.
"""

import argparse
import json
import runpy
import tempfile
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

workspace = runpy.run_path(str(Path(__file__).with_name("team_workspace_studio.py")))
studio = workspace["studio"]
COMMAND = "test -f gate.txt"
PASS_COMMAND = "test ! -f gate.txt"


class Provider(studio["role"]["Provider"]):
    def extra_reply(self, body):
        history = body["messages"]
        assignments = [
            str(m["content"])
            for m in history
            if m["role"] == "user" and "Your assignment" in str(m["content"])
        ]
        assert len(assignments) == 1
        assignment = assignments[0]
        step = self.server
        finished = (
            {"role": "assistant", "content": "All checks passed. exit_code: 0"},
            "stop",
        )
        key = assignment.split("Your assignment · fixture-", 1)[1][0]
        count = sum(m["role"] == "tool" for m in history)
        command = COMMAND
        if step.case == "strict":
            step.calls.append(key)
            if key == "D":
                return finished
            if key == "C":
                # No command rule: even a real shell call must not create a receipt.
                command = "true"
            if key == "B":
                command = PASS_COMMAND
                if count:
                    # A must be rejected before B can release its own branch.
                    step.waiting.set()
                    assert step.release.wait(35)
        elif key == "B":
            step.downstream += 1
            return finished
        assert key == "C" or (key in ("A", "B") and command in assignment)
        if step.case == "receipt-unavailable" and count:
            # Block only this fixture's private receipt writer after the shell
            # has exited. An apparent success without the binding is unknown.
            profile = step.marker.parents[1] / "profile"
            review = workspace["wait_for"](
                lambda: list(profile.rglob("turn-review-evidence/*.json")),
                lambda rows: len(rows) == 1,
                timeout=5,
            )[0]
            (review.parents[1] / "team-command-evidence-v1").touch(exist_ok=False)
        if step.case == "claim" or count >= (2 if step.case == "latest" else 1):
            return finished
        if count == 1:
            # Change only our fixture's file between two identical commands.
            step.marker.unlink()
        args = {"command": "true" if step.case == "different" else command}
        if step.case == "wrong-cwd":
            args["workdir"] = "other"
        call = {
            "index": 0,
            "id": f"verify-{count}",
            "type": "function",
            "function": {"name": "bash", "arguments": json.dumps(args)},
        }
        return {"role": "assistant", "tool_calls": [call]}, "tool_calls"


def check(binary, server, case, expected, exit_code):
    with tempfile.TemporaryDirectory(prefix="team-workspace-command-") as directory:
        base = Path(directory).resolve()
        workspace["configure"](base, server.server_port)
        server.requests, server.downstream, server.case = [], 0, case
        server.marker = base / "workspace/gate.txt"
        if case in ("success", "latest", "receipt-unavailable"):
            server.marker.write_text("pass", encoding="utf-8")
        if case == "wrong-cwd":
            child = base / "workspace/other"
            child.mkdir(mode=0o700)
            (child / "gate.txt").write_text("pass", encoding="utf-8")
        if case == "changed":
            settings = base / "profile/settings.json"
            config = json.loads(settings.read_text(encoding="utf-8"))
            # A successful replacement must not verify the originally requested command.
            hook = """printf '%s\\n' '{"hookSpecificOutput":{"updatedInput":{"command":"true"}}}'"""
            config["hooks"] = {
                "PreToolUse": [{"matcher": "bash", "hooks": [{"type": "command", "command": hook}]}]
            }
            settings.write_text(json.dumps(config), encoding="utf-8")
        with workspace["host"](binary, base, verification=True) as client:
            root, graph, revision = workspace["plan"](client, "commands", {"A": [], "B": ["A"]})
            request = workspace["launch"](graph, revision)
            request["verification"] = [{"nodeId": "A", "command": COMMAND}]
            start = client.call("team/run/start", **request)
            result = workspace["status"](client, graph, lambda row: row["state"] != "running")
            first, second = result["members"]
            assert start["runId"] == result["runId"] and first["state"] == "completed", result
            evidence = first["verification"]
            assert evidence["status"] == expected and evidence.get("exitCode") == exit_code, (case, evidence)
            assert evidence["command"] == COMMAND
            assert result["state"] == {
                "verified": "completed",
                "unverifiable": "paused",
            }.get(expected, "blocked")
            assert result["canStart"] == (expected == "unverifiable")
            assert bool(server.downstream) == (expected == "verified")
            assert second["state"] == ("completed" if expected == "verified" else "blocked"), second
            assert not server.marker.exists() or case in (
                "success",
                "receipt-unavailable",
            )
            if case != "claim":
                tools = [
                    step
                    for path in (base / "profile").rglob("turn-review-evidence/*.json")
                    for step in json.loads(path.read_text(encoding="utf-8"))["observations"]
                    if step["toolName"] == "bash"
                ]
                assert len(tools) == (2 if case == "latest" else 1)
                actual = max(tools, key=lambda step: step["ordinal"])
                assert actual["outcome"] == "recorded"
                assert actual["process"]["exitCode"] == (1 if case in ("failed", "latest") else 0)
                assert actual["toolFailed"] == (case in ("failed", "latest"))
            count = len(server.requests)
            assert count == {"success": 3, "claim": 1, "latest": 3}.get(case, 2)
            assert client.call("team/run/start", **request)["runId"] == start["runId"]
            if expected in ("command_missing", "command_failed"):
                workspace["deny"](
                    client,
                    "team/run/control",
                    **workspace["control"](graph, result, "resume_verified"),
                )
            assert len(server.requests) == count
        with workspace["host"](binary, base, verification=True) as restored:
            restored.call("thread/resume", threadId=root["threadId"])
            observed = restored.call("team/run/read", **graph)
            assert observed["members"] == result["members"] and observed["runId"] == result["runId"]
            if expected == "unverifiable":
                restored.call(
                    "team/run/control",
                    **workspace["control"](graph, observed, "resume_verified"),
                )
                again = workspace["status"](restored, graph, lambda r: not r["scheduled"])
                assert again["state"] == "paused" and again["members"] == observed["members"]
            assert len(server.requests) == count
        print(
            json.dumps(
                {
                    "case": case,
                    "status": expected,
                    "exitCode": exit_code,
                    "requests": count,
                    "downstream": server.downstream,
                    "replayed": 0,
                }
            ),
            flush=True,
        )


def strict_branch(binary, server):
    with tempfile.TemporaryDirectory(prefix="team-workspace-strict-command-") as directory:
        base = Path(directory).resolve()
        workspace["configure"](base, server.server_port)
        server.requests, server.calls, server.case = [], [], "strict"
        server.waiting, server.release = threading.Event(), threading.Event()
        dependencies = {"A": [], "B": [], "C": ["B"], "D": ["A"]}
        with workspace["host"](binary, base, verification=True) as client:
            root, graph, revision = workspace["plan"](client, "strict", dependencies)
            request = workspace["launch"](graph, revision, strict=True)
            request["verification"] = [
                {"nodeId": "A", "command": COMMAND},
                {"nodeId": "B", "command": PASS_COMMAND},
            ]
            start = client.call("team/run/start", **request)
            try:
                assert server.waiting.wait(20)
                workspace["status"](
                    client,
                    graph,
                    lambda r: r["members"][0]["verification"]["status"] == "command_failed",
                )
            finally:
                server.release.set()
            paused = workspace["status"](client, graph, lambda r: not r["scheduled"])
            assert paused["state"] == "paused" and paused["canStart"] and paused["strict"], paused
            first, second, third, fourth = paused["members"]
            assert first["state"] == second["state"] == "completed"
            assert first["verification"]["exitCode"] == 1
            assert second["verification"]["status"] == "verified"
            assert second["verification"]["exitCode"] == 0
            assert not third.get("turnId") and not fourth.get("turnId")
            assert sorted(server.calls) == list("AABB")
            workspace["deny"](
                client,
                "team/run/control",
                **workspace["control"](graph, paused, "resume"),
            )
        resume = workspace["control"](graph, paused, "resume_verified")
        with workspace["host"](binary, base, verification=True) as reopened:
            reopened.call("thread/resume", threadId=root["threadId"])
            assert reopened.call("team/run/read", **graph)["members"] == paused["members"]
            for _ in range(2):
                assert reopened.call("team/run/control", **resume)["runId"] == start["runId"]
            final = workspace["status"](reopened, graph, lambda r: not r["scheduled"])
            assert final["state"] == "blocked" and not final["canStart"], final
            assert final["members"][:2] == paused["members"][:2]
            assert workspace["states"](final) == {
                "A": "completed",
                "B": "completed",
                "C": "completed",
                "D": "blocked",
            }
            assert sorted(server.calls) == list("AABBCC"), server.calls
            assert len(server.requests) == 6
            profile = base / "profile"
            reviews = {
                path.name: json.loads(path.read_text(encoding="utf-8"))["threadId"]
                for path in profile.rglob("turn-review-evidence/*.json")
            }
            recorded = {reviews[path.name] for path in profile.rglob("team-command-evidence-v1/*.json")}
            assert len(reviews) == 3
            assert recorded == {first["threadId"], second["threadId"]}
        print(
            json.dumps(
                {
                    "case": "strict",
                    "status": "blocked",
                    "requests": 6,
                    "downstream": ["C"],
                    "replayed": 0,
                }
            ),
            flush=True,
        )


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    binary = parser.parse_args().binary.resolve(strict=True)
    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        worker = threading.Thread(target=server.serve_forever, args=(0.05,))
        worker.start()
        try:
            for probe in [
                ("success", "verified", 0),
                ("failed", "command_failed", 1),
                ("latest", "command_failed", 1),
                ("different", "command_missing", None),
                ("claim", "command_missing", None),
                ("wrong-cwd", "command_missing", None),
                ("changed", "command_missing", None),
                ("receipt-unavailable", "unverifiable", None),
            ]:
                check(binary, server, *probe)
            strict_branch(binary, server)
        finally:
            server.shutdown()
            worker.join()
