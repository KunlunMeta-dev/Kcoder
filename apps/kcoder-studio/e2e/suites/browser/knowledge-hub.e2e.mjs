import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { startChromium } from "../../harness/chromium.mjs";
import { startGateway, waitForGatewayRpcToken } from "../../harness/gateway.mjs";
import {
  KNOWLEDGE_HUB_ANSWER_MARKER, KNOWLEDGE_HUB_ASK_MARKER, KNOWLEDGE_HUB_READY_MARKER,
  KNOWLEDGE_HUB_REUSE_MARKER, startKnowledgeHubModelFixture,
} from "../../harness/knowledge-hub-model.mjs";
import { KUNLUN_FIXTURE_EMPTY_WORKSPACE, KUNLUN_FIXTURE_SEED, KUNLUN_FIXTURE_USERNAME,
  KUNLUN_FIXTURE_WORKSPACE, startKunlunKbFixture } from "../../harness/kunlun-kb-fixture.mjs";
import { assertRendererBuildFresh } from "../../harness/renderer-build.mjs";
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from "../../harness/rpc.mjs";
import { repoRoot, runE2E, waitFor } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";

// Server knowledge bases (Knowledge Hub) through the real browser, Gateway and Native
// app-server against a loopback fake Kunlun KB. The deterministic provider only drives the
// local_knowledge_search tool round trip; nothing here measures retrieval or model quality.

await assertRendererBuildFresh();

const HANDBOOK = "Engineering Handbook";
const RELEASE_CHECKLIST = "Release Checklist";
const WRITE_KB = "E2E Write KB";
const ALPHA = "# Alpha guide\n\nExpenses above 500 CNY need a receipt.\n\nTravel must be booked through the portal.\n";
const BETA = "# Beta notes\n\nVPN accounts are opened by IT.\n";

