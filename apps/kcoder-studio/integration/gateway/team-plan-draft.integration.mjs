import assert from "node:assert/strict";
import { chmod, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { startApprovalModelFixture } from "../../e2e/harness/approval-model.mjs";
import {
  startGateway,
  waitForGatewayRpcToken,
} from "../../e2e/harness/gateway.mjs";
import {
  closeRpcAndWait,
  gatewayRpcUrl,
  initializeRpc,
  isTurnCompletion,
  openRpc,
} from "../../e2e/harness/rpc.mjs";
import {
  repoRoot,
  requireExecutable,
  runIntegration,
  waitFor,
} from "../../e2e/harness/run-context.mjs";
import { materializeWorkspace } from "../../e2e/harness/workspace-fixture.mjs";
import { login } from "../../e2e/harness/http.mjs";

function scopedUrl(gateway, token, workspace) {
  const url = new URL(gatewayRpcUrl(gateway, "local", token));
  url.searchParams.set("workspace", workspace);
  return url.href;
}

async function inspectFromPhone(context, gateway, ref, workspace) {
  assert.equal(new URL(gateway.baseUrl).hostname, "127.0.0.1");
  const paired = await fetch(gateway.baseUrl + "/api/mobile/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: gateway.authToken,
      durableDeviceAuthorization: true,
      deviceLabel: "Owned mobile review",
    }),
  });
  assert.equal(paired.status, 200);
  const device = await paired.json();
  for (const field of ["accessToken", "refreshToken", "rpcToken"]) {
    assert.ok(typeof device[field] === "string" && device[field].length > 0);
    context.registerSecret(device[field]);
  }
  context.addCleanup("revoke mobile review fixture", async () => {
    const response = await fetch(gateway.baseUrl + "/api/mobile/session", {
      method: "DELETE",
      headers: { authorization: "Bearer " + device.accessToken },
    });
    assert.ok([200, 204, 401].includes(response.status));
  });
  const phone = await openRpc(scopedUrl(gateway, device.rpcToken, workspace), {
    headers: { Authorization: "Bearer " + device.accessToken },
  });
  context.addCleanup("close mobile review", () => closeRpcAndWait(phone));
  const caps = await initializeRpc(phone, "mobile-review-client", {
    continuousWorkReadV1: true,
    teamWorkReadV1: true,
    teamWorkReviewV1: true,
    teamDeviceReviewV1: true,
    teamArtifactReadV1: true,
  });
  assert.equal(caps.capabilities.experimental.teamWorkReadV1, true);
  assert.equal(caps.capabilities.experimental.teamWorkReviewV1, true);
  assert.equal(caps.capabilities.experimental.teamDeviceReviewV1, true);
  await phone.request("thread/resume", { threadId: ref.threadId });
  assert.equal(caps.capabilities.experimental.teamArtifactReadV1, true);
  const { graph } = await phone.request("team/read", ref);
  const { nodeId, attemptId, generation } = graph.attempts[0];
  const single = await phone.request("team/artifact/read", {
    ...ref, graphRevision: graph.graphRevision, nodeId, attemptId, generation,
  });
  assert.equal(single.artifact.integrity, "verified");
  assert.equal(single.artifact.review, "unreviewed");
  assert.equal(single.outputs, undefined);
  const choice = {
    ...ref,
    resultId: graph.resultId,
    graphRevision: graph.graphRevision,
    action: "approve",
  };
  await assert.rejects(phone.request("team/review/challenge", choice), { rpcCode: -32602 });
  const result = await phone.request("team/result/read", ref);
  assert.equal(result.graph.state, "waiting_review");
  assert.equal(result.outputs.length, 4);
  assert.equal(single.artifact.text, result.outputs.find(row => row.attemptId === attemptId).text);
  const method = "team/review/record";
  await assert.rejects(
    phone.request(method, { ...choice, requestId: "no-confirmation" }),
    { rpcCode: -32602 },
  );
  const { reviewChallenge } = await phone.request(
    "team/review/challenge",
    choice,
  );
  assert.ok(reviewChallenge);
  const confirmed = await fetch(
    gateway.baseUrl + "/api/mobile/session/refresh",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId: device.deviceId,
        refreshToken: device.refreshToken,
        reviewChallenge,
      }),
    },
  );
  assert.equal(confirmed.status, 200);
  const approval = await confirmed.json();
  assert.deepEqual(Object.keys(approval), ["requestId"]);
  const submitted = await phone.request(method, { ...choice, ...approval });
  assert.equal(submitted.graph.state, "completed");
  await assert.rejects(phone.request(method, { ...choice, ...approval }), {
    rpcCode: -32602,
  });
  const received = await phone.request("team/operation/read", {
    threadId: ref.threadId,
    workId: ref.workId,
    method,
    ...approval,
  });
  assert.deepEqual(received.operation, submitted.operation);
}

