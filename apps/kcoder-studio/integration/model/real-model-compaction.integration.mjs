import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { exerciseCompaction, verifyLedgerTransport } from "./compaction-continuity.mjs";
import { AppServerStdioClient, waitForStdioChildClose } from "../../e2e/harness/app-server-stdio.mjs";
import { prepareIsolatedRealModelConfig, realModelPreflight } from "../../e2e/harness/real-model.mjs";
import { liveModelRequestPath, startLiveModelObserver } from "../../e2e/harness/live-model-observer.mjs";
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
  const sample = process.env.KCODER_E2E_COMPACTION_SAMPLE ?? "short";
  assert.ok(["short", "ledger", "handoff", "handbook"].includes(sample), "select short, ledger, handoff or handbook history");
  const longSample = sample !== "short";
  const { path: workspace } = await materializeWorkspace(context, "minimal", {
    instanceId: "real-model-compaction",
  });
  // A developer checkout can select a different project-level provider.
  const model = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE || "kunlunmeta", { cwd: workspace });
  const { configDir, settingsFile: baseSettings } = await prepareIsolatedRealModelConfig(context, model,
    longSample ? { credentialSource: "environment-only" } : {});
  const settings = JSON.parse(await readFile(baseSettings, "utf8"));
  const provider = settings.providers[model.provider];
  provider.request_timeout_secs = requestTimeoutSeconds;
  const configuredContext = provider.models?.[model.model]?.context_window_tokens ?? provider.context_window_tokens;
  const credentialEnv = Object.fromEntries(model.credentialEnv
    .filter(name => process.env[name]).map(name => [name, process.env[name]]));
  let observer;
  if (longSample) {
    const name = process.env.KCODER_E2E_MODEL_CREDENTIAL_ENV;
    assert.ok(name && credentialEnv[name], "long samples require the selected protected environment credential");
    assert.ok(configuredContext >= 128000, "long samples require a long-context profile");
    assert.equal(provider.api_format, "anthropic_messages");
    const outputLimit = provider.models?.[model.model]?.max_output_tokens ?? provider.max_output_tokens;
    assert.ok(Number.isSafeInteger(outputLimit) && outputLimit > 0);
    observer = await startLiveModelObserver(context, provider.endpoint, 10, {
      compactionProbe: true,
      allowedPaths: [liveModelRequestPath(provider.endpoint, provider.api_format)],
      upstreamHeaders: { "x-api-key": credentialEnv[name] },
      requestTimeoutMs: requestTimeoutSeconds * 1000,
      beforeForward({ model: selected, bodyBytes, outputTokenLimit }) {
        assert.equal(selected, model.model);
        assert.ok(bodyBytes <= 384 * 1024, "unexpectedly large compaction request");
        assert.ok(Number.isSafeInteger(outputTokenLimit) && outputTokenLimit > 0 && outputTokenLimit <= outputLimit);
      },
    });
    provider.endpoint = observer.endpoint;
    provider.no_proxy = true;
    provider.discover_models = false;
    provider.credential_env = [name];
    for (const key of Object.keys(credentialEnv)) delete credentialEnv[key];
    credentialEnv[name] = observer.forwardToken;
  }
  // Lower only the automatic trigger in the owned profile. Front-end and
  // summary calls retain the approved provider's original input window.
  // The reviewed public pages use fewer tokens than the generated ledgers.
  // In all cases the follow-up and retained summary must fit below the trigger.
  const autoThreshold = sample === "handbook" ? 8_000 : longSample ? 18_000 : 4600;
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
  let result;
  try {
    result = await exerciseCompaction({
      start, workspace, configDir, trigger, sample, requestTimeoutSeconds,
      writeEvidence: (name, value) => context.writeArtifactJson(name, value),
      async close({ child }) {
        child.stdin.end();
        assert.equal((await waitForStdioChildClose(child, 10_000, "compaction app-server")).code, 0);
      },
    });
  } finally {
    if (observer) {
      await observer.stop();
      await context.writeArtifactJson("compaction-transport.json", observer.observations);
    }
  }
  if (observer) verifyLedgerTransport(observer.observations, result.foregroundTurns);
  return {
    ...result, providerProfile: model.profile, model: model.model, configuredContext,
    autoThreshold: trigger === "auto" ? autoThreshold : null, requestTimeoutSeconds,
    observations: observer?.observations,
  };
});
