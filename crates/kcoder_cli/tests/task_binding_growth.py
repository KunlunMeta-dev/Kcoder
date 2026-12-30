"""Exercise ordinary turn/start with task permissions in an isolated real Studio host.

Pass an optional legacy CLI to reproduce both old limits before upgrading
without deleting original records. Only the local loopback model is used.
"""
import argparse
import json
from pathlib import Path
import runpy
import time

workspace = runpy.run_path(str(Path(__file__).with_name("team_workspace_studio.py")))
host = workspace["studio"]["host"]


def send(client, thread, number):
    request = dict(threadId=thread, clientMessageId=f"growth-{number}")
    client.call("turn/start", **request, input=[dict(type="text", text=f"fixture-manual-followup {number}")])
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        receipt = client.call("turn/receipt/read", **request)["receipt"]
        if receipt and receipt["status"] != "running":
            return receipt
        time.sleep(0.025)
    raise TimeoutError(f"turn {number} did not finish")


def verify_index(base, expected):
    index, = (base / "profile").rglob("task-sources-index.json")
    root = json.loads(index.read_bytes())
    if expected <= 512:
        assert len(root) == expected
    else:
        assert root["version"] == 2
        assert sum(link["count"] for link in root["children"].values()) == expected
    assert len(list(index.parent.glob("source-binding-*.json"))) == expected


def run(binary, baseline, count):
    with workspace["fixture"]("M") as (base, provider):
        thread, first = None, None
        original = {}
        failures = {257: "RUNTIME", 513: "BINDING"} if baseline else {}
        # The legacy process records the 257th birth but fails before the
        # model request. Restart it to exercise the independent disk limit.
        phases = [(baseline, 1, 257), (baseline, 258, 513)] if baseline else []
        phases.extend([(binary, 514 if baseline else 1, count), (binary, count + 1, count + 1)])
        started = time.monotonic()
        for program, low, high in phases:
            with host(program, base, scope=True, receipts=True, watchdog_seconds=900) as client:
                if thread is None:
                    thread = client.call("thread/start", cwd=str(base / "workspace"))["thread"]["id"]
                else:
                    client.call("thread/resume", threadId=thread)
                    assert first == client.call("turn/receipt/read", threadId=thread, clientMessageId="growth-1")["receipt"]
                for i in range(low, high + 1):
                    receipt = send(client, thread, i)
                    if i == 1:
                        first = receipt
                    if i in failures:
                        code = f"TASK_CAPABILITY_SCOPE_INITIAL_BINDING_UNAVAILABLE:TASK_CAPABILITY_SCOPE_{failures[i]}_CAPACITY"
                        assert receipt["status"] == "failed"
                        assert any(code.encode() in path.read_bytes() for path in base.rglob("*.attempt.json"))
                        print(code, flush=True)
                    else:
                        assert receipt["status"] == "completed", (i, receipt["status"])
                    if i in (1, 256, 257, 512, 513, 514, high) or i % 100 == 0:
                        assert len(provider.calls) == i - sum(n <= i for n in failures)
                        verify_index(base, i - int(bool(baseline) and i >= 513))
                        print(json.dumps(dict(turn=i, requests=len(provider.calls), status=receipt["status"],
                                              elapsed=round(time.monotonic() - started, 2))), flush=True)
                    if i == 1:
                        original = {p.name: p.read_bytes() for p in (base / "profile").rglob("source-binding-*.json")}
        assert len(original) == 1
        for name, data in original.items():
            assert next((base / "profile").rglob(name)).read_bytes() == data
        print("PASS original receipt and binding unchanged, no replay", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--turns", type=int, default=520)
    args = parser.parse_args()
    if not __debug__ or not 514 <= args.turns <= 2000:
        parser.error("enable assertions and choose between 514 and 2000 fixture turns")
    run(args.binary.resolve(strict=True), args.baseline.resolve(strict=True) if args.baseline else None, args.turns)
