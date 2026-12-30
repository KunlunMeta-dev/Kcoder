"""Prove separate project approval and root completion against a real local host."""
import argparse
import json
from pathlib import Path
import runpy
import tempfile
import threading
from http.server import ThreadingHTTPServer


role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))
app_server, configure, wait_for = (role[key] for key in ("app_server", "configure", "wait_for"))


def check(binary, enabled):
    with tempfile.TemporaryDirectory(prefix="owned-work-acceptance-") as directory, ThreadingHTTPServer(
        ("127.0.0.1", 0), role["Provider"]
    ) as provider:
        profile = Path(directory)
        configure(profile, provider.server_port)
        provider.requests = []
        thread = threading.Thread(target=provider.serve_forever, args=(0.05,))
        thread.start()
        try:
            with app_server(binary, profile, complete=enabled) as client:
                root = role["binding"](client,"root")
                leaf = role["binding"](client,"m-normal")
                node = dict(nodeId="report",workId=leaf["workId"],sourceThreadId=leaf["threadId"],dependsOn=[])
                saved = client.call("team/plan/save", **root, requestId="save", title="Original report", nodes=[node])["graph"]
                graph = {**root, "graphId":saved["graphId"]}
                client.call("team/start", **graph, requestId="start", graphRevision=saved["graphRevision"])
                inspected = wait_for(lambda:client.call("team/read", **graph)["graph"],
                                     lambda g: g["state"]!="running",20)
                assert inspected["state"]=="waiting_review", inspected["state"]
                output = client.call("team/result/read", **graph)
                assert len(output["outputs"])==1 and output["outputs"][0]["text"]=="Owned report"
                request = dict(**graph,graphRevision=inspected["graphRevision"],resultId=inspected["resultId"],
                               action="approve_and_complete",requestId="approval")
                def read(source):
                    return client.call("work/read",workId=source["workId"])["work"]
                before = read(root)
                assert before["phase"]!="completed"
                unchanged = read(leaf)
                if not enabled:
                    try:
                        client.call("team/review/record", **request)
                    except RuntimeError as error:
                        assert error.args[1]["code"] == -32601, error
                    else:
                        raise AssertionError("Unnegotiated Work completion")
                    assert client.call("team/operation/read", **root, method="team/review/record",
                                       requestId="approval")=={"operation":None}
                    assert read(root)==before
                    request["action"]="approve"
                approval=client.call("team/review/record", **request)
                assert approval["graph"]["state"]=="completed"
                current=read(root)
                if enabled:
                    assert current["phase"]=="completed" and current["result"]["resultId"]==inspected["resultId"]
                else:
                    assert current==before
                assert read(leaf)==unchanged
                assert client.call("team/review/record", **request)==approval
                assert read(root)==current
                assert len(provider.requests)==5
            with app_server(binary, profile, complete=enabled) as reader:
                reader.call("thread/resume",threadId=root["threadId"])
                restored=reader.call("work/read",workId=root["workId"])["work"]
                assert (restored["phase"],restored["revision"])==(current["phase"],current["revision"])
                receipt=reader.call("team/operation/read", **root,method="team/review/record",requestId="approval")
                assert receipt["operation"]==approval["operation"]
                assert len(provider.requests)==5
                print(json.dumps(dict(completionEnabled=enabled,project="completed",root=restored["phase"],
                                      replayable=True,providerRequests=5,memberUnchanged=True,reopened=True)),flush=True)
        finally:
            provider.shutdown()
            thread.join()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary",type=Path)
    args = parser.parse_args()
    for approval in [False, True]:
        check(args.binary.resolve(strict=True),approval)
