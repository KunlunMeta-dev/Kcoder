"""Offline workspace delivery checks with isolated Studio hosts and loopback responses.

Run with python3 -I -B crates/kcoder_cli/tests/team_workspace_verify.py target/debug/kcoder.
"""

import argparse
import ctypes
import hashlib
import json
import os
import runpy
import struct
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import ThreadingHTTPServer
from pathlib import Path

workspace = runpy.run_path(str(Path(__file__).with_name("team_workspace_studio.py")))
fixture, host, plan, launch, control, status, deny = (
    workspace[name] for name in ("fixture", "host", "plan", "launch", "control", "status", "deny")
)
RELATIVE = "交付材料/结果 文档.bin"
ORIGINAL = b"FIXTURE_PRIVATE_BODY_1\x00\xff"
UPDATED = b"FIXTURE_PRIVATE_BODY_2\x00\xff"


def member(view, key):
    return next(row for row in view["members"] if row["nodeId"] == key)


def check(view, expected, digest=None):
    row = member(view, "A")
    proof = row["verification"]
    assert row["state"] == "completed" and row["turnId"], row
    assert set(proof) <= {"file", "command", "status", "digest", "exitCode"}
    assert proof["status"] == expected and proof["file"] == RELATIVE, proof
    assert proof.get("digest") == digest and proof.get("command") is None, proof
    assert "FIXTURE_PRIVATE_BODY" not in json.dumps(view)


def request(graph, revision):
    return {**launch(graph, revision), "verification": [{"nodeId": "A", "file": RELATIVE}]}


def no_command_evidence(base):
    assert not any((base / "profile").rglob("team-command-evidence-v1"))


def recheck(graph, prior, request_id):
    return {**control(graph, prior, "resume_verified"), "requestId": request_id}


@contextmanager
def observe_file(path, *, payload_reads=None):
    # The tiny fixture fits a single read. IN_OPEN prevents coalescing the
    # IN_ACCESS events from separate descriptors; a stamp reads metadata only.
    if sys.platform != "linux":
        yield
        return
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    assert fd >= 0, ctypes.get_errno()
    try:
        access_or_open = 0x01 | 0x20
        assert libc.inotify_add_watch(fd, os.fsencode(path), access_or_open) >= 0, ctypes.get_errno()
        yield
        try:
            events = os.read(fd, 4096)
        except BlockingIOError:
            events = b""
        if payload_reads is None:
            assert not events, "the artifact was opened outside a verification boundary"
        else:
            reads = 0
            cursor = 0
            while cursor < len(events):
                _, mask, _, length = struct.unpack_from("=iIII", events, cursor)
                cursor += 16 + length
                assert not mask & 0x4000, "file observation queue overflowed"
                reads += bool(mask & 0x01)
            assert reads == payload_reads, (reads, payload_reads)
    finally:
        os.close(fd)


def missing_then_resume(binary):
    dependencies = {"A": [], "B": [], "C": ["B"], "D": ["A"]}
    with fixture(dependencies, hold=["B"]) as (base, provider):
        path = base / "workspace" / RELATIVE
        with host(binary, base) as old:
            root, graph, revision = plan(old, "missing", dependencies)
            start = request(graph, revision)
            deny(old, "team/run/start", **start)
            assert not old.call("team/run/read", **graph).get("runId")
        with host(binary, base, verification=True) as client:
            client.call("thread/resume", threadId=root["threadId"])
            for bad in (
                [],
                [{"nodeId": "A", "file": "../escape"}],
                [{"nodeId": "outside", "file": "x"}],
                start["verification"] * 2,
            ):
                deny(client, "team/run/start", **{**start, "verification": bad})
            assert not provider.calls
            run = client.call("team/run/start", **start)
            assert member(run, "A")["verification"]["status"] == "pending"
            try:
                assert provider.started["B"].wait(15)
                missing = status(
                    client, graph, lambda r: member(r, "A")["verification"]["status"] == "file_missing"
                )
                check(missing, "file_missing")
                assert RELATIVE in provider.briefs["A"]
                assert RELATIVE not in provider.briefs["B"]
                assert not provider.started["D"].is_set()
            finally:
                provider.release["B"].set()
            paused = status(client, graph, lambda r: not r["scheduled"])
            assert paused["state"] == "paused" and paused["canStart"], paused
            check(paused, "file_missing")
            assert member(paused, "C")["state"] == "completed" and member(paused, "D")["state"] == "blocked"
            assert sorted(provider.calls) == ["A", "B", "C"]
            assert client.call("team/run/start", **start)["runId"] == run["runId"]
            deny(client, "team/run/start", **{**start, "verification": [{"nodeId": "A", "file": "other"}]})
        path.parent.mkdir()
        path.write_bytes(ORIGINAL)
        legacy_resume = control(graph, paused, "resume")
        resume = recheck(graph, paused, "confirm-supplied-file")
        with host(binary, base) as old:
            old.call("thread/resume", threadId=root["threadId"])
            legacy = old.call("team/run/read", **graph)
            assert "verification" not in member(legacy, "A") and not legacy["canStart"]
            deny(old, "team/run/control", **legacy_resume)
            deny(old, "team/run/control", **resume)
            assert len(provider.calls) == 3
        with host(binary, base, verification=True) as reopened:
            reopened.call("thread/resume", threadId=root["threadId"])
            with observe_file(path):
                deny(reopened, "team/run/control", **legacy_resume)
                assert reopened.call("team/run/read", **graph) == paused
            with observe_file(path, payload_reads=2):
                reopened.call("team/run/control", **resume)
                done = status(reopened, graph, lambda r: not r["scheduled"])
            assert done["state"] == "completed" and done["runId"] == run["runId"], done
            check(done, "verified", hashlib.sha256(ORIGINAL).hexdigest())
            for key in "ABC":
                prior, current = member(paused, key), member(done, key)
                assert (prior["threadId"], prior["turnId"]) == (current["threadId"], current["turnId"])
            assert reopened.call("team/run/control", **resume)["runId"] == done["runId"]
            assert sorted(provider.calls) == sorted(dependencies)
            assert all("FIXTURE_PRIVATE_BODY" not in text for text in provider.briefs.values())
        no_command_evidence(base)
    print(
        "missing file kept D blocked, B and C finished, explicit resume after restart reused A and sent D once"
    )


