import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { startApprovalModelFixture } from "../../harness/approval-model.mjs";
import { startChromium } from "../../harness/chromium.mjs";
import { startGateway } from "../../harness/gateway.mjs";
import { assertRendererBuildFresh } from "../../harness/renderer-build.mjs";
import { repoRoot, runE2E, waitFor } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";

await assertRendererBuildFresh();

const planOnly = process.env.KCODER_E2E_SLASH_PLAN_ONLY === "1";

await runE2E(import.meta.url, {
  testId: "kcoder-real-app-server-web-slash-commands",
  tier: "full-integration",
  modelPolicy: "model-independent composer actions through one real KCoder app-server",
  retainSuccessLogs: true,
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, "minimal", {
    instanceId: "kcoder-runtime-web-slash",
  });
  const configDir = context.pathInState("kcoder-config");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await context.writeStateJson("kcoder-config/settings.json", { permission_mode: "yolo" });
  await context.writeStateJson("kcoder-config/credentials.json", {
    "kcoder-slash-e2e": { type: "api", key: "deterministic-local" },
  });
  const model = await startApprovalModelFixture(context, { textOnly: true, compactionSummary: true });
  const settingsFile = await context.writeStateJson("kcoder-settings.json", {
    active_provider: "kcoder-slash-e2e",
    providers: {
      "kcoder-slash-e2e": {
        api_format: "openai_chat_completions",
        endpoint: model.baseUrl,
        default_model: "kcoder-slash-e2e-model",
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
    id: "local", label: "KCoder Slash E2E", runtime: "kcoder", transport: "local",
    command: process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder"), workspace, settingsFile,
  }]);
  const gateway = await startGateway(context, {
    workspace, serversFile, auth: true,
    env: { KCODER_CONFIG_DIR: configDir },
  });
  const chromium = await startChromium(context, { label: "kcoder-slash-web-chromium" });
  const page = await chromium.newPage({ viewport: { width: 1280, height: 800 } });
  const diagnostics = [];
  const wire = observeSlashCommands(page);
  page.on("pageerror", error => diagnostics.push(`pageerror: ${error.message}`));
  page.on("console", message => {
    if (message.type() === "error") diagnostics.push(`console: ${message.text()}`);
  });
  await page.addInitScript(() => {
    localStorage.setItem("wework.localModelSettings.v1", JSON.stringify({
      configs: [{ id: "legacy-browser-secret", apiKey: "must-be-removed" }],
    }));
    localStorage.setItem("wework.local-proxy-settings", JSON.stringify({
      proxyUrl: "http://legacy-user:legacy-secret@127.0.0.1:7890",
    }));
  });

  await login(page, gateway.baseUrl, gateway.authToken);
  const clearedLegacyExecutionSettings = await page.evaluate(() => ({
    models: localStorage.getItem("wework.localModelSettings.v1"),
    proxy: localStorage.getItem("wework.local-proxy-settings"),
  }));
  assert.deepEqual(clearedLegacyExecutionSettings, { models: null, proxy: null });
  const project = page.getByTestId("project-item").filter({ hasText: "KCoder Slash E2E" }).first();
  await project.waitFor({ state: "visible", timeout: 60_000 });
  await project.hover();
  await project.getByTestId("project-new-conversation-button").click();
  const composer = page.getByTestId("chat-message-input");
  await submitSlashWithButton(page, composer, "/plan");
  await page.getByTestId("plan-mode-pill").waitFor({ state: "visible", timeout: 10_000 });
  const firstPlanTurn = await sendPromptAndObservePlanMode(page, model, "SLASH_WEB_BOOTSTRAP");
  assert.deepEqual(firstPlanTurn, { planning: true, yolo: true, readTool: true, writeTool: false });

  await submitSlashWithButton(page, composer, "/plan");
  const nextPlanTurn = await sendPromptAndObservePlanMode(page, model, "SLASH_PLAN_FOLLOWUP");
  assert.deepEqual(nextPlanTurn, { planning: true, yolo: true, readTool: true, writeTool: false });

  await selectSlashCommand(page, composer, "unplan");
  await page.getByTestId("plan-mode-pill").waitFor({ state: "detached", timeout: 10_000 });
  const ordinaryTurn = await sendPromptAndObservePlanMode(page, model, "SLASH_ORDINARY_FOLLOWUP");
  assert.deepEqual(ordinaryTurn, { planning: false, yolo: true, readTool: true, writeTool: true });
  const providerCollaborationModes = { firstPlanTurn, nextPlanTurn, ordinaryTurn };
  await context.writeArtifactJson("provider-collaboration-modes.json", providerCollaborationModes);

  if (planOnly) {
    await submitSlashWithButton(page, composer, "/plan");
    await page.getByTestId("plan-mode-pill").waitFor({ state: "visible", timeout: 10_000 });
    await selectSlashCommand(page, composer, "planstatus");
    const status = page.getByTestId("composer-slash-command-status");
    await status.waitFor({ state: "visible", timeout: 10_000 });
    assert.match(await status.innerText(), /下一回合|next turn/);
    assert.deepEqual(diagnostics, []);
    return { providerCollaborationModes, planStatusDescribesNextTurn: true };
  }

  const taskUrl = page.url();
  const taskId = new URL(taskUrl).searchParams.get("taskId");
  assert.ok(taskId?.startsWith("kcoder:local:"), "the owned local conversation has a real task route");
  const threadId = taskId.slice("kcoder:local:".length);
  const receipt = (method, match = () => true) =>
    wire.receipt(method, row => row.threadId === threadId && match(row));

  const platformShortcutsPreserved = await composer.evaluate(element => {
    const dispatch = (key, modifiers) => element.dispatchEvent(new KeyboardEvent("keydown", {
      key,
      code: key.startsWith("Arrow") ? key : `Key${key.toUpperCase()}`,
      bubbles: true,
      cancelable: true,
      ...modifiers,
    }));
    return {
      metaArrowLeft: dispatch("ArrowLeft", { metaKey: true }),
      metaArrowRight: dispatch("ArrowRight", { metaKey: true }),
      controlA: dispatch("a", { ctrlKey: true }),
      controlE: dispatch("e", { ctrlKey: true }),
    };
  });
  assert.deepEqual(platformShortcutsPreserved, {
    metaArrowLeft: true,
    metaArrowRight: true,
    controlA: true,
    controlE: true,
  }, "composer must not cancel native platform text-navigation shortcuts");
  await composer.click();
  await page.keyboard.insertText("/");
  const slashMenu = page.getByTestId("slash-command-menu");
  await slashMenu.waitFor({ state: "visible", timeout: 10_000 });
  const menuCommands = await slashMenu.getByRole("option").allTextContents();
  for (const command of ["/plan", "/goal", "/goal-pro", "/moa", "/moa-plan", "/compact", "/model", "/help", "/new", "/rename"]) {
    assert.ok(menuCommands.some(text => text.includes(command)), `slash menu missing ${command}`);
  }
  assert.ok(!menuCommands.some(text => text.includes('/ultgoal')));
  assert.ok(!menuCommands.some(text => text.includes('/orchestrate')), 'Started sessions must not offer a session-mode change');
  const runtimeSendCountBeforeSafetyChecks = wire.sendCount();
  assert.ok(runtimeSendCountBeforeSafetyChecks > 0, "the observer must see a real runtime turn");
  await page.getByTestId("send-message-button").click();
  await page.getByTestId("composer-slash-command-error").waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await page.getByTestId("plan-mode-pill").count(), 0, "bare slash must not execute the first command");
  await composer.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.insertText("/goa");
  await page.keyboard.press("Enter");
  assert.equal((await composer.textContent())?.trim(), "/goa", "Enter must preserve slash input");
  assert.equal(await page.getByTestId("goal-draft-pill").count(), 0, "Enter must not execute goal");
  await page.keyboard.press("Tab");
  await page.getByTestId("goal-draft-pill").waitFor({ state: "visible", timeout: 10_000 });
  assert.equal((await composer.textContent())?.trim(), "", "Tab must activate goal");
  await page.getByTestId("cancel-goal-draft-button").click({ force: true });
  await composer.fill("Keep these instructions");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.insertText("/mo");
  await page.getByTestId("slash-command-option-model").waitFor({ state: "visible" });
  await page.keyboard.press("Enter");
  await page.getByTestId("composer-slash-command-error").waitFor({ state: "visible" });
  assert.equal((await composer.innerText()).trim(), "Keep these instructions\n/mo");
  assert.equal(wire.sendCount(), runtimeSendCountBeforeSafetyChecks);
  await page.keyboard.insertText("del");
  await page.getByTestId("slash-command-option-model").waitFor({ state: "visible" });
  await page.keyboard.press("Enter");
  await page.getByTestId("slash-model-menu").waitFor({ state: "visible" });
  assert.equal((await composer.innerText()).trim(), "Keep these instructions");
  assert.equal(wire.sendCount(), runtimeSendCountBeforeSafetyChecks);
  await page.keyboard.press("Escape");
  await composer.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.insertText("/unknown");
  await page.getByTestId("send-message-button").click();
  await page.getByTestId("composer-slash-command-error").waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await page.getByTestId("message-user").filter({ hasText: "/unknown" }).count(), 0);
  const runtimeSendCountAfterSafetyChecks = wire.sendCount();
  assert.equal(
    runtimeSendCountAfterSafetyChecks,
    runtimeSendCountBeforeSafetyChecks,
    "send button must not forward bare or unknown slash commands to the runtime",
  );
  await composer.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Backspace");

  await submitSlashWithButton(page, composer, "/plan");
  await page.getByTestId("plan-mode-pill").waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await page.getByTestId("message-user").filter({ hasText: "/plan" }).count(), 0);
  await selectSlashCommand(page, composer, "planstatus");
  const planStatus = page.getByTestId("composer-slash-command-status");
  await planStatus.waitFor({ state: "visible", timeout: 10_000 });
  assert.match(await planStatus.innerText(), /下一回合|next turn/);
  await composer.fill("/unplan");
  await composer.press("Enter");
  await page.getByTestId("plan-mode-pill").waitFor({ state: "detached", timeout: 10_000 });

  await submitSlashWithButton(page, composer, "/goal");
  await page.getByTestId("goal-draft-pill").waitFor({ state: "visible", timeout: 10_000 });
  assert.match(await composer.getAttribute("placeholder") || "", /方向|目标/);
  await page.getByTestId("cancel-goal-draft-button").click({ force: true });

  await submitSlashWithButton(page, composer, "/model");
  await page.getByTestId("slash-model-menu").waitFor({ state: "visible", timeout: 10_000 });
  await page.keyboard.press("Escape");
  await page.getByTestId("slash-model-menu").waitFor({ state: "detached", timeout: 10_000 });

  await composer.click();
  await page.keyboard.insertText("/goa");
  await page.getByTestId("slash-command-menu").waitFor({ state: "visible", timeout: 10_000 });
  await page.keyboard.press("Escape");
  await page.getByTestId("slash-command-menu").waitFor({ state: "detached", timeout: 10_000 });
  await page.waitForTimeout(100);
  assert.equal(await page.getByTestId("slash-command-menu").count(), 0, "Escape keyup must not reopen slash autocomplete");
  await composer.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Backspace");

  await composer.click();
  await page.keyboard.insertText("/comp");
  await page.getByTestId("slash-command-option-compact").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId("slash-command-option-compact").click();
  const compactRpc = await receipt("thread/compact");
  assert.ok(compactRpc.succeeded, "the app-server accepted compaction of the active thread");
  assert.equal(await page.getByTestId("message-user").filter({ hasText: "/compact" }).count(), 0);

  await composer.click();
  await page.keyboard.insertText("/goal SLASH_INLINE_GOAL_OBJECTIVE");
  await page.getByTestId("send-message-button").click();
  await page.getByTestId("goal-draft-pill").waitFor({ state: "visible", timeout: 10_000 });
  assert.equal((await composer.textContent())?.trim(), "SLASH_INLINE_GOAL_OBJECTIVE");
  assert.equal(
    wire.sendCount(),
    runtimeSendCountBeforeSafetyChecks,
    "inline goal syntax must enter goal draft mode before any runtime send",
  );
  await page.getByTestId("send-message-button").click();
  const inlineGoalSetRpc = await receipt("thread/goal/set",
    row => row.mode === "standard" && row.objective === "SLASH_INLINE_GOAL_OBJECTIVE");
  assert.equal(inlineGoalSetRpc.goal?.objective, "SLASH_INLINE_GOAL_OBJECTIVE");

  await composer.click();
  await page.keyboard.insertText("/goal-p");
  const goalPro = page.getByTestId("slash-command-option-goal-pro");
  await goalPro.waitFor({ state: "visible", timeout: 10_000 });
  assert.match(await goalPro.innerText(), /\/goal-pro/);
  await goalPro.click();
  await page.getByTestId("goal-draft-pill").waitFor({ state: "visible", timeout: 10_000 });
  assert.match(await composer.getAttribute("placeholder") || "", /独立验证|independent verification/);
  await composer.click();
  await page.keyboard.insertText("SLASH_GOAL_PRO_OBJECTIVE");
  await page.getByTestId("send-message-button").click();
  const goalSetRpc = await receipt("thread/goal/set",
    row => row.mode === "strict" && row.objective === "SLASH_GOAL_PRO_OBJECTIVE");
  assert.equal(goalSetRpc.goal?.mode, "strict");
  assert.equal(goalSetRpc.goal?.objective, "SLASH_GOAL_PRO_OBJECTIVE");

  // Observe independent reads performed by real clients. Never expose a test
  // IPC bridge or replay a write to find out whether the first one succeeded.
  const readGoal = async observer => {
    const { goal } = await observer.receipt("thread/goal/get", row =>
      row.threadId === threadId && row.goal?.objective === "SLASH_GOAL_PRO_OBJECTIVE");
    assert.equal(goal.mode, "strict");
    return { goal };
  };
  const restoredWire = observeSlashCommands(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  const persistedGoal = await readGoal(restoredWire);

  const secondContext = await chromium.browser.newContext({ viewport: { width: 1024, height: 720 } });
  let secondBrowserGoal;
  try {
    const secondPage = await secondContext.newPage();
    const secondWire = observeSlashCommands(secondPage);
    await login(secondPage, gateway.baseUrl, gateway.authToken);
    await secondPage.goto(taskUrl, { waitUntil: "domcontentloaded" });
    secondBrowserGoal = await readGoal(secondWire);
  } finally {
    await secondContext.close();
  }

  await composer.fill("/rename SLASH_RENAMED_SESSION");
  await composer.press("Enter");
  await receipt("thread/metadata/update", row => row.title === "SLASH_RENAMED_SESSION");
  assert.equal(await page.getByTestId("message-user").filter({ hasText: "/rename" }).count(), 0);

  const blockedGatewaySettingsRoutes = {};
  // API settings are now target-owned and supported; only the legacy local
  // proxy/plugin editors must redirect to General.
  await page.goto(new URL('/settings/personal/models', gateway.baseUrl).href, {waitUntil:'domcontentloaded'});
  await page.getByTestId('kcoder-provider-settings-page').waitFor({timeout:30000});
  assert.equal(await page.getByTestId('model-settings-page').count(), 0);
  for (const [name, path] of [
    ["proxy", "/settings/personal/proxy"],
    ["plugins", "/settings/plugins"],
  ]) {
    await page.goto(new URL(path, gateway.baseUrl).href, { waitUntil: "domcontentloaded" });
    await page.getByTestId("general-settings-page").waitFor({ state: "visible", timeout: 30_000 });
    blockedGatewaySettingsRoutes[name] = {
      generalVisible: true,
      modelNavVisible: await page.getByTestId("settings-nav-model-settings").isVisible().catch(() => false),
      proxyNavVisible: await page.getByTestId("settings-nav-proxy").isVisible().catch(() => false),
      pluginNavVisible: await page.getByTestId("settings-nav-plugins").isVisible().catch(() => false),
    };
    assert.deepEqual(blockedGatewaySettingsRoutes[name], {
      generalVisible: true,
      modelNavVisible: true,
      proxyNavVisible: false,
      pluginNavVisible: false,
    });
  }
  const hiddenNativeGeneralControls = [
    "general-show-main-window-on-launch-toggle",
    "general-system-drag-toggle",
    "general-close-to-tray-toggle",
    "general-prevent-sleep-while-tasks-running-toggle",
    "general-task-completion-notifications-toggle",
    "general-tray-unread-toggle",
    "general-tray-running-toggle",
    "general-tray-usage-toggle",
  ];
  await page.getByTestId("general-language-system-button").waitFor({ state: "visible", timeout: 30_000 });
  assert.equal(await page.getByTestId("general-external-content-import-button").isVisible(), true, "KCoder migration is available in Gateway settings");
  for (const testId of hiddenNativeGeneralControls) {
    assert.equal(await page.getByTestId(testId).count(), 0, `${testId} 不应出现在 HTTP Gateway 设置中`);
  }

  await page.screenshot({ path: context.pathInArtifacts("studio-slash-commands.png"), fullPage: true });
  await context.writeArtifactJson("runtime-target-slash-commands.json", {
    supportedMenuCommands: menuCommands,
    inlineGoalSetRpc,
    compactRpc,
    goalSetRpc,
    persistedGoal,
    secondBrowserGoal,
    clearedLegacyExecutionSettings,
    blockedGatewaySettingsRoutes,
    hiddenNativeGeneralControls,
    providerCollaborationModes,
    commandActions: {
      planDraftActivated: true,
      standardGoalDraftActivated: true,
      legacyArrangementCommandHidden: true,
      modelSelectorOpened: true,
    },
    platformShortcutsPreserved,
    slashSafety: {
      bareSlashBlockedBySendButton: true,
      unknownBlockedBySendButton: true,
      runtimeSendCountBeforeSafetyChecks,
      runtimeSendCountAfterSafetyChecks,
      inlineModelPreservedDraft: true,
      enterPreservedIncompleteSlashInput: true,
      exactRenameExecutedByEnter: true,
      tabActivatedCommand: true,
    },
    diagnostics,
  });
  assert.deepEqual(diagnostics, []);
  return {
    supportedTuiSubsetMenu: true,
    compactWasNotSubmittedAsPrompt: true,
    compactAcceptedByAppServer: compactRpc.succeeded,
    strictGoalPersistedByAppServer: secondBrowserGoal?.goal?.mode === "strict",
    platformShortcutsPreserved: true,
  };
});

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

