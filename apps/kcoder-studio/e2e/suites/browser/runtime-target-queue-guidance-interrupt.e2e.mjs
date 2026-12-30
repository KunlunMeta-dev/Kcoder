import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { startApprovalModelFixture } from "../../harness/approval-model.mjs";
import { startChromium } from "../../harness/chromium.mjs";
import { startGateway } from "../../harness/gateway.mjs";
import { observeAuthReads } from "../../harness/auth-read-cost.mjs";
import { gatewayRequestCounts, observeGatewayRequests } from "../../harness/gateway-request-counts.mjs";
import { hashHistoryFile } from "../../harness/migration-large-history.mjs";
import { assertRendererBuildFresh } from "../../harness/renderer-build.mjs";
import { repoRoot, requireExecutable, runE2E, waitFor } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";

const renderer = await assertRendererBuildFresh();
const lostInterruptTerminal = process.env.KCODER_E2E_VARIANT_ID === "interrupt-terminal-lost";
const receiptRace = process.env.KCODER_E2E_VARIANT_ID === "settled-receipt";
const reorderProbe = process.env.KCODER_E2E_VARIANT_ID === "queue-reorder-adjacent";
const manualStopRefresh = process.env.KCODER_E2E_VARIANT_ID === "manual-stop-refresh";
const manualStopDisconnect = process.env.KCODER_E2E_VARIANT_ID === "manual-stop-disconnect";
const manualStop = manualStopRefresh || manualStopDisconnect || process.env.KCODER_E2E_VARIANT_ID === "manual-stop-followup";