async function hostedApproval(context, gateway, cookie, workspace, rpc, capabilities, model) {
  const key = "project-approval";
  const { thread } = await rpc.request("thread/start", { clientRequestId: key });
  const root = { threadId: thread.id, workId: "team-" + key };
  await rpc.request("team/work/create", { ...root, requestId: key, title: "Operator check" });
  const { graph } = await rpc.request("team/plan/save", {
    ...root, title: "Operator check", requestId: "save", nodes: [{
      nodeId: "write", sourceThreadId: "slot-write", workId: "slot-write",
      dependsOn: [], scopeRef: "prepare", title: "Write one fixture",
    }],
  });
  const ref = { ...root, graphId: graph.graphId };
  await rpc.request("team/run/start", {
    ...ref, graphRevision: graph.graphRevision, requestId: "run", confirmed: true, strict: false, english: true,
  });
  const member = await waitFor(async () => {
    const status = await rpc.request("team/run/read", ref);
    const row = status.members[0];
    return row.state === "running" && row.turnId && model.requests.length === 1 && row;
  }, 15000, "member turn before opening member conversation");
  await waitFor(async () => {
    const resources = await rpc.request("server/resources/read");
    return resources.activity.pendingApprovals === 1;
  }, 12000, "one pending Native approval before member resume");
  const path = resolve(workspace, "owned-check.txt");
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.equal(rpc.messages().some(m => m.method === "approval/request"), false);
  const detached = context.variantId === "hosted-disconnect";
  const instance = (await rpc.request("server/resources/read")).instanceId;
  if (detached) await closeRpcAndWait(rpc);
  const leaf = await openRpc(scopedUrl(gateway, "cookie-auth", workspace), {
    headers: { Origin: gateway.baseUrl, Cookie: cookie },
  });
  context.addCleanup("close member approval client", () => closeRpcAndWait(leaf));
  await initializeRpc(leaf, "team-member", capabilities);
  if (detached) {
    await waitFor(async () => {
      const resources = await leaf.request("server/resources/read");
      assert.equal(resources.instanceId, instance);
      return resources.activity.pendingApprovals === 0 && resources.activity.runningTurns === 0;
    }, 15000, "owner disconnect settled the original approval");
    await leaf.request("thread/resume", { threadId: member.threadId });
    const { receipt } = await leaf.request("turn/receipt/read", {
      threadId: member.threadId, clientMessageId: `project-member-${graph.graphId}-${member.threadId}`,
    });
    assert.equal(receipt.turnId, member.turnId);
    assert.ok(["interrupted", "completed", "failed"].includes(receipt.status));
    assert.ok(!leaf.messages().some(m => m.method === "approval/request"));
    await assert.rejects(readFile(path), { code: "ENOENT" });
    assert.ok(model.requests.length <= 2);
    return { pendingBeforeDisconnect: true, noAutomaticApproval: true, sameHost: true,
      lateApprovalCount: 0, status: receipt.status, modelRequests: model.requests.length, paidCalls: 0 };
  }
  await leaf.request("thread/resume", { threadId: member.threadId });
  const question = await leaf.waitFor(m => m.method === "approval/request", 12000, "original member approval");
  const { threadId, turnId, approvalId } = question.params;
  assert.equal(threadId, member.threadId);
  assert.equal(turnId, member.turnId);
  assert.equal(question.params.action.path, "owned-check.txt");
  await assert.rejects(readFile(path), { code: "ENOENT" });
  leaf.respond(question.id, { threadId, turnId, approvalId, decision: "accept" });
  const settled = await waitFor(async () => {
    const status = await rpc.request("team/run/read", ref);
    return status.state === "completed" && status;
  }, 15000, "approved member completion");
  assert.equal(settled.members[0].turnId, turnId);
  assert.equal(await readFile(path, "utf8"), "authorized");
  assert.equal(model.requests.length, 2);
  assert.equal(leaf.messages().filter(m => m.method === "approval/request").length, 1);
  assert.equal(rpc.messages().some(m => m.method === "approval/request"), false);
  return { pendingBeforeResume: true, ownerOnly: true, approvalCount: 1, modelRequests: model.requests.length, paidCalls: 0 };
}