async function sendPrompt(page, prompt) {
  const composer = page.getByTestId("chat-message-input");
  await composer.waitFor({ state: "visible", timeout: 30_000 });
  await composer.click();
  await page.keyboard.insertText(prompt);
  await page.getByTestId("send-message-button").click();
}

async function sendPromptAndObservePlanMode(page, model, prompt) {
  await sendPrompt(page, prompt);
  const request = await waitFor(() => model.requests.find(entry => {
    const latestUser = entry.messages?.findLast(message => message.role === "user");
    return JSON.stringify(latestUser?.content ?? "").includes(prompt);
  }), 30_000, `${prompt} reaches the local Provider`);
  await page.getByTestId("message-assistant")
    .filter({ hasText: `deterministic renderer response: ${prompt}` })
    .waitFor({ state: "visible", timeout: 30_000 });
  const system = request.messages.filter(message => message.role === "system")
    .map(message => JSON.stringify(message.content)).join("\n");
  const toolNames = new Set(request.tools?.map(tool => tool.function?.name));
  return {
    planning: system.includes("Plan mode is active."),
    yolo: /\byolo mode\b/.test(system),
    readTool: toolNames.has("read"),
    writeTool: toolNames.has("write") || toolNames.has("edit") || toolNames.has("apply_patch"),
  };
}