await runE2E(import.meta.url, {
  testId: "runtime-target-queue-guidance-interrupt-send",
  tier: "full-integration",
  modelPolicy: "deterministic delayed local provider through one real KCoder app-server",
  retainSuccessLogs: true,
  budgets: { modelRequests: manualStop ? 2 : reorderProbe ? 4 : 3, wallClockMs: 120_000 },
}, async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder"), "Native queue app-server");
  const binarySha = await hashHistoryFile(binary);
  if (process.env.KCODER_E2E_KCODER_BIN_SHA256) assert.equal(binarySha, process.env.KCODER_E2E_KCODER_BIN_SHA256);
  const initial = "QUEUE_INITIAL_STREAM";
  const guidance = "QUEUE_GUIDANCE_A";
  const replacement = "QUEUE_INTERRUPT_B";
  const { path: workspace } = await materializeWorkspace(context, "minimal", {
    instanceId: "runtime-target-queue-guidance",
  });
  const configDir = context.pathInState("kcoder-config");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await context.writeStateJson("kcoder-config/settings.json", {});
  let finishContinuation = false;
  let finishInitialStream = false;
  const model = await startApprovalModelFixture(context, reorderProbe ? {
    responseSteps: ({ requestNumber }) => [
      { delta: { role: "assistant", content: `QUEUE_ORDER_REPLIED_${requestNumber}` } },
      { ...(requestNumber === 1 ? { ready: () => finishContinuation } : {}), finishReason: "stop" },
    ],
  } : receiptRace ? {
    responseSteps: ({ requestNumber }) => [
      { delta: { role: "assistant", content: `QUEUE_REPLIED_${requestNumber}` },
        ...(requestNumber === 2 ? { ready: () => finishContinuation } : {}) },
      { finishReason: "stop" },
    ],
  } : {
    responseSteps: ({ requestNumber, body }) => {
      const text = latestUserText(body);
      const streaming = requestNumber === 1 || (!manualStop && requestNumber === 2);
      return [
        { delta: { role: "assistant", reasoning_content: `QUEUE_PROCESS_${requestNumber}` } },
        { delta: { content: `ACTIVE_STREAM_PARTIAL: ${text}` } },
        { delta: { content: `deterministic renderer response: ${text}` },
          ...(requestNumber === 1 ? { ready: () => finishInitialStream }
            : { delayMs: streaming ? 30_000 : 1_650 }) },
        { finishReason: "stop" },
      ];
    },
  });
  const settingsFile = await context.writeStateJson("kcoder-settings.json", {
    active_provider: "kcoder-queue-e2e",
    max_retries: 0,
    credential_store: "file",
    session_memory: { enabled: false },
    integrations: { office: { enabled: false }, connectivity: { enabled: false }, services: { enabled: false } },
    providers: {
      "kcoder-queue-e2e": {
        api_format: "openai_chat_completions",
        authentication: { mode: "none" },
        discover_models: false,
        endpoint: model.baseUrl,
        default_model: "kcoder-queue-e2e-model",
        context_window_tokens: 128_000,
        output_headroom_tokens: 8_192,
        max_output_tokens: 8_192,
        request_timeout_secs: 35,
        no_proxy: true,
        extra_body: {},
      },
    },
  });
  const serversFile = await context.writeStateJson("servers.json", [{
    id: "local",
    label: "KCoder Queue E2E",
    runtime: "kcoder",
    transport: "local",
    command: binary,
    workspace,
    settingsFile,
  }]);
  const gateway = await startGateway(context, {
    workspace,
    serversFile,
    auth: true,
    kcoderBin: binary,
    passEnv: ["KCODER_TARGET_DIR"],
    env: { KCODER_CONFIG_DIR: configDir, KCODER_HOME: configDir, KCODER_E2E_AUTH_OBSERVE: "1" },
  });
  const authCounts = observeAuthReads(context, gateway.child.stdout);
  const chromium = await startChromium(context, { label: "kcoder-queue-web-chromium" });
  const page = await chromium.newPage({ viewport: { width: 1280, height: 800 } });
  if (manualStop) {
    const recovery = manualStopRefresh ? "refresh" : manualStopDisconnect ? "disconnect" : "none";
    return verifyManualStopFollowUp(context, page, gateway, model, recovery);
  }
  if (reorderProbe) {
    return verifyAdjacentQueueReorder(context, page, gateway, model, () => { finishContinuation = true; });
  }
  if (receiptRace) {
    return verifySettledReceipt(context, page, gateway, model, () => { finishContinuation = true; });
  }
  if (lostInterruptTerminal) {
    // Suppress only the original interrupt terminal on the owned page. All
    // mutations and receipts still travel through the real Gateway and Native.
    await page.addInitScript(() => {
      const NativeSocket = window.WebSocket;
      window.__lostInterrupt = { dropped: 0, confirmed: false };
      window.WebSocket = class extends NativeSocket {
        constructor(...args) {
          super(...args);
          let stopped;
          this.addEventListener("message", event => {
            let frame;
            try { frame = JSON.parse(event.data); } catch { return; }
            if (frame.method === "turn/completed" && frame.params?.turn?.status === "interrupted") {
              stopped = frame.params.turn.id;
              window.__lostInterrupt.dropped++;
              event.stopImmediatePropagation();
            }
            const receipt = frame.result?.receipt;
            if (stopped && receipt?.turnId === stopped && receipt.status === "interrupted")
              window.__lostInterrupt.confirmed = true;
          });
        }
      };
    });
  }
  const phases = [], operations = [], observedTimes = [];
  let observationError;
  let current, authStart, verified = false;
  const { validate: validateRequests } = await observeGatewayRequests(context, page, gateway.baseUrl, () => current);
  page.on("websocket", socket => {
    const pending = new Map();
    socket.on("framesent", ({ payload }) => {
      let frame; try { frame = JSON.parse(String(payload)); } catch { return; }
      if (current && typeof frame.method === "string" && /^[A-Za-z0-9_./-]{1,128}$/.test(frame.method))
        current.rpc[frame.method] = (current.rpc[frame.method] || 0) + 1;
      if (!["turn/start", "turn/steer", "turn/interrupt"].includes(frame.method)) return;
      if (operations.length >= 16) { observationError ??= new Error("Queue operation observation exceeded its bound"); return; }
      const params = frame.params ?? {};
      const texts = [params.text, ...(Array.isArray(params.input) ? params.input.map(item => item.text) : [])];
      const operation = { method: frame.method, clientMessageIdPresent: typeof params.clientMessageId === "string",
        marker: [initial, guidance, replacement].find(marker => texts.some(text => typeof text === "string" && text.includes(marker))) ?? null };
      operations.push(operation); pending.set(frame.id, operation);
    });
    socket.on("framereceived", ({ payload }) => {
      let frame; try { frame = JSON.parse(String(payload)); } catch { return; }
      // Keep the timing fields only. Never capture message text, tool inputs or headers.
      const times = row => Object.fromEntries(Object.entries(row).filter(([key, value]) =>
        /(?:timestamp|created_?at|completed_?at|applied_?at|previousInputAt|occurred_?at|started_?at|finished_?at)/i.test(key)
        && Number.isFinite(value)));
      if (observedTimes.length < 64 && Array.isArray(frame.result?.messages)) {
        observedTimes.push({ rows: frame.result.messages.slice(-16).map(row => ({
          role: row.role, turn: row.turnId, attempt: row.attemptId, status: row.status, ...times(row),
          blocks: (row.blocks ?? []).slice(-12).map(block => ({ type: block.type, ...times(block) })),
        })) });
      } else if (observedTimes.length < 64 && /^(turn\/(started|completed|steer\/applied)|input\/.*applied)$/i.test(frame.method)) {
        observedTimes.push({ event: frame.method, ...times(frame.params ?? {}), ...times(frame.params?.turn ?? {}) });
      }
      const operation = pending.get(frame.id); if (!operation) return;
      pending.delete(frame.id);
      operation.reply = { ok: !Object.hasOwn(frame, "error") && Object.hasOwn(frame, "result"),
        queued: frame.result?.status === "queued", interrupted: frame.result?.interrupted === true };
    });
  });
  const phase = name => {
    if (current) {
      const end = authCounts();
      current.auth = Object.fromEntries(Object.keys(end).map(key => [key, end[key] - authStart[key]]));
    }
    current = name ? { name, ...gatewayRequestCounts(), rpc: {} } : undefined;
    if (current) { phases.push(current); authStart = authCounts(); }
  };
  const diagnostics = [];
  page.on("pageerror", error => diagnostics.push(`pageerror: ${error.message}`));
  page.on("console", message => {
    if (message.type() === "error") diagnostics.push(`console: ${message.text()}`);
  });
  const processes = page.getByTestId("turn-process-summary");
  const timing = {};
  const processToggle = index => processes.nth(index).getByTestId("final-processing-toggle");
  const processElapsed = index => processes.nth(index).getByTestId("turn-process-elapsed");
  const displayedSeconds = text => {
    const seconds = text.trim().match(/^(\d+)\s*(?:秒|s(?:ec(?:onds?)?)?)$/iu);
    if (seconds) return Number(seconds[1]);
    if (/^(?:[<＜]\s*1\s*(?:s|秒)|(?:不足|少于|不到|小于)\s*1\s*秒)$/iu.test(text.trim())) return 0;
    return undefined;
  };
  const observeTiming = async (label, index) => {
    const elapsed = processElapsed(index);
    await elapsed.waitFor({ state: "visible", timeout: 10_000 });
    const text = (await elapsed.innerText()).trim();
    const heading = (await processes.nth(index).getByTestId("turn-process-heading").innerText()).trim();
    timing[label] = { heading, text, seconds: displayedSeconds(text) };
    assert.notEqual(timing[label].seconds, undefined, `Unrecognized visible duration: ${text}`);
    return timing[label];
  };
  const partialResponse = marker =>
    page.getByTestId("message-assistant").getByText(`ACTIVE_STREAM_PARTIAL: ${marker}`, { exact: false });
  const processExpanded = (index, expanded) =>
    processToggle(index).and(page.locator(`[aria-expanded="${expanded}"]`)).waitFor({ state: "visible", timeout: 10_000 });
  const assertProcessOrder = async markers => {
    const order = await page.locator('[data-testid="message-user"], [data-testid="turn-process-summary"]')
      .evaluateAll((nodes, knownMarkers) => nodes.map(node =>
        node.getAttribute("data-testid") === "turn-process-summary"
          ? "process"
          : knownMarkers.find(marker => node.textContent?.includes(marker))
      ).filter(Boolean), markers);
    assert.deepEqual(order, markers.flatMap(marker => [marker, "process"]),
      "each user input must have a separate process summary in transcript order");
  };

  try {
    await login(page, gateway.baseUrl, gateway.authToken);
    phase("create-and-stream");
    const project = page.getByTestId("project-item").filter({ hasText: "KCoder Queue E2E" }).first();
    await project.waitFor({ state: "visible", timeout: 60_000 });
    await project.hover();
    await project.getByTestId("project-new-conversation-button").click();
    await sendComposer(page, initial);
    await waitForModelRequests(page, model, 1);
    await page.getByTestId("message-assistant").filter({ hasText: "ACTIVE_STREAM_PARTIAL" }).waitFor({ state: "visible", timeout: 60_000 });
    await processExpanded(0, true);
    await waitFor(async () => {
      const elapsed = processElapsed(0);
      return await elapsed.isVisible() && displayedSeconds(await elapsed.innerText()) >= 5;
    }, 12_000, "the first visible segment accrues distinguishable time");
    await observeTiming("initialActive", 0);

    const runtimeSendCountBeforeQueue = operations.filter(operation => operation.method === "turn/start").length;
    phase("guidance");
    await sendComposer(page, guidance);
    const guidanceRow = page.locator('[data-testid^="conversation-queue-row-"]').filter({ hasText: guidance });
    await guidanceRow.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(operations.filter(operation => operation.method === "turn/start").length, runtimeSendCountBeforeQueue, "busy send must enqueue locally");
    await guidanceRow.locator('[data-testid^="queue-guidance-button-"]').click();
    await waitForCondition(page, () => operations.some(operation => operation.method === "turn/steer" && operation.marker === guidance && operation.reply?.queued));
    finishInitialStream = true;
    await waitForModelRequests(page, model, 2);
    await guidanceRow.waitFor({ state: "detached", timeout: 30_000 });
    await page.getByTestId("message-user").filter({ hasText: guidance }).waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("message-assistant").filter({ hasText: `ACTIVE_STREAM_PARTIAL: ${guidance}` }).waitFor({ state: "visible", timeout: 60_000 });
    await processExpanded(0, false);
    await processExpanded(1, true);
    await observeTiming("guidanceEntry", 1);
    await observeTiming("initialFolded", 0);
    await assertProcessOrder([initial, guidance]);
    await partialResponse(initial).waitFor({ state: "hidden", timeout: 10_000 });
    await processToggle(0).click();
    await partialResponse(initial).waitFor({ state: "visible", timeout: 10_000 });
    await processToggle(1).click();
    await partialResponse(guidance).waitFor({ state: "hidden", timeout: 10_000 });
    await processExpanded(0, true);
    await processToggle(0).click();
    await processToggle(1).click();
    await partialResponse(guidance).waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await page.getByTestId("assistant-stopped-notice").count(), 0, "guidance handoff must not look like a user stop");
    assert.equal(await processes.getByTestId("turn-process-status").filter({ hasText: /^(已中断|Interrupted)$/ }).count(), 0);
    assert.equal(operations.filter(operation => operation.method === "turn/start").length, runtimeSendCountBeforeQueue, "steering must continue the original turn");
    await waitFor(async () => displayedSeconds(await processElapsed(1).innerText()) >= 1,
      5_000, "the guided segment has visibly advanced before interruption");

    phase("interrupt-and-send");
    await sendComposer(page, replacement);
    const replacementRow = page.locator('[data-testid^="conversation-queue-row-"]').filter({ hasText: replacement });
    await replacementRow.waitFor({ state: "visible", timeout: 10_000 });
    await replacementRow.locator('[data-testid^="queue-interrupt-button-"]').click();
    await waitForCondition(page, () => operations.some(operation => operation.method === "turn/start" && operation.marker === replacement && operation.reply?.ok));
    await waitForModelRequests(page, model, 3);
    await replacementRow.waitFor({ state: "detached", timeout: 30_000 });
    await page.getByTestId("message-user").filter({ hasText: replacement }).waitFor({ state: "visible", timeout: 30_000 });
    await partialResponse(replacement).waitFor({ state: "visible", timeout: 30_000 });
    await observeTiming("replacementEntry", 2);
    await page.getByTestId("message-assistant").filter({ hasText: `deterministic renderer response: ${replacement}` }).waitFor({ state: "visible", timeout: 60_000 });
    await processExpanded(1, false);
    await processes.nth(1).getByTestId("turn-process-status").filter({ hasText: /^(已中断|Interrupted)$/ })
      .waitFor({ state: "visible", timeout: 10_000 });
    await processExpanded(2, false);
    await assertProcessOrder([initial, guidance, replacement]);
    await partialResponse(guidance).waitFor({ state: "hidden", timeout: 10_000 });
    await processToggle(1).click();
    await partialResponse(guidance).waitFor({ state: "visible", timeout: 10_000 });
    await processExpanded(2, false);
    await processToggle(1).click();
    for (const [index, label] of ["initial", "guidance", "replacement"].entries()) {
      await observeTiming(`${label}Terminal`, index);
    }
    await page.screenshot({ path: context.pathInArtifacts("queue-process-timing-before-reload.png"), fullPage: true });

    const guidanceRequests = operations.filter(operation => operation.method === "turn/steer");
    const interruptRequests = operations.filter(operation => operation.method === "turn/interrupt");
    assert.equal(guidanceRequests.length, 1);
    assert.equal(guidanceRequests[0].reply.queued, true);
    assert.equal(guidanceRequests[0].clientMessageIdPresent, true);
    if (lostInterruptTerminal) {
      const observation = await page.evaluate(() => window.__lostInterrupt);
      assert.ok(observation.dropped > 0, "the streaming interrupt event must actually be lost");
      assert.equal(observation.confirmed, true, "the original turn must have a matching terminal receipt");
    }
    assert.equal(interruptRequests.length, 1);
    assert.equal(interruptRequests[0].reply.interrupted, true);
    assert.equal(operations.filter(operation => operation.method === "turn/start").length, 2);
    assert.ok(operations.every(operation => operation.reply?.ok), "every observed mutation must have its own successful reply");
    assert.equal(observationError, undefined);
    for (const sample of phases) assert.equal(sample.rpc["tools/catalog"] || 0, 0,
      `${sample.name}: a locally generated guidance marker must not request Native tool metadata`);
    const providerPrompts = model.requests.map(latestUserText);
    assert.equal(providerPrompts.length, 3);
    assert.ok(providerPrompts[0].includes(initial));
    assert.ok(providerPrompts[1].includes(guidance));
    assert.ok(providerPrompts[2].includes(replacement));
    await waitForCondition(page, () => model.requestOutcomes.slice(0, 2).every(outcome => outcome.closed));
    assert.equal(model.requestOutcomes[0].aborted, false, "steering preserves the original model request until its normal boundary");
    assert.equal(model.requestOutcomes[1].aborted, true, "immediate replacement interrupts its original request");
    assert.deepEqual(diagnostics, []);

    phase();
    await page.reload({ waitUntil: "domcontentloaded" });
    const restoredUserMessages = page.getByTestId("message-user");
    for (const message of [initial, guidance, replacement]) {
      await restoredUserMessages.filter({ has: page.getByText(message, { exact: true }) })
        .waitFor({ state: "visible", timeout: 30_000 });
    }
    assert.equal(await restoredUserMessages.count(), 3, "restored guidance has its own user message");
    await assertProcessOrder([initial, guidance, replacement]);
    await page.getByTestId("message-assistant").filter({ hasText: `deterministic renderer response: ${replacement}` })
      .waitFor({ state: "visible", timeout: 10_000 });
    for (const [index, label] of ["initial", "guidance", "replacement"].entries()) {
      await observeTiming(`${label}Restored`, index);
    }

    await page.screenshot({ path: context.pathInArtifacts("queue-guidance-interrupt.png"), fullPage: true });
    assert.ok(timing.initialFolded.seconds >= 5, "the pre-guidance header must retain its own elapsed time");
    assert.equal(timing.guidanceEntry.seconds, 0, "the guided segment must start at zero rather than inherit earlier processing");
    assert.equal(timing.initialTerminal.text, timing.initialFolded.text, "the folded first segment must not keep accumulating time");
    assert.ok(timing.guidanceTerminal.seconds < timing.initialFolded.seconds, "the interrupted guided segment must exclude the first segment");
    assert.equal(timing.replacementEntry.seconds, 0, "the replacement segment also starts at zero");
    assert.ok(timing.replacementTerminal.seconds >= 1 && timing.replacementTerminal.seconds < timing.initialFolded.seconds,
      "the replacement header must show only its own elapsed time");
    const applied = observedTimes.find(row => row.event === "turn/steer/applied");
    assert.ok(applied && Number.isSafeInteger(applied.previousInputAtMs) && Number.isSafeInteger(applied.appliedAtMs),
      "correlated Native steering must carry both committed input clocks");
    const rows = observedTimes.findLast(row => row.rows?.some(message => message.role === "user")).rows;
    const inputs = rows.filter(message => message.role === "user");
    assert.equal(inputs[0].timestampMs, applied.previousInputAtMs);
    assert.equal(inputs[1].timestampMs, applied.appliedAtMs);
    assert.equal(timing.initialTerminal.seconds, Math.floor((applied.appliedAtMs - applied.previousInputAtMs) / 1000));
    for (const label of ["initial", "guidance", "replacement"]) {
      assert.deepEqual(timing[`${label}Restored`], timing[`${label}Terminal`], `${label} header changed after reload`);
    }
    await context.writeArtifactJson("runtime-target-queue-guidance-interrupt.json", {
      providerPrompts,
      requestOutcomes: model.requestOutcomes,
      guidanceRequests,
      interruptRequests,
      diagnostics,
    });
    validateRequests();
    verified = true;
    return {
      localQueueDidNotSend: true,
      guidanceAppliedAndDequeued: true,
      interruptAndSendCompleted: true,
      providerRequestOrderVerified: true,
      guidanceAndInterruptedProcessesFoldIndependently: true,
      independentProcessTimersRestored: true,
    };
  } finally {
    phase();
    await context.writeArtifactJson("queue-process-timing.json", timing);
    await context.writeArtifactJson("queue-time-sources.json", observedTimes);
    if (!verified) await page.screenshot({ path: context.pathInArtifacts("queue-process-timing-failure.png"), fullPage: true }).catch(() => undefined);
    await context.writeArtifactJson("queue-request-cost.json", { phases, operations, binarySha, renderer, verified,
      scope: "Owned authenticated browser/Gateway/Rust plus bounded loopback SSE; no paid model, installed-platform or public latency claim" });
  }
});