await runIntegration(
  import.meta.url,
  {
    testId: "team-plan-four-node-draft",
    tier: "full-integration",
    modelPolicy:
      "Model-independent Gateway and app-server protocol with an isolated loopback SSE fixture and owned workspace.",
  },
  async (context) => {
    const binary = await requireExecutable(
      process.env.KCODER_E2E_KCODER_BIN ||
        resolve(repoRoot, "target/debug/kcoder"),
      "KCoder",
    );
    const { path: workspace } = await materializeWorkspace(context, "minimal", {
      instanceId: "team-draft",
    });
    const hosted = ["hosted-approval", "hosted-disconnect"].includes(context.variantId);
    const model = await startApprovalModelFixture(context, {
      responseSteps: ({ body, requestNumber }) => {
        if (
          body.messages.some((message) => message.role === "tool") ||
          !body.tools?.length
        )
          return [
            { delta: { role: "assistant", content: "Recorded." } },
            { finishReason: "stop" },
          ];
        return [
          {
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `goal-${requestNumber}`,
                  type: "function",
                  function: {
                    name: hosted ? "write" : "CreateGoal",
                    arguments: JSON.stringify(hosted ? { file_path: "owned-check.txt", content: "authorized" } : {
                      objective: `Examine fixture ${requestNumber}`,
                    }),
                  },
                },
              ],
            },
          },
          { finishReason: "tool_calls" },
        ];
      },
    });
    assert.equal(new URL(model.baseUrl).hostname, "127.0.0.1");
    await context.writeStateJson("profile/settings.json", {
      active_provider: "fixture",
      model: "fixture",
      permission_mode: hosted ? "ask" : "bypass",
      history_enabled: true,
      max_retries: 0,
      goal_max_auto_continuations: 0,
      session_memory: { enabled: false },
      continuous_work: { dispatch_enabled: false },
      providers: {
        fixture: {
          api_format: "openai_chat_completions",
          authentication: { mode: "none" },
          endpoint: model.baseUrl,
          default_model: "fixture",
          context_window_tokens: 128000,
          max_output_tokens: 4096,
          output_headroom_tokens: 8192,
          no_proxy: true,
          discover_models: false,
        },
      },
    });
    await context.writeStateJson("profile/trusted-folders.json", {
      trusted: [workspace],
      never: [],
    });
    const profile = context.pathInState("profile");
    if (process.platform === "linux") await chmod(profile, 0o700);
    const serversFile = await context.writeStateJson("servers.json", [
      {
        id: "local",
        label: "Team draft",
        transport: "local",
        command: binary,
        workspace,
      },
    ]);
    const variant = process.env.KCODER_E2E_VARIANT_ID ?? "default";
    const deviceReview = variant === "device-review";
    const oldGateway = ["old-gateway", "old-pair"].includes(variant);
    const oldHost = ["old-native", "old-pair"].includes(variant);
    if (oldGateway)
      assert.ok(
        process.env.KCODER_E2E_GATEWAY_ROOT,
        "provide an isolated legacy Gateway source",
      );
    if (oldHost)
      assert.ok(
        process.env.KCODER_E2E_KCODER_BIN,
        "provide an explicitly selected older CLI",
      );
    const gateway = await startGateway(context, {
      workspace,
      serversFile,
      kcoderBin: binary,
      auth: deviceReview || hosted,
      ...(oldGateway
        ? { gatewayRoot: process.env.KCODER_E2E_GATEWAY_ROOT }
        : {}),
      env: {
        KCODER_CONFIG_DIR: profile,
        ...(hosted ? { KCODER_HOME: profile } : { KCODER_TEAM_PILOT: "1" }),
        RUST_LOG: "warn",
        ...(deviceReview ? { KCODER_TEAM_DEVICE_REVIEW_PILOT: "1" } : {}),
      },
    });
    const cookie = deviceReview || hosted
      ? await login(gateway.baseUrl, gateway.authToken)
      : undefined;
    if (cookie) context.registerSecret(cookie);
    const rpc = cookie
      ? await openRpc(scopedUrl(gateway, "cookie-auth", workspace), {
          headers: { Origin: gateway.baseUrl, Cookie: cookie },
        })
      : await openRpc(
          gatewayRpcUrl(
            gateway,
            "local",
            await waitForGatewayRpcToken(context, gateway),
          ),
        );
    context.addCleanup("close isolated team draft client", () =>
      closeRpcAndWait(rpc),
    );
    const capabilities = {
      continuousWorkReadV1: true,
      ...(variant === "old-client"
        ? {}
        : {
            teamWorkReadV1: true,
            teamWorkPlanV1: true,
            teamWorkRunV1: true,
            teamWorkPolicyV1: true,
            teamWorkEventsV1: true,
            teamWorkReviewV1: true,
            teamWorkExecutionV1: true,
            teamWorkCompletionV1: true,
            ...(hosted ? { teamWorkPrepareV1: true, teamWorkCreateV1: true, teamWorkDeferredMembersV1: true,
              teamRunV2: true, turnReceiptsV1: true, threadCreationReceiptsV1: true } : {}),
            ...(deviceReview ? { teamWorkExecutorV1: true } : {}),
          }),
    };
    const init = await initializeRpc(rpc, "team-plan-draft", capabilities);
    if (oldGateway || oldHost || variant === "old-client") {
      for (const key of [
        "teamWorkReadV1",
        "teamWorkRunV1",
        "teamWorkPolicyV1",
        "teamWorkCompletionV1",
        "teamWorkExecutionV1",
      ])
        assert.notEqual(init.capabilities.experimental[key], true, key);
      assert.equal(init.capabilities.experimental.continuousWorkReadV1, true);
      const { thread } = await rpc.request("thread/start");
      const root = { threadId: thread.id, workId: "unbound" };
      const denied = [];
      for (const [method, params] of [
        ["team/list", root],
        [
          "team/start",
          {
            ...root,
            graphId: "blocked",
            graphRevision: 1,
            requestId: "blocked",
          },
        ],
      ]) {
        await assert.rejects(rpc.request(method, params), (error) => {
          denied.push(error.rpcCode);
          return error.rpcCode === -32601;
        });
      }
      const after = await rpc.request("work/list");
      assert.deepEqual(after.items, []);
      assert.equal(model.requests.length, 0);
      assert.equal(
        rpc.messages().filter((m) => m.method === "turn/started").length,
        0,
      );
      return {
        variant,
        ordinaryThread: true,
        denied,
        starts: 0,
        modelRequests: 0,
      };
    }
    for (const name of Object.keys(capabilities))
      assert.equal(init.capabilities.experimental[name], true, name);

    if (hosted) return hostedApproval(context, gateway, cookie, workspace, rpc, capabilities, model);

    // Use actual persisted identities in the same workspace in place of the example's placeholder references.
    const sources = new Map();
    for (const id of ["root", "api", "ui", "combine", "verify"]) {
      const { thread } = await rpc.request("thread/start");
      const { turn } = await rpc.request("turn/start", {
        threadId: thread.id,
        clientMessageId: `admit-${id}`,
        input: [{ type: "text", text: `Create fixture goal for ${id}` }],
      });
      const done = await rpc.waitFor(
        (m) => isTurnCompletion(m, thread.id, turn.id),
        15000,
        `admit ${id}`,
      );
      assert.equal(done.params.turn.status, "completed");
      const work = await waitFor(
        async () =>
          (await rpc.request("work/list")).items.find(
            (w) => w.threadId === thread.id,
          ),
        10000,
        `persist ${id}`,
        100,
        context.abortSignal,
      );
      sources.set(id, { threadId: thread.id, workId: work.workId });
    }
    assert.equal(new Set([...sources.values()].map((s) => s.workId)).size, 5);
    const baseline = model.requests.length;
    assert.equal(
      baseline,
      10,
      "each original goal uses exactly two loopback requests",
    );
    const revisions = async () =>
      (await rpc.request("work/list")).items
        .map(({ workId, revision }) => [workId, revision])
        .sort(([a], [b]) => a.localeCompare(b));
    const originalRevisions = await revisions();
    assert.equal(originalRevisions.length, 5);
    assert.equal(
      rpc.messages().filter((m) => m.method === "turn/started").length,
      5,
      "this connection observes starts for all five original turns",
    );
    const mark = rpc.messages().length;
    const root = sources.get("root");
    const node = (nodeId, dependsOn) => {
      const { threadId, workId } = sources.get(nodeId);
      return { nodeId, sourceThreadId: threadId, workId, dependsOn };
    };
    const nodes = [
      node("api", []),
      node("ui", []),
      node("combine", ["api", "ui"]),
      node("verify", ["combine"]),
    ];
    const valid = await rpc.request("team/plan/validate", { ...root, nodes });
    assert.deepEqual(valid, {
      valid: true,
      order: ["api", "ui", "combine", "verify"],
    });
    const prioritized = nodes.map((row) =>
      row.nodeId === "ui" ? { ...row, priority: "high" } : row,
    );
    const priorityCheck = await rpc.request("team/plan/validate", {
      ...root,
      nodes: prioritized,
    });
    assert.deepEqual(priorityCheck.order, ["ui", "api", "combine", "verify"]);
    const cycle = [node("api", ["verify"]), ...nodes.slice(1)];
    const rejected = { rpcCode: -32602, message: "Team work request rejected" };
    await assert.rejects(
      rpc.request("team/plan/validate", { ...root, nodes: cycle }),
      rejected,
    );
    assert.deepEqual(await rpc.request("team/list", root), { graphs: [] });

    const expert = {
      id: "missing-role",
      version: "v1",
      definitionSha256: "c".repeat(64),
    };
    await assert.rejects(
      rpc.request("team/plan/save", {
        ...root,
        requestId: "missing-role",
        title: "Blocked",
        nodes: [{ ...nodes[0], expert }],
      }),
      { rpcCode: -32602, message: "team_expert_unavailable" },
    );
    assert.deepEqual(await rpc.request("team/list", root), { graphs: [] });
    const draft = {
      ...root,
      requestId: "draft",
      title: "Check integration",
      nodes,
    };
    const saved = await rpc.request("team/plan/save", draft);
    const ref = { ...root, graphId: saved.graph.graphId };
    const graph = {
      ...ref,
      graphRevision: 1,
      title: draft.title,
      nodes,
      state: "draft",
      attempts: [],
    };
    const operation = {
      graphId: ref.graphId,
      requestId: draft.requestId,
      method: "team/plan/save",
      state: "accepted",
    };
    assert.deepEqual(saved, { graph, operation });
    assert.equal(
      model.requests.length,
      baseline,
      "validate and save cannot launch a model call",
    );
    await assert.rejects(
      rpc.request("team/plan/save", {
        ...draft,
        ...ref,
        requestId: "cycle",
        graphRevision: 1,
        nodes: cycle,
      }),
      rejected,
    );
    const receipt = (requestId) =>
      rpc.request("team/operation/read", {
        ...root,
        method: operation.method,
        requestId,
      });
    assert.deepEqual(await receipt("cycle"), { operation: null });
    assert.deepEqual(await receipt("draft"), { operation });
    assert.deepEqual(await rpc.request("team/plan/save", draft), saved);
    assert.deepEqual(await rpc.request("team/list", root), { graphs: [graph] });
    for (const method of ["team/read", "team/attempts"])
      assert.deepEqual(await rpc.request(method, ref), saved);
    assert.deepEqual(
      await revisions(),
      originalRevisions,
      "the five source work revisions must stay unchanged",
    );
    const starts = rpc
      .messages()
      .slice(mark)
      .filter((m) => m.method === "turn/started");
    assert.equal(
      starts.length,
      0,
      "no task started while validating, saving or reading",
    );
    assert.equal(
      model.requests.length,
      baseline,
      "save replay and reading cannot launch a model call",
    );
    if (deviceReview) {
      const preview = await rpc.request("team/executor/read", ref);
      await rpc.request("team/start", {
        ...ref,
        requestId: "run",
        graphRevision: graph.graphRevision,
        executorToken: preview.executor.token,
      });
      await waitFor(
        async () =>
          (await rpc.request("team/read", ref)).graph.state ===
          "waiting_review",
        30000,
        "project review",
        100,
        context.abortSignal,
      );
      const sent = model.requests.length;
      assert.equal(sent, baseline + 4);
      await closeRpcAndWait(rpc);
      await inspectFromPhone(context, gateway, ref, workspace);
      assert.equal(model.requests.length, sent);
      return {
        variant,
        outputs: 4,
        singlePreviewCannotApprove: true,
        unconfirmedRejected: true,
        replayRejected: true,
        approved: 1,
        sendsDuringApproval: 0,
        receiptConfirmed: true,
      };
    }
    return {
      priorityOrder: priorityCheck.order,
      order: valid.order,
      rejectedEdge: "verify -> api",
      validateAndSaveRejection: rejected.rpcCode,
      originalGoalRequests: baseline,
      additionalRequests: model.requests.length - baseline,
      unchangedSources: originalRevisions.length,
      newTurns: starts.length,
      state: graph.state,
      revision: graph.graphRevision,
      attempts: graph.attempts.length,
    };
  },
);
