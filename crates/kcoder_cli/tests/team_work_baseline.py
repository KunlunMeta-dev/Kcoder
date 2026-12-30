"""Offline M0 baseline: python3 -I -B crates/kcoder_cli/tests/team_work_baseline.py target/debug/kcoder.

Never uses a personal profile. A loopback-only OpenAI-compatible fixture counts requests.
Each row describes a real app-server case, not an estimate of live model cost.
"""
import argparse
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import subprocess
import tempfile
import sys
import threading
import time


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        prompt = str(body["messages"][-1]["content"])
        self.server.calls.append(prompt)
        time.sleep(self.server.delay)
        if "fixture-fail" in prompt:
            self.send_error(400, "Controlled failure")
            return
        output = "fixture-pass"
        chunk = {"choices": [{"index": 0, "delta": {"role": "assistant", "content": output}, "finish_reason": None}]}
        stop = {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 16, "completion_tokens": 3, "total_tokens": 19}}
        if "fixture-read" in prompt:
            args = json.dumps({"file_path": "sample.txt", "format": "raw"})
            call = {"index": 0, "id": "read-1", "type": "function",
                    "function": {"name": "read", "arguments": args}}
            chunk["choices"][0]["delta"] = {"role": "assistant", "tool_calls": [call]}
            stop["choices"][0]["finish_reason"] = "tool_calls"
        if body["messages"][-1]["role"] == "tool":
            if "evidence-from-owned-workspace" in prompt:
                self.server.reads += 1
        stream = f"data: {json.dumps(chunk)}\n\ndata: {json.dumps(stop)}\n\ndata: [DONE]\n\n".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(stream)))
        self.end_headers()
        self.wfile.write(stream)


class Client:
    def __init__(self, child):
        self.child, self.buffer, self.seq = child, b"", 0
        self.events = []
        self.approvals = 0

    def take(self, matches):
        end = time.monotonic() + 15
        while True:
            for i, frame in enumerate(self.events):
                if matches(frame):
                    return self.events.pop(i)
            left = end - time.monotonic()
            if left <= 0 or not select.select([self.child.stdout], [], [], left)[0]:
                raise TimeoutError([e.get("method") for e in self.events[-5:]])
            part = os.read(self.child.stdout.fileno(), 65536)
            if not part:
                raise RuntimeError("fixture host exited")
            frames = (self.buffer + part).split(b"\n")
            self.buffer = frames.pop()
            self.events.extend(json.loads(frame) for frame in frames)

    def call(self, method, /, **params):
        self.seq += 1
        req = {"jsonrpc": "2.0", "id": self.seq, "method": method, "params": params}
        self.child.stdin.write(json.dumps(req).encode() + b"\n")
        self.child.stdin.flush()
        reply = self.take(lambda e: e.get("id") == self.seq and "method" not in e)
        if "error" in reply:
            raise RuntimeError(method, reply["error"])
        return reply["result"]

    def children(self):
        # Snapshot only. The elapsed interval cannot prove absence of short-lived children.
        processes = Path(f"/proc/{self.child.pid}/task")
        result = set()
        for path in processes.glob("*/children"):
            try:
                result.update(path.read_text().split())
            except FileNotFoundError:
                continue
        return result

    def turn(self, name):
        thread = self.call("thread/start")["thread"]["id"]
        self.call("turn/start", threadId=thread, clientMessageId=name, input=[{"type": "text", "text": name}])
        event = self.take(lambda e: e.get("method") in ("approval/request", "turn/completed"))
        if event["method"] == "approval/request":
            self.approvals += 1
            checked = event["params"]
            action = checked["action"]
            assert checked["threadId"] == thread and name == "fixture-read"
            assert action == {"type": "tool", "name": "read",
                              "input": {"file_path": "sample.txt", "format": "raw"}}, action
            response = {"decision": "accept", **{k: checked[k] for k in ("approvalId", "threadId", "turnId")}}
            self.child.stdin.write(json.dumps({"jsonrpc": "2.0", "id": event["id"], "result": response}).encode()+b"\n")
            self.child.stdin.flush()
            event = self.take(lambda e: e.get("method") == "turn/completed")
        return thread, event["params"]["turn"]["status"]


