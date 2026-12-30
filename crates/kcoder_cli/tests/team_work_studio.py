"""Offline Studio project acceptance on Linux, Windows and macOS.

Run with python3 -I -B crates/kcoder_cli/tests/team_work_studio.py path/to/kcoder.
Requires no pilot profile, external account or model connection.
"""
import argparse
import hashlib
import json
import os
import runpy
import subprocess
import sys
import tempfile
import threading
from contextlib import contextmanager
from http.server import ThreadingHTTPServer
from pathlib import Path

role = runpy.run_path(str(Path(__file__).with_name("team_work_role.py")))
helpers = role["helpers"]

REPORTS = {
    key: f"报告：{key}\n" + "".join(
        f"第{line}项检查：逐条核对资料来源和执行结果，保留完整中文内容。\n"
        for line in range(1, 121)
    ) + f"报告结束：{key}"
    for key in ("collect", "verify", "deliver")
}


class Provider(role["Provider"]):
    def do_POST(self):
        if not getattr(self.server, "cut_stream", False):
            return super().do_POST()
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(body)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        packet = {"choices": [{"index": 0, "delta": {"content": "partial"}, "finish_reason": None}]}
        self.wfile.write(f"data: {json.dumps(packet)}\n\n".encode())
        # Deliberately end without a finish reason or a [DONE] event.
        self.close_connection = True

    def extra_reply(self, body):
        key = role["role_content"](body)["node"]
        if key.startswith("capacity-"):
            with self.server.counter:
                self.server.active.add(key)
                self.server.peak = max(self.server.peak, len(self.server.active))
                if len(self.server.active) == 4:
                    self.server.full.set()
                if key.startswith("capacity-b"):
                    self.server.peer.set()
            try:
                assert self.server.gates[key].wait(30)
            finally:
                with self.server.counter:
                    self.server.active.remove(key)
            finish = "length" if key == getattr(self.server, "fail_report", None) else "stop"
            return {"role": "assistant", "content": key}, finish
        if key == "verify":
            fault = getattr(self.server, "fault", None)
            if fault == "empty":
                return {"role": "assistant", "content": ""}, "stop"
            if fault == "tool_request":
                tool = {"index": 0, "id": "denied", "type": "function",
                        "function": {"name": "read", "arguments": "{}"}}
                return {"role": "assistant", "tool_calls": [tool]}, "tool_calls"
            if fault == "output_too_large":
                return {"role": "assistant", "content": "x" * 65537}, "stop"
        if key in ("A", "B", "C", "D"):
            if key == "A":
                assert self.server.release_a.wait(20)
            if key == "C":
                self.server.started_c.set()
            return {"role": "assistant", "content": f"report-{key}"}, "stop"
        if key not in REPORTS:
            return None
        # Identical text with a length stop must never count as a complete report.
        reason = "length" if key == self.server.truncated_node else "stop"
        return {"role": "assistant", "content": REPORTS[key]}, reason

    def report_text(self, body):
        task = role["role_content"](body)
        if task["node"] != "summary":
            # All four independent reports must be running before any can finish.
            self.server.rendezvous.wait(timeout=12)
        return "report-" + task["node"]


class Client(helpers["Client"]):
    def take(self, matches):
        # Windows select() does not support subprocess pipes. The watchdog
        # bounds the entire subprocess lifetime, including blocked reads.
        while True:
            line = self.child.stdout.readline()
            if not line:
                raise RuntimeError("fixture host exited", self.child.poll())
            frame = json.loads(line)
            if matches(frame):
                return frame