def changed_before_handoff(binary):
    dependencies = {"A": [], "B": [], "C": ["A", "B"]}
    digest = hashlib.sha256(ORIGINAL).hexdigest()
    with fixture(dependencies, hold=["B"]) as (base, provider):
        path = base / "workspace" / RELATIVE
        path.parent.mkdir()
        path.write_bytes(ORIGINAL)
        with host(binary, base, verification=True) as client:
            root, graph, revision = plan(client, "replacement", dependencies)
            client.call("team/run/start", **request(graph, revision))
            try:
                assert provider.started["B"].wait(15)
                verified = status(
                    client, graph, lambda r: member(r, "A")["verification"]["status"] == "verified"
                )
                check(verified, "verified", digest)
                path.write_bytes(UPDATED)
                with observe_file(path):
                    # Include at least one scheduler wake interval without a new handoff.
                    for _ in range(6):
                        time.sleep(0.25)
                        check(client.call("team/run/read", **graph), "verified", digest)
            finally:
                provider.release["B"].set()
            blocked = status(client, graph, lambda r: not r["scheduled"])
            check(blocked, "file_changed", digest)
            assert blocked["state"] == "paused" and blocked["canStart"], blocked
            assert member(blocked, "C")["state"] == "blocked"
            assert sorted(provider.calls) == ["A", "B"]
        with host(binary, base, verification=True) as reader:
            reader.call("thread/resume", threadId=root["threadId"])
            with observe_file(path):
                latest = reader.call("team/run/read", **graph)
                assert latest == blocked
                deny(reader, "team/run/control", **control(graph, latest, "resume"))
            first = recheck(graph, latest, "confirm-still-changed")
            with observe_file(path, payload_reads=1):
                reader.call("team/run/control", **first)
                latest = status(reader, graph, lambda r: not r["scheduled"])
            check(latest, "file_changed", digest)
            assert latest["state"] == "paused" and latest["canStart"], latest
            assert not provider.started["C"].is_set()
            assert sorted(provider.calls) == ["A", "B"]
            path.write_bytes(ORIGINAL)
            with observe_file(path):
                # Neither an ordinary read nor a replay can approve new bytes.
                assert reader.call("team/run/control", **first)["runId"] == latest["runId"]
                assert reader.call("team/run/read", **graph) == latest
                assert not provider.started["C"].is_set()
            second = recheck(graph, latest, "confirm-restored-bytes")
            with observe_file(path, payload_reads=2):
                reader.call("team/run/control", **second)
                accepted = status(reader, graph, lambda r: not r["scheduled"])
            assert accepted["state"] == "completed" and accepted["runId"] == blocked["runId"], accepted
            check(accepted, "verified", digest)
            for key in "AB":
                prior, current = member(blocked, key), member(accepted, key)
                assert (prior["threadId"], prior["turnId"]) == (current["threadId"], current["turnId"])
            assert member(accepted, "C")["state"] == "completed"
            assert reader.call("team/run/control", **second)["runId"] == accepted["runId"]
        assert sorted(provider.calls) == ["A", "B", "C"]
        no_command_evidence(base)
    print("wrong bytes remained blocked across restart and explicit recheck, restored bytes released C once")


