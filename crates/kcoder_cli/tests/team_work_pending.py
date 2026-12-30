"""Offline test: a work graph cannot answer or inherit a permission request."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import tempfile
import threading


role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))
MARKER = "explicit-fixture-write"
ACTION = {"file_path":"must-not-exist.txt","content":"blocked"}


class ApprovalProvider(role["Provider"]):
    def extra_reply(self,body):
        last=body["messages"][-1]
        if last["role"]=="user" and MARKER in str(last["content"]):
            tool={"name":"write","arguments":json.dumps(ACTION)}
            return {"role":"assistant","tool_calls":[{"index":0,"id":MARKER,
                                                       "type":"function","function":tool}]}, "tool_calls"
        if last["role"]=="tool" and last.get("tool_call_id")==MARKER:
            return {"role":"assistant","content":"Denied by operator."},"stop"
        return None


def admit(client, label):
    source=client.call("thread/start")["thread"]["id"]
    turn=client.call("turn/start",threadId=source,clientMessageId="admit-"+label,
                     input=[{"type":"text","text":"owned-source-"+label}])["turn"]["id"]
    approval=client.take(lambda f:f.get("method")=="approval/request")
    params=approval["params"]
    assert (params["threadId"],params["turnId"])==(source,turn)
    assert params["action"]=={"name":"create_goal","type":"tool","input":{"objective":"Inspect "+label}}, params["action"]
    response={key:params[key] for key in ("threadId","turnId","approvalId")}
    client.child.stdin.write(json.dumps({"jsonrpc":"2.0","id":approval["id"],
        "result":dict(**response,decision="accept")}).encode()+b"\n")
    client.child.stdin.flush()
    ended=client.take(lambda f:f.get("method")=="turn/completed" and f["params"]["turn"]["id"]==turn)
    assert ended["params"]["turn"]["status"]=="completed"
    item=role["wait_for"](lambda:next((row for row in client.call("work/list")["items"]
                                      if row["threadId"]==source),None),bool)
    return {"workId":item["workId"],"threadId":source}


def check(binary):
    with tempfile.TemporaryDirectory(prefix="team-approval-") as directory, ThreadingHTTPServer(
        ("127.0.0.1",0),ApprovalProvider
    ) as provider:
        root=Path(directory)
        role["configure"](root,provider.server_port)
        settings=root/"profile/settings.json"
        settings.write_text(json.dumps({**json.loads(settings.read_text()),"permission_mode":"ask"}))
        provider.requests=[]
        thread=threading.Thread(target=provider.serve_forever,args=(0.05,))
        thread.start()
        try:
            with role["app_server"](binary,root) as client:
                parent=admit(client,"root")
                leaf=admit(client,"z-urgent")
                node={"nodeId":"task","workId":leaf["workId"],"sourceThreadId":leaf["threadId"],"dependsOn":[]}
                saved=client.call("team/plan/save",**parent,title="Report",nodes=[node],requestId="draft")
                ref=dict(**parent,graphId=saved["graph"]["graphId"])
                turn=client.call("turn/start",threadId=leaf["threadId"],clientMessageId=MARKER,
                                 input=[{"type":"text","text":MARKER}])["turn"]["id"]
                frame=client.take(lambda event: event.get("method") in ("turn/completed","approval/request"))
                assert frame["method"]=="approval/request",frame["method"]
                needed=frame["params"]
                assert needed["threadId"]==leaf["threadId"] and needed["turnId"]==turn
                assert needed["action"]=={"type":"file_change","path":ACTION["file_path"],"operation":"create"}, needed["action"]
                before=len(provider.requests)
                try:
                    client.call("team/start",**ref,graphRevision=1,requestId="pending")
                except RuntimeError as error:
                    assert error.args[1]["code"]==-32602, error
                else:
                    raise AssertionError("A pending approval is not a project execution permit")
                assert client.call("team/operation/read",**parent,method="team/start",requestId="pending")=={"operation":None}
                assert client.call("team/read",**ref)==saved
                assert len(provider.requests)==before and not (root/"workspace"/ACTION["file_path"]).exists()
                response={key:needed[key] for key in ("threadId","turnId","approvalId")}
                client.child.stdin.write(json.dumps({"jsonrpc":"2.0","id":frame["id"],
                    "result":dict(**response,decision="decline")}).encode()+b"\n")
                client.child.stdin.flush()
                ended=client.take(lambda e:e.get("method")=="turn/completed" and e["params"]["turn"]["id"]==turn)
                assert ended["params"]["turn"]["status"] in ("completed","interrupted")
                assert not (root/"workspace"/ACTION["file_path"]).exists()
                assert not any("priorReports" in str(b["messages"][-1]) for b in provider.requests)
                print(json.dumps({"blocked":"pending-approval","status":"draft","approval":"declined",
                                  "projectStarts":0,"writes":0,"existingWorkResponse":ended["params"]["turn"]["status"]}))
        finally:
            provider.shutdown()
            thread.join()


if __name__=="__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary",type=Path)
    check(parser.parse_args().binary.resolve(strict=True))
