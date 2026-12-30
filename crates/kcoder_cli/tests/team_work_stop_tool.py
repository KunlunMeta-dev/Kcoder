"""Offline Linux T02 acceptance. Run with python3 -I -B and an explicit KCoder binary.

A fresh app-server runs two real foreground tools against an isolated loopback
fixture. A persistent Work already exists in each thread before Stop arrives.
Only the fixture's own tools can be released by its marker files.
"""
import argparse
from contextlib import contextmanager, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
import select
import shlex
import sys
import tempfile
import threading

helpers = runpy.run_path(str(Path(__file__).with_name("team_work_input_restart.py")))
configure, host, wait_for = (helpers[name] for name in ("configure", "host", "wait_for"))


def tool_marker(label):
    assert label in ("A", "B")
    # One bounded process per call. The host must interrupt A before it writes
    # the completion marker. B waits for an independently controlled release.
    program = f"""
import os, time
from pathlib import Path
with open('{label}.started', 'a') as stream:
    print(os.getpid(), file=stream)
deadline = time.monotonic() + 45
while not Path('{label}.release').exists():
    if time.monotonic() >= deadline:
        raise SystemExit(2)
    time.sleep(0.02)
Path('{label}.finished').write_text('done')
print('released-{label}')
"""
    return {"command": "/usr/bin/python3 -I -B -c " + shlex.quote(program), "timeout": 50000}


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        last = body["messages"][-1]
        previous = last.get("tool_call_id")
        name = None
        if last["role"] == "user":
            keys = [key for key in ("A", "B") if f"owned-tool-{key}" in str(last["content"])]
            if len(keys) != 1:
                self.send_error(400)
                return
            label = keys[0]
            name, key = "create_goal", "goal-" + label
            args = {"objective": "Observe local process " + label}
        elif previous in ("goal-A", "goal-B"):
            label = previous[-1]
            name, key = "bash", "shell-" + label
            args = tool_marker(label)
        elif previous in ("shell-A", "shell-B"):
            label = previous[-1]
            key = "result-" + label
        else:
            self.send_error(400)
            return
        self.server.calls.append(key)
        if key in self.server.calls[:-1]:
            self.send_error(409)
            return
        if name:
            function = {"name": name, "arguments": json.dumps(args)}
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "type": "function",
                                                          "id": key, "function": function}]}
        else:
            self.server.results[label] = "released-" + label in str(last["content"])
            delta = {"role": "assistant", "content": "Fixture completed " + label}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for part, reason in [(delta, None), ({}, "tool_calls" if name else "stop")]:
            packet = {"choices": [{"index": 0, "delta": part, "finish_reason": reason}]}
            self.wfile.write(f"data: {json.dumps(packet)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


@contextmanager
def provider():
    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        server.calls = []
        server.results = {}
        worker = threading.Thread(target=server.serve_forever, args=(0.05,))
        worker.start()
        try:
            yield server
        finally:
            server.shutdown()
            worker.join()


def start(client, server, label, workspace, resources):
    thread = client.call("thread/start")["thread"]["id"]
    turn = client.call("turn/start", threadId=thread, clientMessageId="owned-" + label,
                       input=[{"type": "text", "text": "owned-tool-" + label}])["turn"]["id"]
    marker = workspace / f"{label}.started"
    try:
        pid = wait_for(lambda: marker.read_text().strip() if marker.exists() else "",
                       lambda item: item.isdigit(), timeout=10)
    except AssertionError:
        raise AssertionError((label, "no live tool", server.calls,
                              [event.get("method") for event in client.events[-8:]])) from None
    handle = os.pidfd_open(int(pid))
    resources.callback(os.close, handle)
    poll = select.poll()
    poll.register(handle, select.POLLIN)
    assert not poll.poll(0)
    assert (Path("/proc") / pid / "cwd").resolve(strict=True) == workspace
    work = wait_for(lambda: next((row for row in client.call("work/list")["items"]
                                 if row["threadId"] == thread), None), bool)
    return thread, turn, work["workId"], poll


def complete(client, thread, turn):
    return client.take(lambda frame: frame.get("method") == "turn/completed"
                       and frame["params"]["threadId"] == thread
                       and frame["params"]["turn"]["id"] == turn)["params"]["turn"]["status"]


def send_duplicate_stop(client, args):
    # Simulate a caller that resends before seeing any reply. The transport
    # uses two RPC IDs, while the durable control request ID stays the same.
    ids = (client.seq + 1, client.seq + 2)
    client.seq = ids[-1]
    batch = "".join(json.dumps(dict(jsonrpc="2.0", id=i, method="work/control", params=args)) + "\n"
                    for i in ids)
    client.child.stdin.write(batch.encode())
    client.child.stdin.flush()
    receipts = []
    for rpc_id in ids:
        reply = client.take(lambda e: e.get("id") == rpc_id and "method" not in e)
        assert "result" in reply, reply
        receipts.append(reply["result"])
    # The host may schedule either transport frame first.
    receipts.sort(key=lambda row: row["state"] != "accepted")
    return receipts


def run(binary):
    with tempfile.TemporaryDirectory(prefix="kcoder-stop-tool-") as temp, provider() as server:
        root = Path(temp)
        workspace = root / "workspace"
        configure(root, server.server_port)
        with host(binary, root) as client, ExitStack() as resources:
            try:
                a, turn_a, work_a, proc_a = start(client, server, "A", workspace, resources)
                b, turn_b, work_b, proc_b = start(client, server, "B", workspace, resources)
                assert a != b and work_a != work_b

                def read(key):
                    return client.call("work/read", workId=key)["work"]

                other = read(work_b)
                args = dict(threadId=a, workId=work_a, expectedRevision=read(work_a)["revision"],
                            requestId="stop-live-tool", action="stop", target={"kind": "work"})
                assert not proc_a.poll(0) and not proc_b.poll(0)
                first, duplicate = send_duplicate_stop(client, args)
                assert first["state"] == "accepted" and first["controlEpoch"] == 1, first
                assert duplicate["state"] in ("accepted", "settling", "settled"), duplicate
                assert duplicate["controlEpoch"] == first["controlEpoch"]
                status_a = complete(client, a, turn_a)
                assert status_a == "interrupted", status_a
                assert proc_a.poll(5000), "original child still alive"
                settled = wait_for(lambda: read(work_a), lambda row: row["phase"] == "stopped")
                replay = client.call("work/control", **args)
                assert replay["state"] == "settled", replay
                for field in ("requestId", "workId", "action", "target"):
                    assert args[field] == first[field] == duplicate[field] == replay[field]
                assert replay["controlEpoch"] == first["controlEpoch"]
                # Resending the original expectedRevision after settlement is a
                # receipt lookup. It must not initiate a second cancellation.
                assert client.call("work/control", **args) == replay
                assert read(work_a)["revision"] == replay["revision"] == settled["revision"]
                assert not proc_b.poll(0), "sibling tool exited before release"
                sibling = read(work_b)
                assert sibling["phase"] == other["phase"] != "stopped"
                assert sibling["revision"] == other["revision"]
                assert not (workspace / "A.finished").exists()
                assert not (workspace / "B.finished").exists()
                (workspace / "B.release").touch()
                status_b = complete(client, b, turn_b)
                assert status_b == "completed", status_b
                assert proc_b.poll(5000)
                assert (workspace / "B.finished").read_text() == "done"
                assert server.results == {"B": True}
                assert server.calls == ["goal-A", "shell-A", "goal-B", "shell-B", "result-B"], server.calls
                assert not any(event.get("method") in ("turn/completed", "approval/request")
                               for event in client.events)
                for label in ("A", "B"):
                    assert len((workspace / f"{label}.started").read_text().splitlines()) == 1
                return dict(turnA=status_a, turnB=status_b, initialStop=first["state"],
                            concurrentStop=duplicate["state"], replayStop=replay["state"],
                            settledReplays=2, epoch=first["controlEpoch"],
                            stableRevision=settled["revision"], siblingAliveAtReplay=True,
                            calls=server.calls, ownedToolProcessesExited=2)
            finally:
                # An assertion failure must not leave either marker waiting for user input.
                for label in ("A", "B"):
                    (workspace / f"{label}.release").touch()


if __name__ == "__main__":
    if not __debug__ or not sys.platform.startswith("linux") or not hasattr(os, "pidfd_open"):
        raise RuntimeError("Requires Linux pidfd and enabled assertions")
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.binary.resolve(strict=True)), sort_keys=True))