await runE2E(import.meta.url, {
  testId: "knowledge-hub-server-knowledge-browser-flow",
  tier: "full-integration",
  modelPolicy: "model-independent fake Kunlun KB and deterministic provider; protocol and UI round trip only",
  retainSuccessLogs: true,
}, async context => {
  const phases = [];
  const phase = async (name, body) => {
    const started = Date.now();
    const value = await body();
    phases.push({ name, durationMs: Date.now() - started });
    return value;
  };
  const password = `kh-e2e-${randomBytes(18).toString("base64url")}`;
  context.registerSecret(password);
  const replacementPassword = `kh-e2e-${randomBytes(18).toString("base64url")}`;
  context.registerSecret(replacementPassword);
  const kunlun = await startKunlunKbFixture(context, {
    password, chatStepMs: 250, supportsQueryRewrite: false, uuidChunks: true, accountConsole: true,
  });
  const model = await startKnowledgeHubModelFixture(context);
  const { path: workspace } = await materializeWorkspace(context, "minimal", { instanceId: "knowledge-hub" });
  const configDir = context.pathInState("config");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const settingsFile = await context.writeStateJson("knowledge-hub-settings.json", {
    active_provider: "kh-e2e",
    providers: {
      "kh-e2e": {
        api_format: "openai_chat_completions", endpoint: model.baseUrl, default_model: "kh-e2e-model",
        context_window_tokens: 128_000, output_headroom_tokens: 8_192, max_output_tokens: 8_192,
        request_timeout_secs: 30, no_proxy: true, discover_models: false, extra_body: {},
      },
    },
  });
  // File-backed credentials keep the owned profile independent of any desktop keyring.
  await context.writeStateJson("config/settings.json", {
    credential_store: "file",
    // Existing profiles can have an explicit Studio selection saved before Knowledge Hub shipped.
    tools: { studio: { kcoder: ["read", "glob"] } },
  });
  await context.writeStateJson("config/credentials.json", { "kh-e2e": { type: "api", key: "deterministic-local-fixture" } });
  const serversFile = await context.writeStateJson("servers.json", [{
    id: "local", label: "Local", transport: "local",
    command: process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder"), workspace, settingsFile,
  }]);
  const gateway = await startGateway(context, { label: "knowledge-hub-gateway", workspace, serversFile, env: { KCODER_CONFIG_DIR: configDir } });
  const threadId = await seedThread(context, gateway);
  const chromium = await startChromium(context, { label: "knowledge-hub-chromium" });
  const page = await chromium.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  context.addCleanup("close Knowledge Hub page", () => page.close());
  const browserErrors = [];
  const rejectedResponses = [];
  page.on("pageerror", error => browserErrors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400) rejectedResponses.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  let completed = false;
  // Paths are resolved now: the run context rejects new artifact paths once it is finishing.
  const failureScreenshot = context.pathInArtifacts("knowledge-hub-failure.png");
  const failureUi = context.pathInArtifacts("knowledge-hub-failure-ui.json");
  context.addCleanup("capture failed Knowledge Hub UI", async () => {
    if (completed) return;
    await page.screenshot({ path: failureScreenshot, fullPage: true }).catch(() => {});
    const text = await page.locator("body").innerText().catch(() => "");
    await writeFile(failureUi, JSON.stringify(context.redactValue({ url: page.url(), text: text.slice(0, 8000), rejectedResponses,
      fixtureRequests: kunlun.requests.slice(-60), modelObservations: model.observations }), null, 2));
  });
  const shot = name => page.screenshot({ path: context.pathInCase("system-chromium", "knowledge-hub", `${name}.png`) });
  await mkdir(context.pathInCase("system-chromium", "knowledge-hub"), { recursive: true });
  const kbButton = name => page.getByTestId("knowledge-hub-kb-list").getByRole("button", { name: new RegExp(name) });
  const closeDialog = async () => {
    await page.keyboard.press("Escape");
    await page.getByTestId("knowledge-hub-document-dialog").waitFor({ state: "detached", timeout: 10_000 });
  };
  const closeCitation = async () => {
    await page.keyboard.press("Escape");
    await page.getByTestId("knowledge-hub-citation-dialog").waitFor({ state: "detached", timeout: 10_000 });
  };
  const openKnowledgeSelector = async () => {
    await page.getByTestId("add-context-button").click();
    const entry = page.getByTestId("knowledge-server-selector-entry");
    await entry.waitFor({ timeout: 30_000 });
    await waitFor(() => entry.isEnabled(), 10_000, "knowledge selector is enabled before sending", 100, context.abortSignal);
    await entry.click();
    const dialog = page.getByTestId("knowledge-server-selector-dialog");
    await dialog.waitFor({ timeout: 30_000 });
    return dialog;
  };
  const confirmKnowledgeSelection = async dialog => {
    await page.getByTestId("knowledge-server-selector-save").click();
    await dialog.waitFor({ state: "detached", timeout: 30_000 });
  };
  const observeDraftTraffic = socket => {
    socket.on("framesent", ({ payload }) => {
      try {
        if (JSON.parse(String(payload)).method === "thread/start") draftThreadStarts++;
      } catch { /* Ignore non-RPC frames. */ }
    });
  };
  let draftThreadStarts = 0;

  const login = await phase("gate-and-login", async () => {
    await page.goto(`${gateway.baseUrl}/knowledge-hub`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("knowledge-hub-gate").waitFor({ timeout: 120_000 });
    assert.equal(await page.getByTestId("knowledge-hub-kb-list").count(), 0, "no knowledge operations before connecting");
    await shot("01-gate");
    await page.getByTestId("knowledge-hub-connect").click();
    await page.getByTestId("knowledge-hub-login-dialog").waitFor();
    await page.getByTestId("knowledge-hub-address").fill(kunlun.baseUrl);
    await page.getByTestId("knowledge-hub-username").fill(KUNLUN_FIXTURE_USERNAME);
    await page.getByTestId("knowledge-hub-password").fill("wrong-password-for-e2e");
    await page.getByTestId("knowledge-hub-login-submit").click();
    const error = page.getByTestId("knowledge-hub-login-error");
    await error.waitFor({ timeout: 60_000 });
    const failureKind = await error.getAttribute("data-failure-kind");
    assert.equal(failureKind, "invalidCredentials");
    assert.equal(kunlun.counters.loginFailures, 1);
    await page.getByTestId("knowledge-hub-password").fill(password);
    await page.getByTestId("knowledge-hub-login-submit").click();
    await page.getByTestId("knowledge-hub-password-gate").waitFor({ timeout: 60_000 });
    assert.equal(kunlun.counters.logins, 1);
    return { failureKind };
  });

  const account = await phase("forced-password-to-account", async () => {
    const gate = page.getByTestId("knowledge-hub-password-gate");
    const forced = gate.getByTestId("knowledge-hub-forced-password").getByTestId("knowledge-hub-account");
    await forced.waitFor({ timeout: 30_000 });
    assert.equal(await page.getByTestId("knowledge-hub-kb-list").count(), 0);
    assert.equal(await page.getByTestId("knowledge-hub-console-open").count(), 0);
    assert.equal(kunlun.requests.some(request => request.path === "/api/v1/knowledge-bases"), false);
    await forced.locator('input[name="currentPassword"]').fill(password);
    await forced.locator('input[name="newPassword"]').fill(replacementPassword);
    await forced.locator('input[name="confirmPassword"]').fill(replacementPassword);
    await forced.getByRole("button", { name: /^(修改密码|Change password)$/ }).click();
    await gate.waitFor({ state: "detached", timeout: 30_000 });
    await kbButton(HANDBOOK).waitFor({ timeout: 30_000 });
    const resetStatuses = kunlun.requests.filter(request => request.method === "POST" && request.path === "/api/v1/auth/password")
      .map(request => request.status);
    assert.deepEqual(resetStatuses, [204]);
    assert.equal(kunlun.counters.logins, 1, "the active login remains usable after changing the temporary password");

    await page.getByTestId("knowledge-hub-console-open").click();
    const consoleDialog = page.getByTestId("knowledge-hub-console");
    const profile = consoleDialog.getByTestId("knowledge-hub-account");
    await profile.getByText(`${KUNLUN_FIXTURE_USERNAME} · kh-e2e@example.invalid`, { exact: true }).waitFor({ timeout: 30_000 });
    const name = await profile.getByLabel(/^(显示名称|Display name)$/).inputValue();
    assert.equal(name, "KH E2E");
    assert.equal(await consoleDialog.getByTestId("knowledge-console-account").getAttribute("aria-current"), "page");
    assert.equal(await consoleDialog.locator('[data-testid^="knowledge-console-"]').count(), 1, "a normal account only has its own profile section");
    await shot("01b-normal-account-console");
    await page.keyboard.press("Escape");
    await consoleDialog.waitFor({ state: "detached", timeout: 10_000 });
    return { resetStatuses, originalLoginRetained: true, accountName: name };
  });

  const download = await phase("download-original-and-switch-workspace", async () => {
    await kbButton(HANDBOOK).click();
    await page.getByTestId("knowledge-hub-doc-doc-vpn").click();
    const documentDialog = page.getByTestId("knowledge-hub-document-dialog");
    const downloadButton = documentDialog.getByRole("button", { name: /^(下载原文件|Download original)$/ });
    await downloadButton.waitFor({ timeout: 30_000 });
    const [file] = await Promise.all([
      page.waitForEvent("download", { timeout: 30_000 }),
      downloadButton.click(),
    ]);
    const original = KUNLUN_FIXTURE_SEED[0].documents.find(doc => doc.id === "doc-vpn");
    assert.equal(file.suggestedFilename(), original.fileName);
    const downloadedPath = context.pathInState(`downloads/${original.fileName}`);
    await file.saveAs(downloadedPath);
    const bytes = await readFile(downloadedPath);
    assert.deepEqual(bytes, Buffer.from(original.content, "utf8"));
    const downloads = () => kunlun.requests.filter(request => request.path === "/api/v1/documents/doc-vpn/download");
    assert.deepEqual(downloads().map(request => [request.workspace, request.status]), [[KUNLUN_FIXTURE_WORKSPACE.id, 200]]);
    await closeDialog();

    const sourceMenu = page.getByTestId("knowledge-hub-source");
    await sourceMenu.click();
    await page.getByTestId(`knowledge-hub-source-workspace-${KUNLUN_FIXTURE_EMPTY_WORKSPACE.id}`).click();
    await page.getByTestId("knowledge-hub-kbs-empty").waitFor({ timeout: 30_000 });
    assert.equal(await page.getByTestId("knowledge-hub-kb-list").count(), 0);
    assert.equal(await documentDialog.count(), 0);
    assert.equal(downloads().length, 1, "changing the workspace does not repeat the download");
    assert.ok(kunlun.requests.some(request => request.path === "/api/v1/knowledge-bases" &&
      request.workspace === KUNLUN_FIXTURE_EMPTY_WORKSPACE.id && request.status === 200));
    await shot("01c-switched-empty-workspace");
    await sourceMenu.click();
    await page.getByTestId(`knowledge-hub-source-workspace-${KUNLUN_FIXTURE_WORKSPACE.id}`).click();
    await kbButton(HANDBOOK).waitFor({ timeout: 30_000 });
    return { filename: file.suggestedFilename(), bytes: bytes.length, downloads: downloads().length, workspaceRestored: true };
  });

  const draft = await phase("new-session-first-turn-knowledge-server", async () => {
    page.on("websocket", observeDraftTraffic);
    await page.goto(`${gateway.baseUrl}/?e2e=1`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="new-chat-button"]:visible').first().click();
    await page.getByTestId("chat-message-input").waitFor({ timeout: 30_000 });
    const dialog = await openKnowledgeSelector();
    await dialog.getByLabel(HANDBOOK, { exact: true }).check();
    await confirmKnowledgeSelection(dialog);
    assert.equal(draftThreadStarts, 0, "confirming a draft's knowledge selection creates no empty session");

    const before = model.observations.length;
    const searchesBefore = kunlun.requests.filter(entry => entry.path === "/api/v1/search").length;
    await sendPrompt(page, `${KNOWLEDGE_HUB_ASK_MARKER} first-turn expense receipt`);
    await page.getByTestId("message-assistant").filter({ hasText: KNOWLEDGE_HUB_ANSWER_MARKER }).last().waitFor({ timeout: 90_000 });
    const requests = model.observations.slice(before);
    const firstPrompt = requests.find(item => item.stream && ["tool", "ask-without-tool"].includes(item.kind));
    assert.equal(firstPrompt?.knowledgeServerOffered, true, "the model's first prompt has local_knowledge_search");
    assert.equal(firstPrompt?.kind, "tool");
    assert.ok(requests.some(item => item.kind === "answer" && item.handles > 0), "the first turn receives a real citation handle");
    assert.equal(draftThreadStarts, 1, "sending creates the single persisted session");
    page.off("websocket", observeDraftTraffic);
    const toolSearches = kunlun.requests.filter(entry => entry.path === "/api/v1/search").length - searchesBefore;
    assert.ok(toolSearches >= 1, "the first turn performs the actual local_knowledge_search search");
    const chip = page.getByTestId("knowledge-server-inline-citation").first().getByTestId("knowledge-server-citation-chip");
    await chip.waitFor({ timeout: 30_000 });
    assert.match(await chip.getAttribute("data-handle"), /^kh2:[A-Za-z0-9_-]{38}$/);
    await page.getByTestId("knowledge-citation-summary").filter({ hasText: /Engineering Handbook · 1 条/ }).waitFor();
    await shot("00-first-turn-knowledge-citation");
    const conversationUrl = page.url();
    await chip.click();
    await page.getByTestId("knowledge-hub-chunk-focused").filter({ hasText: "receipt" }).waitFor({ timeout: 60_000 });
    await closeCitation();
    assert.equal(page.url(), conversationUrl);
    await page.getByTestId("chat-message-input").waitFor();
    const originalHandle = await chip.getAttribute("data-handle");
    const beforeReuse = kunlun.requests.filter(entry => entry.path === "/api/v1/search").length;
    await sendPrompt(page, KNOWLEDGE_HUB_REUSE_MARKER);
    const reuse = page.getByTestId("message-assistant").filter({ hasText: KNOWLEDGE_HUB_REUSE_MARKER }).last();
    const reused = reuse.getByTestId("knowledge-server-inline-citation").getByTestId("knowledge-server-citation-chip");
    await reused.waitFor({ timeout: 30_000 });
    assert.equal(await reused.getAttribute("data-handle"), originalHandle);
    assert.equal(kunlun.requests.filter(entry => entry.path === "/api/v1/search").length, beforeReuse);
    await reused.click();
    await page.getByTestId("knowledge-hub-chunk-focused").filter({ hasText: "receipt" }).waitFor();
    await closeCitation();
    assert.equal(page.url(), conversationUrl);
    await page.reload({ waitUntil: "domcontentloaded" });
    await reused.waitFor({ timeout: 30_000 });
    assert.equal(await reused.getAttribute("data-handle"), originalHandle);
    await page.goto(`${gateway.baseUrl}/knowledge-hub`, { waitUntil: "domcontentloaded" });
    return { createdSessions: draftThreadStarts, toolSearches, firstTurnTool: firstPrompt.kind };
  });

  await phase("browse-and-preview", async () => {
    await kbButton(HANDBOOK).click();
    await page.getByTestId("knowledge-hub-doc-doc-expense").waitFor({ timeout: 30_000 });
    await page.getByTestId("knowledge-hub-doc-doc-vpn").waitFor();
    // The fixture grants only viewer access on seeded bases: write actions must be absent, not disabled.
    assert.equal(await page.getByTestId("knowledge-hub-upload-actions").count(), 0);
    assert.equal(await page.getByTestId("knowledge-hub-kb-delete-open").count(), 0);
    await shot("02-documents");
    await page.getByTestId("knowledge-hub-doc-doc-expense").click();
    await page.getByTestId("knowledge-hub-preview").filter({ hasText: "500 CNY" }).waitFor({ timeout: 30_000 });
    await page.getByTestId("knowledge-hub-document-dialog").getByRole("tab", { name: /分块|Chunks/ }).click();
    await page.getByTestId("knowledge-hub-chunks").filter({ hasText: "Submit expense reports" }).waitFor({ timeout: 30_000 });
    await closeDialog();
  });

  await phase("knowledge-base-details-layout", async () => {
    await page.getByTestId("knowledge-hub-kb-tab-details").click();
    const details = page.getByTestId("knowledge-hub-kb-details");
    await details.getByTestId("knowledge-hub-kb-access").waitFor();
    const columns = await details.evaluate(panel => {
      const [info, stats] = [...panel.querySelectorAll('section')].map(section => section.getBoundingClientRect());
      return { sideBySide: stats.left >= info.right && Math.abs(stats.top - info.top) < 1,
        fits: panel.scrollWidth === panel.clientWidth };
    });
    assert.deepEqual(columns, { sideBySide: true, fits: true });
    await shot("02b-knowledge-base-details");
  });

  const search = await phase("search-test", async () => {
    // Upgrade the server after login so the saved connection still has the old capabilities.
    kunlun.enableQueryRewrite();
    const infoReads = () => kunlun.requests.filter(entry => entry.path === "/api/v1/server/info").length;
    const beforeUpgradeCheck = infoReads();
    await page.getByTestId("knowledge-hub-kb-tab-search").click();
    await page.getByTestId("knowledge-hub-search-query").fill("expense receipt");
    await page.getByTestId("knowledge-hub-search-run").click();
    await page.getByTestId("knowledge-hub-search-results").waitFor({ timeout: 30_000 });
    const hits = page.getByTestId("knowledge-hub-search-hit");
    await hits.first().waitFor();
    assert.match(await hits.first().innerText(), /receipt/i);
    await shot("03-search");
    await page.getByTestId("knowledge-hub-search-query").fill("reimbursement");
    await page.getByTestId("knowledge-hub-search-query-rewrite").click();
    await page.getByTestId("knowledge-hub-search-run").click();
    const rewrites = page.getByTestId("knowledge-hub-search-rewrites");
    await rewrites.getByText("expense receipt", { exact: false }).waitFor();
    await rewrites.getByText("purchase reports", { exact: false }).waitFor();
    assert.equal(infoReads(), beforeUpgradeCheck + 1, "entering Search Test discovers the upgrade once");
    await hits.first().waitFor();
    await shot("03b-query-rewrite");
    const searchPicker = page.getByTestId("knowledge-hub-search-kbs");
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 1760, height: 900 });
    try {
      const controls = [
        searchPicker.locator("svg"),
        page.getByTestId("knowledge-hub-search-rerank"),
        page.getByTestId("knowledge-hub-search-query-rewrite"),
      ];
      const centers = await Promise.all(controls.map(control =>
        control.evaluate(element => {
          const rect = element.getBoundingClientRect();
          return rect.top + rect.height / 2;
        })
      ));
      assert.ok(Math.max(...centers) - Math.min(...centers) <= 1, `Search control centers: ${centers.join(", ")}`);
      await shot("03c-search-control-alignment");
    } finally {
      await page.setViewportSize(originalViewport);
    }
    await searchPicker.click();
    await page.getByTestId("knowledge-hub-search-kb-kb-release").check();
    await searchPicker.click();
    await page.getByTestId("knowledge-hub-search-query").fill("receipt release");
    await page.getByTestId("knowledge-hub-search-run").click();
    await hits.filter({ hasText: HANDBOOK }).first().waitFor();
    await hits.filter({ hasText: RELEASE_CHECKLIST }).first().waitFor();
    return { hits: await hits.count(), rewriteAlternatives: 2 };
  });

  const qa = await phase("workspace-qa", async () => {
    await page.getByTestId("knowledge-hub-kb-tab-chat").click();
    await page.getByTestId("knowledge-hub-chat").waitFor();
    await page.getByTestId("knowledge-hub-chat-new").click();
    const chatPicker = page.getByTestId("knowledge-hub-chat-kbs");
    await chatPicker.click();
    await page.getByTestId("knowledge-hub-chat-kb-kb-release").check();
    await kbButton(RELEASE_CHECKLIST).click();
    await chatPicker.click();
    assert.equal(await page.getByTestId("knowledge-hub-chat-kb-kb-handbook").isChecked(), false);
    await kbButton(HANDBOOK).click();
    await chatPicker.click();
    assert.equal(await page.getByTestId("knowledge-hub-chat-kb-kb-handbook").isChecked(), true);
    assert.equal(await page.getByTestId("knowledge-hub-chat-kb-kb-release").isChecked(), true);
    await chatPicker.click();
    await page.getByTestId("knowledge-hub-chat-input").fill("Which expenses need a receipt?");
    await page.getByTestId("knowledge-hub-chat-send").click();
    const live = page.getByTestId("knowledge-hub-chat-live");
    await live.waitFor({ timeout: 30_000 });
    const liveStatus = await live.getAttribute("data-status");
    await live.waitFor({ state: "detached", timeout: 60_000 });
    const answer = page.getByTestId("knowledge-hub-chat-answer-text").last();
    await answer.filter({ hasText: "500 CNY" }).waitFor({ timeout: 30_000 });
    const inlineChips = await answer.getByTestId("knowledge-server-citation-chip").count();
    const sources = page.getByTestId("knowledge-hub-chat-sources").last();
    const sourceChips = sources.getByTestId("knowledge-server-citation-chip");
    await sourceChips.first().waitFor();
    assert.ok(inlineChips >= 1, "the streamed answer renders its [^1] citation as a chip");
    await page.getByTestId("knowledge-citation-summary").filter({ hasText: HANDBOOK }).waitFor();
    assert.equal(await answer.getByTestId("knowledge-citation-summary").count(), 0);
    await shot("04-qa-answer");
    await sourceChips.first().click();
    await page.getByTestId("knowledge-hub-citation-dialog").waitFor({ timeout: 30_000 });
    await page.getByTestId("knowledge-hub-chunk-focused").filter({ hasText: "receipt" }).waitFor({ timeout: 30_000 });
    await closeCitation();
    assert.equal(kunlun.counters.chats, 1);
    return { liveStatus, inlineChips, sourceChips: await sourceChips.count() };
  });

  const writes = await phase("write-flow", async () => {
    await page.getByTestId("knowledge-hub-kb-create").click();
    await page.getByTestId("knowledge-hub-kb-name").fill(WRITE_KB);
    await page.getByTestId("knowledge-hub-kb-description").fill("Created and deleted by the Knowledge Hub E2E suite.");
    await page.getByTestId("knowledge-hub-kb-save").click();
    await page.getByTestId("knowledge-hub-kb-form").waitFor({ state: "detached", timeout: 30_000 });
    await kbButton(WRITE_KB).click();
    const kb = kunlun.knowledgeBaseByName(WRITE_KB);
    assert.ok(kb, "the knowledge base exists on the server");
    assert.deepEqual(
      [kb.chunking.strategy, kb.chunking.chunkSize, kb.chunking.chunkOverlap],
      ["heading", 1024, 0],
    );
    const openSettings = async () => {
      await page.getByTestId("knowledge-hub-kb-edit").click();
      const dialog = page.getByTestId("knowledge-hub-kb-form");
      await dialog.getByTestId("knowledge-hub-kb-chunking-toggle").click();
      return dialog;
    };
    const settings = await openSettings();
    await settings.getByLabel(/^(Chunking method|分块方式)$/).selectOption("recursive");
    await settings.getByLabel(/^(Chunk size|分块大小)$/).fill("768");
    await settings.getByRole("switch", { name: /^(Parent-child chunking|父子分块)$/ }).click();
    await settings.getByTestId("knowledge-hub-kb-retrieval-toggle").click();
    await settings.getByRole("switch", { name: /^(Rewrite follow-up questions|多轮问题改写)$/ }).click();
    await settings.getByTestId("knowledge-hub-kb-qa-toggle").click();
    await settings.getByLabel(/^(Chunks in answer context|问答上下文分块数)$/).fill("12");
    await shot("04b-advanced-settings");
    await settings.getByTestId("knowledge-hub-kb-save").click();
    await settings.waitFor({ state: "detached" });
    const updated = kunlun.knowledgeBaseByName(WRITE_KB);
    assert.equal(updated.chunking.strategy, "recursive");
    assert.equal(updated.chunking.chunkSize, 768);
    assert.equal(updated.chunking.chunkOverlap, kb.chunking.chunkOverlap);
    assert.equal(updated.chunking.parentChild.enabled, true);
    assert.equal(updated.retrieval.queryRewrite, true);
    assert.equal(updated.qa.maxContextChunks, 12);
    const reopened = await openSettings();
    assert.equal(await reopened.getByLabel(/^(Chunking method|分块方式)$/).inputValue(), "recursive");
    await page.keyboard.press("Escape");
    await reopened.waitFor({ state: "detached" });
    // The selected tab is kept across knowledge bases; uploads live on the documents tab.
    await page.getByTestId("knowledge-hub-kb-tab-documents").click();
    await page.getByTestId("knowledge-hub-upload-actions").waitFor({ timeout: 30_000 });

    const file = (name, text) => ({ name, mimeType: "text/markdown", buffer: Buffer.from(text) });
    await page.getByTestId("knowledge-hub-file-input").setInputFiles([file("alpha.md", ALPHA), file("beta.md", BETA)]);
    await waitFor(async () => await page.getByTestId("knowledge-hub-upload-done").count() >= 2, 60_000, "two uploads finish");
    await page.getByTestId("knowledge-hub-file-input").setInputFiles([file("alpha-copy.md", ALPHA)]);
    await page.getByTestId("knowledge-hub-upload-skipped").first().waitFor({ timeout: 60_000 });
    await shot("05-upload-duplicate");
    const uploadRequests = () => kunlun.requests.filter(entry => entry.method === "POST" && entry.path.endsWith("/documents/file"));
    const uploads = uploadRequests();
    assert.equal(uploads.length, 3);
    // The server publishes its accepted types: an unsupported file is skipped before upload.
    const types = page.getByTestId("knowledge-hub-upload-types");
    await types.waitFor({ timeout: 30_000 });
    assert.match(await types.innerText(), /Markdown/);
    await page.getByTestId("knowledge-hub-file-input").setInputFiles([file("notes.rtf", "{\\rtf1 unsupported}")]);
    const unsupported = page.getByTestId("knowledge-hub-upload-skipped").filter({ hasText: /不支持的文件类型|Unsupported file type/ });
    await unsupported.filter({ hasText: "notes.rtf" }).waitFor({ timeout: 30_000 });
    assert.equal(uploadRequests().length, 3, "the unsupported file never reaches the server");
    assert.ok(uploads.every(entry => entry.idempotencyKey), "every upload carries an Idempotency-Key");
    assert.deepEqual([kunlun.counters.uploads, kunlun.counters.duplicates], [2, 1]);

    const directory = context.pathInState("owned-directory-drop");
    const nested = resolve(directory, "nested");
    await mkdir(nested, { recursive: true, mode: 0o700 });
    await Promise.all([
      writeFile(resolve(nested, "directory-member.md"), "# Owned directory evidence\n\nThis file arrived through a trusted folder drop.\n"),
      writeFile(resolve(nested, "directory-unsupported.rtf"), "{\\rtf1 Unsupported directory member}"),
    ]);
    const directoryDrop = await dropOwnedDirectory(page, directory);
    assert.deepEqual(directoryDrop, { trusted: true, directories: [basename(directory)] },
      "Chromium must deliver a trusted drop with a real directory entry");
    const memberPath = `${basename(directory)}/nested/directory-member.md`;
    const skippedPath = `${basename(directory)}/nested/directory-unsupported.rtf`;
    await page.getByTestId("knowledge-hub-upload-done").getByTitle(memberPath, { exact: true }).waitFor({ timeout: 60_000 });
    await unsupported.getByTitle(skippedPath, { exact: true }).waitFor({ timeout: 30_000 });
    const directoryRequests = uploadRequests().slice(uploads.length);
    assert.equal(directoryRequests.length, 1, "only the supported folder member reaches the server");
    assert.equal(directoryRequests[0].status, 201);
    assert.ok(directoryRequests[0].idempotencyKey);
    assert.equal(kunlun.documents(kb.id).some(doc => doc.fileName === "directory-member.md"), true);
    assert.equal(kunlun.documents(kb.id).some(doc => doc.fileName === "directory-unsupported.rtf"), false);
    await shot("05b-directory-drop");

    const docs = kunlun.documents(kb.id);
    const alpha = docs.find(doc => doc.fileName === "alpha.md");
    const beta = docs.find(doc => doc.fileName === "beta.md");
    await page.waitForFunction(() => {
      const chips = [...document.querySelectorAll('[data-testid="knowledge-hub-documents"] [data-status]')];
      return chips.length >= 2 && chips.every(chip => chip.getAttribute("data-status") === "ready");
    }, undefined, { timeout: 60_000 });

    await page.getByTestId(`knowledge-hub-doc-${beta.id}`).click();
    await page.getByTestId("knowledge-hub-doc-actions").waitFor();
    await page.getByTestId("knowledge-hub-doc-rename").click();
    await page.getByTestId("knowledge-hub-doc-title").fill("Beta renamed");
    await page.getByTestId("knowledge-hub-doc-title-save").click();
    await waitFor(() => kunlun.documents(kb.id).find(doc => doc.id === beta.id)?.title === "Beta renamed", 30_000, "rename reaches the server");
    await page.getByTestId("knowledge-hub-document-dialog").getByText("Beta renamed").first().waitFor({ timeout: 30_000 });
    await closeDialog();

    await page.getByTestId(`knowledge-hub-doc-${alpha.id}`).click();
    await page.getByTestId("knowledge-hub-document-dialog").getByRole("tab", { name: /分块|Chunks/ }).click();
    await page.getByTestId("knowledge-hub-chunk-edit").first().click();
    const draft = "# Alpha guide (edited in KCoder)";
    await page.getByTestId("knowledge-hub-chunk-text").fill(draft);
    const [firstChunk] = kunlun.chunks(alpha.id);
    kunlun.editChunkElsewhere(firstChunk.id, "# Alpha guide (edited on the server)");
    await page.getByTestId("knowledge-hub-chunk-save").click();
    const conflict = page.getByTestId("knowledge-hub-chunk-conflict");
    await conflict.waitFor({ timeout: 30_000 });
    assert.match(await page.getByTestId("knowledge-hub-chunk-theirs").innerText(), /edited on the server/);
    await shot("06-chunk-conflict");
    await page.getByTestId("knowledge-hub-chunk-rebase").click();
    await page.getByTestId("knowledge-hub-chunk-save").click();
    await page.getByTestId("knowledge-hub-chunk-editor").waitFor({ state: "detached", timeout: 30_000 });
    const saved = kunlun.chunks(alpha.id)[0];
    assert.equal(saved.content, draft);
    assert.equal(kunlun.counters.chunkConflicts, 1);
    await closeDialog();

    await page.getByTestId(`knowledge-hub-doc-${beta.id}`).click();
    await page.getByTestId("knowledge-hub-doc-delete").click();
    await page.getByTestId("knowledge-hub-doc-delete-confirm").click();
    await page.getByTestId("knowledge-hub-document-dialog").waitFor({ state: "detached", timeout: 30_000 });
    await page.getByTestId(`knowledge-hub-doc-${beta.id}`).waitFor({ state: "detached", timeout: 60_000 });
    assert.equal(kunlun.documents(kb.id).some(doc => doc.id === beta.id), false);

    await page.getByTestId("knowledge-hub-operations-open").click();
    const operations = page.getByTestId("knowledge-hub-operation-list");
    await operations.waitFor({ timeout: 30_000 });
    const operationText = await operations.innerText();
    await page.keyboard.press("Escape");

    await page.getByTestId("knowledge-hub-kb-delete-open").click();
    await page.getByTestId("knowledge-hub-kb-delete-name").fill(WRITE_KB);
    await page.getByTestId("knowledge-hub-kb-delete-confirm").click();
    await page.getByTestId("knowledge-hub-kb-delete").waitFor({ state: "detached", timeout: 30_000 });
    await kbButton(WRITE_KB).waitFor({ state: "detached", timeout: 60_000 });
    assert.equal(kunlun.knowledgeBaseStatus(kb.id), "gone");
    return { uploads: uploadRequests().length, duplicateSkipped: 1, chunkConflicts: 1,
      directoryDrop: { ...directoryDrop, memberPath, skippedPath, uploadRequests: directoryRequests.length },
      operationListChars: operationText.length };
  });

  const session = await phase("session-knowledge-server", async () => {
    await openThread(page, gateway.baseUrl, threadId);
    const dialog = await openKnowledgeSelector();
    await dialog.getByLabel(HANDBOOK, { exact: true }).check();
    await confirmKnowledgeSelection(dialog);
    const searchesBefore = kunlun.requests.filter(entry => entry.path === "/api/v1/search").length;
    await sendPrompt(page, `${KNOWLEDGE_HUB_ASK_MARKER} expense receipt`);
    await page.getByTestId("message-assistant").filter({ hasText: KNOWLEDGE_HUB_ANSWER_MARKER }).last().waitFor({ timeout: 90_000 });
    const chip = page.getByTestId("knowledge-server-inline-citation").first().getByTestId("knowledge-server-citation-chip");
    await chip.waitFor({ timeout: 30_000 });
    await shot("07-session-citation");
    const toolSearches = kunlun.requests.filter(entry => entry.path === "/api/v1/search").length - searchesBefore;
    assert.ok(toolSearches >= 1, "local_knowledge_search searched the fake server");
    const conversationUrl = page.url();
    await chip.click();
    await page.getByTestId("knowledge-hub-chunk-focused").filter({ hasText: "receipt" }).waitFor({ timeout: 60_000 });
    assert.equal(page.url(), conversationUrl);
    await shot("08-citation-opened");
    await closeCitation();
    assert.equal(page.url(), conversationUrl);
    const kinds = model.observations.map(item => item.kind);
    assert.ok(model.observations.find(item => item.kind === "ready")?.knowledgeServerOffered === false,
      "no knowledge tool before a knowledge base is selected");
    assert.ok(kinds.includes("tool") && model.observations.find(item => item.kind === "answer")?.handles >= 1);
    assert.equal(kinds.includes("ask-without-tool"), false);

    const reselect = await openKnowledgeSelector();
    await reselect.getByLabel(HANDBOOK, { exact: true }).uncheck();
    await reselect.getByLabel(RELEASE_CHECKLIST, { exact: true }).check();
    await confirmKnowledgeSelection(reselect);
    const answers = page.getByTestId("message-assistant").filter({ hasText: KNOWLEDGE_HUB_ANSWER_MARKER });
    const nextAnswer = await answers.count();
    await sendPrompt(page, `${KNOWLEDGE_HUB_ASK_MARKER} release full matrix`);
    const reselectedChip = answers.nth(nextAnswer).getByTestId("knowledge-server-citation-chip");
    await reselectedChip.waitFor({ timeout: 90_000 });
    await reselectedChip.click();
    await page.getByTestId("knowledge-hub-chunk-focused").filter({ hasText: "Tag the release" }).waitFor({ timeout: 60_000 });

    await closeCitation();
    assert.equal(page.url(), conversationUrl);
    const clear = await openKnowledgeSelector();
    await clear.getByLabel(RELEASE_CHECKLIST, { exact: true }).uncheck();
    await confirmKnowledgeSelection(clear);
    const clearedSearches = kunlun.requests.filter(entry => entry.path === "/api/v1/search").length;
    const clearedRequests = model.observations.length;
    const readyAnswers = page.getByTestId("message-assistant").filter({ hasText: KNOWLEDGE_HUB_READY_MARKER });
    const nextReadyAnswer = await readyAnswers.count();
    await sendPrompt(page, `${KNOWLEDGE_HUB_ASK_MARKER} after clearing selection`);
    await readyAnswers.nth(nextReadyAnswer).waitFor({ timeout: 90_000 });
    assert.equal(model.observations.slice(clearedRequests).find(item => item.kind === "ask-without-tool")?.knowledgeServerOffered, false);
    assert.equal(kunlun.requests.filter(entry => entry.path === "/api/v1/search").length, clearedSearches);
    await page.goto(`${gateway.baseUrl}/knowledge-hub`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("knowledge-hub-connection").waitFor({ timeout: 30_000 });
    return { toolSearches, reselected: true, cleared: true, modelRequests: model.requestCount };
  });

  await phase("sign-out", async () => {
    if (await page.getByTestId("knowledge-hub-document-dialog").count()) await closeDialog();
    await page.getByTestId("knowledge-hub-source").click();
    await page.getByTestId("knowledge-hub-source-sign-out").click();
    await page.getByTestId("knowledge-hub-gate").waitFor({ timeout: 30_000 });
    assert.equal(kunlun.counters.logouts, 1);
    assert.equal(kunlun.activeAuthSessions(), 0, "sign-out revokes the server session");
  });

  // Scan after the owned writer exits so Windows can read the locked files.
  if (process.platform === "win32") {
    await page.close();
    await context.stopOwned("knowledge-hub-gateway");
  }
  const profileFiles = await listFiles(configDir);
  const hubFiles = profileFiles.filter(path => path.includes(`${sep}state${sep}knowledge-hub${sep}`)).map(path => basename(path));
  assert.ok(hubFiles.includes("operations.jsonl"), "write operations are journaled in the owned profile");
  const journal = await readFile(profileFiles.find(path => basename(path) === "operations.jsonl"), "utf8");
  assert.equal(journal.includes("Travel must be booked"), false, "the operation journal never records uploaded content");
  assert.equal(hubFiles.some(name => /^khtok-.*\.json$/.test(name)), false, "sign-out deletes the stored server token");
  for (const path of profileFiles) {
    const contents = await readFile(path);
    assert.equal(contents.includes(password) || contents.includes(replacementPassword), false,
      "the initial and replacement passwords are never stored in the owned profile");
  }
  assert.deepEqual(browserErrors, [], `renderer page errors: ${browserErrors.join("\n")}`);
  completed = true;
  return {
    phases, login, account, download, draft, search, qa, writes, session,
    fixtureRequests: kunlun.requests.length, profileFilesScanned: profileFiles.length, knowledgeHubStateFiles: hubFiles.sort(),
    chromiumCdpPort: chromium.cdpPort,
  };
});

