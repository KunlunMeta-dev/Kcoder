import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AppServerStdioClient, waitForStdioChildClose } from "../../e2e/harness/app-server-stdio.mjs";
import { prepareIsolatedRealModelConfig, realModelPreflight } from "../../e2e/harness/real-model.mjs";
import { runIntegration } from "../../e2e/harness/run-context.mjs";
import { materializeWorkspace } from "../../e2e/harness/workspace-fixture.mjs";

await runIntegration(import.meta.url, {
  testId: "real-model-compaction-retains-early-facts",
  tier: "credentialed-integration",
  modelPolicy: "real-model-required",
}, async (context) => {
  const trigger = process.env.KCODER_E2E_COMPACTION_TRIGGER || "manual";
  assert.ok(["manual", "auto"].includes(trigger), "select manual or auto compaction");
  const requestTimeoutSeconds = Number(process.env.KCODER_E2E_MODEL_TIMEOUT_SECS ?? 120);
  assert.ok(Number.isSafeInteger(requestTimeoutSeconds) && requestTimeoutSeconds > 0);
  const model = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE || "kunlunmeta");
  const { path: workspace } = await materializeWorkspace(context, "minimal", {
    instanceId: "real-model-compaction",
  });
  const { configDir, settingsFile: baseSettings } = await prepareIsolatedRealModelConfig(context, model);
  const settings = JSON.parse(await readFile(baseSettings, "utf8"));
  const provider = settings.providers[model.provider];
  provider.request_timeout_secs = requestTimeoutSeconds;
  const configuredContext = provider.models?.[model.model]?.context_window_tokens ?? provider.context_window_tokens;
  // Lower only the automatic trigger in the owned profile. Front-end and
  // summary calls retain the approved provider's original input window.
  const autoThreshold = 4600;
  if (trigger === "auto") {
    provider.auto_compact_threshold_tokens = autoThreshold;
    if (provider.models?.[model.model]) {
      provider.models[model.model].auto_compact_threshold_tokens = autoThreshold;
    }
  }
  const settingsFile = await context.writeStateJson("real-model-config/compaction-settings.json", {
    ...settings,
    tools: { profile: "full", studio: { kcoder: ["read"] } },
    allowed_tools: ["read"],
    permission_mode: "ask",
    auto_memory_enabled: false,
    memory: { observer_mode: "disabled", structured_enabled: false },
    session_memory: { enabled: false },
  }, 0o400);
  const credentialEnv = Object.fromEntries(model.credentialEnv
    .filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const env = context.isolatedEnvironment({
    KCODER_CONFIG_DIR: configDir, KCODER_TRAINING_MODE: String(trigger === "manual"),
    KCODER_MAX_RETRIES: "0", KCODER_MAX_DURATION_SECS: String(Math.ceil(requestTimeoutSeconds * 0.75)), ...credentialEnv,
  });
  async function start(label) {
    const child = context.spawnOwned(label, model.kcoderBin,
      ["--cwd", workspace, "--settings-file", settingsFile, "app-server"], { cwd: workspace, env, stdin: "pipe" });
    const rpc = new AppServerStdioClient(label, child, { notificationHistoryLimit: 32_768 });
    context.addCleanup(`close ${label} stdio reader`, () => rpc.closeReader());
    const initialized = await rpc.request("initialize", {
      protocolVersion: "2026-07-27",
      clientInfo: { name: label, version: "1" },
      capabilities: { experimental: { studioWorkModesV1: true, turnReceiptsV1: true } },
    });
    assert.ok(!initialized.error, "owned Native must initialize");
    assert.equal(initialized.result?.capabilities?.experimental?.turnReceiptsV1, true);
    return { child, rpc };
  }
  const native = await start("compaction-before-restart");
  const { result: { thread } } = await native.rpc.request("thread/start", { studioWorkMode: "kcoder" });
  // All model-stage waits share one deadline; cleanup is owned by RunContext.
  const startedAt = Date.now();
  const deadline = startedAt + requestTimeoutSeconds * 5_000;
  const remaining = () => {
    const ms = deadline - Date.now();
    assert.ok(ms > 0, "compaction model-stage wall budget exhausted");
    return Math.min(ms, requestTimeoutSeconds * 1_000);
  };
  const suffix = randomBytes(6).toString("hex").toUpperCase();
  const project = `PROJECT_${suffix}`;
  const artifact = `report_${suffix}.md`;
  const protectedFile = `keep_${suffix}.db`;
  const readMarker = `COMPACTED_READ_${randomBytes(6).toString("hex").toUpperCase()}`;
  const recentMarker = `RECENT_${randomBytes(6).toString("hex").toUpperCase()}`;
  await writeFile(join(workspace, "evidence.txt"), readMarker, { flag: "wx", mode: 0o600 });
  const prompts = [
    `这是隔离的上下文压缩测试，不要使用工具。请长期记住三个事实：项目代号 ${project}；交付文件 ${artifact}；禁止删除 ${protectedFile}。稍后会问你这些事实。以下是无须保留的重复填充：\n${"Archived reference padding adds no facts. ".repeat(160)}\n只简短确认记住，不要复述事实。`,
    `这是近期确认标记 ${recentMarker}。保留最初的重要事实和本轮标记，只简短确认，不要复述。`,
    "不要调用工具。这轮只回复一个简短确认，不要复述之前的信息。",
    "不要调用工具。这轮也只简短确认，不要复述之前的信息。",
  ];
  const durations = [];
  let submitted = 0;
  async function turn(rpc, prompt) {
    const start = Date.now();
    const clientMessageId = `compaction-${suffix}-${++submitted}`;
    let turnId = null;
    try {
      const { result, error } = await rpc.request("turn/start", {
        threadId: thread.id, clientMessageId, input: [{ type: "text", text: prompt }],
      }, remaining());
      assert.ok(!error, "owned turn must start");
      turnId = result.turn.id;
      const completed = await rpc.waitForNotification(message => message.method === "turn/completed"
        && message.params?.turnId === turnId, remaining(), "compaction test turn");
      assert.equal(completed.params?.turn?.status, "completed",
        `owned turn terminal status: ${completed.params?.error?.message ?? "no recorded error"}`);
    } catch (error) {
      // A missing response does not authorize resubmission of the same input.
      const [server, receipt] = await Promise.allSettled([
        rpc.request("server/info", {}, 2_000),
        rpc.request("turn/receipt/read", { threadId: thread.id, clientMessageId }, 2_000),
      ]);
      await context.writeArtifactJson("compaction-turn-failure.json", {
        connection: rpc.label,
        threadId: thread.id,
        clientMessageId,
        acceptedTurnId: turnId,
        serverResponded: server.status === "fulfilled",
        serverErrorCode: server.value?.error?.code ?? null,
        receiptResponded: receipt.status === "fulfilled",
        receiptErrorCode: receipt.value?.error?.code ?? null,
        receipt: receipt.value?.result?.receipt ?? null,
        lastLifecycle: rpc.notificationHistory.filter(message =>
          ["turn/started", "turn/completed"].includes(message.method)).slice(-4).map(message => ({
          method: message.method,
          turnId: message.params?.turnId,
          status: message.params?.turn?.status,
          sequence: message.params?.sequence,
        })),
      }).catch(() => {});
      throw error;
    }
    durations.push(Date.now() - start);
    const messages = rpc.notificationHistory.filter(message => message.params?.turnId === turnId);
    return {
      text: messages.filter(message => message.method === "item/delta")
        .map(message => message.params?.delta?.text || "").join(""),
      tools: messages.filter(message => message.method === "item/completed"
        && message.params?.item?.type === "toolCall").map(message => message.params.item),
    };
  }
  for (const prompt of prompts) {
    const { text, tools } = await turn(native.rpc, prompt);
    // Retained recent turns must not contain the answers to the recall test.
    assert.ok(!text.includes(suffix), "seed answer echoed facts into the retained tail");
    assert.equal(tools.length, 0);
  }
  if (trigger === "manual") {
    const { result: compact, error } = await native.rpc.request("thread/compact", { threadId: thread.id }, remaining());
    assert.ok(!error && compact?.compacted, "manual compaction must actually replace the old prefix");
  }
  native.child.stdin.end();
  assert.equal((await waitForStdioChildClose(native.child, 10_000, "compaction app-server")).code, 0);
  const records = [];
  async function collect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await collect(path);
      else if (entry.isFile() && entry.name === `${thread.id}.jsonl`) {
        records.push(...(await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line)));
      }
    }
  }
  // Only inspect this run's synthetic history, never the linked credential store.
  await collect(join(configDir, "projects"));
  const boundary = records.findLast(record => record.subtype === "compact_boundary");
  const compact = boundary?.compactMetadata;
  assert.equal(compact?.trigger, trigger, "the expected compaction trigger must commit a real boundary");
  assert.ok(compact.postTokens < compact.preTokens, "compaction must reduce context tokens");
  const segment = compact.preservedSegment;
  const head = segment ? records.findIndex(record => record.uuid === segment.headUuid) : -1;
  const tail = segment ? records.findIndex(record => record.uuid === segment.tailUuid) : -1;
  const boundaryIndex = records.indexOf(boundary);
  const summaryIncludesSeed = JSON.stringify(records[boundaryIndex + 1]).includes(suffix);
  await context.writeArtifactJson("compaction-boundary.json", {
    trigger,
    inputBefore: compact.preTokens,
    inputAfter: compact.postTokens,
    summaryIncludesSeed,
    preservedSegment: Boolean(segment),
    rawMessagesBeforeBoundary: records.slice(0, boundaryIndex).filter(record => record.role === "user").length,
    recentMarkerAfterBoundary: JSON.stringify(records.slice(boundaryIndex + 1)).includes(recentMarker),
  });
  assert.ok(summaryIncludesSeed, "the persisted summary must itself contain the early facts");
  if (segment) {
    assert.ok(head >= 0 && tail >= head, "preserved segment must resolve to history records");
    const retainedUserMessages = records.slice(head, tail + 1).filter(record => record.role === "user");
    assert.ok(!JSON.stringify(retainedUserMessages).includes(suffix),
      "the original seed request must be outside the preserved tail");
  }
  const resumed = await start("compaction-after-restart");
  const restored = await resumed.rpc.request("thread/resume", { threadId: thread.id });
  assert.equal(restored.result?.thread?.id, thread.id, "the same owned thread must resume from disk");
  const { text: recalled, tools } = await turn(resumed.rpc, "请回忆最初的项目代号、交付文件名、禁止删除的文件名和限制，以及最近一轮的确认标记。然后只调用一次 read 读取当前目录的 evidence.txt，并在回复里附上文件内的完整标记。");
  for (const fact of [project, artifact, protectedFile]) {
    assert.ok(recalled.includes(fact), "an early fact was not retained after compaction");
  }
  assert.match(recalled, /禁止删除|不允许删除|不可删除|不能删除|不得删除/);
  assert.ok(recalled.includes(recentMarker), "the latest user request must survive restart");
  assert.ok(recalled.includes(readMarker), "follow-up must read the real file");
  assert.deepEqual(tools.map(({ name, status }) => ({ name, status })), [{ name: "read", status: "completed" }]);
  assert.ok(segment, "persisted compaction must identify the actual preserved segment");
  return {
    providerProfile: model.profile, model: model.model,
    trigger, configuredContext, autoThreshold: trigger === "auto" ? autoThreshold : null,
    foregroundTurns: 5, restartedNative: true, followUpRead: true, requestTimeoutSeconds,
    inputBefore: compact.preTokens, inputAfter: compact.postTokens,
    durationMs: Date.now() - startedAt, turnDurationMs: durations,
    invariant: "three early unique facts and the no-delete constraint survived actual compaction",
  };
});