@contextmanager
def host(binary, base, studio=True, *, scope=False, notebook=True, evidence=False,
         recovery=False, artifact=False, workspace_runs=False, receipts=False, principal=None,
         experts=False, metered=False, verification=False, layout=False, report_policy=False,
         executor_preview=False, revised=False, watchdog_seconds=90):
    profile, workspace = base / "profile", base / "workspace"
    env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "COMSPEC", "PATH") if k in os.environ}
    env.update(HOME=str(base / "home"), USERPROFILE=str(base / "home"),
               APPDATA=str(base / "home"), LOCALAPPDATA=str(base / "home"),
               TMPDIR=str(base / "tmp"), TMP=str(base / "tmp"), TEMP=str(base / "tmp"),
               KCODER_CONFIG_DIR=str(profile), NO_PROXY="127.0.0.1,localhost")
    if principal is not None:
        env["KCODER_ACCOUNT_PRINCIPAL_ID"] = principal
    if metered:
        env["KCODER_TEAM_CAPACITY"] = json.dumps({
            key: {"slots": 4, "budget": 2} for key in ("account", "machine", "role", "project")
        })
    if studio:
        env.update(KCODER_TEAM_STUDIO_PARENT=str(os.getpid()), KCODER_TEAM_STUDIO_ROOT=str(profile),
                   KCODER_TEAM_PREPARE="1", KCODER_TEAM_LIBRARY_PILOT="1")
    args = [binary, "--settings-file", profile / "settings.json", "--cwd", workspace,
            "app-server", "--training-mode"]
    with subprocess.Popen(args, cwd=workspace, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env) as proc:
        watchdog = threading.Timer(watchdog_seconds, proc.kill)
        watchdog.start()
        try:
            client = Client(proc)
            flags = ["continuousWorkReadV1", "teamWorkReadV1", "teamWorkCreateV1", "teamWorkPlanV1",
                     "teamWorkRunV1", "teamWorkReviewV1", "teamWorkPrepareV1", "threadCreationReceiptsV1",
                     "teamWorkDeferredMembersV1", "threadRunSummaryV1"]
            if scope:
                flags.extend(["integrationScopeV1", "taskSourceDirectoryV1", "taskSourcesV1", "taskResourceBindingsV1"])
            if notebook:
                flags.extend(["teamWorkKnowledgeV1", "teamWorkLibraryV1", "teamWorkNotebookV1"])
            if evidence:
                flags.append("teamWorkExecutionV1")
            if recovery:
                flags.append("teamWorkReportRecoveryV1")
            if report_policy:
                flags.append("teamWorkReportPolicyV1")
            if artifact:
                flags.append("teamArtifactReadV1")
            if receipts or workspace_runs:
                flags.append("turnReceiptsV1")
            if workspace_runs:
                flags.extend(["teamProjectLifecycleV1", "teamRunV2"])
            if revised:
                flags.extend(["teamProjectOverviewV1", "teamRunRevisionV1"])
            if layout:
                flags.append("teamWorkspaceLayoutV1")
            if verification:
                flags.append("teamRunVerificationV1")
            if experts:
                flags.extend(["agentDefinitionsV1", "agentDefinitionManagementV1", "teamWorkPolicyV1",
                              "agentTurnConfigurationV1", "threadExpertReadWithoutTurnsV1"])
            if metered or executor_preview:
                flags.append("teamWorkExecutorV1")
            if metered:
                flags.append("teamWorkCapacityV1")
            reply = client.call("initialize", protocolVersion="2026-07-27",
                                clientInfo={"name": "project-check", "version": "1"},
                                capabilities={"experimental": dict.fromkeys(flags, True)})
            enabled = reply["capabilities"]["experimental"]
            assert bool(enabled.get("teamWorkCreateV1")) == studio, enabled.get("teamWorkCreateV1")
            assert bool(enabled.get("teamWorkDeferredMembersV1")) == studio
            if scope:
                assert enabled.get("taskSourcesV1")
            if notebook:
                assert bool(enabled.get("teamWorkNotebookV1")) == studio
            if evidence:
                assert enabled.get("teamWorkExecutionV1")
            if recovery:
                assert enabled.get("teamWorkReportRecoveryV1"), "missing report recovery capability"
            if report_policy:
                assert enabled.get("teamWorkReportPolicyV1"), "missing report policy capability"
            if artifact:
                assert enabled.get("teamArtifactReadV1")
            if workspace_runs:
                for flag in ("turnReceiptsV1", "teamProjectLifecycleV1", "teamRunV2"):
                    assert enabled.get(flag), f"missing workspace capability {flag}"
            if revised:
                assert enabled.get("teamProjectOverviewV1") and enabled.get("teamRunRevisionV1")
            if layout:
                assert enabled.get("teamWorkspaceLayoutV1")
            if verification:
                assert enabled.get("teamRunVerificationV1"), "missing verification capability"
            assert enabled.get("continuousWorkReadV1")
            yield client
        finally:
            try:
                proc.stdin.close()
                proc.wait(timeout=10)
            finally:
                watchdog.cancel()
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()


def reject(client, params):
    try:
        client.call("team/work/create", **params)
    except RuntimeError as error:
        assert error.args[0] == "team/work/create"
    else:
        raise AssertionError("invalid project registration accepted")


def create(client, request):
    thread = client.call("thread/start", clientRequestId=request)["thread"]["id"]
    params = {"threadId": thread, "workId": "team-" + request, "requestId": request, "title": request}
    reject(client, {**params, "requestId": "other", "workId": "team-other"})
    work = client.call("team/work/create", **params)
    assert work == client.call("team/work/create", **params)
    reject(client, {**params, "title": "different input"})
    return work


def settled(client, graph):
    return helpers["wait_for"](lambda: client.call("team/read", **graph)["graph"],
                               lambda g: g["state"] != "running", timeout=30)


def check(binary, base, server, deferred):
    helpers["configure"](base, server.server_port)
    sources = ["left", "right", "front", "back"]
    keys = [*sources, "summary"]
    with host(binary, base) as client:
        root = create(client, "project-report")
        members = {} if deferred else {key: create(client, "node-" + key) for key in keys}
        nodes = []
        for key in keys:
            binding = ({"sourceThreadId": "slot-" + key, "workId": "slot-" + key, "scopeRef": "prepare"}
                       if deferred else {"sourceThreadId": members[key]["threadId"], "workId": members[key]["workId"]})
            nodes.append(dict(nodeId=key, **binding, title="Collect " + key,
                              dependsOn=sources if key == "summary" else []))
        request = dict(**root, title="Project report", requestId="save", nodes=nodes)
        saved = client.call("team/plan/save", **request)
        assert saved == client.call("team/plan/save", **request)
        assert not server.requests
        graph = {**root, "graphId": saved["graph"]["graphId"]}
        start = dict(**graph, requestId="start", graphRevision=saved["graph"]["graphRevision"])
        address = dict(**graph, graphRevision=start["graphRevision"])
        brief = dict(**address, requestId="brief", revision=0, change={
            "action": "add", "kind": "material", "title": "Owner brief", "body": "QA_PROJECT_V7"})
        page = client.call("team/notebook/update", **brief)
        assert page == client.call("team/notebook/update", **brief)
        assert page["revision"] == 1 and len(page["notes"]) == 1
        assert client.call("team/read", **graph)["graph"] == saved["graph"]
        started = client.call("team/start", **start)
        result = settled(client, graph)
        assert result["state"] == "waiting_review", result["state"]
        outputs = client.call("team/result/read", **graph)["outputs"]
        assert sorted(o["text"] for o in outputs) == sorted("report-" + key for key in keys)
        assert sorted(role["role_content"](server.requests[-1])["priorReports"]) == sorted(
            [key, "report-" + key] for key in sources)
        approval = client.call("team/review/record", **graph, graphRevision=result["graphRevision"],
                               resultId=result["resultId"], requestId="approve", action="approve")
        assert approval["graph"]["state"] == "completed"
        for body in server.requests:
            assert not body.get("tools")
            assert role["role_content"](body)["projectNotes"]["entries"][0]["excerpt"] == "QA_PROJECT_V7"
        check_thread_visibility(client, root, members)
    with host(binary, base, studio=False) as ordinary:
        assert len(ordinary.call("work/list")["items"]) == 1 + len(members)
    with host(binary, base) as restored:
        check_thread_visibility(restored, root, members)
        for work in [root, *members.values()]:
            restored.call("thread/resume", threadId=work["threadId"])
        completed = restored.call("team/list", **root)["graphs"][0]
        assert completed["state"] == "completed"
        reopened = restored.call("team/notebook/read", **graph, graphRevision=completed["graphRevision"])
        assert reopened["notes"] == page["notes"]
        assert restored.call("team/start", **start)["operation"] == started["operation"]
        assert len(server.requests) == len(keys)
    print(sys.platform, f"member sessions={len(members)}, saved without inference, parallel={len(sources)}, reports={len(keys)}, reviewed, reopened, no replay")


