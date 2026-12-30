"""Offline acceptance of parallel branches, pause, cold resume and lost launch replies."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import tempfile
import threading


role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))
app_server, binding, configure, wait_for = (
    role[name] for name in ("app_server", "binding", "configure", "wait_for")
)
LEFT, RIGHT, JOIN = "z-urgent", "a-later", "m-normal"


class PairedProvider(role["Provider"]):
    def report_text(self, body):
        task = role["role_content"](body)
        node = task["node"]
        self.server.reports.append(task)
        if node in (LEFT, RIGHT):
            self.server.entered[node].set()
            if not self.server.release.wait(timeout=25):
                raise TimeoutError("both independent reports must be in flight before pause")
        return "report-" + node


def check(binary):
    with tempfile.TemporaryDirectory(prefix="team-reopen-") as directory, ThreadingHTTPServer(
        ("127.0.0.1", 0), PairedProvider
    ) as provider:
        profile = Path(directory)
        configure(profile,provider.server_port)
        provider.requests, provider.reports = [], []
        provider.entered = {node:threading.Event() for node in (LEFT,RIGHT)}
        provider.release = threading.Event()
        thread = threading.Thread(target=provider.serve_forever, args=(0.05,))
        thread.start()
        try:
            with app_server(binary,profile) as client:
                root = binding(client,"root")
                workers = {key:binding(client,key) for key in [LEFT,RIGHT,JOIN]}
                assert len(provider.requests)==8
                nodes = [
                    {"nodeId":key, "workId":row["workId"], "sourceThreadId":row["threadId"],
                     "priority":"high" if key==JOIN else "normal",
                     "dependsOn":[LEFT,RIGHT] if key==JOIN else []}
                    for key,row in workers.items()
                ]
                draft = client.call("team/plan/save",**root,title="Compare two results",
                                    requestId="save",nodes=nodes)["graph"]
                ref = dict(**root,graphId=draft["graphId"])
                params = dict(**ref,graphRevision=draft["graphRevision"],requestId="owned-start")
                # Ignore the start reply. Determine the outcome only from the
                # provider and the original launch receipt before retrying.
                wire = dict(jsonrpc="2.0",id="discarded",method="team/start",params=params)
                client.child.stdin.write(json.dumps(wire).encode()+b"\n")
                client.child.stdin.flush()
                try:
                    for key,event in provider.entered.items():
                        assert event.wait(timeout=10), (key,client.call("team/read",**ref)["graph"]["state"])
                    receipt = client.call("team/operation/read",**root,method="team/start",requestId="owned-start")["operation"]
                    assert receipt["state"]=="accepted" and receipt["graphId"]==draft["graphId"]
                    replay=client.call("team/start",**params)
                    assert replay["operation"]==receipt
                    live=client.call("team/read",**ref)["graph"]
                    assert {row["nodeId"] for row in live["attempts"]}=={LEFT,RIGHT}
                    assert len(provider.requests)==10
                    paused=client.call("team/control",**ref,action="pause",requestId="pause",
                                       graphRevision=live["graphRevision"])["graph"]
                    assert paused["state"]=="paused"
                finally:
                    provider.release.set()
                paused = wait_for(lambda:client.call("team/read",**ref)["graph"],
                    lambda g:len(g["attempts"])==2 and all(a["state"]=="verified" for a in g["attempts"]))
                assert paused["state"]=="paused" and len(provider.requests)==10
                assert all(not task["priorReports"] for task in provider.reports)
            settings = profile / "profile/settings.json"
            original = settings.read_bytes()
            moved = json.loads(original)
            moved["providers"]["fixture"]["endpoint"] += "/moved"
            settings.write_text(json.dumps(moved))
            try:
                with app_server(binary, profile) as other:
                    for work in [root, *workers.values()]:
                        other.call("thread/resume", threadId=work["threadId"])
                    assert other.call("team/start", **params)["operation"] == receipt
                    try:
                        other.call("team/control", **ref, action="resume", requestId="changed-endpoint",
                                   graphRevision=paused["graphRevision"])
                    except RuntimeError as error:
                        assert error.args[1] == {"code": -32602, "message": "team_executor_changed"}, error
                    else:
                        raise AssertionError("A changed endpoint must not receive the previous reports")
                    assert other.call("team/read", **ref)["graph"] == paused
                    assert other.call("team/operation/read", **root, method="team/control",
                                      requestId="changed-endpoint") == {"operation": None}
                    assert len(provider.requests) == 10
            finally:
                settings.write_bytes(original)
            with app_server(binary,profile) as restored:
                for work in [root,*workers.values()]:
                    restored.call("thread/resume",threadId=work["threadId"])
                assert restored.call("team/read",**ref)["graph"]==paused
                assert restored.call("team/start",**params)["operation"]==receipt
                assert len(provider.requests)==10
                restored.call("team/control",**ref,action="resume",requestId="resume",
                              graphRevision=paused["graphRevision"])
                complete = wait_for(lambda:restored.call("team/read",**ref)["graph"],
                                    lambda g:g["state"]!="running")
                assert complete["state"]=="waiting_review",complete["state"]
                assert len(complete["attempts"])==3
                assert provider.reports[-1]["node"]==JOIN
                assert provider.reports[-1]["priorReports"]==[[k,"report-"+k] for k in (LEFT,RIGHT)]
                assert len(provider.requests)==11
                # A late command using the old revision cannot stop this owner.
                try:
                    restored.call("team/control",**ref,action="stop",requestId="late-stop",
                                  graphRevision=paused["graphRevision"])
                except RuntimeError as error:
                    assert error.args[1]["code"]==-32602
                else:
                    raise AssertionError("old control affected resumed project")
                evidence=restored.call("team/result/read",**ref)
                assert evidence["graph"]==complete and len(evidence["outputs"])==3
                accepted=restored.call("team/review/record",**ref,action="approve",requestId="review",
                                       graphRevision=complete["graphRevision"],resultId=complete["resultId"])
                assert accepted["graph"]["state"]=="completed"
            with app_server(binary,profile) as reader:
                reader.call("thread/resume",threadId=root["threadId"])
                assert reader.call("team/read",**ref)["graph"]==accepted["graph"]
                assert reader.call("team/attempts",**ref)["graph"]["attempts"]==complete["attempts"]
                assert reader.call("team/operation/read",**root,method="team/start",requestId="owned-start")["operation"]==receipt
                assert len(provider.requests)==11
                print(json.dumps({"parallel":2,"pausedCalls":2,"reports":3,"upstreamProofs":2,
                                  "reopens":3,"changedEndpoint":"rejected","staleStop":"rejected","launchesPerNode":1,"state":"completed"}))
        finally:
            provider.release.set()
            provider.shutdown()
            thread.join()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary",type=Path)
    check(parser.parse_args().binary.resolve(strict=True))
