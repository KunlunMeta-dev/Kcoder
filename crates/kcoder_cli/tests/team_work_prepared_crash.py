"""New, empty conversation with a real request in flight during host loss."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import tempfile
import threading


role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))
app_server, wait_for = role["app_server"], role["wait_for"]
NEW_WORK = "isolated-prepared-work"


class BlockingReport(role["Provider"]):
    def report_text(self, body):
        task = role["role_content"](body)
        assert task["node"] == "fresh" and task["priorReports"] == []
        self.server.entered.set()
        assert self.server.release.wait(timeout=25)
        return "Not an acknowledgement"

    def do_POST(self):
        try:
            super().do_POST()
        except (BrokenPipeError, ConnectionResetError):
            if not self.server.entered.is_set():
                raise


def check(binary):
    with tempfile.TemporaryDirectory(prefix="team-first-request-") as directory, ThreadingHTTPServer(
        ("127.0.0.1", 0), BlockingReport
    ) as provider:
        base = Path(directory)
        role["configure"](base, provider.server_port)
        provider.requests, provider.entered, provider.release = [], threading.Event(), threading.Event()
        thread = threading.Thread(target=provider.serve_forever, args=(0.05,))
        thread.start()
        try:
            with app_server(binary, base, prepare=True, evidence=True, crash=True) as client:
                root = role["binding"](client, "root")
                fresh = client.call("thread/start")["thread"]["id"]
                node = dict(nodeId="fresh", workId=NEW_WORK, sourceThreadId=fresh, scopeRef="prepare",
                            dependsOn=[], title="Summarize the accepted evidence")
                assert client.call("team/plan/validate", **root, nodes=[node])["valid"]
                draft = client.call("team/plan/save", **root, nodes=[node], title="New task",
                                    requestId="draft")["graph"]
                graph = dict(**root, graphId=draft["graphId"])
                assert draft["attempts"] == [] and len(provider.requests) == 2
                assert not any(w["workId"] == NEW_WORK for w in client.call("work/list")["items"])
                params = dict(**graph, graphRevision=draft["graphRevision"], requestId="launch")
                first = client.call("team/start", **params)["operation"]
                assert provider.entered.wait(15)
                running = client.call("team/read", **graph)["graph"]
                assert len(running["attempts"]) == 1 and running["attempts"][0]["state"] == "running"
                work = client.call("work/read", workId=NEW_WORK)["work"]
                assert work["threadId"] == fresh and work["unconsumedInputs"] == 1
                assert len(provider.requests) == 3
                client.child.kill()
                assert client.child.wait(timeout=10) == -9
                provider.release.set()

            for reopen in range(2):
                with app_server(binary, base, prepare=True, evidence=True) as reader:
                    reader.call("thread/resume", threadId=root["threadId"])
                    restored = wait_for(lambda: reader.call("team/read", **graph)["graph"],
                                        lambda g: g["state"] == "needs_reconciliation", 15)
                    assert len(restored["attempts"]) == 1 and not restored.get("resultId")
                    attempt = restored["attempts"][0]
                    assert attempt == dict(running["attempts"][0], state="uncertain", uncertainty="host_interrupted")
                    assert reader.call("team/operation/read", **root, method="team/start",
                                       requestId="launch")["operation"] == first
                    reread = reader.call("work/read", workId=NEW_WORK)["work"]
                    assert reread["threadId"] == fresh and reread["unconsumedInputs"] == 1
                    assert reread["phase"] != "completed"
                    assert sum(w["workId"] == NEW_WORK for w in reader.call("work/list")["items"]) == 1
                    reader.call("thread/resume", threadId=fresh)
                    assert reader.call("team/start", **params)["operation"] == first
                    try:
                        reader.call("team/retry", **graph, graphRevision=restored["graphRevision"],
                                    nodeId="fresh", attemptId=attempt["attemptId"], requestId="retry")
                    except RuntimeError as error:
                        assert error.args[1]["code"] in (-32602, -32034), error
                    else:
                        raise AssertionError("An uncertain first model request cannot be repeated")
                    assert reader.call("team/read", **graph)["graph"] == restored
                    assert len(provider.requests) == 3
                    print(json.dumps({"reopen": reopen + 1, "admissions": 1, "launches": 1,
                                      "modelCallsBeforeLaunch": 0, "callsAfterRestart": 0,
                                      "status": restored["state"], "unconfirmedInputs": 1, "reason":attempt["uncertainty"]}))
        finally:
            provider.release.set()
            provider.shutdown()
            thread.join()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    check(parser.parse_args().binary.resolve(strict=True))