@contextmanager
def host(binary, root, workspace):
    profile = root / "profile"
    env = {"PATH": "/usr/bin:/bin", "HOME": str(root), "TMPDIR": str(root),
           "KCODER_CONFIG_DIR": str(profile), "XDG_CONFIG_HOME": str(root),
           "XDG_DATA_HOME": str(root), "XDG_CACHE_HOME": str(root), "NO_PROXY": "127.0.0.1,localhost"}
    args = [binary, "--settings-file", profile / "settings.json", "--cwd", workspace, "app-server", "--training-mode"]
    child = subprocess.Popen(args, env=env, cwd=workspace, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, close_fds=True)
    try:
        client = Client(child)
        caps = client.call("initialize", protocolVersion="2026-07-27", clientInfo={"name": "baseline", "version": "1"},
                           capabilities={"experimental": {"continuousWorkReadV1": True, "teamWorkReadV1": True,
                                          "teamWorkReviewV1": True, "teamWorkRunV1": True}})["capabilities"]
        assert not caps.get("experimental", {}).get("teamWorkRunV1")
        yield client
    finally:
        child.stdin.close()
        try:
            code = child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
            raise
        finally:
            child.stdout.close()
        if code:
            raise RuntimeError("unclean fixture shutdown", code)


def run(binary, server, case, delay):
    with tempfile.TemporaryDirectory(prefix="kcoder-team-") as directory:
        root = Path(directory)
        profile, left, right = (root / name for name in ("profile", "left", "right"))
        for path in (profile, left, right):
            path.mkdir(mode=0o700)
        model = {"api_format": "openai_chat_completions", "authentication": {"mode": "none"},
                 "endpoint": f"http://127.0.0.1:{server.server_port}/v1", "default_model": "fixture",
                 "no_proxy": True, "discover_models": False, "context_window_tokens": 128000,
                 "max_output_tokens": 1024, "output_headroom_tokens": 1024,
                 "capabilities": {"text": True, "tools": True, "reasoning": False}}
        settings = {"active_provider": "offline", "providers": {"offline": model}, "max_retries": 0,
                    "session_memory": {"enabled": False}, "history_enabled": True, "credential_store": "file"}
        (profile / "settings.json").write_text(json.dumps(settings))
        (left / "sample.txt").write_text("evidence-from-owned-workspace", encoding="utf-8")
        server.calls = []
        server.reads = 0
        deliveries = {}
        server.delay = delay / 1000
        begin = time.monotonic()
        key = {"blocked": "fixture-fail", "single": "fixture-read"}.get(case, "fixture-main")
        def deliver(receipt):
            # This is the harness consumer, not a remote delivery claim.
            if receipt and receipt["status"] == "completed":
                marker = (receipt["threadId"], receipt["turnId"], receipt["attemptId"])
                deliveries.setdefault(marker, "draft")
        with host(binary, root, left) as c:
            baseline = c.children()
            assert c.call("work/list")["items"] == []
            new_children = len(c.children() - baseline) if sys.platform == "linux" else None
            assert not new_children
            assert not (profile / "continuous-work.v1").exists()
            assert not server.calls
            thread, outcome = c.turn(key)
            approvals = c.approvals
            assert outcome == ("failed" if case == "blocked" else "completed"), (case, outcome, len(server.calls))
            before = c.call("turn/receipt/read", threadId=thread, clientMessageId=key)["receipt"]
            deliver(before)
            if case == "restart":
                assert before and before["status"] == "completed"
        if case == "serial":
            with host(binary, root, right) as c:
                branch, state = c.turn("fixture-branch")
                assert state == "completed"
                approvals += c.approvals
                deliver(c.call("turn/receipt/read", threadId=branch, clientMessageId="fixture-branch")["receipt"])
        elif case == "restart":
            with host(binary, root, left) as c:
                c.call("thread/resume", threadId=thread)
                after = c.call("turn/receipt/read", threadId=thread, clientMessageId=key)["receipt"]
                assert after == before
                deliver(after)
        assert approvals == int(case == "single")
        assert len(deliveries) == {"serial": 2, "blocked": 0}.get(case, 1)
        assert server.reads == int(case == "single"), (case, server.reads, len(server.calls))
        assert len(server.calls) == (2 if case in ("serial", "single") else 1), (case, len(server.calls))
        return {"case": case, "newChildrenAfterRead": new_children, "delayMs": delay, "modelCalls": len(server.calls),
                "elapsedMs": round(1000*(time.monotonic()-begin)), "firstTurn": outcome,
                "approvedFixtureReads": approvals, "reads": server.reads, "drafts": len(deliveries), "restartChecked": case == "restart"}


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run without -O to retain the acceptance assertions")
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        try:
            for kind in ("single", "serial", "blocked", "restart"):
                for delay in (0, 25, 100):
                    print(json.dumps(run(args.binary.resolve(strict=True), server, kind, delay)), flush=True)
        finally:
            server.shutdown()
            worker.join()