def check_thread_visibility(client, root, members):
    rows = client.call("thread/list", limit=100)["threads"]
    by_id = {row["id"]: row.get("runSummary") or {} for row in rows}
    assert by_id[root["threadId"]].get("teamProjectRecordOnly") is True, by_id[root["threadId"]]
    for member in members.values():
        assert "teamProjectRecordOnly" not in by_id[member["threadId"]]


def start_reports(client, request, dependencies, *, recover=False, metered=False):
    root = create(client, "project-" + request)
    nodes = [
        {"nodeId": key, "title": key, "workId": "slot-" + key, "sourceThreadId": "slot-" + key,
             "scopeRef": "prepare", "dependsOn": previous}
        for key, previous in dependencies.items()
    ]
    draft = client.call("team/plan/save", **root, requestId="save",
                        title=request, nodes=nodes)["graph"]
    graph = dict(**root, graphId=draft["graphId"])
    mode = {"reportRecovery": True} if recover else {}
    if metered:
        mode["executorToken"] = client.call("team/executor/read", **graph)["executor"]["token"]
    client.call("team/start", **graph, requestId="run", graphRevision=draft["graphRevision"], **mode)
    return graph


def check_rolling_reports(binary, base, server):
    helpers["configure"](base, server.server_port)
    server.requests.clear()
    server.release_a = threading.Event()
    server.started_c = threading.Event()
    with host(binary, base) as client:
        dependencies = {"A": [], "B": [], "C": ["B"], "D": ["A", "B"]}
        graph = start_reports(client, "rolling", dependencies)
        try:
            started = server.started_c.wait(10)
            tasks = [role["role_content"](body) for body in server.requests]
            assert started and sorted(t["node"] for t in tasks) == ["A", "B", "C"], (
                "C must start while A is blocked", [t["node"] for t in tasks])
        finally:
            server.release_a.set()
        result = settled(client, graph)
        assert result["state"] == "waiting_review"
        assert len(server.requests) == 4
        for body in server.requests:
            task = role["role_content"](body)
            assert task["priorReports"] == [[key, "report-" + key] for key in dependencies[task["node"]]]
    print("C dispatched with only B while A waited, D dispatched after both A and B")


def check_live_resume(binary, base, server, deferred):
    helpers["configure"](base, server.server_port)
    server.requests.clear()
    server.active, server.counter, server.peak = set(), threading.Lock(), 0
    server.full, server.peer = threading.Event(), threading.Event()
    a, b, c, d = (f"capacity-{key}" for key in "ABCD")
    dependencies = {a: [], b: [], c: [b], d: [a, b]}
    server.gates = {key: threading.Event() for key in dependencies}

    def active():
        with server.counter:
            return set(server.active)

    with host(binary, base, recovery=True, executor_preview=True, report_policy=deferred) as client:
        if deferred:
            graph = start_reports(client, "resume", dependencies, recover=True, metered=True)
        else:
            root = create(client, "project-resume")
            members = {key: create(client, "node-" + key) for key in dependencies}
            nodes = [dict(nodeId=key, title=key, dependsOn=prior,
                          sourceThreadId=members[key]["threadId"], workId=members[key]["workId"])
                     for key, prior in dependencies.items()]
            draft = client.call("team/plan/save", **root, requestId="save", title="resume", nodes=nodes)["graph"]
            graph = dict(**root, graphId=draft["graphId"])
            client.call("team/start", **graph, requestId="run", graphRevision=draft["graphRevision"],
                        reportRecovery=True, executorToken=client.call("team/executor/read", **graph)["executor"]["token"])

        def read():
            return client.call("team/read", **graph)["graph"]

        try:
            helpers["wait_for"](active, lambda running: running == {a, b})
            before = read()
            pause = dict(**graph, action="pause", requestId="pause", graphRevision=before["graphRevision"])
            if deferred:
                # The original start receipt is visible before its attempts.
                # Progress alone cannot invalidate a protective pause.
                assert before["graphRevision"] > 2
                pause["graphRevision"] = 2
                must_refuse(client,"team/control",pause)
                must_refuse(client,"team/control",{**pause,"reportBasis":"0"*64})
                action = [graph["graphId"], "team/start", "run"]
                pause["reportBasis"] = hashlib.sha256(json.dumps(action, separators=(",", ":")).encode()).hexdigest()
            paused = client.call("team/control", **pause)["graph"]
            assert paused["state"] == "paused"
            early_token = client.call("team/executor/read", **graph)["executor"]["token"]
            server.gates[b].set()
            held = helpers["wait_for"](read, lambda g: any(
                row["nodeId"] == b and row["state"] == "verified" for row in g["attempts"]))
            assert held["state"] == "paused" and active() == {a} and len(server.requests) == 2
            params = dict(**graph, action="resume", requestId="continue", reportRecovery=True,
                          graphRevision=held["graphRevision"],
                          executorToken=client.call("team/executor/read", **graph)["executor"]["token"])
            must_refuse(client, "team/control", {**params, "graphRevision": paused["graphRevision"],
                                                "executorToken": early_token})
            must_refuse(client, "team/control", {**params, "executorToken": early_token})
            must_refuse(client, "team/control", {**params, "reportRecovery": False})
            assert read() == held and len(server.requests) == 2
            resumed = client.call("team/control", **params)
            assert resumed["graph"]["state"] == "running"
            assert resumed["graph"]["attempts"] == held["attempts"]
            assert client.call("team/control", **params)["operation"] == resumed["operation"]
            helpers["wait_for"](active, lambda running: running == {a, c})
            if deferred:
                # A stale pause must not affect a new resume of the same graph.
                must_refuse(client, "team/control", {**pause, "requestId":"stale"})
                assert read()["state"] == "running"
            server.gates[a].set()
            helpers["wait_for"](active, lambda running: running == {c, d})
        finally:
            for gate in server.gates.values():
                gate.set()
        done = settled(client, graph)
        assert done["state"] == "waiting_review", done
        assert len(done["attempts"]) == 4 and all(row["generation"] == 1 for row in done["attempts"])
        assert [row["attemptId"] for row in done["attempts"][:2]] == [
            row["attemptId"] for row in before["attempts"]]
        assert client.call("team/control", **params)["operation"] == resumed["operation"]
        payloads = [role["role_content"](body) for body in server.requests]
        assert sorted(p["node"] for p in payloads) == sorted(dependencies)
        for p in payloads:
            assert p["priorReports"] == [[key, key] for key in dependencies[p["node"]]]
    print(json.dumps(dict(scenario="live_resume", deferred=deferred, graphId=graph["graphId"],
                          resume=resumed["operation"], calls=[p["node"] for p in payloads],
                          attempts=[a["attemptId"] for a in done["attempts"]], result=done["state"])))


