import assert from "node:assert/strict";
import { mkdir, unlink, readFile, cp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { repoRoot, requireExecutable, runE2E, waitFor } from "../../harness/run-context.mjs";
import { exportMobileWeb } from "../../harness/mobile-web-export.mjs";
import { captureMobileExportSourceSnapshot } from "../../harness/mobile-export-source-snapshot.mjs";
import { inspectMobileWebExportSourceIdentity } from "../../harness/mobile-web-export-archive.mjs";
import { assertPathWithinApprovedRoots } from "../../harness/mobile-web-export-input.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";
import { startGateway } from "../../harness/gateway.mjs";
import { startChromium } from "../../harness/chromium.mjs";
import { startApprovalModelFixture } from "../../harness/approval-model.mjs";
import { materializeOwnedDependencies } from "../../harness/owned-dependencies.mjs";
import { buildGatewayMobileWebManifest, writeGatewayMobileWebManifest } from "../../../mobile/scripts/gateway-mobile-web-manifest.mjs";

async function composerGeometry(page) {
  return page.evaluate(() => {
    const rect = selector => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    };
    return Object.fromEntries(Object.entries({
      toolbar: '[data-testid="composer-toolbar"]',
      attachment: '[data-testid="composer-attachment"]',
      model: '[data-testid="conversation-model-selector"]',
      notices: '[data-testid="composer-status-slot"]',
      noticeButton: '[data-testid="composer-notices-toggle"]',
      actions: '[data-testid="composer-primary-actions"]',
      stopSlot: '[data-testid="composer-stop-slot"]',
      stop: '[data-testid="stop-turn"]',
      stopGlyph: '[data-testid="stop-turn"] svg',
      send: '[data-testid="send-message"], [data-testid="queue-message"]',
      sendGlyph: '[data-testid="send-message"] svg, [data-testid="queue-message"] svg',
      sendCaption: '[data-testid="composer-send-caption"]',
    }).map(([key, selector]) => [key, rect(selector)]));
  });
}

function assertComposerAlignment(geometry) {
  for (const key of ['attachment', 'model', 'notices', 'actions', 'stopSlot', 'stop', 'noticeButton', 'send']) {
    const box = geometry[key];
    if (!box) continue;
    const minimumHeight = { attachment: 24, model: 28, send: 32 }[key] ?? 44;
    assert.ok(box.height >= minimumHeight, `${key} keeps its compact visual height or reserved control slot`);
    assert.ok(Math.abs(box.cy - geometry.send.cy) <= 1, `${key} shares the send button centerline`);
  }
  for (const key of ['stop', 'send']) {
    const glyph = geometry[`${key}Glyph`], box = geometry[key];
    if (!glyph) continue;
    assert.ok(Math.abs(glyph.cy - box.cy) <= 1, `${key} glyph is vertically centered inside its button`);
    if (key === 'stop') assert.ok(Math.abs(glyph.cx - box.cx) <= 1, 'stop glyph is horizontally centered');
    else {
      const caption = geometry.sendCaption;
      assert.ok(caption && glyph.cx < caption.cx, 'send keeps the plane before its visible caption');
      assert.ok(Math.abs(caption.cy - box.cy) <= 1, 'send caption shares the button centerline');
      assert.ok(Math.abs(((glyph.x + caption.x + caption.width) / 2) - box.cx) <= 1, 'plane and caption are centered as a group');
    }
  }
}

function assertComposerHorizontalStability(before, after) {
  assert.equal(before.notices, null, 'the removed queue entry reserves no toolbar slot');
  assert.equal(after.notices, null, 'the removed queue entry reserves no toolbar slot');
  for (const key of ['model', 'actions', 'stopSlot', 'send']) {
    assert.ok(Math.abs(before[key].x - after[key].x) <= 1 && Math.abs(before[key].width - after[key].width) <= 1,
      `${key} retains its horizontal bounds through a turn/queue transition`);
  }
}