async function seedThread(context, gateway) {
  const token = await waitForGatewayRpcToken(context, gateway);
  const rpc = await openRpc(gatewayRpcUrl(gateway, "local", token));
  try {
    await initializeRpc(rpc, "kcoder-e2e-knowledge-hub-seeder");
    const started = await rpc.request("thread/start", {});
    const turn = await rpc.request("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "Knowledge Hub E2E seed" }] });
    await rpc.waitFor(message => message.method === "turn/completed" && message.params?.turnId === turn.turn.id, 60_000, "seed turn");
    await rpc.request("thread/metadata/update", { threadId: started.thread.id, title: "Knowledge Hub E2E" });
    return started.thread.id;
  } finally {
    await closeRpcAndWait(rpc);
  }
}

async function openThread(page, baseUrl, threadId) {
  const row = page.getByTestId(`runtime-local-task-row-kcoder:local:${threadId}`);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await page.goto(`${baseUrl}/?e2e=1`, { waitUntil: "domcontentloaded" });
    try {
      await row.waitFor({ state: "visible", timeout: 10_000 });
      await row.evaluate(node => node.click());
      await page.getByTestId("chat-message-input").waitFor({ state: "visible", timeout: 10_000 });
      return;
    } catch {
      // The Native thread list may still be loading after a cold start; reload and retry.
    }
  }
  throw new Error("seeded Knowledge Hub thread did not appear");
}