def check_live_resume_revoked_expert(binary, base, server):
    helpers["configure"](base, server.server_port)
    server.requests.clear()
    server.release_a = threading.Event()
    with host(binary, base, recovery=True, experts=True) as client:
        scope = client.call("agentDefinitions/scope/read")
        _, expert = role["save_expert"](client, scope, role["definition"]("FIRST"), "auditor", version="1")
        root = create(client, "project-recheck-expert")
        nodes = [
            dict(nodeId=key, title=key, workId="slot-" + key, sourceThreadId="slot-" + key,
                 scopeRef="prepare", dependsOn=deps) for key, deps in (("A", []), ("B", ["A"]))
        ]
        nodes[1]["expert"] = expert
        draft = client.call("team/plan/save", **root, requestId="save", title="roles", nodes=nodes)["graph"]
        graph = dict(**root, graphId=draft["graphId"])
        try:
            client.call("team/start", **graph, requestId="run", graphRevision=draft["graphRevision"],
                        reportRecovery=True)
            helpers["wait_for"](lambda: len(server.requests), lambda n: n == 1)
            before = client.call("team/read", **graph)["graph"]
            paused = client.call("team/control", **graph, action="pause", requestId="pause",
                                 graphRevision=before["graphRevision"])["graph"]
            archived = role["expert_call"](client, scope, "archive", "withdraw-auditor",
                                           {"id": expert["id"], "version": expert["version"]})
            assert archived["saved"]["archived"]
            try:
                client.call("team/control", **graph, action="resume", requestId="resume",
                            reportRecovery=True, graphRevision=paused["graphRevision"])
            except RuntimeError as error:
                assert error.args[1] == {"code": -32602, "message": "team_expert_unavailable"}, error
            else:
                raise AssertionError("resume accepted a withdrawn expert")
            assert client.call("team/operation/read", **root, requestId="resume",
                               method="team/control")["operation"] is None
        finally:
            server.release_a.set()
        held = helpers["wait_for"](lambda: client.call("team/read", **graph)["graph"],
                                   lambda g: g["attempts"][0]["state"] == "verified")
        assert held["state"] == "paused" and len(held["attempts"]) == 1
        assert len(server.requests) == 1 and held["attempts"][0]["nodeId"] == "A"
    print("withdrawn expert denied during live resume, original A verified, B not dispatched")


