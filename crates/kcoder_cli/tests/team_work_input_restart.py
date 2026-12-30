"""Offline T01 acceptance. Run with python3 -I -B and an explicit local kcoder binary.

Default cases close the stdio connection at each cut. With --crash a killed
dispatch has no surviving witness and must be reconciled without another send.
On Linux add --crash --cut first-delta --lease-check held (or replaced) to
check that missing ownership evidence leaves the original dispatch untouched.
Use --lease-check transient to release a busy lease during that same restart.
"""
import argparse
from contextlib import ExitStack, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import tempfile
import threading
import time

Client = runpy.run_path(str(Path(__file__).with_name("team_work_baseline.py")))["Client"]
FIRST, SECOND = "owned-queue-first", "owned-queue-second"
CUTS = ("persisted", "taken", "first-delta")


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        server = self.server
        last = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["messages"][-1]
        # Earlier inputs stay in the transcript. Only the current message is a new delivery.
        text = str(last["content"])
        matches = [s for s in (FIRST, SECOND, "owned-initial") if s in text]
        key = "goal-result" if last["role"] == "tool" else "unexpected"
        if last["role"] == "user" and len(matches) == 1 and text.count(matches[0]) == 1:
            key = matches[0]
        server.calls.append(key)
        delta = {"role": "assistant", "content": "fixture-" + key}
        reason = "stop"
        if key == "owned-initial":
            call = {"name": "create_goal", "arguments": json.dumps({"objective": "Verify local queue delivery"})}
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "owned-goal", "type": "function",
                                                         "function": call}]}
            reason = "tool_calls"
        if key == FIRST:
            server.busy.set()
            if not server.release_first.wait(20):
                self.send_error(408)
                return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def send(chunk, end=None):
            packet = {"choices": [{"index": 0, "delta": chunk, "finish_reason": end}]}
            self.wfile.write(f"data: {json.dumps(packet)}\n\n".encode())
            self.wfile.flush()
        try:
            send(delta)
            if key == SECOND and not server.release_second.wait(20):
                return
            send({}, reason)
            self.wfile.write(b"data: [DONE]\n\n")
        except (ConnectionResetError, BrokenPipeError):
            pass  # An intentional cut can close this exact connection mid-response.


@contextmanager
def server_fixture(cut):
    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        server.daemon_threads = False
        server.calls = []
        server.busy, server.release_first, server.release_second = [threading.Event() for _ in range(3)]
        if cut != "first-delta":
            server.release_second.set()
        worker = threading.Thread(target=server.serve_forever, args=(0.05,))
        worker.start()
        try:
            yield server
        finally:
            server.release_first.set()
            server.release_second.set()
            server.shutdown()
            worker.join()


