"""Confirm that a trusted model-routing policy constrains real Native sends."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import tempfile
import threading
import time

role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))
denied = runpy.run_path(str(Path(__file__).with_name("team_work_executor.py")))["refuse"]


def policy(endpoint, now):
    def option(model, region, passed, price):
        return dict(model=model, provider="fixture", endpoint=endpoint, privateInput=True, region=region,
                    queueMs=10, quality=dict(reportId="review", passed=passed, total=100, observedAt=now-1,
                                             validUntil=now+1800), price=dict(version="one", currency="USD",
                    inputMicrosPerMillion=price, outputMicrosPerMillion=price*2, observedAt=now-1,
                    validUntil=now+1800))
    return dict(version=1, strategy="quality", allowedRegions=["local"], currency="USD",
                routes=[option("fixture", "local", 81, 20), option("beta", "local", 94, 12),
                        option("external", "other", 100, 0)])


def check(binary):
    with tempfile.TemporaryDirectory(prefix="route-owned-") as folder, ThreadingHTTPServer(
        ("127.0.0.1", 0), role["Provider"]
    ) as model:
        root = Path(folder)
        role["configure"](root, model.server_port)
        settings = root / "profile/settings.json"
        data = json.loads(settings.read_text())
        provider = data["providers"]["fixture"]
        provider["models"] = {name: {k:provider[k] for k in ("context_window_tokens","output_headroom_tokens",
                                "max_output_tokens")} for name in ("fixture","beta","external")}
        settings.write_text(json.dumps(data))
        rule = policy(provider["endpoint"], int(time.time()))
        model.requests = []
        server = threading.Thread(target=model.serve_forever, args=(0.05,))
        server.start()
        try:
            with role["app_server"](binary, root, executor="native") as client:
                owner, member = (role["binding"](client, name) for name in ("root","z-urgent"))
                node = dict(nodeId="member", workId=member["workId"],sourceThreadId=member["threadId"], dependsOn=[])
                graph = client.call("team/plan/save",**owner,nodes=[node],title="Route",requestId="draft")["graph"]
                ref = dict(**owner,graphId=graph["graphId"])
                initial = client.call("team/executor/read", **ref)["executor"]
                assert len(model.requests)==4
            def resume(client):
                for work in [owner, member]:
                    client.call("thread/resume",threadId=work["threadId"])
            start = dict(**ref,graphRevision=graph["graphRevision"],requestId="run")
            # Ordinary chat extensions must not bring history, extra calls or
            # a different limit into a confirmed, text-only team request.
            unsafe = [
                {"previous_response_id": "other-history"},
                {"conversation": "unrelated-conversation"},
                {"functions": [{"name": "unapproved"}]},
                {"n": 2},
                {"max_tokens": None},
                {"max_completion_tokens": 8192},
                {"store": True},
                {"web_search_options": {}},
            ]
            for i, options in enumerate(unsafe):
                provider["models"]["fixture"]["extra_body"] = options
                settings.write_text(json.dumps(data))
                with role["app_server"](binary, root, executor="native", routing=rule if i % 2 else None) as client:
                    resume(client)
                    details = client.call("team/executor/read", **ref)["executor"]
                    assert details["status"] == "unauthorized", list(options)
                    assert not details.get("token") and not details["models"]
                    denied(client, "team/start", **start, executorToken=initial["token"])
                    assert len(model.requests) == 4
            provider["models"]["fixture"]["extra_body"] = {"temperature": 0.25, "store": False}
            settings.write_text(json.dumps(data))
            with role["app_server"](binary, root, executor="native") as client:
                resume(client)
                details = client.call("team/executor/read", **ref)["executor"]
                assert details["status"] == "configured" and initial["token"] != details["token"]
                denied(client, "team/start", **start, executorToken=initial["token"])
                assert len(model.requests) == 4
            del provider["models"]["fixture"]["extra_body"]
            settings.write_text(json.dumps(data))
            private = rule["routes"][0]
            for bad in [dict(rule, allowedRegions=["missing"]), dict(rule,routes=[rule["routes"][2]]),
                        dict(rule,routes=[dict(private,privateInput=False)]),
                        dict(rule,routes=[dict(private,endpoint=provider["endpoint"]+"/other")]),
                        dict(rule,hardCurrencyLimit=1)]:
                with role["app_server"](binary,root,executor="native",routing=bad) as client:
                    resume(client)
                    details=client.call("team/executor/read",**ref)["executor"]
                    assert details["status"]=="unauthorized" and not details.get("token") and not details["models"]
                    denied(client,"team/start",**start,executorToken=initial["token"])
                    assert len(model.requests)==4
            with role["app_server"](binary,root,executor="native",routing=rule) as client:
                resume(client)
                bound=client.call("team/executor/read",**ref)["executor"]
                assert bound["status"]=="configured" and bound["token"]!=initial["token"]
                assert bound["models"][0]["model"]=="fixture"
                denied(client,"team/start",**start,executorToken=initial["token"])
                client.call("team/start",**start,executorToken=bound["token"])
                ready=role["wait_for"](lambda:client.call("team/read",**ref)["graph"],
                                       lambda g:g["state"]!="running",20)
                assert ready["state"]=="waiting_review"
                status=client.call("team/capacity/read",**ref)["capacity"]
                assert status["project"]["used"]==1 and status["approvals"]==1
                assert status["meters"][0]["estimatedMicros"] is None
                assert status["meters"][0]["usage"] is None
                assert "127.0.0.1" not in str(status)
                assert len(model.requests)==5 and model.requests[-1]["model"]=="fixture"
                print(json.dumps(dict(policiesDenied=5,privateOverridesDenied=len(unsafe),stalePreviewsDenied=2,externalSends=0,
                                      explicitlyPinned=model.requests[-1]["model"],modelCalls=1)))
        finally:
            model.shutdown()
            server.join()


def compare(binary,automatic,blocked=False,incompatible=None):
    with tempfile.TemporaryDirectory(prefix="route-matrix-") as folder, ThreadingHTTPServer(
        ("127.0.0.1", 0), role["Provider"]
    ) as model:
        base=Path(folder)
        role["configure"](base,model.server_port)
        settings=base/"profile/settings.json"
        config=json.loads(settings.read_text())
        provider=config["providers"]["fixture"]
        provider["models"]={name:{k:provider[k] for k in ("context_window_tokens","output_headroom_tokens",
                              "max_output_tokens")} for name in ("fixture","beta","external")}
        if incompatible:
            provider["models"]["beta"].update(incompatible)
        settings.write_text(json.dumps(config))
        rules=policy(provider["endpoint"],int(time.time()))
        rules["strategy"]="quality" if automatic else "fixed"
        for choice in rules["routes"]:
            for name in ["inputMicrosPerMillion","outputMicrosPerMillion"]:
                choice["price"][name]*=50000
        limits={key:dict(slots=2,budget=6) for key in ["machine","account","role","project"]}
        limits["role"]["slots"]=1
        if blocked:
            limits["role"]["budget"]=2
        model.requests=[]
        model.metered=True
        service=threading.Thread(target=model.serve_forever,args=(0.05,))
        service.start()
        try:
            with role["app_server"](binary,base,executor="native",routing=rules,quotas=limits) as client:
                owner=role["binding"](client,"root")
                nodes=[]
                for key in ["a-later","z-urgent","m-normal"]:
                    thread=client.call("thread/start")["thread"]["id"]
                    text="owned-source-"+key
                    client.call("turn/start",threadId=thread,clientMessageId=text,modelSelectionMode="follow_target_default",
                                input=[{"type":"text","text":text}])
                    assert client.take(lambda e:e.get("method")=="turn/completed")["params"]["turn"]["status"]=="completed"
                    work=role["wait_for"](lambda:next((v for v in client.call("work/list")["items"] if v["threadId"]==thread),None),bool)
                    nodes.append(dict(nodeId=key,sourceThreadId=thread,workId=work["workId"],dependsOn=[]))
                assert len(model.requests)==8
                draft=client.call("team/plan/save",**owner,nodes=nodes,title="Route",requestId="save")["graph"]
                ref=dict(**owner,graphId=draft["graphId"])
                expected="beta" if automatic and not incompatible else "fixture"
                details=client.call("team/executor/read",**ref)["executor"]
                selected=[c["model"] for c in details["models"]]
                assert selected==[expected]*3,selected
                if blocked:
                    assert client.call("team/capacity/read",**ref)["capacity"]["reason"]=="budget"
                    denied(client,"team/start",**ref,graphRevision=draft["graphRevision"],requestId="run",
                           executorToken=details["token"])
                    assert client.call("team/read",**ref)["graph"]==draft
                    assert len(model.requests)==8
                    assert client.call("team/capacity/read",**ref)["capacity"]["project"]["used"]==0
                    print(json.dumps(dict(readyJobs=3,roleLimit=2,grants=0,teamModelSends=0,remoteSends=0)))
                    return
                started=time.monotonic()
                client.call("team/start",**ref,graphRevision=draft["graphRevision"],requestId="run",
                            executorToken=details["token"])
                ready=role["wait_for"](lambda:client.call("team/read",**ref)["graph"],lambda g:g["state"]!="running",30)
                elapsed=round((time.monotonic()-started)*1000)
                assert ready["state"]=="waiting_review"
                actual=[r["model"] for r in model.requests[8:]]
                assert actual==selected,actual
                view=client.call("team/capacity/read",**ref)["capacity"]
                assert len(view["meters"])==3 and view["project"]["used"]==3
                assert view["roles"][0]["usage"]==dict(active=0,slots=1,budget=6,used=3)
                for meter in view["meters"]:
                    assert meter["automatic"]==automatic and meter["model"]==expected
                    assert meter["usage"]==dict(inputTokens=100,outputTokens=11),meter
                    assert meter["estimatedMicros"]==(74 if expected=="beta" else 122),meter
                print(json.dumps(dict(strategy=rules["strategy"],selected=selected,completed=3,
                     elapsedMs=elapsed,estimatesUsdMicros=sum(m["estimatedMicros"] for m in view["meters"]),
                     remoteSends=0,actualProviderBill=None,simulatedUsage=True)))
            with role["app_server"](binary,base,executor="native",routing=rules,quotas=limits) as client:
                client.call("thread/resume",threadId=owner["threadId"])
                assert client.call("team/capacity/read",**ref)["capacity"]==view
                assert len(model.requests)==11
        finally:
            model.shutdown()
            service.join()


if __name__=="__main__":
    if not __debug__:
        raise RuntimeError("run with assertions enabled")
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary",type=Path)
    parser.add_argument("--compare",action="store_true")
    parser.add_argument("--blocked",action="store_true")
    parser.add_argument("--compatibility", action="store_true")
    args=parser.parse_args()
    if args.compatibility:
        for change in [
            {"capabilities": {"text": False}},
            {"extra_body": {"previous_response_id": "unrelated"}},
            {"extra_body": {"temperature": 0.8}},
            {"response_limits": {"content_blocks": 512}},
        ]:
            compare(args.binary.resolve(strict=True), True, incompatible=change)
    elif args.blocked:
        compare(args.binary.resolve(strict=True),True,blocked=True)
    elif args.compare:
        for automatic in [False,True]:
            compare(args.binary.resolve(strict=True),automatic)
    else:
        check(args.binary.resolve(strict=True))