def check_strict_reports(binary, base, server):
    helpers["configure"](base, server.server_port)
    server.requests.clear()
    server.active, server.counter, server.peak = set(), threading.Lock(), 0
    server.full, server.peer = threading.Event(), threading.Event()
    a, b, c, d = (f"capacity-{key}" for key in "ABCD")
    dependencies = {a: [], b: [], c: [b], d: [a, b]}
    server.gates = {key: threading.Event() for key in dependencies}
    server.fail_report = a
    with host(binary, base, recovery=True, report_policy=True) as client:
        root = create(client, "project-strict")
        nodes = [
            dict(nodeId=key, title=key, workId="slot-" + key, sourceThreadId="slot-" + key,
                 scopeRef="prepare", dependsOn=parents) for key, parents in dependencies.items()
        ]
        draft = client.call("team/plan/save", **root, requestId="save", title="strict", nodes=nodes)["graph"]
        graph = dict(**root, graphId=draft["graphId"])
        start = dict(**graph, graphRevision=draft["graphRevision"], requestId="run",
                     reportRecovery=True, strict=True)
        try:
            must_refuse(client, "team/start", {**start, "reportRecovery": False})
            assert not server.requests
            assert client.call("team/start", **start)["graph"]["strict"]
            must_refuse(client, "team/start", {**start, "strict": False})
            helpers["wait_for"](lambda: len(server.requests), lambda n: n == 2)
            server.gates[a].set()
            def read():
                return client.call("team/read", **graph)["graph"]
            early = helpers["wait_for"](read, lambda g: g["state"] == "paused")
            assert next(row for row in early["attempts"] if row["nodeId"] == a)["reportFailure"] == "truncated"
            server.gates[b].set()
            held = helpers["wait_for"](read, lambda g: any(
                row["nodeId"] == b and row["state"] == "verified" for row in g["attempts"]))
            assert held["state"] == "paused" and held["strict"] and len(server.requests) == 2
        finally:
            server.fail_report = None
            for gate in server.gates.values():
                gate.set()
    resume = dict(**graph, graphRevision=held["graphRevision"], requestId="resume",
                  action="resume", reportRecovery=True)
    with host(binary, base, recovery=True) as legacy:
        legacy.call("thread/resume", threadId=root["threadId"])
        assert "strict" not in legacy.call("team/read", **graph)["graph"]
        assert "strict" not in legacy.call("team/list", **root)["graphs"][0]
        must_refuse(legacy, "team/control", resume)
        must_refuse(legacy, "team/control", {**resume, "strict": True})
        assert len(server.requests) == 2
    with host(binary, base, recovery=True, report_policy=True) as client:
        client.call("thread/resume", threadId=root["threadId"])
        assert client.call("team/read", **graph)["graph"] == held
        must_refuse(client, "team/control", {**resume, "strict": False})
        must_refuse(client, "team/control", {**resume, "strict": True, "graphRevision": early["graphRevision"]})
        receipt = client.call("team/control", **resume, strict=True)["operation"]
        failed = settled(client, graph)
        assert failed["state"] == "failed" and failed["strict"]
        assert client.call("team/control", **resume, strict=True)["operation"] == receipt
        tasks = [role["role_content"](body) for body in server.requests]
        assert len(tasks) == 3 and tasks[-1]["node"] == c and tasks[-1]["priorReports"] == [[b, b]]
        first = next(row for row in failed["attempts"] if row["nodeId"] == a)
        retry = dict(**graph, graphRevision=failed["graphRevision"], requestId="retry",
                     nodeId=a, attemptId=first["attemptId"], reportRecovery=True)
        must_refuse(client, "team/retry", retry)
        must_refuse(client, "team/retry", {**retry, "strict": False})
        receipt = client.call("team/retry", **retry, strict=True)["operation"]
        done = settled(client, graph)
        assert done["state"] == "waiting_review" and done["strict"]
        assert client.call("team/retry", **retry, strict=True)["operation"] == receipt
        tasks = [role["role_content"](body) for body in server.requests]
        assert [t["node"] for t in tasks[2:]] == [c, a, d]
        assert tasks[-1]["priorReports"] == [[a, a], [b, b]]
        assert [row["generation"] for row in done["attempts"] if row["nodeId"] == a] == [1, 2]
    print(json.dumps(dict(scenario="strict_resume", graphId=graph["graphId"], retry=receipt,
                          calls=[t["node"] for t in tasks], attempts=[a["attemptId"] for a in done["attempts"]],
                          legacyDowngradeDenied=True, result=done["state"])))


def check_recovery(binary, base, server, fault):
    helpers["configure"](base, server.server_port)
    server.requests.clear()
    server.fault = fault
    server.truncated_node = "verify" if fault == "truncated" else None
    with host(binary, base, recovery=True, evidence=True) as client:
        graph = start_reports(client, fault, {"collect": [], "verify": ["collect"], "deliver": ["verify"]},
                              recover=True)
        result = settled(client, graph)
        assert result["state"] == "failed" and not result.get("resultId"), result
        first, second = result["attempts"]
        assert first["state"] == "verified"
        assert second["state"] == "failed" and second["reportFailure"] == fault, second
        assert [role["role_content"](b)["node"] for b in server.requests] == ["collect", "verify"]
    server.fault = server.truncated_node = None
    with host(binary, base, recovery=True, evidence=True) as restored:
        restored.call("thread/resume", threadId=graph["threadId"])
        assert restored.call("team/read", **graph)["graph"] == result
        retry = dict(**graph, requestId="retry-one", reportRecovery=True, nodeId="verify", attemptId=second["attemptId"],
                     graphRevision=result["graphRevision"])
        receipt = restored.call("team/retry", **retry)["operation"]
        done = settled(restored, graph)
        assert done["state"] == "waiting_review", done
        original, superseded, new, last = done["attempts"]
        assert original == first and superseded["state"] == "superseded"
        assert superseded["reportFailure"] == fault
        assert new["generation"] == 2 and new["attemptId"] != second["attemptId"]
        assert new["state"] == last["state"] == "verified"
        assert restored.call("team/retry", **retry)["operation"] == receipt
        assert {o["nodeId"]: o["text"] for o in restored.call("team/result/read", **graph)["outputs"]} == REPORTS
        tasks = [role["role_content"](b) for b in server.requests]
        assert [t["node"] for t in tasks] == ["collect", "verify", "verify", "deliver"]
        assert tasks[1] == tasks[2] and tasks[3]["priorReports"] == [["verify", REPORTS["verify"]]]
    print(f"{fault} rejected, verified predecessor preserved, explicit retry generation=2, duplicate sends=0")