async function sendPrompt(page, prompt) {
  const composer = page.getByTestId("chat-message-input");
  await composer.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="chat-message-input"]')?.getAttribute("contenteditable") === "true",
    undefined, { timeout: 30_000 });
  await page.keyboard.insertText(prompt);
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="send-message-button"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  await page.getByTestId("send-message-button").click();
}

async function dropOwnedDirectory(page, directory) {
  const area = page.getByTestId("knowledge-hub-upload-area");
  const dropTarget = area.getByTestId("knowledge-hub-upload-actions");
  await dropTarget.scrollIntoViewIfNeeded();
  const bounds = await dropTarget.boundingBox();
  assert.ok(bounds, "the upload area must be visible for a real drop");
  const observation = await area.evaluateHandle(element => {
    const eventEvidence = { trusted: false, directories: [] };
    element.addEventListener("drop", event => {
      eventEvidence.trusted = event.isTrusted;
      for (const item of Array.from(event.dataTransfer?.items ?? [])) {
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) eventEvidence.directories.push(entry.name);
      }
    }, { capture: true, once: true });
    return eventEvidence;
  });
  const session = await page.context().newCDPSession(page);
  try {
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    const data = { items: [], files: [directory], dragOperationsMask: 1 };
    for (const type of ["dragEnter", "dragOver", "drop"])
      await session.send("Input.dispatchDragEvent", { type, x, y, data });
    return await observation.jsonValue();
  } finally {
    await session.detach();
    await observation.dispose();
  }
}

async function listFiles(directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) found.push(...await listFiles(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}
