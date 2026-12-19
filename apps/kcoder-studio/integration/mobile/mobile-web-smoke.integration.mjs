import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { startChromium } from "../../e2e/harness/chromium.mjs";
import { startGateway } from "../../e2e/harness/gateway.mjs";
import { exportMobileWeb } from "../../e2e/harness/mobile-web-export.mjs";
import { appRoot, runIntegration, waitFor } from "../../e2e/harness/run-context.mjs";

const mobileCopy = {
  en: {
    directConnection: "Manual connection",
    scrollbackSummary: "50,000 lines",
    rerunDiagnostics: "Run diagnostics again",
    diagnosticsFootnote:
      "Diagnostics refresh the Gateway server list and statuses using the current mobile session; no new SSH or PTY processes are started.",
    hostHistory: "View task history for this host",
  },
  "zh-CN": {
    directConnection: "手动连接",
    scrollbackSummary: "50,000 行",
    rerunDiagnostics: "重新运行诊断",
    diagnosticsFootnote:
      "诊断直接使用当前移动会话刷新 Gateway 的服务器列表与状态，不会启动新的 SSH 或 PTY 进程。",
    hostHistory: "查看此主机的任务历史",
  },
};

async function mobileText(page, key) {
  const locale = await page.locator("html").getAttribute("lang");
  assert.ok(mobileCopy[locale], `unsupported Mobile locale: ${locale}`);
  assert.ok(mobileCopy[locale][key], `missing ${key} text for Mobile locale ${locale}`);
  return mobileCopy[locale][key];
}