@contextmanager
def host(binary, root):
    profile = root / "profile"
    env = {"HOME": str(root / "home"), "TMPDIR": str(root / "tmp"), "PATH": "/usr/bin:/bin",
           "KCODER_TEAM_PILOT": "1", "KCODER_TEAM_PILOT_PARENT": str(os.getpid()), "KCODER_CONFIG_DIR": str(profile), "NO_PROXY": "localhost,127.0.0.1"}
    workspace = root / "workspace"
    args = [binary, "--settings-file", profile / "settings.json", "--cwd", workspace, "app-server", "--training-mode"]
    with subprocess.Popen(args, env=env, cwd=workspace, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        try:
            client = Client(proc)
            caps = {"continuousWorkReadV1": True, "continuousWorkTextQueueV1": True, "continuousWorkLifecycleV1": True}
            init = client.call("initialize", protocolVersion="2026-07-27", clientInfo={"name": "restart", "version": "1"},
                               capabilities={"experimental": caps})
            assert all(init["capabilities"]["experimental"].get(key) for key in caps)
            yield client
        finally:
            if proc.poll() is None:
                proc.stdin.close()
                try:
                    assert proc.wait(timeout=15) == 0
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                    raise


def disconnect(client, crash):
    if crash:
        client.child.kill()
    else:
        client.child.stdin.close()
    result = client.child.wait(timeout=15)
    assert result == (-signal.SIGKILL if crash else 0), result
    return result


def configure(root, port):
    for name in ("profile", "home", "tmp", "workspace"):
        (root / name).mkdir(mode=0o700)
    model = {"api_format": "openai_chat_completions", "endpoint": f"http://127.0.0.1:{port}/v1",
             "authentication": {"mode": "none"}, "default_model": "fixture", "discover_models": False,
             "context_window_tokens": 128000, "max_output_tokens": 4096, "output_headroom_tokens": 8192, "no_proxy": True}
    settings = {"active_provider": "fixture", "providers": {"fixture": model}, "history_enabled": True,
                "credential_store": "file", "session_memory": {"enabled": False}, "permission_mode": "bypass",
                "goal_max_auto_continuations": 0, "continuous_work": {"dispatch_enabled": False}, "max_retries": 0}
    (root / "profile/settings.json").write_text(json.dumps(settings))
    (root / "profile/trusted-folders.json").write_text(json.dumps({"trusted": [str(root / "workspace")], "never": []}))


def wait_for(read, matches, timeout=10):
    deadline = time.monotonic() + timeout
    while True:
        value = read()
        if matches(value):
            return value
        if time.monotonic() >= deadline:
            raise AssertionError(("no progress before deadline", value))
        time.sleep(0.05)


@contextmanager
def obstruct_recovery(root, mode):
    """Only alter the disposable fixture's lock, never its history or receipts."""
    import fcntl
    lock, = (root / "profile").glob(".work-text-*.lock")
    assert lock.is_file() and not lock.is_symlink() and lock.stat().st_nlink == 1
    with lock.open("r+b") as stream:
        if mode == "held":
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        else:
            assert mode == "replaced"
            original = root / "original-lock"
            lock.rename(original)
            lock.touch(mode=0o600, exist_ok=False)
            replacement = lock.stat()
            assert not os.path.samestat(replacement, original.stat())
            try:
                yield
            finally:
                assert os.path.samestat(replacement, lock.lstat())
                original.replace(lock)


def idle_accepted_then_busy_queued_survives_restart(binary, root, server, cut, crash, lease_check=None):
    configure(root, server.server_port)
    method = "work/input/submit"
    messages = []

    def revision(client):
        return client.call("work/read", workId=ref["workId"])["work"]["revision"]

    def control(client, action):
        result = client.call("work/control", **ref, target={"kind": "work"}, action=action, requestId=action,
                             expectedRevision=revision(client))
        assert result["state"] == "settled", result

    def submit(client, text):
        n = len(messages) + 1
        args = dict(**ref, requestId=f"request-{n}", inputId=f"input-{n}", text=text, expectedRevision=revision(client))
        messages.append(args)
        seen = client.call(method, **args)["receipt"]
        assert (seen["sequence"], seen["state"]) == (n + 1, "queued"), seen

    def receipts(client):
        rows = []
        for i, args in enumerate(messages):
            seen = client.call("work/input/read", **ref, inputId=args["inputId"])["receipt"]
            assert all(seen[key] == args[key] for key in ("workId", "threadId", "requestId", "inputId"))
            assert seen["sequence"] == i + 2 and seen["requirementsRevision"] == i + 2
            if seen["state"] == "applied":
                assert seen.get("appliedTurnId"), seen
            else:
                assert not seen.get("appliedTurnId"), seen
            rows.append(seen)
        return rows

    def states(client):
        return [item["state"] for item in receipts(client)]

    def check_queue(client, expected):
        work = client.call("work/read", workId=ref["workId"])["work"]
        assert work["threadId"] == thread and work["workId"] == ref["workId"]
        assert work["requirementsRevision"] == len(messages) + 1
        assert work["unconsumedInputs"] == len(expected)
        assert work["pendingInputs"] == [
            {"inputId": row["inputId"], "sequence": row["sequence"], "state": row["state"]} for row in expected
        ]

    def take_start(client):
        event = client.take(lambda e: e.get("method") == "turn/started"
                            and e["params"]["turn"].get("internal")
                            and e["params"]["turn"]["threadId"] == thread)
        identifier = event["params"]["turn"]["id"]
        assert identifier.startswith("work-input-")
        return identifier

    def second(client):
        assert server.busy.wait(10), server.calls
        first_turn = take_start(client)
        assert states(client) == ["dispatched"]
        submit(client, SECOND)
        assert states(client) == ["dispatched", "queued"]
        check_queue(client, receipts(client))
        server.release_first.set()
        return first_turn

    with host(binary, root) as client:
        thread = client.call("thread/start")["thread"]["id"]
        turn = client.call("turn/start", threadId=thread, clientMessageId="start",
                           input=[{"type": "text", "text": "owned-initial"}])["turn"]
        done = client.take(lambda e: e.get("method") == "turn/completed" and e["params"]["turn"]["id"] == turn["id"])
        assert done["params"]["turn"]["status"] == "completed"
        original = wait_for(lambda: client.call("work/list")["items"], lambda items: len(items) == 1)[0]
        assert original["threadId"] == thread and server.calls == ["owned-initial", "goal-result"]
        ref = {"threadId": thread, "workId": original["workId"]}
        if cut == "persisted":
            # Hold an idle Work paused until the restarted process confirms
            # the original receipt. No automatic continuation can race this cut.
            control(client, "pause")
        submit(client, FIRST)
        if cut == "persisted":
            assert states(client) == ["queued"]
            check_queue(client, receipts(client))
        else:
            first_turn = second(client)
            # The internal turn starts after take_next_queued_input. Do not issue a
            # history read or an extra RPC between the start frame and disconnect.
            second_turn = take_start(client)
            assert second_turn != first_turn
            if cut == "first-delta":
                client.take(lambda e: e.get("method") == "item/delta" and e["params"]["turnId"] == second_turn
                            and "fixture-" + SECOND in str(e["params"]))
                assert states(client) == ["applied", "dispatched"]
        before = server.calls[2:]
        try:
            exit_code = disconnect(client, crash)
        finally:
            server.release_second.set()

    # The start event and a request already on its way to the loopback socket
    # can race SIGKILL. Neither outcome authorizes the next host to resend it.
    at_exit = server.calls[2:]
    orphaned = crash and cut != "persisted"
    if crash and cut == "taken":
        assert before in ([FIRST], [FIRST, SECOND]), before
        assert at_exit in ([FIRST], [FIRST, SECOND]), at_exit
    else:
        assert before == {"persisted": [], "taken": [FIRST], "first-delta": [FIRST, SECOND]}[cut], before
    if lease_check in ("held", "replaced"):
        assert crash and cut == "first-delta"
        with obstruct_recovery(root, lease_check), host(binary, root) as observer:
            initial = revision(observer)
            observer.call("thread/resume", threadId=thread)
            # Replay of the original identity also wakes the scheduler. It may
            # neither displace the owner nor create another input.
            replay = observer.call(method, **messages[1])["receipt"]
            assert replay["state"] == "dispatched"
            for _ in range(15):
                assert states(observer) == ["applied", "dispatched"]
            assert revision(observer) == initial
        assert server.calls[2:] == at_exit
        print(json.dumps({"lease": lease_check, "observations": 15, "revisionUnchanged": True,
                          "additionalRequests": 0}), flush=True)
    with ExitStack() as resources:
        transient = lease_check == "transient"
        if transient:
            assert crash and cut == "first-delta"
            lease = resources.enter_context(ExitStack())
            lease.enter_context(obstruct_recovery(root, "held"))
        restored = resources.enter_context(host(binary, root))
        restored.call("thread/resume", threadId=thread)
        loaded = states(restored)
        if transient:
            # The first idle probe should observe the competing owner. Keep
            # this resident alive and use only read RPCs after thread/resume.
            started = time.monotonic()
            initial = revision(restored)
            assert loaded == ["applied", "dispatched"]
            while time.monotonic() - started < 0.5:
                assert states(restored) == loaded
                time.sleep(0.025)
            assert states(restored) == loaded and revision(restored) == initial
            assert server.calls[2:] == at_exit
            lease.close()
            released = time.monotonic()
            print(json.dumps({"lease": "transient", "heldMs": round(1000 * (released - started)),
                              "stateBeforeRelease": loaded, "additionalRequests": 0}), flush=True)
        if cut == "persisted":
            assert loaded == ["queued"], loaded
            control(restored, "resume")
            first_turn = second(restored)
        print(json.dumps({"cut": cut, "exit": exit_code, "before": before, "atExit": at_exit,
                          "restored": loaded}), flush=True)
        expected = ["applied", "needs_reconciliation" if orphaned else "applied"]
        settled = wait_for(lambda: states(restored), lambda result: result == expected)
        if transient:
            assert restored.child.poll() is None and server.calls[2:] == at_exit
            print(json.dumps({"sameHost": True, "afterReleaseMs": round(1000 * (time.monotonic() - released)),
                              "settled": settled, "additionalRequests": 0}), flush=True)
        observed = receipts(restored)
        assert observed[0]["appliedTurnId"] == first_turn
        assert observed[1].get("appliedTurnId") != first_turn
        if cut == "first-delta" and not crash:
            assert observed[1]["appliedTurnId"] == second_turn
        if not transient:
            for args, original_receipt in zip(messages, observed):
                replay = restored.call(method, **args)["receipt"]
                assert all(replay[k] == original_receipt[k] for k in
                           ("inputId", "requestId", "threadId", "workId", "sequence", "requirementsRevision", "state"))
        assert receipts(restored) == observed
        check_queue(restored, observed[1:] if orphaned else [])
    # A second activation must preserve the original attempt references and
    # the barrier on an unconfirmed receipt. It must not create a fresh retry.
    with host(binary, root) as reopened:
        reopened.call("thread/resume", threadId=thread)
        assert receipts(reopened) == observed
        check_queue(reopened, observed[1:] if orphaned else [])
    expected_calls = at_exit if orphaned else [FIRST, SECOND]
    assert server.calls == ["owned-initial", "goal-result", *expected_calls], server.calls
    print(json.dumps({"cut": cut, "settled": settled, "providerInputs": server.calls[2:],
                      "unconsumed": int(orphaned), "confirmedReopens": 2}), flush=True)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run without -O to retain checks")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--cut", choices=CUTS)
    parser.add_argument("--crash", action="store_true", help="kill the owned app-server instead of closing stdin")
    parser.add_argument("--lease-check", choices=["held", "replaced", "transient"])
    args = parser.parse_args()
    if args.lease_check and not (args.crash and args.cut == "first-delta"):
        parser.error("--lease-check requires --crash --cut first-delta")
    for case in ([args.cut] if args.cut else CUTS):
        with tempfile.TemporaryDirectory(prefix="owned-queue-") as directory, server_fixture(case) as provider:
            idle_accepted_then_busy_queued_survives_restart(args.binary.resolve(strict=True), Path(directory), provider,
                                                           case, args.crash, args.lease_check)