function observeSlashCommands(page) {
  let sends = 0;
  const completed = [];
  const methods = new Set(["thread/compact", "thread/goal/set", "thread/goal/get", "thread/metadata/update"]);
  page.on("websocket", socket => {
    if (new URL(socket.url()).pathname !== "/rpc") return;
    const pending = new Map();
    socket.on("framesent", ({ payload }) => {
      let frame;
      try { frame = JSON.parse(String(payload)); } catch { return; }
      if (frame.method === "turn/start" || frame.method === "turn/steer") sends++;
      if (!methods.has(frame.method) || frame.id == null) return;
      const { threadId, mode, objective, title } = frame.params ?? {};
      pending.set(frame.id, { method: frame.method, threadId, mode, objective, title });
    });
    socket.on("framereceived", ({ payload }) => {
      let frame;
      try { frame = JSON.parse(String(payload)); } catch { return; }
      const request = pending.get(frame.id);
      if (!request || frame.method) return;
      pending.delete(frame.id);
      const goal = frame.result?.goal;
      completed.push({
        ...request,
        succeeded: !frame.error && Object.hasOwn(frame, "result"),
        goal: goal ? { mode: goal.mode, objective: goal.objective } : undefined,
      });
    });
  });
  return {
    sendCount: () => sends,
    async receipt(method, match) {
      const result = await waitFor(() => completed.find(row => row.method === method && match(row)),
        30_000, "active thread receipt for " + method);
      assert.ok(result.succeeded, method + " failed");
      return result;
    },
  };
}

async function selectSlashCommand(page, composer, command) {
  await composer.click();
  await page.keyboard.insertText(`/${command}`);
  const option = page.getByTestId(`slash-command-option-${command}`);
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await option.click();
}

async function submitSlashWithButton(page, composer, command) {
  await composer.click();
  await page.keyboard.insertText(command);
  await page.getByTestId("send-message-button").click();
}