await runIntegration(
  import.meta.url,
  {
    testId: "mobile-web-auth-conversation",
    tier: "pr-smoke",
    modelPolicy: "model-independent JavaScript mock gateway",
    retainSuccessLogs: true,
  },
  async (context) => {
    const mobileWeb = await exportMobileWeb(context, {
      label: "mobile-web-smoke-export",
      outputName: "mobile-web-smoke-build",
      dependencyRoot: process.env.KCODER_E2E_MOBILE_DEPENDENCY_ROOT || undefined,
      timeoutMs: 10 * 60 * 1000,
    });
    const gateway = await startGateway(context, {
      auth: true,
      label: "mobile-web-gateway",
      workspace: appRoot,
      env: {
        KCODER_STUDIO_MOCK: "1",
        KCODER_STUDIO_WEB_ROOT: mobileWeb.path,
      },
    });
    const chromium = await startChromium(context, {
      label: "mobile-web-chromium",
      startTimeoutMs: 60_000,
    });
    const page = await chromium.newPage({
      viewport: { width: 390, height: 844 },
      locale: "zh-CN",
    });
    const browserErrors = [];
    const interactionFrames = [];
    page.on("websocket", socket => {
      const observe = ({ payload }) => {
        try {
          const frame = JSON.parse(String(payload));
          const method = frame.method;
          if (!["turn/start", "turn/started", "turn/completed", "approval/request", "question/request"].includes(method) && !frame.result?.sessionId) return;
          const params = frame.params ?? {};
          interactionFrames.push({ method: method ?? "initialize-result", id: frame.id,
            serverId: params.serverId ?? frame.result?.sessionId, threadId: params.threadId,
            turnId: params.turnId, appServerEpoch: params.appServerEpoch,
            approvalProbe: params.input?.some?.(item => item.text === "MOBILE_APPROVAL") === true });
          if (interactionFrames.length > 120) interactionFrames.shift();
        } catch { /* Other WebSocket protocols do not supply RPC evidence. */ }
      };
      socket.on("framesent", observe);
      socket.on("framereceived", observe);
    });
    page.on("pageerror", (error) =>
      browserErrors.push(`pageerror: ${error.message}`),
    );
    page.on("console", (message) => {
      if (message.type() === "error")
        browserErrors.push(`console: ${message.text()}`);
    });
    const selectWorkspaceTab = async (tabId) => {
      await page.getByTestId("task-more").click();
      await page.getByTestId("task-menu-workspace").click();
      const target = page.getByTestId(`workspace-tab-${tabId}`);
      await target.waitFor({ state: "visible", timeout: 10_000 });
      await target.click();
      await target.waitFor({ state: "hidden", timeout: 10_000 });
    };

    const loginResponse = await page.goto(gateway.baseUrl, {
      waitUntil: "domcontentloaded",
    });
    assert.equal(loginResponse?.status(), 200);
    await page.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([
      page.waitForSelector('[data-testid="welcome-direct-connection"]', {
        timeout: 30_000,
      }),
      page.locator('button[type="submit"]').click(),
    ]);

    await page.getByTestId("welcome-direct-connection").click();
    const directConnectionName = await mobileText(page, "directConnection");
    const directConnectionDialog = page.getByRole("dialog", {
      name: directConnectionName,
      exact: true,
    });
    await page
      .getByRole("dialog", { name: directConnectionName, exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await directConnectionDialog.count(),
      1,
      "direct connection can expose only one dialog with its localized accessible name",
    );
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute("data-testid") ===
        "gateway-endpoint",
    );
    assert.equal(
      await page.getByTestId("gateway-endpoint").inputValue(),
      gateway.baseUrl,
      "Web 端直接连接应默认使用当前页面的 Gateway 地址",
    );
    await page.getByTestId("gateway-token").fill(gateway.authToken);
    await page.getByTestId("gateway-connect").click();
    let homeUrl;
    try {
      await page.getByTestId("new-task-draft-title").waitFor({ state: "visible", timeout: 30_000 });
      const home = new URL(page.url());
      assert.match(home.pathname, /^\/h\/[^/]+\/new$/);
      home.pathname = home.pathname.slice(0, -"/new".length);
      homeUrl = home.toString();
      // The older workbench assertions below exercise the supported Modern interface.
      await page.goto(`${gateway.baseUrl}/settings-appearance`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("settings-interface-row").click();
      await page.getByTestId("settings-interface-choice-modern").click();
      await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
      await page.getByTestId("new-workspace").waitFor({ state: "visible", timeout: 30_000 });
    } catch (error) {
      await capture(page, context, "connection-failure.png");
      await context.writeArtifactJson("connection-failure.json", {
        url: page.url(),
        body: (await page.locator("body").innerText()).slice(0, 8_000),
      });
      throw error;
    }
    await capture(page, context, "home.png");
    assert.deepEqual(
      browserErrors,
      [],
      "登录和正常首页导航不能产生 hydration 或 console 错误",
    );

    const profileId = decodeURIComponent(
      new URL(homeUrl).pathname.split("/").filter(Boolean)[1] ?? "",
    );
    assert.ok(profileId, `移动首页 URL 缺少 profileId：${homeUrl}`);
    await page.goto(`${gateway.baseUrl}/settings`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByTestId("settings-home").waitFor({
      state: "visible",
      timeout: 30_000,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(
      () => document.documentElement.style.colorScheme === "light",
      null,
      { timeout: 10_000 },
    );
    await capture(page, context, "settings-home-light-390.png");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(
      () => document.documentElement.style.colorScheme === "dark",
      null,
      { timeout: 10_000 },
    );
    await capture(page, context, "settings-home-dark-390.png");
    await page.setViewportSize({ width: 320, height: 568 });
    await capture(page, context, "settings-home-dark-320.png");
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(
      () => document.documentElement.style.colorScheme === "light",
      null,
      { timeout: 10_000 },
    );
    await capture(page, context, "settings-home-light-320.png");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${gateway.baseUrl}/settings-appearance`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByTestId("settings-appearance-screen").waitFor({
      state: "visible",
      timeout: 30_000,
    });
    await page.getByTestId("settings-appearance-title").waitFor({
      state: "visible",
      timeout: 10_000,
    });
    await page.waitForFunction(
      () => document.documentElement.style.colorScheme === "light",
      null,
      { timeout: 10_000 },
    );
    await capture(page, context, "settings-appearance-light-390.png");
    await page.setViewportSize({ width: 320, height: 568 });
    await capture(page, context, "settings-appearance-light-320.png");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
    await page
      .getByTestId("new-workspace")
      .waitFor({ state: "visible", timeout: 30_000 });
    await page.goto(
      `${gateway.baseUrl}/open-project?profileId=${encodeURIComponent(profileId)}`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .getByTestId("open-project-route")
      .waitFor({ state: "visible", timeout: 30_000 });
    await page.waitForTimeout(300);
    assert.deepEqual(
      browserErrors,
      [],
      "直接打开带 profileId 的静态深链不能产生 hydration 或 console 错误",
    );
    const gitRef = page.getByRole("textbox", { name: "Git ref（可选）" });
    await page.getByText("新建 Git worktree", { exact: true }).click();
    await gitRef.waitFor({ state: "visible", timeout: 10_000 });
    assert.match(await page.getByTestId("open-project-submit").innerText(), /worktree/);
    await page.getByText("选择现有目录", { exact: true }).click();
    await gitRef.waitFor({ state: "hidden", timeout: 10_000 });
    await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
    try {
      await page
        .getByTestId("new-workspace")
        .waitFor({ state: "visible", timeout: 30_000 });
    } catch (error) {
      await capture(page, context, "dynamic-profile-failure.png");
      await context.writeArtifactJson("dynamic-profile-failure.json", {
        homeUrl,
        currentUrl: page.url(),
        body: (await page.locator("body").innerText()).slice(0, 8_000),
        browserErrors,
      });
      throw error;
    }

    await page.getByLabel("设置", { exact: true }).click();
    await page.getByTestId("settings-home").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("terminal-settings").click();
    await page.getByTestId("settings-terminal-screen").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("settings-terminal-title").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(new URL(page.url()).pathname, "/settings-terminal");
    const scrollbackOption = page.getByTestId("terminal-scrollback-50000").and(page.locator(":visible"));
    await scrollbackOption.waitFor({ state: "visible", timeout: 10_000 });
    await scrollbackOption.click();
    assert.equal(await scrollbackOption.getAttribute("aria-checked"), "true",
      "the selected terminal scrollback radio must expose its checked state");
    await page.waitForFunction(() => {
      try {
        return JSON.parse(localStorage.getItem("kcoder-studio:mobile-app-preferences:v1") ?? "null")?.terminalScrollbackLines === 50_000;
      } catch {
        return false;
      }
    }, null, { timeout: 10_000 });
    await clickVisibleSettingsBack(page, "settings-terminal-screen");
    await page.getByTestId("settings-home").waitFor({ state: "visible", timeout: 10_000 });
    assert.ok(
      (await page.getByTestId("terminal-settings").innerText()).includes(
        await mobileText(page, "scrollbackSummary"),
      ),
      "终端回滚设置应立即反映到设置页",
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await page
      .getByTestId("settings-home")
      .waitFor({ state: "visible", timeout: 30_000 });
    assert.ok(
      (await page.getByTestId("terminal-settings").innerText()).includes(
        await mobileText(page, "scrollbackSummary"),
      ),
      "终端回滚设置应持久化到重新加载后的 Web 客户端",
    );
    await capture(page, context, "settings.png");
    await page.getByTestId("diagnostics-settings").click();
    const diagnosticsScreen = page.getByTestId("settings-diagnostics-screen").and(page.locator(":visible"));
    await diagnosticsScreen.waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("settings-diagnostics-title").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(new URL(page.url()).pathname, "/settings-diagnostics");
    await diagnosticsScreen
      .getByText(gateway.baseUrl, { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await diagnosticsScreen
      .getByLabel(await mobileText(page, "rerunDiagnostics"), { exact: true })
      .click();
    await page.setViewportSize({ width: 320, height: 568 });
    const diagnosticFootnote = diagnosticsScreen.getByText(
      await mobileText(page, "diagnosticsFootnote"),
      { exact: true },
    );
    await diagnosticFootnote.scrollIntoViewIfNeeded();
    await diagnosticFootnote.waitFor({ state: "visible", timeout: 10_000 });
    await capture(page, context, "diagnostics-320.png");
    await clickVisibleSettingsBack(page, "settings-diagnostics-screen");
    await page.getByTestId("settings-home").waitFor({ state: "visible", timeout: 10_000 });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId("settings-manage-connections").click();
    await page.getByTestId("settings-connections-screen").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("settings-connections-title").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(new URL(page.url()).pathname, "/settings-connections");
    await page.getByTestId("settings-host-local").click();
    await page
      .getByTestId("host-details-route")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page
      .getByText("浏览器", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page
      .getByText(await mobileText(page, "hostHistory"), { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await capture(page, context, "host-details.png");
    await page
      .getByTestId("host-details-route")
      .getByLabel("返回", { exact: true })
      .click();
    await page.getByTestId("settings-connections-screen").waitFor({ state: "visible", timeout: 10_000 });
    await clickVisibleSettingsBack(page, "settings-connections-screen");
    await page
      .getByTestId("settings-home")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("settings-manage-connections").click();
    await page.getByTestId("settings-add-connection").click();
    await page
      .getByTestId("server-id")
      .waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("server-id").fill("mobile-dirty-check");
    let dismissDialogType = null;
    const dismissDirty = new Promise((resolveDialog) =>
      page.once("dialog", async (dialog) => {
        dismissDialogType = dialog.type();
        await dialog.dismiss();
        resolveDialog();
      }),
    );
    await Promise.all([
      dismissDirty,
      page
        .getByTestId("server-editor-route")
        .getByLabel("返回", { exact: true })
        .click(),
    ]);
    assert.equal(
      dismissDialogType,
      "confirm",
      "Web 表单离开保护必须允许用户取消，而不是不可交互的 alert",
    );
    assert.match(page.url(), /\/server-editor$/, "取消放弃后应留在 SSH 编辑页");
    const acceptDirty = new Promise((resolveDialog) =>
      page.once("dialog", async (dialog) => {
        await dialog.accept();
        resolveDialog();
      }),
    );
    await Promise.all([
      acceptDirty,
      page
        .getByTestId("server-editor-route")
        .getByLabel("返回", { exact: true })
        .click(),
    ]);
    await page.waitForURL((url) => !url.pathname.endsWith("/server-editor"), {
      timeout: 10_000,
    });
    await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
    await page
      .getByTestId("new-workspace")
      .waitFor({ state: "visible", timeout: 30_000 });

    await page.goto(
      `${gateway.baseUrl}/sessions?profileId=${encodeURIComponent(profileId)}`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .getByTestId("session-mock-active-session")
      .waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("session-mock-active-session").click({ delay: 650 });
    await page
      .getByRole("dialog", { name: "任务操作", exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("thread-rename-input").fill("已重命名移动任务");
    await capture(page, context, "session-actions.png");
    await page.getByTestId("thread-rename-save").click();
    await page
      .getByText("已重命名移动任务", { exact: true })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByLabel("关闭", { exact: true }).click();
    await page
      .getByTestId("session-mock-active-session")
      .filter({ hasText: "已重命名移动任务" })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("session-mock-active-session").click({ delay: 650 });
    await page.getByTestId("thread-archive-action").click();
    await page
      .getByTestId("session-mock-active-session")
      .waitFor({ state: "hidden", timeout: 10_000 });
    await page.getByTestId("sessions-open-filters").click();
    await page.getByTestId("sessions-archived").click();
    await page.getByTestId("sessions-filter-apply").click();
    await page.getByTestId("sessions-filter-page").waitFor({ state: "hidden" });
    await page.getByTestId("sessions-page-loading").waitFor({ state: "hidden" });
    await page
      .getByTestId("session-mock-archived-session")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("session-mock-archived-session").click({ delay: 650 });
    await page.getByTestId("thread-archive-action").click();
    await page
      .getByTestId("session-mock-archived-session")
      .waitFor({ state: "hidden", timeout: 10_000 });
    await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
    await page
      .getByTestId("new-workspace")
      .waitFor({ state: "visible", timeout: 30_000 });

    await page.getByTestId("new-workspace").click();
    await page.getByTestId("draft-context-server").click();
    await page.getByTestId("draft-context-server-option-local").click();
    const modelSelector = page.getByTestId("draft-model-selector");
    await waitFor(() => modelSelector.isEnabled(), 10_000,
      "reselecting the current target keeps the model catalog available", 100, context.abortSignal);
    await modelSelector.click();
    const modelSheet = page.getByTestId("new-task-model-sheet-content");
    await modelSheet.getByTestId("new-model-option-mock-minimax").click();
    await modelSheet.waitFor({ state: "hidden", timeout: 10_000 });
    await modelSelector.click();
    const reasoning = modelSheet.getByTestId("new-reasoning-option-medium");
    await reasoning.waitFor({ state: "visible", timeout: 10_000 });
    await reasoning.click();
    assert.equal(
      await reasoning.getAttribute("aria-checked"),
      "true",
      "新建任务的推理强度应暴露 Web radio 选中状态",
    );
    await modelSheet.getByLabel("关闭", { exact: true }).click();
    assert.match(
      await page.getByTestId("draft-context-project").getAttribute("aria-label") ?? "",
      /\(\/[^)]+\)$/,
      "新建工作区应恢复已登记项目或服务器默认目录",
    );
    await page.getByTestId("message-input").fill("只回复 MOBILE_WEB_OK");
    await page.getByTestId("send-message").click();
    try {
      await page
        .getByTestId("message-user")
        .filter({ hasText: "MOBILE_WEB_OK" })
        .waitFor({ state: "visible", timeout: 30_000 });
    } catch (error) {
      await capture(page, context, "conversation-failure.png");
      await context.writeArtifactJson("conversation-failure.json", {
        url: page.url(),
        body: (await page.locator("body").innerText()).slice(0, 8_000),
      });
      throw error;
    }
    await page
      .getByTestId("message-assistant")
      .filter({ hasText: "已连接当前虚拟机" })
      .waitFor({ state: "visible", timeout: 30_000 });
    await page
      .getByTestId("send-message")
      .waitFor({ state: "visible", timeout: 10_000 });

    await page.getByTestId("message-input").fill("MOBILE_QUEUE_FIRST");
    await page.getByTestId("send-message").click();
    await page
      .getByTestId("stop-turn")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("message-input").fill("MOBILE_QUEUE_SECOND");
    await page.getByTestId("queue-message").click();
    await page
      .getByTestId("queued-message-0")
      .filter({ hasText: "MOBILE_QUEUE_SECOND" })
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.getByTestId("stop-turn").isVisible(),
      true,
      "运行中排队消息后应继续保留独立的停止按钮",
    );
    await page.waitForTimeout(300);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page
      .getByTestId("message-input-root")
      .waitFor({ state: "visible", timeout: 30_000 });
    await page
      .getByTestId("message-user")
      .filter({ hasText: "MOBILE_QUEUE_SECOND" })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page
      .getByTestId("queued-messages")
      .waitFor({ state: "hidden", timeout: 10_000 });
    await page
      .getByTestId("message-assistant")
      .filter({ hasText: "MOBILE_QUEUE_SECOND" })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page
      .getByTestId("send-message")
      .waitFor({ state: "visible", timeout: 10_000 });

    await page.getByTestId("conversation-model-selector").click();
    await page
      .getByRole("dialog", { name: "切换模型", exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("conversation-model-details-mock-kimi").click();
    const conversationModelSheet = page.getByTestId("conversation-model-sheet");
    const highEffort = conversationModelSheet
      .getByRole("radio", { name: "高", exact: true });
    await highEffort.click();
    await waitFor(async () => await highEffort.getAttribute("aria-checked") === "true",
      10_000, "the Kimi reasoning preference is applied", 100, context.abortSignal);
    assert.equal(
      await highEffort.getAttribute("aria-checked"),
      "true",
      "任务内推理强度应向 Web 屏幕阅读器暴露选中状态",
    );
    await conversationModelSheet.getByTestId("conversation-model-close").click();
    await page
      .getByTestId("conversation-model-selector")
      .filter({ hasText: /Kimi.*高/i })
      .waitFor({ state: "visible", timeout: 10_000 });

    await page
      .getByRole("link", { name: "打开 README 第一行", exact: true })
      .last()
      .click();
    await page
      .getByTestId("file-editor")
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.match(
      await page.getByTestId("file-editor").inputValue(),
      /# KCoder Studio/,
      "助手回复中的工作区文件链接应直接打开 Files 编辑器",
    );
    await page.getByLabel("返回文件树", { exact: true }).click();
    await page
      .getByTestId("file-tree-list")
      .waitFor({ state: "visible", timeout: 10_000 });
    await selectWorkspaceTab("agent");
    await page
      .getByRole("link", { name: "README.md:2", exact: true })
      .last()
      .click();
    await page
      .getByTestId("file-editor")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(() => {
      const editor = document.querySelector('[data-testid="file-editor"]');
      return editor === document.activeElement && editor?.selectionStart === 16;
    });
    await page.getByLabel("返回文件树", { exact: true }).click();
    await selectWorkspaceTab("agent");

    await page.getByTestId("message-input").fill("MOBILE_APPROVAL");
    await page.getByTestId("send-message").click();
    try {
      await page.getByTestId("approval-card").waitFor({ state: "visible", timeout: 10_000 });
    } catch (error) {
      await context.writeArtifactJson("approval-failure.json", {
        body: context.redactText((await page.locator("body").innerText()).slice(0, 3000)),
        frames: interactionFrames,
      });
      throw error;
    }
    assert.match(
      await page.getByTestId("approval-card").innerText(),
      /echo MOBILE_APPROVAL/,
      "审批卡必须展示将要执行的具体命令",
    );
    await page.getByTestId("approval-accept").click();
    await page
      .getByTestId("message-assistant")
      .filter({ hasText: "MOBILE_APPROVAL_ACCEPTED: accept" })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page
      .getByTestId("send-message")
      .waitFor({ state: "visible", timeout: 10_000 });

    await page.getByTestId("message-input").fill("MOBILE_QUESTION");
    await page.getByTestId("send-message").click();
    await page
      .getByTestId("question-card")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("question-option-deployment-automatic").click();
    assert.equal(
      await page.getByTestId("question-submit").isDisabled(),
      false,
      "选择必答项后提交按钮应立即可用",
    );
    await page.getByTestId("question-submit").click();
    await page
      .getByTestId("message-assistant")
      .filter({ hasText: "MOBILE_QUESTION_ANSWERED" })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page
      .getByTestId("send-message")
      .waitFor({ state: "visible", timeout: 10_000 });
    const messageList = page.getByTestId("message-list");
    const messageListBox = await messageList.boundingBox();
    assert.ok(messageListBox, "消息列表必须有可交互的布局区域");
    await page.waitForTimeout(180);
    await page.mouse.move(
      messageListBox.x + messageListBox.width / 2,
      messageListBox.y + 48,
    );
    await page.mouse.wheel(0, -10_000);
    await page
      .getByTestId("jump-to-latest")
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.ok(await messageList.evaluate(list => Math.abs(list.scrollTop) >= 96));
    await page.getByTestId("jump-to-latest").click();
    // Change layout before smooth scrolling completes to verify that intermediate
    // scroll events do not cancel the programmatic follow lock. Returning to latest completes only after actually reaching the bottom.
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForFunction(
      () => {
        const list = document.querySelector('[data-testid="message-list"]');
        // The Web transcript is inverted, with its latest edge at raw offset zero.
        return list && Math.abs(list.scrollTop) < 96;
      },
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(
      await page.getByTestId("jump-to-latest").isHidden(),
      true,
      "跟随最新消息时缩窄窗口或弹出键盘后必须继续锚定底部",
    );
    await page.setViewportSize({ width: 390, height: 844 });

    // Model-independent workspace lifecycle gate: a visited tool panel remains mounted,
    // and switching back cannot destroy PTYs, browser sessions, or unsaved file edits.
    for (const [panel, tabId] of [
      ["terminal", "terminal-1"],
      ["browser", "browser-1"],
      ["files", "files-1"],
    ]) {
      await selectWorkspaceTab(tabId);
      await page
        .getByTestId(`${panel}-panel`)
        .waitFor({ state: "visible", timeout: 10_000 });
      await selectWorkspaceTab("agent");
      assert.equal(
        await page.getByTestId(`${panel}-panel`).count(),
        1,
        `${panel} 面板切走后应继续保留`,
      );
      assert.equal(
        await page.getByTestId(`${panel}-panel`).isHidden(),
        true,
        `${panel} 面板切走后应隐藏`,
      );
    }

    await selectWorkspaceTab("changes");
    await page
      .getByTestId("git-stage-all")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("git-stage-all").click();
    await page
      .getByTestId("git-open-commit")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("git-open-commit").click();
    await page
      .getByTestId("git-commit-message")
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.getByTestId("git-commit-message").inputValue(),
      "Update mobile workflow",
      "提交面板应读取 app-server 生成的提交说明",
    );
    await page
      .getByTestId("git-commit-message")
      .fill("Test mobile Git workflow");
    await page.getByTestId("git-commit").click();
    try {
      await page
        .getByTestId("git-commit-message")
        .waitFor({ state: "hidden", timeout: 10_000 });
      await page
        .getByText("codex/mobile-workflow", { exact: true })
        .waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        await page.getByTestId("git-stage-all").count(),
        0,
        "提交成功后最近提交视图不应继续显示工作树操作",
      );
    } catch (error) {
      await capture(page, context, "changes-workflow-failure.png");
      await context.writeArtifactJson("changes-workflow-failure.json", {
        body: (await page.locator("body").innerText()).slice(0, 8_000),
        committedMode: await page
          .getByTestId("changes-mode-committed")
          .getAttribute("aria-selected"),
        commitDisabled: await page
          .getByTestId("git-commit")
          .isDisabled()
          .catch(() => null),
      });
      throw error;
    }
    await capture(page, context, "changes-workflow.png");
    const changesPanel = page.getByTestId("changes-panel");
    await changesPanel.getByText("README.md", { exact: true }).first().click();
    await page
      .getByTestId("changes-open-file")
      .waitFor({ state: "visible", timeout: 10_000 });
    const changesOpenFileBox = await page
      .getByTestId("changes-open-file")
      .boundingBox();
    assert.ok(
      changesOpenFileBox && changesOpenFileBox.height >= 44,
      `Changes 的文件打开操作应至少44px高：${JSON.stringify(changesOpenFileBox)}`,
    );
    await page.getByTestId("changes-open-file").click();
    await page
      .getByTestId("file-editor")
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.match(
      await page.getByTestId("file-editor").inputValue(),
      /# KCoder Studio/,
      "Changes 选中的文件应能直接在安全的 Files 标签中打开",
    );

    await selectWorkspaceTab("terminal-1");
    await page
      .getByTestId("terminal-emulator")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("terminal-emulator").click();
    await page.keyboard.type("echo MOBILE_TERMINAL_INPUT");
    await page.keyboard.press("Enter");
    try {
      await page
        .locator(".xterm-accessibility-tree")
        .filter({ hasText: "MOBILE_TERMINAL_OK" })
        .waitFor({ state: "visible", timeout: 10_000 });
    } catch (error) {
      await capture(page, context, "terminal-input-failure.png");
      await context.writeArtifactJson("terminal-input-failure.json", {
        body: (await page.locator("body").innerText()).slice(0, 8_000),
        activeElement: await page.evaluate(() => ({
          tag: document.activeElement?.tagName,
          className: document.activeElement?.getAttribute("class"),
          ariaLabel: document.activeElement?.getAttribute("aria-label"),
        })),
        terminalText: (
          await page.getByTestId("terminal-panel").innerText()
        ).slice(0, 4_000),
      });
      throw error;
    }

    await page.getByTestId("task-more").click();
    await page.getByTestId("task-menu-workspace").click();
    let terminalCloseDialog = null;
    const dismissTerminalClose = new Promise((resolveDialog) =>
      page.once("dialog", async (dialog) => {
        terminalCloseDialog = dialog.type();
        await dialog.dismiss();
        resolveDialog();
      }),
    );
    await Promise.all([
      dismissTerminalClose,
      page.getByLabel("关闭终端 1", { exact: true }).click(),
    ]);
    assert.equal(
      terminalCloseDialog,
      "confirm",
      "关闭运行中的终端标签必须先确认",
    );
    assert.equal(
      await page.getByTestId("workspace-tab-terminal-1").count(),
      1,
      "取消关闭终端后必须保留同一 PTY 标签",
    );
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByLabel("关闭终端 1", { exact: true }).click();
    await page
      .getByTestId("workspace-tab-terminal-1")
      .waitFor({ state: "hidden", timeout: 10_000 });
    await page.getByTestId("workspace-tab-browser-1").click();
    await page
      .getByTestId("workspace-tab-browser-1")
      .waitFor({ state: "hidden", timeout: 10_000 });
    await page
      .getByTestId("browser-url-input")
      .fill("http://mobile-browser.test/");
    await page
      .getByTestId("browser-panel")
      .getByLabel("打开", { exact: true })
      .click();
    await page
      .locator(
        '[data-testid="browser-panel"] img[src^="data:image/svg+xml;base64,"]',
      )
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.getByTestId("browser-forward").isDisabled(),
      true,
      "新建远程浏览会话时前进按钮应禁用",
    );
    await page
      .getByTestId("browser-url-input")
      .fill("http://mobile-browser-second.test/");
    await page
      .getByTestId("browser-panel")
      .getByLabel("打开", { exact: true })
      .click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="browser-url-input"]')?.value ===
        "http://mobile-browser-second.test/",
    );
    await page.getByTestId("browser-back").click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="browser-url-input"]')?.value ===
        "http://mobile-browser.test/",
    );
    assert.equal(
      await page.getByTestId("browser-forward").isDisabled(),
      false,
      "后退后应允许前进到刚才的页面",
    );
    await page.getByTestId("browser-forward").click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="browser-url-input"]')?.value ===
        "http://mobile-browser-second.test/",
    );
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForTimeout(300);
    const narrowMetrics = await page.evaluate(() => {
      const enter = document
        .querySelector('[aria-label="回车"]')
        ?.getBoundingClientRect();
      return {
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        enter: enter
          ? {
              left: enter.left,
              right: enter.right,
              width: enter.width,
              height: enter.height,
            }
          : null,
      };
    });
    assert.equal(
      narrowMetrics.scrollWidth,
      narrowMetrics.clientWidth,
      `320px Browser 不应横向溢出：${JSON.stringify(narrowMetrics)}`,
    );
    assert.ok(
      narrowMetrics.enter &&
        narrowMetrics.enter.right <= 320 &&
        narrowMetrics.enter.width >= 44 &&
        narrowMetrics.enter.height >= 44,
      `回车按钮应完整可见且至少44px：${JSON.stringify(narrowMetrics.enter)}`,
    );
    await page.setViewportSize({ width: 320, height: 320 });
    await page
      .getByTestId("browser-short-controls")
      .waitFor({ state: "visible", timeout: 10_000 });
    const shortBrowserMetrics = await page.evaluate(() => {
      const frame = document
        .querySelector('[data-testid="browser-frame"]')
        ?.getBoundingClientRect();
      const controls = document
        .querySelector('[data-testid="browser-short-controls"]')
        ?.getBoundingClientRect();
      return {
        frameHeight: frame?.height ?? 0,
        controlsHeight: controls?.height ?? 0,
      };
    });
    assert.ok(
      shortBrowserMetrics.frameHeight >= 48 &&
        shortBrowserMetrics.controlsHeight <= 56,
      `软键盘压缩高度时仍应能边看页面边输入：${JSON.stringify(shortBrowserMetrics)}`,
    );
    await capture(page, context, "browser-short-height.png");
    await page.setViewportSize({ width: 320, height: 568 });

    await selectWorkspaceTab("files-1");
    const filesPanel = page.getByTestId("files-panel");
    await filesPanel.waitFor({ state: "visible", timeout: 10_000 });
    if (
      await page
        .getByTestId("file-editor")
        .isVisible()
        .catch(() => false)
    ) {
      await filesPanel.getByLabel("返回文件树", { exact: true }).click();
    }
    const readmeEntry = filesPanel.getByRole("button", { name: /^文件 README\.md, / });
    try {
      await readmeEntry.waitFor({ state: "visible", timeout: 10_000 });
    } catch (error) {
      await capture(page, context, "files-panel-failure.png");
      await context.writeArtifactJson("files-panel-failure.json", {
        body: (await page.locator("body").innerText()).slice(0, 8_000),
        filesPanel: (await page.getByTestId("files-panel").innerText()).slice(
          0,
          4_000,
        ),
      });
      throw error;
    }
    await readmeEntry.click();
    await page
      .getByTestId("file-editor")
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.match(
      await page.getByTestId("file-line-numbers").innerText(),
      /^1\s+2/m,
      "移动代码编辑器应提供与内容滚动同步的行号栏",
    );
    const longEditorContent = Array.from(
      { length: 90 },
      (_, index) => `line ${index + 1} ${"long-code-column-".repeat(8)}`,
    ).join("\n");
    await page.getByTestId("file-editor").fill(longEditorContent);
    await page.getByTestId("file-editor").evaluate((editor) => {
      editor.scrollTop = 420;
      editor.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await page.waitForTimeout(120);
    const editorScrollMetrics = await page.evaluate(() => {
      const editor = document.querySelector('[data-testid="file-editor"]');
      const gutterText = document.querySelector(
        '[data-testid="file-line-numbers"]',
      )?.firstElementChild;
      const transform = gutterText
        ? getComputedStyle(gutterText).transform
        : "none";
      const translateY =
        transform && transform !== "none"
          ? new DOMMatrixReadOnly(transform).m42
          : 0;
      return {
        scrollTop: editor?.scrollTop ?? 0,
        scrollWidth: editor?.scrollWidth ?? 0,
        clientWidth: editor?.clientWidth ?? 0,
        whiteSpace: editor ? getComputedStyle(editor).whiteSpace : "",
        translateY,
      };
    });
    assert.ok(
      editorScrollMetrics.scrollTop >= 300 &&
        editorScrollMetrics.translateY <= -300,
      `Web textarea 与行号必须同步滚动：${JSON.stringify(editorScrollMetrics)}`,
    );
    assert.equal(
      editorScrollMetrics.whiteSpace,
      "pre",
      "代码编辑器必须关闭软换行以保持逻辑行号对齐",
    );
    assert.ok(
      editorScrollMetrics.scrollWidth > editorScrollMetrics.clientWidth,
      `320px 长代码行应使用内部横向滚动而不是软换行：${JSON.stringify(editorScrollMetrics)}`,
    );
    const fileSaveBox = await page
      .getByTestId("files-panel")
      .getByLabel("保存", { exact: true })
      .boundingBox();
    assert.ok(
      fileSaveBox && fileSaveBox.width >= 44 && fileSaveBox.height >= 44,
      `文件保存触控区应至少44px：${JSON.stringify(fileSaveBox)}`,
    );
    const recoveredDraft = "# 恢复测试\n\nMOBILE_FILE_DRAFT_OK\n";
    await page.getByTestId("file-editor").fill(recoveredDraft);
    await page.waitForTimeout(500);
    page.once("dialog", (dialog) => void dialog.accept());
    await page.reload({ waitUntil: "domcontentloaded" });
    await page
      .getByTestId("files-panel")
      .waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(
      await page.getByTestId("message-input-root").isHidden(),
      true,
      "任务刷新后应恢复最后使用的工作区标签，而不是回到智能体面板",
    );
    await page
      .getByTestId("file-editor")
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.getByTestId("file-editor").inputValue(),
      recoveredDraft,
      "文件页应自动打开并恢复未保存草稿，无需用户重新定位文件",
    );
    let fileDiscardDialog = null;
    const dismissFileDiscard = new Promise((resolveDialog) =>
      page.once("dialog", async (dialog) => {
        fileDiscardDialog = dialog.type();
        await dialog.dismiss();
        resolveDialog();
      }),
    );
    await Promise.all([
      dismissFileDiscard,
      page
        .getByTestId("files-panel")
        .getByLabel("返回文件树", { exact: true })
        .click(),
    ]);
    assert.equal(
      fileDiscardDialog,
      "confirm",
      "Web 文件草稿放弃操作必须使用可取消的确认框",
    );
    assert.equal(
      await page.getByTestId("file-editor").inputValue(),
      recoveredDraft,
      "取消放弃文件草稿后必须留在编辑器并保留内容",
    );
    await page
      .getByTestId("files-panel")
      .getByLabel("保存", { exact: true })
      .click();
    await page
      .getByTestId("file-editor")
      .fill(`${recoveredDraft}\nMOBILE_FORCE_CONFLICT\n`);
    await page
      .getByTestId("files-panel")
      .getByLabel("保存", { exact: true })
      .click();
    await page
      .getByTestId("file-conflict-banner")
      .waitFor({ state: "visible", timeout: 10_000 });
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByTestId("file-conflict-overwrite").click();
    await page
      .getByTestId("file-conflict-banner")
      .waitFor({ state: "hidden", timeout: 10_000 });
    await page
      .getByTestId("files-panel")
      .getByText(/^已保存 · Ln /)
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.match(
      await page.getByTestId("file-editor").inputValue(),
      /MOBILE_FORCE_CONFLICT/,
      "确认覆盖后应采用最新 revision 保存并保留当前编辑器内容",
    );
    await page
      .getByTestId("files-panel")
      .getByLabel("返回文件树", { exact: true })
      .click();
    await page
      .getByRole("button", { name: /^文件 mobile-preview\.png, / })
      .click();
    await page
      .getByTestId("file-image-preview")
      .waitFor({ state: "visible", timeout: 10_000 });
    const workspacePreviewImage = page
      .getByTestId("file-image-preview")
      .locator("img");
    assert.match(
      (await workspacePreviewImage.getAttribute("src")) ?? "",
      /^data:image\/png;base64,/,
      "Files 应通过二进制分块 RPC 正确预览常见工作区图片",
    );
    await capture(page, context, "files-image-preview.png");
    await selectWorkspaceTab("agent");
    const historicalImage = page.getByTestId("message-image-attachment-mobile-preview.png");
    await historicalImage.waitFor({ state: "visible", timeout: 10_000 });
    await historicalImage.click();
    await page
      .getByTestId("attachment-lightbox-image")
      .waitFor({ state: "visible", timeout: 10_000 });
    const previewImage = page
      .getByTestId("attachment-lightbox-image")
      .locator("img");
    const previewSource = await (
      (await previewImage.count())
        ? previewImage
        : page.getByTestId("attachment-lightbox-image")
    ).getAttribute("src");
    assert.match(
      previewSource ?? "",
      /^data:image\/png;base64,/,
      "历史图片附件应通过受限 RPC 读取并显示为灯箱",
    );
    await page
      .getByTestId("attachment-lightbox-backdrop")
      .click({ position: { x: 4, y: 4 } });
    await page
      .getByTestId("attachment-lightbox-image")
      .waitFor({ state: "hidden", timeout: 10_000 });
    await page.getByTestId("task-more").click();
    await page.getByTestId("task-menu-management").click();
    let deleteTaskDialog = null;
    const dismissTaskDelete = new Promise((resolveDialog) =>
      page.once("dialog", async (dialog) => {
        deleteTaskDialog = dialog.type();
        await dialog.dismiss();
        resolveDialog();
      }),
    );
    await Promise.all([
      dismissTaskDelete,
      page.getByTestId("delete-task").click(),
    ]);
    assert.equal(
      deleteTaskDialog,
      "confirm",
      "永久删除任务前必须在 Web 端给出可取消确认框",
    );
    await page.getByTestId("delete-task").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("task-menu-close").click();
    await capture(page, context, "conversation.png");

    await page.goto(
      `${gateway.baseUrl}/h/${encodeURIComponent(profileId)}/task/local/archived-mobile-task?cwd=${encodeURIComponent(appRoot)}`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .getByTestId("unarchive-task")
      .waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(
      await page.getByTestId("message-input-root").count(),
      0,
      "归档任务必须隐藏消息输入区并保持只读",
    );
    await page.getByTestId("unarchive-task").click();
    await page
      .getByTestId("message-input-root")
      .waitFor({ state: "visible", timeout: 10_000 });

    const missingProfile = "missing-mobile-gateway";
    await page.goto(`${gateway.baseUrl}/h/${missingProfile}`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .getByText("此设备未保存该连接", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.goto(`${gateway.baseUrl}/new?profileId=${missingProfile}`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .getByText("Gateway 不可用", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.goto(
      `${gateway.baseUrl}/open-project?profileId=${missingProfile}`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .getByText("Gateway 不可用", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.goto(
      `${gateway.baseUrl}/h/${encodeURIComponent(profileId)}/task/missing-server/missing-thread`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .getByText("这个任务链接指向不存在或已移除的 KCoder 服务器。", {
        exact: true,
      })
      .waitFor({ state: "visible", timeout: 30_000 });

    const deepLinkContext = await chromium.browser.newContext({
      locale: "zh-CN",
      viewport: { width: 390, height: 844 },
    });
    const deepLinkPage = await deepLinkContext.newPage();
    await deepLinkPage.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    await deepLinkPage.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([
      deepLinkPage.waitForSelector(
        '[data-testid="welcome-direct-connection"]',
        { timeout: 30_000 },
      ),
      deepLinkPage.locator('button[type="submit"]').click(),
    ]);
    const pairingUrl = `${gateway.baseUrl}/connect?gateway=${encodeURIComponent(gateway.baseUrl)}&token=${encodeURIComponent(gateway.authToken)}`;
    await deepLinkPage.goto(pairingUrl, { waitUntil: "domcontentloaded" });
    await deepLinkPage
      .getByTestId("new-task-draft-title")
      .waitFor({ state: "visible", timeout: 30_000 });
    assert.match(
      deepLinkPage.url(),
      /\/h\//,
      "the pairing deep link should exchange the mobile session and enter the gateway home page automatically",
    );
    const pairedProfileId = decodeURIComponent(
      new URL(deepLinkPage.url()).pathname.split("/").filter(Boolean)[1] ?? "",
    );
    assert.ok(pairedProfileId, "配对后的首页应包含 profileId");
    await deepLinkPage.goto(`${gateway.baseUrl}/connect`, {
      waitUntil: "domcontentloaded",
    });
    await deepLinkPage
      .getByText("配对链接缺少必要信息。", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });

    const assertColdDeepLinkBack = async (path, readySelector) => {
      const coldPage = await deepLinkContext.newPage();
      await coldPage.goto(`${gateway.baseUrl}${path}`, {
        waitUntil: "domcontentloaded",
      });
      await coldPage
        .locator(readySelector)
        .waitFor({ state: "visible", timeout: 30_000 });
      if (path === "/settings") {
        await clickVisibleSettingsBack(coldPage, "settings-home");
      } else {
        await coldPage.getByLabel("返回", { exact: true }).first().click();
      }
      await coldPage
        .locator('[data-testid="home-interface-v3"]:visible, [data-testid="new-task-draft-title"]:visible')
        .waitFor({ state: "visible", timeout: 30_000 });
      assert.match(
        coldPage.url(),
        new RegExp(`/h/${pairedProfileId}(?:$|[?/#])`),
        `冷启动深层链接 ${path} 的返回按钮应进入当前 Gateway 首页`,
      );
      await coldPage.close();
    };
    await assertColdDeepLinkBack(
      "/settings",
      '[data-testid="settings-home"]',
    );
    await assertColdDeepLinkBack(
      `/sessions?profileId=${encodeURIComponent(pairedProfileId)}`,
      '[aria-label="返回"]',
    );
    await assertColdDeepLinkBack(
      "/host-details?serverId=local",
      '[data-testid="host-details-route"]',
    );
    const reauthPage = await deepLinkContext.newPage();
    await reauthPage.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    await reauthPage.evaluate((profileId) => {
      const key = "kcoder-studio-mobile.gateway-profiles.v2";
      const index = JSON.parse(localStorage.getItem(key) || "{}");
      const profile = index.profiles?.find((item) => item.id === profileId);
      if (typeof profile?.secretKey !== "string") throw new Error("Paired fixture profile is unavailable");
      const secret = JSON.parse(localStorage.getItem(profile.secretKey) || "{}");
      // A refreshable access expiry must recover silently. Remove the owned
      // fixture's refresh grant to exercise explicit reauthorization.
      delete secret.refreshToken;
      delete secret.pendingRotationId;
      localStorage.setItem(profile.secretKey, JSON.stringify(secret));
      profile.expiresAt = Date.now() - 1_000;
      localStorage.setItem(key, JSON.stringify(index));
    }, pairedProfileId);
    await reauthPage.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    const reauthDialogName = await mobileText(reauthPage, "directConnection");
    const reauthDialog = reauthPage.getByRole("dialog", {
      name: reauthDialogName,
      exact: true,
    });
    await reauthPage
      .getByRole("dialog", { name: reauthDialogName, exact: true })
      .waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(
      await reauthDialog.count(),
      1,
      "reauthorization can expose only one dialog with its localized accessible name",
    );
    assert.equal(
      await reauthPage.getByTestId("gateway-endpoint").inputValue(),
      gateway.baseUrl,
      "过期会话应打开预填原 Gateway 地址的重新授权界面",
    );
    await reauthPage.getByTestId("gateway-token").fill(gateway.authToken);
    await reauthPage.getByTestId("gateway-connect").click();
    await reauthPage
      .getByTestId("new-task-draft-title")
      .waitFor({ state: "visible", timeout: 30_000 });
    const reauthorizedProfileId = decodeURIComponent(
      new URL(reauthPage.url()).pathname.split("/").filter(Boolean)[1] ?? "",
    );
    assert.equal(
      reauthorizedProfileId,
      pairedProfileId,
      "同一 Gateway 重新授权必须复用 profile id，保留任务与工作区 UI 状态",
    );
    await reauthPage.close();
    await deepLinkContext.close();

    assert.deepEqual(browserErrors, []);
    return {
      viewport: "390x844",
      authenticatedMobileSession: true,
      streamedConversation: true,
      queuedConversation: true,
      taskModelSwitching: true,
      approvalRoundTrip: true,
      questionRoundTrip: true,
      terminalRoundTrip: true,
      terminalCloseGuard: true,
      browserFrame: true,
      browserHistoryNavigation: true,
      changesOpenFile: true,
      fileDraftRecovered: true,
      fileLineNumbersScroll: true,
      historicalAttachmentPreview: true,
      pairingDeepLink: true,
      expiredSessionReauthorization: true,
      coldDeepLinkBack: true,
      serverEditorDirtyGuard: true,
      destructiveActionGuards: true,
      invalidDeepLinks: true,
      archivedTaskRecovery: true,
      browserErrors,
    };
  },
);

async function capture(page, context, filename) {
  const path = context.pathInCase("system-chromium", "mobile-web", filename);
  await mkdir(resolve(path, ".."), { recursive: true });
  await page.screenshot({ path, fullPage: true });
}

async function clickVisibleSettingsBack(page, screenTestId) {
  const screen = page.getByTestId(screenTestId).and(page.locator(":visible"));
  const back = screen
    .getByTestId("settings-detail-back")
    .and(page.locator(":visible"));
  assert.equal(
    await back.count(),
    1,
    `${screenTestId} must expose exactly one visible Settings Back action`,
  );
  await back.click();
}
