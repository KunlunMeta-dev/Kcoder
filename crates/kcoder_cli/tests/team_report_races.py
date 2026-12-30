"""Offline mixed report completion, stream loss and stop races.

python3 -I -B crates/kcoder_cli/tests/team_report_races.py target/debug/kcoder --stress-seeds 100

Each seed owns an isolated Studio host, profile, workspace and loopback server.
JSON lines include every run and the observed stop acknowledgement distribution.
"""

import argparse
import json
import math
import random
import runpy
import subprocess
import tempfile
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

studio = runpy.run_path(str(Path(__file__).with_name("team_work_studio.py")))
configure, wait_for = (studio["helpers"][key] for key in ("configure", "wait_for"))
role_content = studio["role"]["role_content"]
DEPENDENCIES = {"A": [], "B": [], "C": ["B"], "D": ["A", "B"]}


class RacingProvider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        s = self.server
        task = role_content(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        key = task["node"]
        with s.lock:
            s.requests.append((key, task["priorReports"]))
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            fragment = {"choices": [{"index": 0, "delta": {"content": "text-" + key}, "finish_reason": None}]}
            self.wfile.write(f"data: {json.dumps(fragment)}\n\n".encode())
            self.wfile.flush()
            if key in s.entered:
                s.entered[key].set()
                if not s.release.wait(timeout=20):
                    return
                time.sleep(max(0, s.epoch + s.delays[key] / 1000 - time.monotonic()))
                if key == "A":
                    # The tool-free upstream stopped writing without a terminal event.
                    self.close_connection = True
                    return
            end = {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
            self.wfile.write(f"data: {json.dumps(end)}\n\ndata: [DONE]\n\n".encode())
        except (ConnectionResetError, BrokenPipeError):
            # A stopped member can close its own upstream connection.
            pass


def timings(seed):
    rng = random.Random(seed)
    # Rotate which event is favored, then independently jitter each release.
    # Real lock acquisition and network order are observed, not inferred here.
    offsets = [
        {"A": 60, "B": 100, "stop": 0},
        {"A": 110, "B": 0, "stop": 75},
        {"A": 0, "B": 80, "stop": 50},
        {"A": 0, "B": 0, "stop": 0},
    ][seed % 4]
    return {k: v + rng.randrange(30) for k, v in offsets.items()}


def stop(client, graph, initial):
    root = {k: graph[k] for k in ("threadId", "workId")}
    began = time.monotonic()
    observed = initial
    for conflicts in range(8):
        request = dict(**graph, requestId="stop", graphRevision=observed["graphRevision"], action="stop")
        try:
            operation = client.call("team/control", **request)["operation"]
        except RuntimeError as exc:
            assert exc.args[1] == {"code": -32602, "message": "stale_revision"}, exc
            # A stale revision does not imply the preceding operation was lost.
            prior = client.call("team/operation/read", **root, method="team/control", requestId="stop")
            assert prior["operation"] is None
            current = client.call("team/read", **graph)["graph"]
            assert current["graphRevision"] > observed["graphRevision"]
            observed = current
            continue
        ack = round((time.monotonic() - began) * 1000, 2)
        assert operation["state"] == "accepted"
        assert client.call("team/control", **request)["operation"] == operation
        return observed, conflicts, ack
    raise AssertionError("stop did not settle within the bounded revision conflicts")


def run_one(binary, seed):
    with (
        tempfile.TemporaryDirectory(prefix="kcproj-race-") as folder,
        ThreadingHTTPServer(("127.0.0.1", 0), RacingProvider) as s,
    ):
        s.daemon_threads = False
        s.entered = {key: threading.Event() for key in ("A", "B")}
        s.lock, s.requests, s.release = threading.Lock(), [], threading.Event()
        s.delays = timings(seed)
        base = Path(folder).resolve()
        configure(base, s.server_port)
        worker = threading.Thread(target=s.serve_forever, args=(0.025,))
        worker.start()
        try:
            with studio["host"](binary, base, evidence=True, recovery=True) as client:
                graph = studio["start_reports"](client, f"race-{seed}", DEPENDENCIES, recover=True)
                try:
                    for event in s.entered.values():
                        assert event.wait(timeout=15), "expected concurrent A and B"
                    initial = client.call("team/read", **graph)["graph"]
                    assert len(initial["attempts"]) == 2
                    s.epoch = time.monotonic()
                    s.release.set()
                    time.sleep(s.delays["stop"] / 1000)
                    accepted, conflicts, ack = stop(client, graph, initial)
                finally:
                    s.release.set()
                final = wait_for(
                    lambda: client.call("team/read", **graph)["graph"],
                    lambda g: (
                        g.get("stopRequested")
                        and all(a["state"] not in ("reserved", "starting", "running") for a in g["attempts"])
                    ),
                    timeout=15,
                )
                assert final["state"] == "needs_reconciliation"
                attempts = {a["nodeId"]: a for a in final["attempts"]}
                assert attempts["A"]["state"] == "uncertain"
                assert attempts["A"]["uncertainty"] == "stream_interrupted"
                assert len(attempts) == len(final["attempts"])
                assert all(a["generation"] == 1 for a in attempts.values())
                assert [a["attemptId"] for a in accepted["attempts"]] == [
                    a["attemptId"] for a in final["attempts"]
                ]
                for a in accepted["attempts"]:
                    if a["state"] == "verified":
                        assert a == attempts[a["nodeId"]]
                # The independently finished B remains observable even when
                # its response settles after the sibling cut or stop.
                assert attempts["B"]["state"] == "verified", attempts["B"]
                assert not final.get("resultId")
        finally:
            s.release.set()
            s.shutdown()
            worker.join()
    keys = [k for k, _ in s.requests]
    assert sorted(keys) in (["A", "B"], ["A", "B", "C"]), keys
    assert all(deps == ([["B", "text-B"]] if k == "C" else []) for k, deps in s.requests)
    return {
        "seed": seed,
        "delaysMs": s.delays,
        "run": graph["graphId"],
        "calls": keys,
        "stopAckMs": ack,
        "staleRevisions": conflicts,
        "attempts": {k: (v["attemptId"], v["state"]) for k, v in attempts.items()},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--stress-seeds", type=int, default=100)
    parser.add_argument("--first-seed", type=int, default=0)
    args = parser.parse_args()
    if not __debug__ or not 1 <= args.stress_seeds <= 1000 or args.first_seed < 0:
        parser.error("enable assertions and select 1 to 1000 non-negative seeds")
    binary = args.binary.resolve(strict=True)

    def sample(seed):
        try:
            return run_one(binary, seed)
        except (
            AssertionError,
            RuntimeError,
            OSError,
            KeyError,
            ValueError,
            subprocess.SubprocessError,
        ) as exc:
            location = traceback.extract_tb(exc.__traceback__)[-1]
            return {
                "seed": seed,
                "delaysMs": timings(seed),
                "failed": type(exc).__name__,
                "source": f"{Path(location.filename).name}:{location.lineno}",
                "detail": str(exc)[:300],
            }

    seeds = range(args.first_seed, args.first_seed + args.stress_seeds)
    rows = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        for result in pool.map(sample, seeds):
            print(json.dumps(result), flush=True)
            rows.append(result)
    samples = sorted(row["stopAckMs"] for row in rows if "stopAckMs" in row)
    counts = {
        "total": len(rows),
        "passed": len(samples),
        "failed": len(rows) - len(samples),
        "cDispatched": sum("C" in r.get("calls", []) for r in rows),
    }
    if samples:
        counts["stopAckMs"] = {
            "p50": samples[math.ceil(len(samples) * 0.5) - 1],
            "p95": samples[math.ceil(len(samples) * 0.95) - 1],
            "worst": samples[-1],
        }
    print(json.dumps(counts), flush=True)
    return int(counts["failed"] > 0)


if __name__ == "__main__":
    raise SystemExit(main())