def check_shared_capacity(binary, base, server):
    helpers["configure"](base, server.server_port)
    server.requests.clear()
    server.active, server.counter, server.peak = set(), threading.Lock(), 0
    server.full, server.peer = threading.Event(), threading.Event()
    first = {f"capacity-a{i}": [] for i in range(5)}
    second = {f"capacity-b{i}": [] for i in range(2)}
    server.gates = {key: threading.Event() for key in [*first, *second]}
    with host(binary, base) as client:
        try:
            a = start_reports(client, "first", first)
            assert server.full.wait(10)
            b = start_reports(client, "second", second)
            assert len(server.requests) == 4
            server.gates["capacity-a1"].set()
            assert server.peer.wait(10), "the waiting project did not receive the next free slot"
            assert len(server.requests) == 5
            assert role["role_content"](server.requests[-1])["node"].startswith("capacity-b")
        finally:
            for gate in server.gates.values():
                gate.set()
        for graph in (a, b):
            result = settled(client, graph)
            assert result["state"] == "waiting_review", result
        assert sorted(role["role_content"](b)["node"] for b in server.requests) == sorted(server.gates)
        assert server.peak == 4
    print("two projects shared four slots, waiting peer received first free slot, 7 unique sends")


def check_bound_recovery(binary, base, server):
    helpers["configure"](base, server.server_port)
    server.requests.clear()
    server.truncated_node = "verify"
    with host(binary, base, recovery=True) as client:
        root = create(client, "project-bound")
        prior = create(client, "node-bound")
        node = {"nodeId": "verify", "title": "Verify", "dependsOn": [],
                "sourceThreadId": prior["threadId"], "workId": prior["workId"]}
        draft = client.call("team/plan/save", **root, title="Existing member", requestId="save",
                            nodes=[node])["graph"]
        graph = dict(**root, graphId=draft["graphId"])
        client.call("team/start", **graph, requestId="start", graphRevision=draft["graphRevision"],
                    reportRecovery=True)
        failed = settled(client, graph)
        assert failed["state"] == "failed", failed["state"]
        attempt, = failed["attempts"]
        assert attempt["reportFailure"] == "truncated" and len(server.requests) == 1
    server.truncated_node = None
    with host(binary, base, recovery=True) as client:
        for row in (root, prior):
            client.call("thread/resume", threadId=row["threadId"])
        client.call("team/retry", **graph, requestId="retry", graphRevision=failed["graphRevision"],
                    nodeId="verify", attemptId=attempt["attemptId"], reportRecovery=True)
        done = settled(client, graph)
        assert done["state"] == "waiting_review", done
        assert [a["state"] for a in done["attempts"]] == ["superseded", "verified"]
        assert done["attempts"][1]["generation"] == 2 and len(server.requests) == 2
        assert len(client.call("work/list")["items"]) == 2
    print("pre-bound Studio reader recovered with the original member, two generations, no new conversation")


def check_failed_meter(binary, base, server):
    helpers["configure"](base, server.server_port)
    server.requests.clear()
    server.truncated_node, server.metered = "verify", True
    try:
        with host(binary, base, recovery=True, metered=True) as client:
            graph = start_reports(client, "metered", {"verify": []}, recover=True, metered=True)
            failed = settled(client, graph)
            assert failed["state"] == "failed" and len(server.requests) == 1
            prior = client.call("team/capacity/read", **graph)["capacity"]
            assert prior["project"]["active"] == 0 and prior["project"]["used"] == 1
            attempt = failed["attempts"][0]
            meter, = prior["meters"]
            assert meter["attemptId"] == attempt["attemptId"]
            assert meter["usage"] == {"inputTokens": 100, "outputTokens": 11}
            assert meter["estimatedMicros"] is None
        with host(binary, base, recovery=True, metered=True) as restored:
            restored.call("thread/resume", threadId=graph["threadId"])
            assert restored.call("team/capacity/read", **graph)["capacity"] == prior
            for generation in (2, 3):
                token = restored.call("team/executor/read", **graph)["executor"]["token"]
                request = dict(**graph, nodeId="verify", attemptId=attempt["attemptId"],
                               graphRevision=failed["graphRevision"], requestId=f"generation-{generation}",
                               reportRecovery=True, executorToken=token)
                if generation == 3:
                    must_refuse(restored, "team/retry", request)
                    break
                restored.call("team/retry", **request)
                failed = settled(restored, graph)
                attempt = failed["attempts"][-1]
                assert attempt["generation"] == generation and attempt["state"] == "failed"
            final = restored.call("team/capacity/read", **graph)["capacity"]
            assert final["project"]["active"] == 0 and final["project"]["used"] == 2
            assert len(final["meters"]) == 2 and meter in final["meters"]
            assert len(server.requests) == 2
    finally:
        server.truncated_node, server.metered = None, False
    print("failed report usage persisted, two attempts charged to budget, third request denied")


def check_interrupted(binary, base, server):
    helpers["configure"](base, server.server_port)
    server.requests.clear()
    server.cut_stream = True
    try:
        with host(binary, base, recovery=True, evidence=True) as client:
            graph = start_reports(client, "cut", {"verify": [], "deliver": ["verify"]}, recover=True)
            current = settled(client, graph)
            assert current["state"] == "needs_reconciliation"
            attempt, = current["attempts"]
            assert attempt["state"] == "uncertain" and attempt["uncertainty"] == "stream_interrupted"
            stop = dict(**graph, action="stop", requestId="stop", graphRevision=current["graphRevision"])
            stopped = client.call("team/control", **stop)["operation"]
            assert client.call("team/control", **stop)["operation"] == stopped
            assert len(server.requests) == 1
    finally:
        server.cut_stream = False
    with host(binary, base, recovery=True, evidence=True) as restored:
        restored.call("thread/resume", threadId=graph["threadId"])
        graph_after = restored.call("team/read", **graph)["graph"]
        assert graph_after["state"] == "needs_reconciliation" and graph_after["stopRequested"]
        assert graph_after["attempts"] == current["attempts"]
        try:
            restored.call("team/retry", **graph, requestId="no-replay", reportRecovery=True, nodeId="verify",
                          attemptId=attempt["attemptId"], graphRevision=graph_after["graphRevision"])
        except RuntimeError as error:
            assert error.args[0] == "team/retry"
        else:
            raise AssertionError("unknown attempt replay accepted")
    with host(binary, base, evidence=True) as legacy:
        old = legacy.call("team/read", **graph)["graph"]
        assert "stopRequested" not in old and old["attempts"] == current["attempts"]
    assert len(server.requests) == 1
    print("stream interrupted, stop acknowledged and recovered, original attempt fenced, duplicate sends=0")


