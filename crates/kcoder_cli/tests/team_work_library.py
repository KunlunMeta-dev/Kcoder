"""Three visibility scopes through real Native histories and a temporary loopback model."""
import argparse
import json
from http.server import ThreadingHTTPServer
from pathlib import Path
import runpy
import tempfile
import threading

role=runpy.run_path(str(Path(__file__).with_name('team_work_role.py')))
denied=runpy.run_path(str(Path(__file__).with_name('team_work_executor.py')))['refuse']


class Source(role["Provider"]):
    def report_text(self,body):
        return "Check "+role['role_content'](body)["node"]+" "+"证据"*128+" end-of-report"


def run(binary):
    with tempfile.TemporaryDirectory(prefix="library-check-") as folder, ThreadingHTTPServer(
        ("127.0.0.1",0),Source
    ) as model:
        base=Path(folder)
        role["configure"](base,model.server_port)
        model.requests=[]
        service=threading.Thread(target=model.serve_forever,args=(0.05,))
        service.start()
        try:
            with role["app_server"](binary,base,library=True) as client:
                owner,first,second,peer=(role["binding"](client,k) for k in ("root","z-urgent","m-normal","a-later"))
                nodes=[dict(nodeId=name,workId=item['workId'],sourceThreadId=item['threadId'],dependsOn=[])
                       for name,item in [('alpha',first),('beta',second)]]
                def save(root,name):
                    return client.call("team/plan/save",**root,nodes=nodes,title=name,requestId=name)["graph"]
                draft=save(owner,"origin")
                related=save(owner,"related")
                other=save(peer,"team")
                def address(g):
                    return {name:g[name] for name in ["graphId","threadId","workId","graphRevision"]}
                def search(c,g,audience,query="",**extra):
                    return c.call("team/library/read",**address(g),audience=audience,query=query,**extra)["library"]["hits"]
                def publish(c,g,slot,audience,request):
                    a=next(a for a in g["attempts"] if a["nodeId"]==slot)
                    return c.call("team/library/save",**address(g),nodeId=slot,attemptId=a["attemptId"],
                        resultId=g["resultId"],requestId=request,
                        spec=dict(audience=audience,topic="Login",version="v1",days=2))
                client.call("team/start",**address(draft),requestId="start")
                ref=dict(**owner,graphId=draft["graphId"])
                ready=role["wait_for"](lambda:client.call("team/read",**ref)["graph"],
                    lambda g:g["state"]=="waiting_review",20)
                assert len(model.requests)==10
                accepted=client.call("team/review/record",**address(ready),action="approve",resultId=ready["resultId"],
                                     requestId="review")["graph"]
                for scope in ["personal","project","team"]:
                    assert not search(client,accepted,scope)
                private=publish(client,accepted,"alpha","personal","private")["graph"]
                assert len(search(client,private,"personal"))==1
                assert not search(client,related,"personal")
                assert not search(client,other,"personal")
                project=publish(client,private,"alpha","project","project")["graph"]
                assert len(search(client,related,"project"))==1 and not search(client,other,"project")
                assert not search(client,project,"personal")
                assert not client.call("team/knowledge/read",**ref)["outputs"]
                shared=publish(client,project,"alpha","team","team-alpha")["graph"]
                shared=publish(client,shared,"beta","team","team-beta")["graph"]
                assert len(search(client,other,"team"))==2
                hits=search(client,other,"team","LOGIN")
                assert len(hits)==2 and all(r["conflicting"] for r in hits)
                assert all("end-of-report" not in r["text"] and len(r["text"])<=160 for r in hits)
                old=next(r["citation"] for r in hits if r["citation"]["nodeId"]=="alpha")
                assert old["threadId"]==owner["threadId"] and old["resultId"]==accepted["resultId"]
                assert old["spec"]["version"]=="v1" and old["expiresAt"]-old["grantedAt"]==172800
                original=search(client,other,"team",evidenceId=old["id"])
                assert len(original)==1 and original[0]["text"].endswith("end-of-report")
                assert not search(client,other,"project",evidenceId=old["id"])
                denied(client,"team/library/read",**address(other),audience="team",query="",author="another")
                denied(client,"team/library/read",**address(other),audience="other",query="")
                denied(client,"team/library/read",**address(other),audience="team",query="test",evidenceId=old["id"])
                assert len(model.requests)==10
            with role["app_server"](binary,base,library=True) as fresh:
                for entry in [owner,peer]:
                    fresh.call("thread/resume",threadId=entry["threadId"])
                assert len(search(fresh,other,"team"))==2
                revoke=dict(**address(shared),action="revoke",requestId="withdraw",nodeId="alpha",resultId=shared["resultId"])
                receipt=fresh.call("team/knowledge/set",**revoke)["operation"]
                assert receipt["requestId"]=="withdraw"
                assert not search(fresh,other,"team",evidenceId=old["id"])
                remain=search(fresh,other,"team","login")
                assert len(remain)==1 and not remain[0]["conflicting"]
                assert fresh.call("team/knowledge/set",**revoke)["operation"]==receipt
                assert not search(fresh,other,"team","alpha")
                assert len(model.requests)==10
                print(json.dumps(dict(defaultShared=0,scopes=3,conflicts=2,reopened=True,revokedHits=0,
                                      staleCitations=0,additionalModelRequests=0)))
        finally:
            model.shutdown()
            service.join()


if __name__=="__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary",type=Path)
    run(parser.parse_args().binary.resolve(strict=True))
