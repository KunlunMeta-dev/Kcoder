"""Linux offline test of immutable expert bindings and team dispatch through a local app-server."""
import argparse
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import threading

helpers = runpy.run_path(str(Path(__file__).with_name("team_work_input_restart.py")))
Client, configure, wait_for = (helpers[name] for name in ("Client", "configure", "wait_for"))


@contextmanager
def app_server(binary, root, complete=False, review_policy=None, *, prepare=False, crash=False, site=False,
               executor=None, evidence=False, integration=None, retained_workspace=None, routing=None, quotas=None,
               library=False, feedback=None):
    profile, workspace = root / "profile", retained_workspace or root / "workspace"
    env = {"PATH": "/usr/bin:/bin", "HOME": str(root / "home"), "TMPDIR": str(root / "tmp"),
           "KCODER_TEAM_PILOT": "1", "KCODER_TEAM_PILOT_PARENT": str(os.getpid()), "KCODER_CONFIG_DIR": str(profile), "NO_PROXY": "127.0.0.1,localhost"}
    if integration is not None:
        env.update(KCODER_TEAM_VERIFY_PILOT="1", KCODER_TEAM_VERIFY_TEST="combined.test.js",
                   KCODER_TEAM_VERIFY_NODE=str(integration))
    if retained_workspace is not None:
        env["KCODER_TEAM_RETAIN_PILOT"] = "1"
    if routing is not None:
        env["KCODER_TEAM_ROUTE_POLICY"] = json.dumps(routing)
    if quotas is not None:
        env["KCODER_TEAM_CAPACITY"] = json.dumps(quotas)
    if library:
        env["KCODER_TEAM_LIBRARY_PILOT"] = "1"
    if feedback:
        env["KCODER_TEAM_FEEDBACK_REVIEWER"] = json.dumps(feedback)
    if executor:
        env["KCODER_TEAM_EXECUTOR"] = executor
    if site:
        env["KCODER_TEAM_SITE_PILOT"] = "1"
    if prepare:
        env["KCODER_TEAM_PREPARE"] = "1"
    if review_policy is not None:
        env["KCODER_TEAM_REVIEW_POLICY"] = review_policy
    args = [binary, "--settings-file", profile / "settings.json", "--cwd", workspace, "app-server", "--training-mode"]
    with subprocess.Popen(args, env=env, cwd=workspace, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        try:
            client = Client(proc)
            names = ["agentDefinitionsV1", "agentDefinitionManagementV1", "continuousWorkReadV1",
                     "teamWorkReadV1", "teamWorkPlanV1", "teamWorkReviewV1", "teamWorkRunV1", "teamWorkPolicyV1"]
            if integration is not None:
                names.append("teamWorkIntegrationV1")
            if retained_workspace is not None:
                names.append("teamWorkRetentionV1")
            if evidence:
                names.append("teamWorkExecutionV1")
            if executor:
                names.append("teamWorkExecutorV1")
            if routing is not None or quotas is not None:
                names.extend(["teamWorkCapacityV1","modelSelectionModeV1","turnModelSwitchV1"])
            if library:
                names.extend(["teamWorkKnowledgeV1","teamWorkLibraryV1"])
            if feedback:
                names.append("teamWorkFeedbackV1")
            if site:
                names.append("teamWorkSiteV1")
            if prepare:
                names.append("teamWorkPrepareV1")
            if complete:
                names.append("teamWorkCompletionV1")
            result = client.call("initialize", protocolVersion="2026-07-27", clientInfo={"name":"role-check","version":"1"},
                                 capabilities={"experimental": dict.fromkeys(names, True)})
            if executor and executor != "native":
                assert not result["capabilities"]["experimental"].get("teamWorkRunV1")
                names.remove("teamWorkRunV1")
            missing = [name for name in names if result["capabilities"]["experimental"].get(name) is not True]
            assert not missing, missing
            assert (result["capabilities"]["experimental"].get("teamWorkCompletionV1") is True) == complete
            yield client
        finally:
            proc.stdin.close()
            try:
                assert proc.wait(timeout=12) in ((-9, 0) if crash else (0,))
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise


def definition(release, enabled=True, model="fixture", provider="fixture"):
    spec = {"type": "object"}
    if not enabled:
        spec["x-kcoder-expert"] = {"enabled": False}
    return {"schemaVersion":1, "id":"personal.role-auditor", "scope":"personal",
            "title":"Auditor " + release, "description":"Check the synthetic report", "language":"en",
            "inputSchema":spec, "instructions":"INSTRUCTION_" + release, "skills":[
                {"slug":"review","title":"Review","description":"","content":"ACTIVE_SKILL_" + release,"enabled":True},
                {"slug":"disabled","title":"Disabled","description":"","content":"PRIVATE_SKILL_" + release,"enabled":False}],
            "modelSelection":{"kind":"explicit","provider":provider,"model":model},
            "allowedTools":[], "outputKinds":["document"], "acceptanceCriteria":["EVIDENCE_" + release],
            "externalSend":"deny"}


def expert_call(client, scope, method, operation, data, revision=None):
    request = {"contractVersion":"parallel-v1", "requestId":"request-" + operation + "-" + method,
               "scope":scope, "operationId":operation + "-" + method, "timeoutMs":10000, "payload":data}
    if revision is not None:
        request["expectedRevision"] = str(revision)
    response = client.call("integrations/assistant/" + method, **request)
    assert response["status"] == "completed", (method, response.get("error", {}).get("code"))
    return response["result"]


def save_expert(client, scope, item, operation, expected=None, version=None):
    draft = expert_call(client, scope, "saveDraft", operation, {"definition":item}, expected)["draft"]
    revision = draft["revision"]
    if version is None:
        return revision, None
    saved = expert_call(client, scope, "saveVersion", operation, {"id":item["id"], "version":version}, revision)["saved"]
    assert len(saved["definitionSha256"]) == 64
    return revision, {"id":item["id"], "version":version, "definitionSha256":saved["definitionSha256"]}


NODES = {"a-later":"low", "m-normal":"normal", "z-urgent":"high"}
ORDER = ["z-urgent", "m-normal", "a-later"]


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def report_text(self, body):
        return "Owned report"

    def extra_reply(self, body):
        return None

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(body)
        last = body["messages"][-1]
        text = str(last["content"])
        reason = "stop"
        extra = self.extra_reply(body)
        if extra is not None:
            delta, reason = extra
        elif last["role"] == "tool" and last["tool_call_id"].startswith("goal-"):
            delta = {"role":"assistant", "content":"PRIVATE_GOAL_ACK"}
        elif "priorReports" in text and not body.get("tools"):
            delta = {"role":"assistant", "content":self.report_text(body)}
        elif last["role"] == "user" and "owned-source-" in text:
            name = next(key for key in ["root", *NODES] if "owned-source-" + key in text)
            action = {"name":"create_goal", "arguments":json.dumps({"objective":"Inspect " + name})}
            delta = {"role":"assistant", "tool_calls":[{"index":0,"id":"goal-" + name,
                                                       "type":"function","function":action}]}
            reason = "tool_calls"
        else:
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for part, finish in [(delta,None), ({},reason)]:
            packet = {"choices":[{"index":0,"delta":part,"finish_reason":finish}]}
            self.wfile.write(f"data: {json.dumps(packet)}\n\n".encode())
        if getattr(self.server, "metered", False) and "priorReports" in text:
            packet = {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":11,"total_tokens":111}}
            self.wfile.write(f"data: {json.dumps(packet)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def binding(client, label):
    thread, status = client.turn("owned-source-" + label)
    assert status == "completed", status
    item = wait_for(lambda: next((row for row in client.call("work/list")["items"]
                                  if row["threadId"] == thread), None), bool)
    return {"threadId":thread, "workId":item["workId"]}


def role_content(body):
    assert not body.get("tools") and body["model"] == "fixture"
    assert [m["role"] for m in body["messages"]] == ["system","user"]
    assert "PRIVATE_GOAL_ACK" not in str(body) and "PRIVATE_SKILL" not in str(body)
    text = body["messages"][-1]["content"]
    if isinstance(text, list):
        assert len(text) == 1 and text[0]["type"] == "text"
        text = text[0]["text"]
    return json.loads(text)


class PriorityProvider(Provider):
    def report_text(self, body):
        node = role_content(body)["node"]
        self.server.entered[node].set()
        if node in self.server.release:
            assert self.server.release[node].wait(20), "priority observation timed out"
        return super().report_text(body)


def verify(client, server):
    scope = client.call("agentDefinitions/scope/read")
    revision, first = save_expert(client,scope,definition("FIRST"),"alpha",version="1")
    root = binding(client,"root")
    workers = {key:binding(client,key) for key in NODES}
    assert len({root["workId"], *(row["workId"] for row in workers.values())}) == 4
    assert len(server.requests) == 8

    def plan(pin, operation):
        nodes = [{"nodeId":key,"workId":row["workId"],"sourceThreadId":row["threadId"],
                  "priority":NODES[key],"dependsOn":[], **({"expert":pin} if key == "z-urgent" else {})}
                 for key,row in workers.items()]
        return dict(**root, title="Check a local fixture", requestId=operation, nodes=nodes)

    def save(pin, operation):
        draft = plan(pin,operation)
        check = client.call("team/plan/validate", **root, nodes=draft["nodes"])
        assert check == {"valid":True, "order":ORDER}
        saved = client.call("team/plan/save", **draft)
        graph = saved["graph"]
        assert graph["nodes"] == draft["nodes"] and graph["state"] == "draft" and not graph["attempts"]
        assert saved["operation"]["state"] == "accepted"
        ref = dict(**root, graphId=graph["graphId"])
        proof = client.call("team/executor/read", **ref)["executor"]
        assert proof["status"] == "configured" and proof["token"]
        return dict(**ref, graphRevision=graph["graphRevision"], executorToken=proof["token"])

    def blocked(method, params):
        before = client.call("team/list", **root)
        count = len(server.requests)
        try:
            client.call(method, **params)
        except RuntimeError as error:
            failed_method, response = error.args
            assert failed_method == method
        else:
            raise AssertionError("unavailable role accepted")
        lookup = client.call("team/operation/read", **root, method=method, requestId=params["requestId"])
        assert lookup == {"operation":None}
        assert client.call("team/list", **root) == before
        assert len(server.requests) == count
        print(json.dumps({"case":params["requestId"],"code":response["code"],"graphUnchanged":True,
                          "newRequests":0,"receipt":None}), flush=True)
        assert response["code"] == -32602 and response["message"] == "team_expert_unavailable", response

    def run(saved, version):
        count = len(server.requests)
        start = dict(**saved,requestId="start-" + version)
        ref = dict(**root,graphId=saved["graphId"])
        server.entered = {node: threading.Event() for node in ORDER}
        server.release = {node: threading.Event() for node in ORDER[:2]}
        try:
            result = client.call("team/start", **start)
            for key in ORDER[:2]:
                assert server.entered[key].wait(10), key
            # The ledger defines admission order. Two concurrent HTTP handlers
            # can observe the same wave in either order.
            first = client.call("team/read", **ref)["graph"]["attempts"]
            assert [a["nodeId"] for a in first] == ORDER[:2], first
            assert all(a["state"] == "running" for a in first)
            assert len(server.requests) == count + 2 and not server.entered[ORDER[2]].is_set()
            capacity = client.call("team/capacity/read", **ref)["capacity"]
            assert capacity["project"]["active"] == capacity["project"]["slots"] == 2
            assert capacity["waiting"] == 1
            server.release["m-normal"].set()
            assert server.entered["a-later"].wait(10), "free slot was not refilled"
            rolling = client.call("team/read", **ref)["graph"]["attempts"]
            assert [a["nodeId"] for a in rolling] == ORDER
            assert rolling[0]["state"] == "running" and rolling[1]["state"] == "verified"
        finally:
            for gate in server.release.values():
                gate.set()
        graph = wait_for(lambda: client.call("team/read", **ref)["graph"], lambda g: g["state"] != "running", 20)
        assert graph["state"] == "waiting_review", graph["state"]
        assert [row["nodeId"] for row in graph["attempts"]] == ORDER
        assert all(row["state"] == "verified" for row in graph["attempts"])
        assert client.call("team/start", **start)["operation"] == result["operation"]
        reports = [role_content(body) for body in server.requests[count:]]
        assert len(reports) == 3
        assert {r["node"] for r in reports[:2]} == set(ORDER[:2])
        assert reports[2]["node"] == ORDER[2]
        for row in reports:
            if row["node"] == "z-urgent":
                assert row["role"] == {"title":"Auditor " + version, "instructions":"INSTRUCTION_" + version,
                                       "skills":["ACTIVE_SKILL_" + version], "acceptanceCriteria":["EVIDENCE_" + version]}
            else:
                assert "role" not in row
        inspected = client.call("team/result/read", **ref)
        assert len(inspected["outputs"]) == len(ORDER)
        approval = dict(**ref, requestId="approve-" + version, graphRevision=graph["graphRevision"],
                        action="approve", resultId=graph["resultId"])
        approved = client.call("team/review/record", **approval)
        assert approved["graph"]["state"] == "completed"
        assert len(server.requests) == count + len(ORDER)
        print(json.dumps({"published":version,"priorityOrder":ORDER,"verified":3,
                          "actualRequests":len(reports),"tools":0,"versionBound":True}),flush=True)

    # The graph is saved before v2 exists. A newer draft and version must not
    # replace v1's instructions, enabled skills or its acceptance criteria.
    # A transport adapter name must not be mistaken for the configured provider identity.
    alias = {**definition("WRONG_PROVIDER", provider="openai"), "id":"personal.wrong-provider"}
    _, spoof = save_expert(client,scope,alias,"wrong-provider",version="1")
    blocked("team/plan/save",plan(spoof,"wrong-provider"))
    saved = save(first,"save-first")
    revision, second = save_expert(client, scope, definition("SECOND"), "beta", revision, "2")
    assert first["definitionSha256"] != second["definitionSha256"]
    revision, _ = save_expert(client, scope, definition("UNPUBLISHED"), "unpublished", revision)
    assert len(server.requests) == 8
    run(saved, "FIRST")
    second_plan = save(second, "save-second")
    blocked("team/plan/save", plan({**first, "version":"missing"}, "missing-version"))
    blocked("team/plan/save", plan({**first, "definitionSha256":second["definitionSha256"]}, "wrong-digest"))
    unavailable = {**definition("UNAVAILABLE",model="unavailable-model"), "id":"personal.wrong-model"}
    _, other = save_expert(client,scope,unavailable,"unavailable",version="1")
    blocked("team/plan/save",plan(other,"unavailable-model"))
    revision, _ = save_expert(client,scope,definition("DISABLED",False),"disabled",revision)
    blocked("team/plan/save",plan(first,"disabled-save"))
    blocked("team/start",dict(**second_plan,requestId="disabled-start"))
    revision, _ = save_expert(client,scope,definition("REOPENED"),"reenable",revision)
    run(second_plan, "SECOND")
    final_plan = save(first, "before-archive")
    archived = expert_call(client, scope, "archive", "archive-first", {"id":first["id"],"version":"1"})
    assert archived["saved"]["archived"] is True
    blocked("team/start",dict(**final_plan,requestId="archived-start"))
    blocked("team/plan/save",plan(first,"archived-save"))


def main(binary):
    with tempfile.TemporaryDirectory(prefix="owned-team-role-") as temp, ThreadingHTTPServer(
        ("127.0.0.1", 0), PriorityProvider
    ) as fixture:
        root = Path(temp)
        configure(root, fixture.server_port)
        fixture.requests = []
        fixture.daemon_threads = False
        thread = threading.Thread(target=fixture.serve_forever, args=(0.05,))
        thread.start()
        try:
            # Three independent nodes must compete for two slots. With the
            # default four slots all three requests can arrive concurrently.
            quotas = {scope: {"slots": 2, "budget": 20} for scope in ("account", "machine", "project", "role")}
            with app_server(binary, root, executor="native", quotas=quotas) as client:
                verify(client,fixture)
        finally:
            fixture.shutdown()
            thread.join()
        assert len(fixture.requests) == 14
        print(json.dumps({"goalCalls":8,"teamCalls":6,"blocked":8,"appServerExit":0}))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run without -O to retain checks")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary",type=Path)
    args = parser.parse_args()
    main(args.binary.resolve(strict=True))