def must_refuse(client, method, params):
    try:
        client.call(method, **params)
    except RuntimeError as error:
        assert error.args[0] == method
    else:
        raise AssertionError(f"unexpected acceptance of {method}")


def check_artifact(client, ref, graph, review):
    first = graph["attempts"][0]
    address = dict(**ref, graphRevision=graph["graphRevision"],
                   nodeId=first["nodeId"], attemptId=first["attemptId"], generation=first["generation"])
    text = REPORTS[first["nodeId"]]
    digest = hashlib.sha256(text.encode()).hexdigest()
    response = client.call("team/artifact/read", **address)
    assert set(response) == {"graph", "artifact"}
    assert response["graph"]["graphRevision"] == graph["graphRevision"]
    assert response["artifact"] == {"nodeId": first["nodeId"], "attemptId": first["attemptId"],
                                        "generation": 1, "text": text, "sha256": digest, "review": review, "integrity": "verified"}
    assert client.call("team/artifact/read", **address, expectedSha256=digest) == response
    for changed in [{"generation": 2}, {"expectedSha256": "0" * 64},
                    {"nodeId": "verify"}, {"graphRevision": 1}, {"action": "approve"}]:
        must_refuse(client, "team/artifact/read", {**address, **changed})
    if review != "approved":
        must_refuse(client, "team/result/read", ref)
        must_refuse(client, "team/review/record",
                    dict(**ref, graphRevision=graph["graphRevision"], resultId=digest,
                         action="approve", requestId="forbidden"))
    return address


def check_report_limit(binary, base, server, model_limit, truncated):
    helpers["configure"](base, server.server_port)
    settings = base / "profile/settings.json"
    config = json.loads(settings.read_text())
    model = config["providers"]["fixture"]
    if model_limit is None:
        model.pop("max_output_tokens", None)
    else:
        model["max_output_tokens"] = model_limit
    settings.write_text(json.dumps(config))
    server.requests.clear()
    server.truncated_node = "verify" if truncated else None
    assert all(len(text.encode("utf-8")) > 8192 for text in REPORTS.values())
    keys = list(REPORTS)
    nodes = [
        {"nodeId": key, "title": key, "workId": "slot-" + key, "sourceThreadId": "slot-" + key,
             "scopeRef": "prepare", "dependsOn": [keys[i - 1]] if i else []}
        for i, key in enumerate(keys)
    ]
    with host(binary, base, evidence=True, artifact=True) as client:
        root = create(client, "project-long-report")
        draft = client.call("team/plan/save", **root, requestId="save",
                            title="Chinese reports", nodes=nodes)["graph"]
        graph = dict(**root, graphId=draft["graphId"])
        client.call("team/start", **graph, requestId="run", graphRevision=draft["graphRevision"])
        result = settled(client, graph)
        sent = [body.get("max_tokens") for body in server.requests]
        expected = min(model_limit, 8192) if model_limit is not None else 8192
        assert sent == [expected] * (2 if truncated else 3), (sent, expected, result["state"])
        for index, body in enumerate(server.requests):
            task = role["role_content"](body)
            assert task["node"] == keys[index]
            previous = keys[index - 1] if index else None
            assert task["priorReports"] == ([[previous, REPORTS[previous]]] if previous else [])
        if truncated:
            assert result["state"] == "needs_reconciliation" and not result.get("resultId")
            first, second = result["attempts"]
            assert first["state"] == "verified" and second["state"] == "uncertain"
            assert second["uncertainty"] == "invalid_output"
            check_artifact(client, graph, result, "unreviewed")
            assert len(server.requests) == 2
            print(f"max_tokens={expected}, length rejected, prior report readable, downstream requests=0")
            return
        assert result["state"] == "waiting_review" and result["resultId"]
        outputs = client.call("team/result/read", **graph)["outputs"]
        assert len(outputs) == len(REPORTS)
        assert {item["nodeId"]: item["text"] for item in outputs} == REPORTS
        reject_report = model_limit == 8192
        action = "reject" if reject_report else "approve"
        accepted = client.call("team/review/record", **graph, requestId="decision", action=action,
                               graphRevision=result["graphRevision"], resultId=result["resultId"])
        assert accepted["graph"]["state"] == ("stopped" if reject_report else "completed")
    with host(binary, base, artifact=True) as restored:
        restored.call("thread/resume", threadId=root["threadId"])
        replay = restored.call("team/read", **graph)["graph"]
        assert replay == accepted["graph"]
        address = check_artifact(restored, graph, replay, "rejected" if reject_report else "approved")
        if not reject_report:
            assert restored.call("team/result/read", **graph)["outputs"] == outputs
    with host(binary, base) as old:
        must_refuse(old, "team/artifact/read", address)
        assert old.call("team/read", **graph)["graph"] == replay
        assert len(server.requests) == len(REPORTS)
    sizes = [len(text.encode("utf-8")) for text in REPORTS.values()]
    print(f"max_tokens={expected}, report bytes={sizes}, full handoff, {action} and reopened")


