import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, resolve, toNamespacedPath } from "node:path";
import { startApprovalModelFixture } from "../../harness/approval-model.mjs";
import { startChromium } from "../../harness/chromium.mjs";
import { observePaneReadFailures } from "../../harness/pane-read-failures.mjs";
import { startGateway } from "../../harness/gateway.mjs";
import { repoRoot, runE2E, waitFor } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";

await runE2E(import.meta.url, {
  testId: "project-edit-remove-and-conversation-refresh-recovery",
  tier: "browser-real-app-server",
  modelPolicy: "model-independent deterministic provider with a real KCoder app-server process",
  retainSuccessLogs: true,
}, async context => {
  const stamp = Date.now();
  const originalName = `lifecycle-${stamp}`;
  const renamedName = `lifecycle-renamed-${stamp}`;
  const marker = `LIFECYCLE_RECOVERY_OK_${stamp}`;
  const prompt = `Reply exactly ${marker}. Do not call any tool.`;
  const secondMarker = `SECOND_HISTORY_OK_${stamp}`;
  const evidence = {
    stage: "setup",
    originalName,
    renamedName,
    marker,
    prompt,
    steps: [],
    cleanup: [],
    diagnostics: { console: [], failedResponses: [], requestFailures: [], sockets: [], expertReads: [], expertCatalogReads: [] },
  };
  const { path: workspace } = await materializeWorkspace(context, "minimal", { instanceId: "project-lifecycle-recovery" });
  const configDir = context.pathInState("kcoder-config");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await context.writeStateJson("kcoder-config/settings.json", {});
  await context.writeStateJson("kcoder-config/trusted-folders.json", { trusted: [toNamespacedPath(workspace)], never: [] });
  await context.writeStateJson("kcoder-config/credentials.json", {
    "project-lifecycle-e2e": { type: "api", key: "deterministic-local-fixture" },
  });
  const model = await startApprovalModelFixture(context, {
    textOnly: true,
    textOnlyResponse({ body }) {
      // The trusted workspace may append skill context after the submitted prompt.
      for (const message of [...(body.messages ?? [])].reverse()) {
        if (message.role !== "user") continue;
        const text = JSON.stringify(message.content);
        if (text?.includes(secondMarker)) return secondMarker;
        if (text?.includes(marker)) return marker;
      }
      return "Unexpected lifecycle fixture input";
    },
  });
  const settingsFile = await context.writeStateJson("kcoder-settings.json", {
    active_provider: "project-lifecycle-e2e",
    group_chat: { enabled: true },
    providers: {
      "project-lifecycle-e2e": {
        api_format: "openai_chat_completions",
        endpoint: model.baseUrl,
        default_model: "project-lifecycle-e2e-model",
        context_window_tokens: 128_000,
        output_headroom_tokens: 8_192,
        max_output_tokens: 8_192,
        request_timeout_secs: 30,
        no_proxy: true,
        extra_body: {},
      },
    },
  });
  const serversFile = await context.writeStateJson("servers.json", [{
    id: "local",
    label: "Project Lifecycle E2E",
    runtime: "kcoder",
    transport: "local",
    command: process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder"),
    workspace,
    settingsFile,
  }]);
  const gateway = await startGateway(context, {
    label: "project-lifecycle-recovery-gateway",
    workspace,
    serversFile,
    auth: true,
    env: { KCODER_CONFIG_DIR: configDir },
  });
  const chromium = await startChromium(context, { label: "project-lifecycle-recovery" });
  const page = await chromium.newPage({ viewport: { width: 1440, height: 960 } });
  const resumeFault = await controlExpertReturnResume(page);
  const reconcileReads = await observePaneReadFailures(page, gateway.baseUrl, evidence);
  observe(page, evidence);
  let projectId = "";
  let taskId = "";
  let currentName = originalName;
  let failure;

  try {
    await login(page, gateway);
    const rootProject = byProject(page, "Project Lifecycle E2E");
    await rootProject.waitFor({ state: "visible", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 20_000 });
    evidence.stage = "draft-expert-without-conversation";
    const verifyDraftExpert = async surface => {
      const selector = page.locator('[data-testid="task-expert-control"]:visible button').first();
      await waitFor(async () => await selector.isVisible() && await selector.isEnabled(),
        15_000, `blank composer expert selector is available ${surface}`, 50, context.abortSignal);
      assert.match(await selector.getAttribute("aria-label") ?? "", /^(专家选择|Select expert)$/);
      const before = evidence.diagnostics.expertCatalogReads.length;
      await selector.click();
      const picker = page.getByTestId("expert-task-dialog");
      await picker.getByTestId("expert-task-expert-select").waitFor({ state: "visible", timeout: 15_000 });
      await waitFor(() => evidence.diagnostics.expertCatalogReads.slice(before).some(read => read.ok),
        15_000, `original target expert catalog read ${surface}`, 50, context.abortSignal);
      assert.equal(await picker.getByRole("alert").count(), 0);
      assert.equal(await page.getByTestId("expert-task-read-error").count(), 0);
      await page.keyboard.press("Escape");
      await picker.waitFor({ state: "detached" });
      assert.equal(new URL(page.url()).searchParams.get("taskId"), null);
      assert.equal(evidence.diagnostics.expertReads.length, 0);
      assert.equal(model.requests.length, 0);
      evidence.steps.push({ label: "draft-expert-catalog-opens-without-a-conversation", surface });
    };
    await verifyDraftExpert("initial-workbench");
    await page.getByTestId("group-chat-button").click();
    const draftGroups = page.getByTestId("group-chat-workspace");
    await draftGroups.waitFor({ state: "visible" });
    await draftGroups.getByTestId("workspace-page-header").getByRole("button", { name: /^(返回|Back)$/ }).click();
    await draftGroups.waitFor({ state: "hidden" });
    await verifyDraftExpert("group-chat-return");

    evidence.stage = "root-project-pinning";
    const rootProjectId = (await rootProject.locator('[data-testid^="project-row-"]').first().getAttribute("data-testid")).replace("project-row-", "");
    await toggleProjectPin(page, rootProjectId, false);
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertSidebarPinned(page, `project-row-${rootProjectId}`, false);
    await toggleProjectPin(page, rootProjectId, true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertSidebarPinned(page, `project-row-${rootProjectId}`, true);
    evidence.steps.push({ label: "root-project-pin-unpin-survives-reload" });
    evidence.stage = "create-project";
    projectId = await createProject(page, workspace, originalName);
    evidence.projectId = projectId;
    evidence.steps.push({ label: "project-created", projectId });
    await toggleProjectPin(page, projectId, true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertSidebarPinned(page, `project-row-${projectId}`, true);
    await toggleProjectPin(page, projectId, false);
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertSidebarPinned(page, `project-row-${projectId}`, false);
    evidence.steps.push({ label: "registered-project-pin-unpin-survives-reload" });
    await shot(page, context, "01-project-created.png");

    evidence.stage = "edit-project";
    const project = byProject(page, originalName);
    await project.hover();
    await page.getByTestId(`project-menu-${projectId}`).click();
    await page.getByTestId(`edit-project-${projectId}`).click();
    const edit = page.getByTestId("local-project-edit-dialog");
    await edit.waitFor({ state: "visible", timeout: 30_000 });
    const nameInput = edit.getByTestId("local-project-name-input");
    await nameInput.fill("");
    assert.equal(await edit.getByTestId("save-local-project-button").isDisabled(), true, "空名称仍可保存");
    evidence.steps.push({ label: "empty-name-disabled" });
    await nameInput.fill(renamedName);
    await edit.getByTestId("save-local-project-button").click();
    await edit.waitFor({ state: "detached", timeout: 30_000 });
    currentName = renamedName;
    await byProject(page, renamedName).waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(await byProject(page, originalName).count(), 0);
    evidence.steps.push({ label: "project-renamed" });
    await shot(page, context, "02-project-renamed.png");

    await page.reload({ waitUntil: "domcontentloaded" });
    await byProject(page, renamedName).waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(await byProject(page, originalName).count(), 0);
    evidence.steps.push({ label: "rename-survives-reload" });

    evidence.stage = "create-conversation";
    const renamed = byProject(page, renamedName);
    await renamed.hover();
    const create = renamed.getByTestId("project-new-conversation-button");
    assert.equal(await create.isDisabled(), false);
    await create.click();
    await send(page, prompt);
    await page.waitForFunction(() => new URL(location.href).searchParams.get("taskId")?.startsWith("kcoder:local:"), undefined, { timeout: 120_000 });
    taskId = new URL(page.url()).searchParams.get("taskId") || "";
    evidence.taskId = taskId;
    await page.waitForFunction(value => [...document.querySelectorAll('[data-testid="message-assistant"]')].some(node => node.textContent?.includes(value)), marker, { timeout: 180_000 });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="thinking-indicator"],[data-testid="pause-response-button"]').length === 0, undefined, { timeout: 180_000 });
    const live = await conversationState(page, prompt, marker);
    assert.deepEqual(live, { users: 1, assistants: 1, promptMatches: 1, markerMatches: 1 });
    evidence.live = live;
    evidence.steps.push({ label: "conversation-completed", taskId });
    await shot(page, context, "03-conversation-complete.png");

    evidence.stage = "return-without-reselecting-conversation";
    const originalConversationUrl = page.url();
    const expert = page.locator('[data-testid="task-expert-control"]:visible button').first();
    const threadId = taskId.slice("kcoder:local:".length);
    const expertReads = evidence.diagnostics.expertReads;
    await waitFor(() => expertReads.some(read => read.threadId === threadId && read.ok), 10_000, "initial expert read");
    const providerCallsBeforeNavigation = model.requests.length;
    const verifyExpertReturn = async (surface, open, goBack, interruptResume = false) => {
      evidence.stage = "return-from-" + surface;
      await open();
      await expert.waitFor({ state: "hidden" });
      const beforeReturn = expertReads.length;
      try {
        if (interruptResume) resumeFault.evict(threadId);
        await goBack();
        await page.waitForURL(url => url.pathname === "/" || url.searchParams.get("taskId") === taskId);
        await waitFor(() => expertReads.slice(beforeReturn).some(read => read.threadId === threadId && read.ok),
          10_000, `expert binding refreshed on return from ${surface}`, 50, context.abortSignal);
        await expert.waitFor({ state: "visible" });
        assert.equal(await expert.isEnabled(), true);
        assert.equal(await expert.getAttribute("aria-describedby"), null);
        assert.deepEqual(await conversationState(page, prompt, marker), live);
        assert.equal(model.requests.length, providerCallsBeforeNavigation, "navigation must not submit another prompt");
        evidence.steps.push({ label: "expert-read-recovers-on-return-to-original-conversation", surface });
      } finally {
        if (interruptResume) (evidence.expertResumeFaults ??= []).push({ surface, ...resumeFault.release() });
      }
    };
    await verifyExpertReturn("plugins", async () => {
      await page.getByTestId("plugins-button").click();
      await page.getByTestId("plugins-workspace").waitFor({ state: "visible" });
    }, () => page.goBack({ waitUntil: "commit" }));
    await verifyExpertReturn("settings", async () => {
      await page.getByTestId("desktop-sidebar").getByTestId("settings-button").click();
      await page.getByTestId("settings-menu-button").click();
    }, () => page.getByTestId("settings-back-button").click(), true);
    const groups = page.getByTestId("group-chat-workspace");
    await verifyExpertReturn("group-chat", async () => {
      await page.getByTestId("group-chat-button").click();
      await groups.waitFor({ state: "visible" });
      await waitFor(() => groups.getByTestId("group-chat-new").isEnabled(),
        15_000, "group workspace connects before returning to the original task", 50, context.abortSignal);
    }, () => groups.getByTestId("workspace-page-header").getByRole("button", { name: /^(返回|Back)$/ }).click(), true);

    evidence.stage = "restore-conversation";
    await page.goto(originalConversationUrl, { waitUntil: "domcontentloaded" });
    await page.getByTestId("message-user").filter({ hasText: prompt }).waitFor({ state: "visible", timeout: 120_000 });
    const restored = await conversationState(page, prompt, marker);
    assert.deepEqual(restored, live);
    assert.equal(new URL(page.url()).searchParams.get("taskId"), taskId);
    evidence.restored = restored;
    evidence.steps.push({ label: "conversation-survives-reload" });
    await shot(page, context, "04-conversation-restored.png");

    evidence.stage = "new-conversation-draft-isolation";
    const editor = page.getByTestId("chat-message-input");
    const firstDraft = `FIRST_UNSENT_DRAFT_${stamp}`;
    const startProjectConversation = async () => {
      await byProject(page, renamedName).getByTestId("project-new-conversation-button").click();
      await page.waitForURL(url => !url.searchParams.has("taskId"));
      await editor.waitFor({ state: "visible" });
      assert.equal((await editor.innerText()).trim(), "", "a new conversation starts with an empty composer");
    };
    await editor.fill(firstDraft);
    await startProjectConversation();
    await editor.fill(`PREVIOUS_BLANK_DRAFT_${stamp}`);
    await startProjectConversation();
    await page.getByTestId(`runtime-local-task-row-${taskId}`).click();
    await page.getByTestId("message-user").filter({ hasText: prompt }).waitFor({ state: "visible" });
    assert.equal((await editor.innerText()).trim(), firstDraft, "returning restores the original conversation draft");
    await startProjectConversation();
    evidence.steps.push({ label: "new-project-conversations-isolate-unsent-drafts" });

    evidence.stage = "new-conversation-preserves-history";
    await send(page, `Reply exactly ${secondMarker}. Do not call any tool.`);
    await page.waitForFunction(first => {
      const next = new URL(location.href).searchParams.get('taskId');
      return next?.startsWith('kcoder:local:') && next !== first;
    }, taskId, { timeout: 120_000 });
    const secondTaskId = new URL(page.url()).searchParams.get('taskId');
    await page.getByTestId('message-assistant').filter({ hasText: secondMarker }).waitFor({ state: 'visible', timeout: 120_000 });
    await page.waitForFunction(() => !document.querySelector('[data-testid="pause-response-button"]'), undefined, { timeout: 120_000 });
    for (let index = 0; index < 2; index++) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      const toggle = byProject(page, renamedName).getByTestId('project-item-button');
      await toggle.waitFor({ state: 'visible', timeout: 30_000 });
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
      await byProject(page, renamedName).getByTestId(`runtime-local-task-row-${taskId}`).waitFor({ state: 'visible', timeout: 30_000 });
      await byProject(page, renamedName).getByTestId(`runtime-local-task-row-${secondTaskId}`).waitFor({ state: 'visible', timeout: 30_000 });
    }
    await page.getByTestId(`runtime-local-task-row-${taskId}`).click();
    await page.getByTestId('message-user').filter({ hasText: prompt }).waitFor({ state: 'visible', timeout: 30_000 });
    assert.deepEqual(await conversationState(page, prompt, marker), live);
    evidence.steps.push({ label: 'second-conversation-preserves-first-history', taskId, secondTaskId });

    evidence.stage = "conversation-pinning";
    const projectToggle = byProject(page, renamedName).getByTestId("project-item-button");
    if ((await projectToggle.getAttribute("aria-expanded")) !== "true") await projectToggle.click();
    await page.getByTestId(`runtime-local-task-row-${taskId}`).hover();
    await page.getByTestId(`runtime-local-task-mark-${taskId}`).click();
    await assertSidebarPinned(page, `runtime-local-task-row-${taskId}`, true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertSidebarPinned(page, `runtime-local-task-row-${taskId}`, true);
    await page.getByTestId("message-user").filter({ hasText: prompt }).waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("message-assistant").filter({ hasText: marker }).waitFor({ state: "visible", timeout: 30_000 });
    await shot(page, context, "04a-conversation-pinned-after-reload.png");
    await page.getByTestId(`runtime-local-task-row-${taskId}`).hover();
    await page.getByTestId(`runtime-local-task-mark-${taskId}`).click();
    await assertSidebarPinned(page, `runtime-local-task-row-${taskId}`, false);
    await page.reload({ waitUntil: "domcontentloaded" });
    const restoredProjectToggle = byProject(page, renamedName).getByTestId("project-item-button");
    await restoredProjectToggle.waitFor({ state: "visible", timeout: 30_000 });
    if ((await restoredProjectToggle.getAttribute("aria-expanded")) !== "true") await restoredProjectToggle.click();
    await assertSidebarPinned(page, `runtime-local-task-row-${taskId}`, false);
    evidence.steps.push({ label: "conversation-pin-unpin-survives-reload" });

    evidence.stage = "archive-remove";
    await page.waitForLoadState("networkidle");
    await page.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    await archiveTask(page, renamedName, taskId);
    evidence.steps.push({ label: "task-archived" });
    await page.goto(`${gateway.baseUrl}/settings/archived-conversations`, { waitUntil: "domcontentloaded" });
    const archivedTestId = `archived-item-${`local-${taskId}`.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    await page.getByTestId(archivedTestId).waitFor({ state: "visible", timeout: 30_000 });
    evidence.steps.push({ label: "task-archive-survives-reload", taskId });
    taskId = "";
    await page.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    await byProject(page, renamedName).waitFor({ state: "visible", timeout: 30_000 });
    await removeProject(page, renamedName, projectId);
    evidence.steps.push({ label: "project-removed" });
    projectId = "";
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("desktop-sidebar").waitFor({ state: "visible", timeout: 30_000 });
    await page.waitForTimeout(1_000);
    assert.equal(await byProject(page, renamedName).count(), 0, "移除项目在重载后回生");
    evidence.steps.push({ label: "removal-survives-reload" });
    assert.ok(model.requests.length >= 1, "确定性 provider 未收到会话请求");
    evidence.providerRequests = model.requests.length;
    reconcileReads();
    assertDiagnostics(evidence);
    evidence.stage = "passed";
    await shot(page, context, "05-project-removed-after-reload.png");
  } catch (error) {
    failure = error;
    evidence.failure = error instanceof Error ? error.stack || error.message : String(error);
    evidence.failureDom = await page.locator("body").innerText().catch(domError => String(domError));
    await shot(page, context, `failure-${evidence.stage}.png`).catch(() => undefined);
  } finally {
    await cleanup(page, gateway.baseUrl, currentName, projectId, taskId, evidence);
    await context.writeArtifactJson("project-lifecycle-conversation-recovery.json", evidence);
  }
  if (failure) throw failure;
  return { steps: evidence.steps, live: evidence.live, restored: evidence.restored, providerRequests: evidence.providerRequests, diagnostics: evidence.diagnostics, cleanup: evidence.cleanup };
});

/** A controlled eviction notice exercises metadata reads while resuming the runtime is unavailable. */
async function controlExpertReturnResume(page) {
  const taskSockets = new Map();
  let blockedThread, rejectedResumes = 0;
  await page.routeWebSocket('**/rpc?**', socket => {
    const upstream = socket.connectToServer();
    socket.onMessage(message => {
      const request = JSON.parse(String(message));
      if (request.method === "thread/expert" && !request.params?.change)
        taskSockets.set(request.params?.threadId, socket);
      if (request.method === "thread/resume" && blockedThread && request.params?.threadId === blockedThread) {
        rejectedResumes++;
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: {
          code: -32028, message: "resident thread capacity is full; no idle runtime can be evicted",
        } }));
      } else upstream.send(message);
    });
  });
  return {
    evict(threadId) {
      const socket = taskSockets.get(threadId);
      assert.ok(socket, "The original task's expert read must have reached the fixture Gateway");
      blockedThread = threadId;
      rejectedResumes = 0;
      socket.send(JSON.stringify({ jsonrpc: "2.0", method: "thread/evicted", params: {
        threadId, reason: "capacity",
      } }));
    },
    release() {
      const evidence = { evictionInjected: Boolean(blockedThread), rejectedResumes };
      blockedThread = undefined;
      return evidence;
    },
  };
}

function observe(page, evidence) {
  const context = () => ({ stage: evidence.stage, at: new Date().toISOString(), url: page.url() });
  page.on("pageerror", error => evidence.diagnostics.console.push({ type: "pageerror", text: error.message.slice(0, 1000), ...context() }));
  page.on("console", message => {
    if (message.type() === "error" || message.type() === "warning") evidence.diagnostics.console.push({ type: message.type(), text: message.text().slice(0, 1000), ...context() });
  });
  page.on("response", response => {
    if (response.status() >= 400) evidence.diagnostics.failedResponses.push({ status: response.status(), path: new URL(response.url()).pathname });
  });
  page.on("websocket", socket => {
    const record = { path: new URL(socket.url()).pathname, errors: [], closed: false };
    evidence.diagnostics.sockets.push(record);
    socket.on("socketerror", error => record.errors.push(String(error).slice(0, 500)));
    socket.on("close", () => { record.closed = true; });
    const expertRequests = new Map();
    const catalogRequests = new Set();
    socket.on("framesent", frame => {
      try {
        const message = JSON.parse(String(frame.payload));
        if (message.method === "thread/expert" && !message.params?.change)
          expertRequests.set(message.id, message.params?.threadId);
        if (message.method === "integrations/assistant/list") catalogRequests.add(message.id);
      } catch { /* Other WebSocket frames are outside expert diagnostics. */ }
    });
    socket.on("framereceived", frame => {
      try {
        const message = JSON.parse(String(frame.payload));
        if (catalogRequests.delete(message.id) && evidence.diagnostics.expertCatalogReads.length < 16) {
          const reply = message.result;
          evidence.diagnostics.expertCatalogReads.push({
            ok: !message.error && reply?.status === "completed" && Array.isArray(reply.result?.items),
          });
        }
        const threadId = expertRequests.get(message.id);
        if (threadId === undefined) return;
        expertRequests.delete(message.id);
        if (evidence.diagnostics.expertReads.length < 64) evidence.diagnostics.expertReads.push({
          threadId, ok: message.result?.threadId === threadId, stage: evidence.stage,
          errorCode: message.error?.code, reason: message.error?.data?.kind,
        });
      } catch { /* Other WebSocket frames are outside expert diagnostics. */ }
    });
  });
}

function assertDiagnostics(evidence) {
  assert.deepEqual(
    evidence.diagnostics.console.filter(entry => entry.type === "error" || entry.type === "pageerror"),
    [],
    "用户流程出现 console/page error",
  );
  assert.deepEqual(evidence.diagnostics.failedResponses, [], "用户流程出现 4xx/5xx");
  assert.deepEqual(evidence.diagnostics.requestFailures, [], "用户流程出现 request failure");
  assert.equal(evidence.diagnostics.sockets.reduce((sum, socket) => sum + socket.errors.length, 0), 0, "用户流程出现 WebSocket error");
}

async function conversationState(page, prompt, marker) {
  return {
    users: await page.getByTestId("message-user").count(),
    assistants: await page.getByTestId("message-assistant").count(),
    promptMatches: await page.getByTestId("message-user").filter({ hasText: prompt }).count(),
    markerMatches: await page.getByTestId("message-assistant").filter({ hasText: marker }).count(),
  };
}

function byProject(page, name) { return page.getByTestId("project-item").filter({ hasText: name }).first(); }

async function assertSidebarPinned(page, id, pinned) {
  await page.waitForFunction(({ id, pinned }) => {
    const row = document.querySelector(`[data-testid="${CSS.escape(id)}"]`);
    return Boolean(row) && Boolean(row.closest('[data-testid="sidebar-pinned-section"]')) === pinned;
  }, { id, pinned }, { timeout: 30_000 });
}

async function toggleProjectPin(page, id, pinned) {
  const row = page.getByTestId(`project-row-${id}`);
  await row.waitFor({ state: "visible", timeout: 30_000 });
  await row.hover();
  await page.getByTestId(`project-menu-${id}`).click();
  await page.getByTestId(`pin-project-${id}`).click();
  await assertSidebarPinned(page, `project-row-${id}`, pinned);
}

async function login(page, gateway) {
  const response = await page.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200);
  const input = page.locator('input[name="token"]');
  if (await input.count()) {
    await input.fill(gateway.authToken);
    await Promise.all([page.waitForURL(url => !url.pathname.startsWith("/login"), { timeout: 30_000 }), page.locator('button[type="submit"]').click()]);
  }
  await page.getByTestId("desktop-sidebar").waitFor({ state: "visible", timeout: 30_000 });
}

async function createProject(page, workspace, name) {
  await page.getByTestId("projects-create-button").click();
  await page.getByTestId("project-create-local-option").click();
  const picker = page.getByTestId("standalone-folder-project-dialog");
  await picker.waitFor({ state: "visible", timeout: 30_000 });
  const input = picker.getByTestId("device-folder-path-input");
  await input.fill(workspace);
  await input.press("Enter");
  await page.waitForTimeout(300);
  await picker.getByTestId("confirm-device-folder-picker-button").click();
  const dialog = page.getByTestId("local-project-create-dialog");
  await dialog.waitFor({ state: "visible", timeout: 30_000 });
  await dialog.getByTestId("local-project-create-name-input").fill(name);
  await dialog.getByTestId("confirm-local-project-create-button").click();
  await dialog.waitFor({ state: "detached", timeout: 30_000 });
  const project = byProject(page, name);
  await project.waitFor({ state: "visible", timeout: 30_000 });
  const testId = await project.locator('[data-testid^="project-row-"]').first().getAttribute("data-testid");
  const id = testId?.replace("project-row-", "") || "";
  assert.match(id, /^\d+$/);
  return id;
}

async function send(page, prompt) {
  const input = page.getByTestId("chat-message-input");
  await input.waitFor({ state: "visible", timeout: 120_000 });
  await input.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="chat-message-input"]')?.getAttribute("contenteditable") === "true", undefined, { timeout: 120_000 });
  await page.keyboard.insertText(prompt);
  await page.waitForFunction(() => { const button = document.querySelector('[data-testid="send-message-button"]'); return button instanceof HTMLButtonElement && !button.disabled; }, undefined, { timeout: 120_000 });
  await page.getByTestId("send-message-button").click();
}

async function archiveTask(page, projectName, taskId) {
  const project = byProject(page, projectName);
  await project.waitFor({ state: "visible", timeout: 30_000 });
  const button = project.getByTestId("project-item-button");
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
  const row = page.locator(`[data-testid="runtime-local-task-row-${escapeCss(taskId)}"]:visible`);
  await row.waitFor({ state: "visible", timeout: 30_000 });
  await row.hover();
  await page.getByTestId(`runtime-local-task-archive-${taskId}`).click();
  const toast = page.getByTestId(`runtime-local-task-archive-toast-${taskId}`);
  await toast.waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId(`runtime-local-task-archive-undo-${taskId}`).click();
  await row.waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForTimeout(3_100);
  assert.equal(await row.isVisible(), true, "撤销后不得继续执行归档定时器");
  await row.hover();
  await page.getByTestId(`runtime-local-task-archive-${taskId}`).click();
  await toast.waitFor({ state: "visible", timeout: 10_000 });
  await toast.waitFor({ state: "detached", timeout: 15_000 });
  await page.getByTestId(`runtime-local-task-row-${taskId}`).waitFor({ state: "detached", timeout: 30_000 });
}

async function removeProject(page, name, id) {
  const project = byProject(page, name);
  await project.hover();
  await page.getByTestId(`project-menu-${id}`).click();
  await page.getByTestId(`remove-project-${id}`).click();
  await page.getByTestId(`remove-project-dialog-${id}-confirm-button`).click();
  await page.locator(`[data-testid="project-row-${id}"]:visible`).waitFor({ state: "detached", timeout: 30_000 });
}

async function cleanup(page, baseUrl, projectName, projectId, taskId, evidence) {
  if (taskId) {
    try { await page.goto(baseUrl, { waitUntil: "domcontentloaded" }); await archiveTask(page, projectName, taskId); evidence.cleanup.push({ kind: "task", id: taskId, remaining: 0 }); }
    catch (error) { evidence.cleanup.push({ kind: "task", id: taskId, error: String(error) }); }
  }
  if (projectId) {
    try { await removeProject(page, projectName, projectId); evidence.cleanup.push({ kind: "project", id: projectId, remaining: 0 }); }
    catch (error) { evidence.cleanup.push({ kind: "project", id: projectId, error: String(error) }); }
  }
}

function escapeCss(value) { return value.replace(/["\\]/g, "\\$&"); }
async function shot(page, context, name) { const path = context.pathInCase("system-chromium", "project-lifecycle-recovery", name); await mkdir(dirname(path), { recursive: true }); await page.screenshot({ path, fullPage: true }); }