def frozen_pending_rule(binary):
    dependencies = {"A": [], "B": ["A"], "C": ["A"]}
    with fixture("ABCD", hold=["A"]) as (base, provider), host(binary, base, verification=True) as client:
        _, graph, revision = plan(client, "pending-rule", dependencies)
        start = {**launch(graph, revision), "verification": [{"nodeId": "B", "file": RELATIVE}]}
        run = client.call("team/run/start", **start)
        try:
            assert provider.started["A"].wait(15)
            client.call("team/run/control", **control(graph, run, "pause"))
        finally:
            provider.release["A"].set()
        paused = status(
            client, graph, lambda r: r["state"] == "paused" and member(r, "A")["state"] == "completed"
        )
        pending = member(paused, "B")
        assert not pending.get("threadId") and not pending.get("turnId")
        assert pending["verification"]["status"] == "pending"
        original = client.call("team/read", **graph)["graph"]
        before, protected, other = original["nodes"]
        save = {**graph, "graphRevision": revision, "title": original["title"]}
        for field, value in [("title", "fixture-D"), ("dependsOn", [])]:
            deny(
                client,
                "team/plan/save",
                **save,
                requestId="change-" + field,
                nodes=[before, {**protected, field: value}, other],
            )
            assert client.call("team/read", **graph)["graph"] == original
            assert client.call("team/run/read", **graph) == paused
        assert provider.calls == ["A"]
        # An unrelated pending task is still editable on the same paused run.
        revised = client.call(
            "team/plan/save",
            **save,
            requestId="change-unprotected",
            nodes=[before, protected, {**other, "title": "fixture-D"}],
        )["graph"]
        assert revised["graphRevision"] > revision and revised["nodes"][1] == protected
        saved = client.call("team/run/read", **graph)
        assert saved["state"] == "paused" and member(saved, "B") == pending
        assert provider.calls == ["A"]
        no_command_evidence(base)
    print("pending B's rule froze the assignment and dependencies while unrelated C remained editable")


class FileOnlyProvider(workspace["studio"]["role"]["Provider"]):
    def extra_reply(self, body):
        if body["messages"][-1]["role"] == "tool":
            return {"role": "assistant", "content": "Done."}, "stop"
        # This member may use a tool, but the user selected only a file check.
        tool = {
            "index": 0,
            "id": "ordinary-shell",
            "type": "function",
            "function": {"name": "bash", "arguments": json.dumps({"command": "echo fixture"})},
        }
        return {"role": "assistant", "tool_calls": [tool]}, "tool_calls"


def file_only_with_shell(binary):
    with (
        tempfile.TemporaryDirectory(prefix="kcproj-file-only-") as directory,
        ThreadingHTTPServer(("127.0.0.1", 0), FileOnlyProvider) as server,
    ):
        base = Path(directory).resolve()
        workspace["configure"](base, server.server_port)
        path = base / "workspace" / RELATIVE
        path.parent.mkdir()
        path.write_bytes(ORIGINAL)
        server.requests = []
        server.daemon_threads = False
        worker = threading.Thread(target=server.serve_forever, args=(0.05,))
        worker.start()
        try:
            with host(binary, base, verification=True) as client:
                _, graph, revision = plan(client, "file-only", {"A": []})
                client.call("team/run/start", **request(graph, revision))
                done = status(client, graph, lambda r: not r["scheduled"])
                assert done["state"] == "completed" and len(server.requests) == 2, done
                check(done, "verified", hashlib.sha256(ORIGINAL).hexdigest())
        finally:
            server.shutdown()
            worker.join()
        # Verify a real foreground execution so the absence of an additional
        # command evidence directory cannot be explained by a skipped tool.
        (shell,) = [
            entry
            for review in (base / "profile").rglob("turn-review-evidence/*.json")
            for entry in json.loads(review.read_text(encoding="utf-8"))["observations"]
            if entry["toolName"] == "bash"
        ]
        assert shell["outcome"] == "recorded" and shell["process"]["exitCode"] == 0
        no_command_evidence(base)
    print("file-only acceptance recorded no extra command evidence for an ordinary shell turn")


def unsafe_input(binary):
    with fixture("AB") as (base, provider), host(binary, base, verification=True) as client:
        path = base / "workspace" / RELATIVE
        path.parent.mkdir()
        outside = base / "fixture-private"
        outside.write_bytes(ORIGINAL)
        os.link(outside, path)
        _, graph, revision = plan(client, "unsafe", {"A": [], "B": ["A"]})
        with observe_file(outside):
            client.call("team/run/start", **request(graph, revision))
            stopped = status(client, graph, lambda r: not r["scheduled"])
        check(stopped, "unverifiable")
        assert provider.calls == ["A"] and member(stopped, "B")["state"] == "blocked"
        no_command_evidence(base)
    print("hard-link alias rejected, no digest or dependent launch")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    if not __debug__:
        parser.error("enable assertions")
    binary = args.binary.resolve(strict=True)
    missing_then_resume(binary)
    changed_before_handoff(binary)
    frozen_pending_rule(binary)
    file_only_with_shell(binary)
    unsafe_input(binary)