def check_draft_downgrade(binary, legacy, base, server):
    # A newly displayed timestamp must not change the strict v2/v3 ledger.
    # Use an actual earlier executable rather than its current decoder.
    case = base / "draft-only"
    case.mkdir(mode=0o700)
    helpers["configure"](case,server.server_port)
    server.requests.clear()
    with host(binary,case,workspace_runs=True,revised=True) as current:
        root = create(current,"project-draft")
        nodes = [{"nodeId":"collect","title":"collect","workId":"slot-collect",
                  "sourceThreadId":"slot-collect","scopeRef":"prepare","dependsOn":[]}]
        saved = current.call("team/plan/save", **root, requestId="save", title="draft", nodes=nodes)["graph"]
        page = current.call("team/project/overview", **root, projects=[root])
        assert page["items"][0]["mode"]=="draft" and page["items"][0]["updatedAtMs"]>0
    with host(legacy,case) as old:
        old.call("thread/resume",threadId=root["threadId"])
        assert old.call("team/read",**root,graphId=saved["graphId"])["graph"]==saved
        assert any(r["workId"]==root["workId"] for r in old.call("work/list")["items"])
    assert server.requests == []
    print("previous CLI reopens the unlaunched draft and work inventory; zero provider requests")


def check_upgrade(binary, legacy, base, server):
    check_draft_downgrade(binary,legacy,base,server)
    dependencies = {"collect": [], "verify": ["collect"], "deliver": ["verify"]}
    for origin, recover in ((legacy, False), (binary, True)):
        case = base / ("known" if recover else "uncertain")
        case.mkdir(mode=0o700)
        helpers["configure"](case, server.server_port)
        server.requests.clear()
        server.truncated_node = "verify"
        with host(origin, case, evidence=True, recovery=recover) as client:
            graph = start_reports(client, "compatibility", dependencies, recover=recover)
            initial = settled(client, graph)
            assert initial["state"] == ("failed" if recover else "needs_reconciliation")
            verify = initial["attempts"][1]
            assert len(server.requests) == 2
        server.truncated_node = None
        with host(binary, case, evidence=True, recovery=True) as reader:
            reader.call("thread/resume", threadId=graph["threadId"])
            assert reader.call("team/read", **graph)["graph"] == initial
            retry = dict(**graph, nodeId="verify", attemptId=verify["attemptId"], requestId="retry",
                         reportRecovery=True, graphRevision=initial["graphRevision"])
            if recover:
                reader.call("team/retry", **retry)
                final = settled(reader, graph)
                assert final["state"] == "waiting_review"
            else:
                must_refuse(reader, "team/retry", retry)
                reader.call("team/control", **graph, action="stop", requestId="stop",
                            graphRevision=initial["graphRevision"])
                final = reader.call("team/read", **graph)["graph"]
                assert final["stopRequested"] and final["attempts"] == initial["attempts"]
        with host(legacy, case, evidence=True) as old_reader:
            observed = old_reader.call("team/read", **graph)["graph"]
            assert observed["state"] == final["state"]
            assert observed["graphRevision"] == final["graphRevision"]
            assert "stopRequested" not in observed and all(
                "reportFailure" not in a for a in observed["attempts"])
            if recover:
                outputs = old_reader.call("team/result/read", **graph)["outputs"]
                assert {o["nodeId"]: o["text"] for o in outputs} == REPORTS
            else:
                assert observed["attempts"] == initial["attempts"]
        assert len(server.requests) == (4 if recover else 2)
    print("old interruption preserved, old binary reopened stopped and retried graphs, no implicit replay")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--legacy-binary", type=Path, help="Also verify upgrade and old-reader compatibility")
    args = parser.parse_args()
    if not __debug__:
        parser.error("enable assertions")
    with tempfile.TemporaryDirectory(prefix="kcproj-") as directory, ThreadingHTTPServer(
        ("127.0.0.1", 0), Provider
    ) as provider:
        provider.requests = []
        provider.rendezvous = threading.Barrier(4)
        worker = threading.Thread(target=provider.serve_forever, args=(0.05,))
        worker.start()
        try:
            binary = args.binary.resolve(strict=True)
            if args.legacy_binary:
                legacy = args.legacy_binary.resolve(strict=True)
                assert not legacy.samefile(binary), "a distinct prior executable is required"
                check_upgrade(binary, legacy, Path(directory).resolve(), provider)
            base = Path(directory).resolve() / "rolling"
            base.mkdir(mode=0o700)
            check_rolling_reports(binary, base, provider)
            for deferred in (True, False):
                base = Path(directory).resolve() / f"resume-{deferred}"
                base.mkdir(mode=0o700)
                check_live_resume(binary, base, provider, deferred)
            base = Path(directory).resolve() / "resume-revoked"
            base.mkdir(mode=0o700)
            check_live_resume_revoked_expert(binary, base, provider)
            base = Path(directory).resolve() / "strict"
            base.mkdir(mode=0o700)
            check_strict_reports(binary, base, provider)
            base = Path(directory).resolve() / "capacity"
            base.mkdir(mode=0o700)
            check_shared_capacity(binary, base, provider)
            base = Path(directory).resolve() / "bound"
            base.mkdir(mode=0o700)
            check_bound_recovery(binary, base, provider)
            base = Path(directory).resolve() / "metered"
            base.mkdir(mode=0o700)
            check_failed_meter(binary, base, provider)
            for fault in ("truncated", "empty", "tool_request", "output_too_large"):
                base = Path(directory).resolve() / fault
                base.mkdir(mode=0o700)
                check_recovery(binary, base, provider, fault)
            base = Path(directory).resolve() / "cut"
            base.mkdir(mode=0o700)
            check_interrupted(binary, base, provider)
            for limit, truncated in [(16384, False), (4096, False), (8192, False), (None, True)]:
                base = Path(directory).resolve() / f"report-{limit}-{truncated}"
                base.mkdir(mode=0o700)
                check_report_limit(binary, base, provider, limit, truncated)
            for deferred in (True, False):
                base = Path(directory).resolve() / ("deferred" if deferred else "legacy")
                base.mkdir(mode=0o700)
                provider.requests.clear()
                check(binary, base, provider, deferred)
        finally:
            provider.shutdown()
            worker.join()