const MATRIX = [
  { width: 390, language: "zh-CN", theme: "light" },
  { width: 320, language: "zh-CN", theme: "dark" },
  { width: 390, language: "en", theme: "dark" },
  { width: 320, language: "en", theme: "light" },
];
process.umask(0o077);
await runE2E(import.meta.url, {
  testId: "mobile-live-thinking-status", tier: "full-integration", retainSuccessLogs: true, retainSuccessEvidence: true,
  modelPolicy: "Model-independent reasoning status and animation over owned Gateway/Rust app-server, gated loopback SSE and Chromium with normal/reduced motion; native connectivity explicitly unavailable; no paid model or native-device claim",
}, async run => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder"), "KCoder app-server");
  const pinnedRoot = process.env.KCODER_E2E_MOBILE_WEB_ROOT;
  const pinnedManifest = process.env.KCODER_E2E_MOBILE_EXPORT_MANIFEST;
  const pinnedSha256 = process.env.KCODER_E2E_MOBILE_EXPORT_MANIFEST_SHA256;
  assert.ok([pinnedRoot, pinnedManifest, pinnedSha256].every(Boolean) || ![pinnedRoot, pinnedManifest, pinnedSha256].some(Boolean),
    "prebuilt UI retry requires a bundle, its export manifest and the manifest SHA-256 pin");
  let web;
  if (pinnedRoot) {
    const approved = [resolve(repoRoot, "target/e2e"), resolve(repoRoot, "target/test")];
    const root = await assertPathWithinApprovedRoots(pinnedRoot, approved, "thinking bundle");
    const manifestPath = await assertPathWithinApprovedRoots(pinnedManifest, approved, "thinking export manifest");
    const bytes = await readFile(manifestPath);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), pinnedSha256);
    const manifest = JSON.parse(bytes);
    assert.equal(manifest.status, "complete");
    const source = await inspectMobileWebExportSourceIdentity({ sourceRoots: [
      { name: "mobile", path: resolve(repoRoot, "apps/kcoder-studio/mobile"), destination: "apps/kcoder-studio/mobile" },
      { name: "studio-shared", path: resolve(repoRoot, "apps/kcoder-studio/shared"), destination: "apps/kcoder-studio/shared" },
    ] });
    assert.equal(source.sourceTreeSha256, manifest.sourceTreeSha256, "prebuilt bundle must match current Mobile and shared source");
    await buildGatewayMobileWebManifest(root, { expectedFiles: manifest.bundleFiles });
    const path = run.pathInState("mobile-web-export");
    await cp(root, path, { recursive: true, force: false, errorOnExist: true });
    web = { path, bundleFiles: manifest.bundleFiles };
    await run.writeArtifactJson("pinned-build.json", { manifestPath, manifestSha256: pinnedSha256, sourceTreeSha256: source.sourceTreeSha256 });
  } else {
    const frozen = run.pathInState("frozen-source");
    const source = await captureMobileExportSourceSnapshot({ snapshotRoot: frozen, layout: "preflight-source-root", freezeFiles: true,
      sourceRoots: [
        { name: "mobile", path: resolve(repoRoot, "apps/kcoder-studio/mobile"), destination: "apps/kcoder-studio/mobile" },
        { name: "studio-shared", path: resolve(repoRoot, "apps/kcoder-studio/shared"), destination: "apps/kcoder-studio/shared" },
      ],
    });
    await run.writeArtifactJson("frozen-source.json", source);
    const dependencies = await materializeOwnedDependencies(run, {
      sourceRoot: resolve(repoRoot, "apps/kcoder-studio/mobile/node_modules"),
      destination: run.pathInState("frozen-dependencies"), label: "thinking-dependencies-snapshot",
    });
    let lastPhase;
    web = await exportMobileWeb(run, { label: "thinking-web", deployMount: true, dependencyRoot: dependencies.root,
      mobileRoot: resolve(frozen, "apps/kcoder-studio/mobile"),
      onProgress: progress => { const phase = progress.phase ?? progress.event; if (phase !== lastPhase) { lastPhase = phase; console.log(`[thinking-build] ${phase}`); } } });
  }
  await writeGatewayMobileWebManifest(web.path, await buildGatewayMobileWebManifest(web.path, { expectedFiles: web.bundleFiles }));
  // Preserve only the credential-free verified bundle for recording retries.
  await cp(web.path, run.pathInArtifacts("mobile-web-candidate"), { recursive: true, force: false, errorOnExist: true });
  const workspace = await materializeWorkspace(run, "minimal", { instanceId: "thinking-status" });
  const config = run.pathInState("config"); await mkdir(config, { mode: 0o700 }); await run.writeStateJson("config/settings.json", {});
  let gate = -1;
  const provider = await startApprovalModelFixture(run, { responseSteps: () => [
    { ready: () => gate >= 0, delta: { role: "assistant", reasoning_content: "正在分析第一步。" } },
    { ready: () => gate >= 1, delta: { reasoning_content: "继续分析第二步。" } },
    { ready: () => gate >= 2, delta: { content: "THINKING_STATUS_REPLY" } },
    { finishReason: "stop" },
  ] });
  const settingsFile = await run.writeStateJson("settings.json", { active_provider: "thinking-status", providers: {
    "thinking-status": { api_format: "openai_chat_completions", authentication: { mode: "none" }, endpoint: provider.baseUrl,
      default_model: "thinking-model", context_window_tokens: 128000, max_output_tokens: 128, output_headroom_tokens: 4096,
      request_timeout_secs: 45, no_proxy: true, extra_body: {} },
  } });
  const serversFile = await run.writeStateJson("servers.json", [{ id: "local", label: "Thinking target", transport: "local", command: binary, workspace: workspace.path, settingsFile }]);
  const browser = await startChromium(run, { label: "thinking-browser", noSandbox: true, windowSize: { width: 600, height: 1040 } });
  const errors = [], cases = [], captures = [];
  for (const scenario of process.argv.includes("--smoke") ? MATRIX.slice(0, 1) : MATRIX) {
    gate = -1;
    const label = `${scenario.width}-${scenario.language}-${scenario.theme}`, gatewayLabel = `${label}-gateway`;
    const gateway = await startGateway(run, { label: gatewayLabel, auth: true, workspace: workspace.path, serversFile, kcoderBin: binary,
      env: { KCODER_CONFIG_DIR: config, KCODER_STUDIO_MOBILE_WEB_ROOT: web.path,
        // This UI protocol fixture has no channels; do not stage a native SDK bundle.
        KCODER_NATIVE_CONNECTIVITY_BINDING_V1: "unavailable-for-ui-protocol-fixture" } });
    let page = await browser.newPage({ viewport: { width: scenario.width, height: 844 } });
    let video = null;
    const ui = id => page.locator(`[data-testid="${id}"]:visible`);
    const summarySelector = '[data-testid^="ordered-message-processing-"][data-testid$="-toggle"]:visible';
    const summaries = () => page.locator(summarySelector);
    const running = scenario.language === "en" ? "Running" : "进行中";
    const completed = scenario.language === "en" ? "Completed" : "已完成";
    const stopped = scenario.language === "en" ? "Stopped" : "已停止";
    let stage = "connect";
    page.on("pageerror", error => errors.push({ label, stage, message: error.message }));
    const capture = async name => {
      await page.evaluate(() => document.activeElement?.blur()); await page.waitForTimeout(400);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `${label}/${name} overflow`);
      const path = run.pathInArtifacts(`${label}-${name}.png`); await page.screenshot({ path }); captures.push(path);
      console.log(`[thinking-status] ${label} ${name}`);
    };
    try {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.addInitScript(preferences => localStorage.setItem("kcoder-studio:mobile-app-preferences:v1",
        JSON.stringify({ ...preferences, interfaceVersion: "v3", thinkingCollapsedByDefault: true, toolsCollapsedByDefault: true })), scenario);
      await page.goto(`${gateway.baseUrl}/mobile/`, { waitUntil: "domcontentloaded" });
      await ui("welcome-direct-connection").click(); await ui("gateway-endpoint").fill(gateway.baseUrl);
      await ui("gateway-token").fill(gateway.authToken); await ui("gateway-connect").click();
      await ui("home-interface-v3").waitFor({ timeout: 45_000 });
      const homeUrl = page.url();
      await ui("new-workspace-local-0").click();
      await waitFor(async () => await ui("draft-model-selector").isEnabled(), 45_000, "actual target is ready");
      if (process.argv.includes("--record") && label === "390-zh-CN-light") {
        // Begin recording only after authentication; credentials never enter the video.
        const authenticated = page;
        page = await browser.newPage({ viewport: { width: scenario.width, height: 844 },
          storageState: await authenticated.context().storageState({ indexedDB: true }),
          recordVideo: { dir: run.pathInArtifacts("video"), size: { width: scenario.width, height: 844 } } });
        video = page.video();
        // CDP-created pages can retain a shorter native surface than their viewport.
        const screen = await page.context().newCDPSession(page);
        try {
          const { windowId } = await screen.send("Browser.getWindowForTarget");
          await page.setViewportSize({ width: scenario.width, height: 844 });
          await screen.send("Browser.setWindowBounds", { windowId, bounds: { width: scenario.width, height: 984 } });
        } finally { await screen.detach(); }
        page.on("pageerror", error => errors.push({ label, stage, message: error.message }));
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
        await ui("home-interface-v3").waitFor({ timeout: 45_000 });
        await ui("new-workspace-local-0").click();
        await waitFor(async () => await ui("draft-model-selector").isEnabled(), 45_000, "recorded draft is ready");
        await authenticated.close();
        await page.bringToFront();
      }
      stage = "first-reasoning-delta";
      await ui("message-input").fill("检查思考过程的真实状态。"); await ui("send-message").click();
      await ui("pending-reply").waitFor({ timeout: 30_000 });
      await capture("waiting-reply");
      const waitingBox = await ui("pending-reply-header").boundingBox();
      const composerBefore = await ui("message-input-root").boundingBox();
      const idleControls = await composerGeometry(page); assertComposerAlignment(idleControls);
      assert.equal(await ui("workspace-operation-stage").count(), 0);
      assert.equal(await page.getByText(scenario.language === "en" ? "KCoder is thinking…" : "KCoder 正在思考…", { exact: true }).count(), 0);
      gate = 0;
      await summaries().last().waitFor({ timeout: 30_000 }); await ui("stop-turn").waitFor();
      const first = summaries().last();
      await waitFor(async () => (await first.getAttribute("aria-label")).includes(running), 10_000, "first reasoning delta is in progress");
      assert.equal((await first.getAttribute("aria-label")).includes(completed), false);
      assert.equal(await first.getAttribute("aria-expanded"), "false");
      const glyph = first.locator('[data-testid="processing-live-glyph"]');
      await glyph.waitFor();
      const transform = () => glyph.evaluate(node => getComputedStyle(node).transform);
      const initialTransform = await transform();
      await waitFor(async () => await transform() !== initialTransform, 5_000, "collapsed reasoning glyph rotates");
      const headerBox = await first.boundingBox();
      assert.ok(Math.abs(headerBox.height - waitingBox.height) <= 1, "first delta reuses a single-height header");
      assert.ok(Math.abs(headerBox.x - waitingBox.x) <= 1, "first delta preserves the reply glyph alignment");
      assert.equal(await ui("pending-reply").count(), 0);
      assert.ok(Math.abs((await ui("message-input-root").boundingBox()).y - composerBefore.y) <= 1, "first delta does not move the composer");
      assert.ok(!/进行中|已完成|Running|Completed/.test(await first.innerText()), "normal status has no extra subtitle");
      await capture("thinking-running");
      const runningControls = await composerGeometry(page); assertComposerAlignment(runningControls);
      assertComposerHorizontalStability(idleControls, runningControls);
      stage = "queued-message-inline";
      await ui("message-input").fill("仅检查队列布局，不发送给模型。");
      await page.evaluate(() => document.activeElement?.blur());
      await page.waitForTimeout(250);
      const filledComposer = await ui("message-input-root").boundingBox();
      await ui("queue-message").click();
      await ui("queued-message-0").waitFor();
      await waitFor(async () => await ui("edit-queued-message-0").isEnabled() && await ui("send-progress").count() === 0,
        10_000, "queued intent is saved and the send indicator has settled");
      assert.equal(await ui("composer-notices-toggle").count(), 0, "queued rows are visible without a numbered toolbar entry");
      const queuedComposer = await ui("message-input-root").boundingBox();
      const queuedControls = await composerGeometry(page);
      await run.writeArtifactJson(`${label}-queued-controls.json`, queuedControls);
      assertComposerAlignment(queuedControls);
      assertComposerHorizontalStability(runningControls, queuedControls);
      await run.writeArtifactJson(`${label}-composer-geometry.json`, { empty: composerBefore, filled: filledComposer, queued: queuedComposer });
      // Compare empty/unfocused input on both sides; clearing a filled draft is a deliberate input transition.
      const queuedRow = await ui("queued-message-0").boundingBox();
      assert.ok(queuedRow.y + queuedRow.height <= queuedComposer.y + 1, "compact queued rows stay above the composer in normal flow");
      assert.ok(queuedRow.height <= 52, "a plain queued message stays a compact single row");
      await ui("edit-queued-message-0").click();
      await ui("queued-message-edit-input").fill("编辑后的排队消息，不发送给模型。");
      await ui("queued-message-edit-save").click();
      await ui("queued-message-edit-input").waitFor({ state: "hidden" });
      assert.match(await ui("queued-message-0").innerText(), /编辑后的排队消息/);
      const removeQueued = ui("remove-queued-message-0");
      await removeQueued.waitFor();
      await waitFor(async () => await removeQueued.isEnabled(), 10_000, "queued receipt is saved before removal");
      await capture("queue-details");
      await removeQueued.click();
      await waitFor(async () => await ui("queued-messages").count() === 0, 10_000, "queue entry clears after explicit removal");
      const removedControls = await composerGeometry(page); assertComposerAlignment(removedControls);
      assertComposerHorizontalStability(queuedControls, removedControls);
      stage = "reasoning-disclosure";

      await first.click(); await page.getByText("正在分析第一步。", { exact: false }).filter({ visible: true }).waitFor();
      gate = 1;
      await page.getByText("继续分析第二步。", { exact: false }).filter({ visible: true }).waitFor({ timeout: 15_000 });
      assert.ok((await first.getAttribute("aria-label")).includes(running));
      await capture("thinking-expanded");
      await first.click(); assert.equal(await first.getAttribute("aria-expanded"), "false");
      assert.ok(Math.abs((await first.boundingBox()).x - headerBox.x) <= 1, "spinner does not shift the header");
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.waitForTimeout(250);
      const reducedTransform = await transform();
      await page.waitForTimeout(200);
      assert.equal(await transform(), reducedTransform, "reduced motion keeps the live glyph static");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await waitFor(async () => await transform() !== reducedTransform, 5_000, "rotation resumes after reduced motion is disabled");
      stage = "turn-complete"; gate = 2;
      await ui("message-assistant").getByText("THINKING_STATUS_REPLY", { exact: false }).waitFor({ timeout: 30_000 });
      await waitFor(async () => await ui("stop-turn").count() === 0, 30_000, "authoritative turn completion");
      // Authoritative history can replace live block IDs; identify the completed reply by its visible content.
      const past = ui("message-assistant").filter({ hasText: "THINKING_STATUS_REPLY" }).locator(summarySelector);
      assert.ok((await past.getAttribute("aria-label")).includes(completed));
      assert.equal((await past.getAttribute("aria-label")).includes(running), false);
      assert.equal(await past.locator('[data-testid="processing-live-glyph"]').count(), 0);
      const completedHeader = await past.boundingBox();
      assert.ok(Math.abs(completedHeader.height - headerBox.height) <= 1, "terminal status preserves header height");
      const completedComposer = await ui("message-input-root").boundingBox();
      const completedControls = await composerGeometry(page); assertComposerAlignment(completedControls);
      assertComposerHorizontalStability(runningControls, completedControls);
      await run.writeArtifactJson(`${label}-toolbar-geometry.json`, { idleControls, runningControls, queuedControls, removedControls, completedControls });
      await run.writeArtifactJson(`${label}-completion-geometry.json`, { before: composerBefore, after: completedComposer });
      assert.ok(Math.abs(completedComposer.y - composerBefore.y) <= 1, "completion does not move the composer");
      await capture("thinking-completed");
      stage = "next-turn"; gate = 0;
      await ui("message-input").fill("第二轮思考中停止。"); await ui("send-message").click();
      await waitFor(async () => await summaries().count() === 2, 30_000, "second reasoning row arrived");
      const second = ui("message-assistant").filter({ hasNotText: "THINKING_STATUS_REPLY" }).locator(summarySelector);
      assert.ok((await past.getAttribute("aria-label")).includes(completed), "past reasoning stays completed during another turn");
      assert.equal(await past.locator('[data-testid="processing-live-glyph"]').count(), 0);
      await waitFor(async () => (await second.getAttribute("aria-label")).includes(running), 10_000, "second turn is in progress");
      stage = "stop-thinking";
      await ui("stop-turn").click();
      await waitFor(async () => await ui("stop-turn").count() === 0, 30_000, "interrupt acknowledged");
      assert.ok((await second.getAttribute("aria-label")).includes(stopped));
      assert.equal((await second.getAttribute("aria-label")).includes(completed), false);
      assert.equal(await second.locator('[data-testid="processing-live-glyph"]').count(), 0);
      await capture("thinking-stopped");
      cases.push({ ...scenario, reducedMotion: true, rotatingGlyph: true, streamingReasoning: true, completedReceipt: true, pastTurnUnchanged: true, interruptedReceipt: true, stableHeader: true, stableComposer: true, queuedDisclosure: true });
    } catch (error) {
      await capture("failure"); await run.writeArtifactJson("failure-stage.json", { label, stage, errors, body: await page.locator("body").innerText() }); throw error;
    } finally {
      gate = 2; await page.close();
      if (video) {
        const raw = await video.path();
        await video.saveAs(run.pathInArtifacts("thinking-spinner.webm"));
        await unlink(raw);
      }
      await run.stopOwned(gatewayLabel);
    }
  }
  await run.writeArtifactJson("page-errors.json", errors); assert.deepEqual(errors, []);
  return { cases, captures, errors };
});