async function verifyAdjacentQueueReorder(context, page, gateway, model, releaseInitial) {
  const initial = "QUEUE_ORDER_INITIAL";
  const queued = ["QUEUE_ORDER_01", "QUEUE_ORDER_02", "QUEUE_ORDER_03"];
  await login(page, gateway.baseUrl, gateway.authToken);
  const project = page.getByTestId("project-item").filter({ hasText: "KCoder Queue E2E" }).first();
  await project.waitFor({ timeout: 30_000 });
  await project.hover();
  await project.getByTestId("project-new-conversation-button").click();
  await sendComposer(page, initial);
  await page.getByTestId("message-assistant").filter({ hasText: "QUEUE_ORDER_REPLIED_1" }).waitFor({ timeout: 30_000 });
  const panel = page.getByTestId("conversation-queue-panel");
  const rows = panel.locator('[data-testid^="conversation-queue-row-"]');
  const row = marker => rows.filter({ hasText: marker });
  const handle = marker => row(marker).locator('[data-testid^="queue-drag-handle-"]');
  const order = () => rows.evaluateAll((items, markers) => items.map(item =>
    markers.find(marker => item.textContent?.includes(marker)) ?? null), queued);
  for (const marker of queued) {
    await sendComposer(page, marker);
    await row(marker).waitFor({ timeout: 10_000 });
    assert.equal(await row(marker).getAttribute("data-status"), "queued");
  }
  assert.equal(model.requests.length, 1);
  const before = await order();
  assert.deepEqual(before, queued);

  async function drag(source, target) {
    const grip = await handle(source).boundingBox();
    const other = await row(target).boundingBox();
    assert.ok(grip && other, "Adjacent queued rows must have a usable drag handle and drop target");
    const x = grip.x + grip.width / 2;
    const y = grip.y + grip.height / 2;
    const targetY = other.y + other.height / 2;
    const overlay = page.getByTestId("queue-drag-overlay");
    await page.mouse.move(x, y);
    await page.mouse.down();
    try {
      await page.mouse.move(x, y + Math.sign(targetY - y) * 10, { steps: 2 });
      await overlay.waitFor({ timeout: 10_000 });
      await page.mouse.move(x, targetY, { steps: 8 });
    } finally {
      await page.mouse.up();
    }
    await overlay.waitFor({ state: "hidden", timeout: 10_000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return order();
  }

  const afterDown = await drag(queued[0], queued[1]);
  // Keep the second drop adjacent even when diagnosing a failed first drop.
  const upwardTarget = afterDown[1];
  const afterUp = await drag(queued[2], upwardTarget);
  releaseInitial();
  await waitForModelRequests(page, model, 4);
  await page.getByTestId("message-assistant").filter({ hasText: "QUEUE_ORDER_REPLIED_4" }).waitFor({ timeout: 30_000 });
  const received = model.requests.map(request => [initial, ...queued].find(marker => latestUserText(request).includes(marker)) ?? null);
  const proof = { before, afterDown, upwardTarget, afterUp, received,
    expectedAfterDown: [queued[1], queued[0], queued[2]], expectedFinal: [queued[1], queued[2], queued[0]] };
  await context.writeArtifactJson("adjacent-queue-reorder.json", proof);
  assert.deepEqual(received, [initial, ...afterUp], "Native dispatch must match the visible queue after both drops");
  assert.deepEqual(afterDown, proof.expectedAfterDown, "Dropping onto the next queued row moves the source down one place");
  assert.deepEqual(afterUp, proof.expectedFinal, "Dropping onto the previous queued row moves the source up one place");
  return proof;
}

async function verifySettledReceipt(context, page, gateway, model, finishContinuation) {
  const continuation = "QUEUE_FINISH_BEFORE_RECEIPT";
  const followUp = "QUEUE_FOLLOW_UP_ON_IDLE_TURN";
  const hold = [];
  const probe = { clientMessageId: null, turnId: null, finished: false, followUpStarts: 0 };
  await page.routeWebSocket("**/rpc*", route => {
    const upstream = route.connectToServer();
    const receiptIds = new Set();
    route.onMessage(message => {
      let frame;
      try { frame = JSON.parse(String(message)); } catch { upstream.send(message); return; }
      if (frame.method === "turn/start") {
        const input = JSON.stringify(frame.params?.input ?? []);
        if (input.includes(continuation)) probe.clientMessageId = frame.params.clientMessageId;
        if (input.includes(followUp)) probe.followUpStarts++;
      }
      if (frame.method === "turn/receipt/read" && frame.params?.clientMessageId === probe.clientMessageId)
        receiptIds.add(frame.id);
      upstream.send(message);
    });
    upstream.onMessage(message => {
      let frame;
      try { frame = JSON.parse(String(message)); } catch { route.send(message); return; }
      if (receiptIds.delete(frame.id)) {
        const status = frame.result?.receipt?.status;
        if (status === "running") probe.turnId = frame.result.turn?.id ?? frame.result.receipt.turnId;
        if (status === "completed") {
          hold.push(() => route.send(message));
          return;
        }
      }
      if (frame.method === "turn/completed" && frame.params?.turn?.id === probe.turnId)
        probe.finished = true;
      route.send(message);
    });
  });
  await login(page, gateway.baseUrl, gateway.authToken);
  const project = page.getByTestId("project-item").filter({ hasText: "KCoder Queue E2E" }).first();
  await project.hover();
  await project.getByTestId("project-new-conversation-button").click();
  const response = marker => page.getByTestId("message-assistant").getByText(marker, { exact: true });
  try {
    await sendComposer(page, "QUEUE_ESTABLISH_THREAD");
    await response("QUEUE_REPLIED_1").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("pause-response-button").waitFor({ state: "hidden" });
    await sendComposer(page, continuation);
    await waitFor(() => probe.turnId, 15_000, "original input's running receipt");
    await page.waitForFunction(id => Object.keys(localStorage).some(key => {
      if (!key.startsWith("kcoder.pending-inputs.v2:")) return false;
      const row = JSON.parse(localStorage.getItem(key) ?? "null")?.row;
      return row?.id === id && row.status === "running";
    }), probe.clientMessageId, { timeout: 10_000 });
    finishContinuation();
    await waitFor(() => probe.finished, 15_000, "original turn terminal notification");
    await response("QUEUE_REPLIED_2").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("pause-response-button").waitFor({ state: "hidden" });
    await sendComposer(page, followUp);
    await waitFor(() => probe.followUpStarts === 1, 5_000, "next turn starts without waiting for the previous receipt");
    await response("QUEUE_REPLIED_3").waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(await page.locator('[data-testid^="conversation-queue-row-"]').count(), 0);
    assert.equal(model.requests.length, 3);
    return { nextTurnStartedDirectly: true, previousTurnCompleted: true, providerRequests: model.requests.length };
  } finally {
    const delayedReceipts = hold.length;
    for (const reply of hold.splice(0)) reply();
    await context.writeArtifactJson("settled-receipt-follow-up.json", {
      previousTurnCompleted: probe.finished, runningReceiptObserved: Boolean(probe.turnId),
      followUpStarts: probe.followUpStarts, delayedReceipts,
    });
  }
}

async function verifyManualStopFollowUp(context, page, gateway, model, recovery) {
  const original = "QUEUE_MANUAL_STOP_ORIGINAL";
  const followUp = "QUEUE_MANUAL_STOP_FOLLOW_UP";
  const starts = [], stops = [], held = [], recovered = [];
  let originalTurn, stoppedTurn, stagedInputId, queuedBeforeRecovery, waitingUi;
  let releaseStopRequest, heldFollowUpReceipt, disconnectFollowUp, continuedAfterRefresh = false;
  let reconnected = false, verified = false, heldTerminalCount = 0;
  await page.routeWebSocket(url => url.pathname === "/rpc", route => {
    const upstream = route.connectToServer();
    const pending = new Map();
    route.onMessage(raw => {
      let frame;
      try { frame = JSON.parse(String(raw)); } catch { upstream.send(raw); return; }
      const params = frame.params ?? {};
      if (frame.method === "turn/start") {
        const text = JSON.stringify(params.input ?? []);
        const marker = [original, followUp].find(value => text.includes(value));
        const observed = { marker, messageId: params.clientMessageId, threadId: params.threadId, afterRecovery: reconnected };
        starts.push(observed);
        pending.set(frame.id, observed);
      } else if (frame.method === "turn/interrupt") {
        const observed = { turnId: params.turnId, threadId: params.threadId };
        stops.push(observed);
        pending.set(frame.id, observed);
        stoppedTurn = params.turnId;
        if (stops.length === 1) {
          releaseStopRequest = () => upstream.send(raw);
          return;
        }
      } else if (reconnected && ["thread/resume", "thread/read", "turn/receipt/read"].includes(frame.method)) {
        const observation = { method: frame.method, threadId: params.threadId, messageId: params.clientMessageId };
        recovered.push(observation);
        pending.set(frame.id, observation);
      }
      upstream.send(raw);
    });
    upstream.onMessage(raw => {
      let frame;
      try { frame = JSON.parse(String(raw)); } catch { route.send(raw); return; }
      const request = pending.get(frame.id);
      if (request) {
        pending.delete(frame.id);
        const receipt = frame.result?.receipt;
        request.errorCode = frame.error?.code;
        request.interrupted = frame.result?.interrupted;
        request.turnId ??= frame.result?.turn?.id ?? receipt?.turnId;
        request.threadId ??= frame.result?.thread?.id;
        request.status = receipt?.status;
        if (request.marker === original) originalTurn = request.turnId;
        if (recovery !== "none" && !reconnected && request.marker === followUp && request.turnId && !request.errorCode) {
          heldFollowUpReceipt = { messageId: request.messageId, turnId: request.turnId };
          disconnectFollowUp = () => {
            route.close({ code: 4001, reason: "Owned follow-up receipt disconnect" });
            upstream.close();
          };
          return;
        }
        if (recovery === "refresh" && !reconnected && waitingUi === "visible-queue" && request.interrupted === true) return;
      }
      if (!reconnected && stoppedTurn && ["turn/completed", "turn/interrupted"].includes(frame.method) &&
          (frame.params?.turnId ?? frame.params?.turn?.id) === stoppedTurn) {
        // The real terminal notification is separate from the interrupt reply.
        heldTerminalCount++;
        held.push(() => route.send(raw));
        return;
      }
      route.send(raw);
    });
  });
  const users = marker => page.getByTestId("message-user").filter({ hasText: marker });
  const queued = page.locator('[data-testid^="conversation-queue-row-"]').filter({ hasText: followUp });
  const proof = () => ({ verified, recovery, reconnected, originalTurn, stoppedTurn, stagedInputId, queuedBeforeRecovery,
    waitingUi, heldTerminalCount, heldFollowUpReceipt, continuedAfterRefresh,
    starts, stops, recovered, providerRequests: model.requests.length,
    originalProviderAborted: model.requestOutcomes[0]?.aborted === true });
  try {
    await login(page, gateway.baseUrl, gateway.authToken);
    const project = page.getByTestId("project-item").filter({ hasText: "KCoder Queue E2E" }).first();
    await project.hover();
    await project.getByTestId("project-new-conversation-button").click();
    await sendComposer(page, original);
    await page.getByTestId("message-assistant").getByText(`ACTIVE_STREAM_PARTIAL: ${original}`, { exact: false })
      .waitFor({ state: "visible", timeout: 30_000 });
    await waitFor(() => originalTurn, 10_000, "the original turn was admitted");
    await page.getByTestId("pause-response-button").click();
    await waitFor(() => releaseStopRequest, 5_000, "the manual interrupt is awaiting delivery");
    const composer = page.getByTestId("chat-message-input");
    await composer.click();
    await page.keyboard.insertText(followUp);
    const send = page.getByTestId("send-message-button");
    if (await send.isEnabled()) {
      await send.click();
      await queued.waitFor({ state: "visible", timeout: 5_000 });
      waitingUi = "visible-queue";
      stagedInputId = (await queued.getAttribute("data-testid"))?.replace("conversation-queue-row-", "");
    } else {
      assert.match(await composer.innerText(), new RegExp(followUp));
      waitingUi = "draft-retained-while-stopping";
    }
    assert.equal(starts.filter(item => item.marker === followUp).length, 0,
      "a follow-up must not start while the genuine original turn still owns execution");
    releaseStopRequest();
    releaseStopRequest = null;
    await waitFor(() => heldTerminalCount > 0, 10_000, "the manual stop completed on Native and the original terminal was held");
    if (waitingUi === "draft-retained-while-stopping") {
      for (const release of held.splice(0)) release();
      await send.click();
    }
    await waitFor(async () => await queued.isVisible() || starts.some(item => item.marker === followUp),
      10_000, "the follow-up is either visibly queued or already dispatched");
    queuedBeforeRecovery = await queued.isVisible();
    stagedInputId ??= queuedBeforeRecovery
      ? (await queued.getAttribute("data-testid"))?.replace("conversation-queue-row-", "")
      : starts.find(item => item.marker === followUp)?.messageId;
    assert.ok(stagedInputId, "a visible or dispatched follow-up must have a stable input ID");
    if (recovery === "refresh") {
      if (starts.some(item => item.marker === followUp))
        await waitFor(() => heldFollowUpReceipt, 10_000, "the follow-up was accepted but its start receipt was withheld");
      reconnected = true;
      held.length = 0;
      await page.reload({ waitUntil: "domcontentloaded" });
      await users(original).waitFor({ state: "visible", timeout: 20_000 });
      if (!heldFollowUpReceipt) {
        await queued.waitFor({ state: "visible", timeout: 10_000 });
        assert.equal(await queued.getAttribute("data-testid"), `conversation-queue-row-${stagedInputId}`);
        assert.equal(starts.filter(item => item.marker === followUp).length, 0);
        await page.getByTestId("resume-queue-button").click();
        continuedAfterRefresh = true;
      }
    } else {
      for (const release of held.splice(0)) release();
      if (recovery === "disconnect") {
        await waitFor(() => heldFollowUpReceipt, 10_000, "Native accepted the follow-up on the original socket");
        reconnected = true;
        disconnectFollowUp();
      }
    }

    await page.getByTestId("message-assistant").getByText(`deterministic renderer response: ${followUp}`, { exact: false })
      .waitFor({ state: "visible", timeout: 30_000 });
    await queued.waitFor({ state: "detached", timeout: 10_000 });
    await page.getByTestId("pause-response-button").waitFor({ state: "hidden", timeout: 10_000 });
    assert.equal(await users(original).count(), 1);
    assert.equal(await users(followUp).count(), 1);
    assert.equal(stops.length, 1);
    assert.equal(stops[0].turnId, originalTurn);
    assert.equal(stops[0].interrupted, true);
    const sent = starts.filter(item => item.marker === followUp);
    assert.ok(sent.length > 0 && sent.every(item => item.messageId === stagedInputId && item.threadId === starts[0].threadId),
      "every attempt must preserve the original follow-up and conversation IDs");
    const receipts = recovered.filter(item => item.method === "turn/receipt/read" && item.messageId === stagedInputId &&
      ["running", "completed"].includes(item.status) && item.turnId);
    const acceptedTurns = new Set([...sent.filter(item => item.turnId && !item.errorCode), ...receipts].map(item => item.turnId));
    assert.equal(acceptedTurns.size, 1, "the original start and recovered receipts must refer to one accepted turn");
    if (heldFollowUpReceipt) assert.ok(receipts.some(item => item.turnId === heldFollowUpReceipt.turnId),
      "recovery must confirm the exact native turn whose start receipt was lost");
    assert.deepEqual(model.requests.map(latestUserText), [original, followUp]);
    assert.equal(model.requestOutcomes[0].aborted, true);
    verified = true;
    await page.screenshot({ path: context.pathInArtifacts("manual-stop-follow-up.png") });
    return proof();
  } catch (error) {
    await page.screenshot({ path: context.pathInArtifacts("manual-stop-failure.png") }).catch(() => {});
    throw error;
  } finally {
    releaseStopRequest?.();
    for (const release of held.splice(0)) release();
    await context.writeArtifactJson("manual-stop-follow-up.json", proof());
  }
}

async function login(page, baseUrl, token) {
  const response = await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200);
  await page.locator('input[name="token"]').fill(token);
  await Promise.all([
    page.waitForURL(url => !url.pathname.startsWith("/login"), { timeout: 20_000 }),
    page.locator('button[type="submit"]').click(),
  ]);
  await page.getByTestId("desktop-sidebar").waitFor({ state: "visible", timeout: 60_000 });
}

async function sendComposer(page, text) {
  const composer = page.getByTestId("chat-message-input");
  await composer.waitFor({ state: "visible", timeout: 30_000 });
  await composer.click();
  await page.keyboard.insertText(text);
  await page.getByTestId("send-message-button").click();
}

function latestUserText(request) {
  const user = [...(request.messages ?? [])].reverse().find(message => message?.role === "user");
  if (typeof user?.content === "string") return user.content;
  return (user?.content ?? []).flatMap(part =>
    part?.type === "text" && typeof part.text === "string" ? [part.text] : []
  ).join("\n");
}

async function waitForModelRequests(page, model, count) {
  await waitForCondition(page, () => model.requests.length >= count);
}

async function waitForCondition(page, condition) {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > 60_000) throw new Error("等待 queue/guidance/interrupt 闭环超时");
    await page.waitForTimeout(100);
  }
}
