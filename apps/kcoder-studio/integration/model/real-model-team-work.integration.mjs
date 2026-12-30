import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  startGateway,
  waitForGatewayRpcToken,
} from "../../e2e/harness/gateway.mjs";
import {
  modelTrustEnvironment,
  prepareIsolatedRealModelConfig,
  realModelPreflight,
} from "../../e2e/harness/real-model.mjs";
import {
  gatewayRpcUrl,
  initializeRpc,
  isTurnCompletion,
  openRpc,
} from "../../e2e/harness/rpc.mjs";
import { runIntegration, waitFor } from "../../e2e/harness/run-context.mjs";
import { materializeWorkspace } from "../../e2e/harness/workspace-fixture.mjs";

// One real root goal. Only its explicit, isolated create_goal may be approved.
// The two random markers are never included in the join node's instruction.
await runIntegration(
  import.meta.url,
  {
    testId: "team-live-independent-marker-join",
    tier: "real-model",
    modelPolicy: "real-model-required",
  },
  async (context) => {
    const { path: workspace } = await materializeWorkspace(context, "minimal", {
      instanceId: "team-reports",
    });
    const model = await realModelPreflight(
      process.env.KCODER_E2E_MODEL_PROFILE,
      { cwd: workspace },
    );
    const { configDir } = await prepareIsolatedRealModelConfig(context, model, {
      credentialSource: "environment-only",
    });
    await context.writeStateJson("real-model-config/settings.json", {
      active_provider: model.provider,
      providers: {
        [model.provider]: { ...model.providerConfig, discover_models: false },
      },
      max_tokens: 1024,
      max_duration_secs: 90,
      max_retries: 0,
      history_enabled: true,
      permission_mode: "ask",
      goal_max_auto_continuations: 0,
      continuous_work: { dispatch_enabled: false },
      session_memory: { enabled: false },
      auto_memory_enabled: false,
      auto_tool_memory_enabled: false,
      tools: {
        profile: "full",
        disabled: [
          "read",
          "write",
          "edit",
          "apply_patch",
          "bash",
          "powershell",
          "web_search",
          "web_fetch",
          "computer_use",
          "spawn_agent",
        ],
      },
    });
    const serversFile = await context.writeStateJson("servers.json", [
      {
        id: "local",
        label: "Team",
        transport: "local",
        command: model.kcoderBin,
        workspace,
      },
    ]);
    if (process.env.KCODER_E2E_VARIANT_ID === "route-comparison") {
      const { compareTeamRoutes } = await import("./team-route-comparison.mjs");
      return compareTeamRoutes({
        context,
        model,
        workspace,
        serversFile,
        configDir,
      });
    }
    const gateway = await startGateway(context, {
      workspace,
      serversFile,
      kcoderBin: model.kcoderBin,
      env: {
        KCODER_CONFIG_DIR: configDir,
        KCODER_TEAM_PILOT: "1",
        KCODER_TEAM_PREPARE: "1",
        KCODER_TRAINING_MODE: "true",
        KCODER_MAX_TURNS: "3",
        KCODER_MAX_TOKENS: "1024",
        KCODER_MAX_RETRIES: "0",
        KCODER_MAX_DURATION_SECS: "90",
        ...Object.fromEntries(
          model.credentialEnv
            .filter((k) => process.env[k])
            .map((k) => [k, process.env[k]]),
        ),
        ...(await modelTrustEnvironment()),
      },
    });
    const rpc = await openRpc(
      gatewayRpcUrl(
        gateway,
        "local",
        await waitForGatewayRpcToken(context, gateway),
      ),
    );
    context.addCleanup("close isolated team client", () => rpc.close());
    const required = [
      "continuousWorkReadV1",
      "teamWorkReadV1",
      "teamWorkPlanV1",
      "teamWorkExecutorV1",
      "teamWorkExecutionV1",
      "teamWorkRunV1",
      "teamWorkReviewV1",
      "teamWorkPrepareV1",
      "teamWorkSuggestV1",
    ];
    const init = await initializeRpc(
      rpc,
      "team-report-probe",
      Object.fromEntries(required.map((k) => [k, true])),
    );
    for (const name of required)
      assert.equal(init.capabilities.experimental[name], true, name);
    const newThread = async () =>
      (await rpc.request("thread/start", {})).thread.id;
    const threadId = await newThread();
    const { turn } = await rpc.request("turn/start", {
      threadId,
      clientMessageId: "root-1",
      input: [
        {
          type: "text",
          text: "请使用 CreateGoal 创建一个目标，objective 必须是 Verify synthetic release numbers。只调用这一个工具，目标创建成功后只回复已创建，不继续执行。",
        },
      ],
    });
    const done = (m) => isTurnCompletion(m, threadId, turn.id);
    const first = await rpc.waitFor(
      (m) => done(m) || m.method === "approval/request",
      90000,
      "root admission",
    );
    if (!done(first)) {
      const { action, approvalId, turnId, threadId: owner } = first.params;
      assert.ok(
        owner === threadId &&
          turnId === turn.id &&
          action.type === "tool" &&
          action.name === "create_goal" &&
          action.input.objective === "Verify synthetic release numbers",
        "unexpected approval",
      );
      rpc.respond(first.id, {
        decision: "accept",
        threadId,
        turnId,
        approvalId,
      });
    }
    const end = await rpc.waitFor(done, 90000, "root completion");
    assert.equal(end.params.turn.status, "completed");
    const work = await waitFor(
      async () =>
        (await rpc.request("work/list", {})).items.find(
          (w) => w.threadId === threadId,
        ),
      12000,
      "admitted original work",
      200,
    );
    const root = { threadId, workId: work.workId };
    const marks = ["ALPHA", "BETA"].map(
      (label) => label + "-" + randomBytes(5).toString("hex"),
    );
    const nodes = [];
    for (const title of [
      ...marks.map((v) => "Return only " + v),
      "Copy both previous report strings exactly, separated by a space.",
    ]) {
      nodes.push({
        nodeId: "n" + nodes.length,
        scopeRef: "prepare",
        sourceThreadId: await newThread(),
        workId: "sample" + nodes.length,
        title,
        dependsOn: nodes.length === 2 ? ["n0", "n1"] : [],
      });
    }
    const proposal = await rpc.request(
      "team/plan/suggest",
      {
        ...root,
        requestId: "suggest",
        title: "n0 and n1 are independent. n2 depends on both of them.",
        nodes: nodes.map((n) => ({ ...n, dependsOn: [] })),
      },
      70000,
    );
    assert.deepEqual(
      proposal.nodes.map((n) => [n.nodeId, ...n.dependsOn.toSorted()]),
      [["n0"], ["n1"], ["n2", "n0", "n1"]],
    );
    assert.deepEqual((await rpc.request("team/list", root)).graphs, []);
    const check = await rpc.request("team/plan/validate", { ...root, nodes });
    assert.deepEqual(check.order, ["n0", "n1", "n2"]);
    const saved = await rpc.request("team/plan/save", {
      ...root,
      requestId: "plan",
      title: "Report the assigned synthetic release markers. No tools.",
      nodes,
    });
    const ref = { ...root, graphId: saved.graph.graphId };
    const { executor } = await rpc.request("team/executor/read", ref);
    assert.equal(executor.program, "native");
    assert.equal(executor.status, "configured");
    assert.equal(executor.models.length, nodes.length);
    assert.equal(executor.graphRevision, saved.graph.graphRevision);
    const args = {
      ...ref,
      executorToken: executor.token,
      requestId: "start",
      graphRevision: saved.graph.graphRevision,
    };
    const started = performance.now();
    const { operation } = await rpc.request("team/start", args);
    const receipt = await rpc.request("team/operation/read", {
      ...root,
      method: "team/start",
      requestId: "start",
    });
    assert.deepEqual(receipt.operation, operation);
    const graph = await waitFor(
      async () => {
        const { graph } = await rpc.request("team/read", ref);
        return graph.state === "running" ? null : graph;
      },
      130000,
      "team reports",
      600,
    );
    await context.writeArtifactJson("execution-summary.json", {
      elapsedMs: Math.round(performance.now() - started),
      state: graph.state,
      executor: executor.program,
      receiptsMatched: receipt.operation.requestId === args.requestId,
      attempts: graph.attempts.map((a) => ({
        node: a.nodeId,
        generation: a.generation,
        state: a.state,
        reason: a.uncertainty ?? null,
      })),
    });
    assert.equal(graph.state, "waiting_review");
    assert.equal(graph.attempts.length, 3);
    const { outputs } = await rpc.request("team/result/read", ref);
    const texts = new Map(outputs.map((o) => [o.nodeId, o.text]));
    for (const [i, m] of marks.entries()) {
      assert.ok(texts.get("n" + i)?.includes(m), "independent report mismatch");
      assert.ok(
        texts.get("n2")?.includes(m),
        "combined report is missing a branch marker",
      );
    }
    const reviewed = await rpc.request("team/review/record", {
      ...ref,
      graphRevision: graph.graphRevision,
      requestId: "review",
      resultId: graph.resultId,
      action: "approve",
    });
    assert.equal(reviewed.graph.state, "completed");
    return {
      model: model.model,
      provider: model.provider,
      attempts: graph.attempts.length,
      independentMarkers: 2,
      dependenciesProposed: true,
      combinedReportVerified: true,
      receiptMatched: true,
      reviewed: reviewed.graph.state,
    };
  },
);
