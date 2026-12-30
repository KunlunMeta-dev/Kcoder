import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { startApprovalModelFixture } from "../../harness/approval-model.mjs";
import { startChromium } from "../../harness/chromium.mjs";
import {
  startGateway,
  waitForGatewayRpcToken,
} from "../../harness/gateway.mjs";
import { gatewayRpcUrl, initializeRpc, openRpc } from "../../harness/rpc.mjs";
import { assertRendererBuildFresh } from "../../harness/renderer-build.mjs";
import { repoRoot, runE2E, waitFor } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";

await assertRendererBuildFresh();

await runE2E(
  import.meta.url,
  {
    testId: "real-renderer-reconnect-and-background-job-terminal-state",
    tier: "pr-smoke",
    modelPolicy:
      "model-independent deterministic renderer connection lifecycle check",
    retainSuccessLogs: true,
  },
  async (context) => {
    const { path: workspace } = await materializeWorkspace(context, "minimal", {
      instanceId: "renderer-reconnect",
    });
    const configDir = context.pathInState("config");
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await context.writeStateJson("config/settings.json", {});
    await context.writeStateJson("config/credentials.json", {
      "renderer-e2e": { type: "api", key: "deterministic-local-fixture" },
      "background-e2e": { type: "api", key: "deterministic-local-fixture" },
    });
    let finishActiveTurn = false;
    const sameTurnReply = "ACTIVE_STREAM_FINISHED";
    const nextTurnReply = "NEXT_TURN_AFTER_RECONNECT";
    const model = await startApprovalModelFixture(context, {
      responseSteps: ({ requestNumber }) => requestNumber === 2
        ? [
            { delta: { role: "assistant", content: "ACTIVE_STREAM_PARTIAL: 活动轮中断测试" } },
            { ready: () => finishActiveTurn, delta: { content: sameTurnReply } },
            { finishReason: "stop" },
          ]
        : [
            { delta: { role: "assistant", content: requestNumber === 1 ? "SEED_THREAD" : nextTurnReply } },
            { finishReason: "stop" },
          ],
    });
    const settingsFile = await context.writeStateJson(
      "renderer-settings.json",
      {
        active_provider: "renderer-e2e",
        permission_mode: "ask",
        providers: {
          "renderer-e2e": {
            api_format: "openai_chat_completions",
            endpoint: model.baseUrl,
            default_model: "renderer-e2e-model",
            context_window_tokens: 128_000,
            output_headroom_tokens: 8_192,
            max_output_tokens: 8_192,
            request_timeout_secs: 30,
            no_proxy: true,
            extra_body: {},
          },
        },
      },
    );
    const serversFile = await context.writeStateJson("servers.json", [
      {
        id: "local",
        label: "Local",
        transport: "local",
        command: process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder"),
        workspace,
        settingsFile,
      },
    ]);
    const gatewayOptions = {
      workspace,
      serversFile,
      env: { KCODER_CONFIG_DIR: configDir },
    };

    const seedGateway = await startGateway(context, {
      ...gatewayOptions,
      label: "renderer-seed-gateway",
    });
    const [busyThreadId] = await seedThreads(context, seedGateway, 1);
    await context.stopOwned("renderer-seed-gateway");

    const chromium = await startChromium(context, {
      label: "renderer-reconnect-chromium",
    });

    const busyGateway = await startGateway(context, {
      ...gatewayOptions,
      label: "renderer-busy-gateway",
    });
    const { page: busyPage, reconnect: reconnectBusy } = await newTrackedPage(chromium);
    await openSeededTask(busyPage, busyGateway.baseUrl, busyThreadId);
    await sendPrompt(busyPage, "活动轮中断测试");
    await waitForAssistantText(
      busyPage,
      "ACTIVE_STREAM_PARTIAL: 活动轮中断测试",
      30_000,
    );
    const busyClosedPath = await reconnectBusy();
    assert.equal(model.requestOutcomes[1]?.closed, false, "recovery closed the original provider stream");
    finishActiveTurn = true;
    await waitForAssistantText(busyPage, sameTurnReply, 15_000);
    await busyPage.getByTestId("pause-response-button").waitFor({ state: "hidden" });
    await sendPrompt(busyPage, "重连后继续下一轮");
    try {
      await waitForAssistantText(
        busyPage,
        nextTurnReply,
        30_000,
      );
    } catch {
      const diagnostic = await browserDiagnostic(busyPage);
      await context.writeArtifactJson(
        "renderer-next-turn-diagnostic.json",
        diagnostic,
      );
      await busyPage.screenshot({
        path: context.pathInArtifacts("renderer-next-turn-failure.png"),
        fullPage: true,
      });
      throw new Error(
        `renderer did not finish next turn after reconnect: ${JSON.stringify(diagnostic)}`,
      );
    }
    assert.equal(model.requests.length, 3, "recovery replayed a provider request");
    await captureCase(
      busyPage,
      context,
      "active-turn",
      "reconnected-next-turn.png",
    );
    await busyPage.close();
    await context.stopOwned("renderer-busy-gateway");

    let finishBackground = false;
    const backgroundModel = await startApprovalModelFixture(context, {
      backgroundJob: true,
      backgroundReady: () => finishBackground,
    });
    const { path: backgroundWorkspace } = await materializeWorkspace(
      context,
      "minimal",
      {
        instanceId: "renderer-background-reconnect",
      },
    );
    const backgroundConfigDir = context.pathInState("background-config");
    await mkdir(backgroundConfigDir, { recursive: true, mode: 0o700 });
    await context.writeStateJson("background-config/settings.json", {});
    await context.writeStateJson("background-config/credentials.json", {
      "background-e2e": { type: "api", key: "deterministic-local-fixture" },
    });
    const backgroundSettingsFile = await context.writeStateJson(
      "background-settings.json",
      {
        active_provider: "background-e2e",
        permission_mode: "yolo",
        providers: {
          "background-e2e": {
            api_format: "openai_chat_completions",
            endpoint: backgroundModel.baseUrl,
            default_model: "background-e2e-model",
            context_window_tokens: 128_000,
            output_headroom_tokens: 8_192,
            max_output_tokens: 8_192,
            request_timeout_secs: 60,
            no_proxy: true,
            extra_body: {},
          },
        },
      },
    );
    const backgroundServersFile = await context.writeStateJson(
      "background-servers.json",
      [
        {
          id: "local",
          label: "Local",
          transport: "local",
          command: process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder"),
          workspace: backgroundWorkspace,
          settingsFile: backgroundSettingsFile,
        },
      ],
    );
    const backgroundGateway = await startGateway(context, {
      workspace: backgroundWorkspace,
      serversFile: backgroundServersFile,
      label: "renderer-background-gateway",
      env: { KCODER_CONFIG_DIR: backgroundConfigDir },
    });
    const { page: backgroundPage, reconnect: reconnectBackground } = await newTrackedPage(chromium);
    await openNewTask(backgroundPage, backgroundGateway.baseUrl);
    await sendPrompt(backgroundPage, "启动后台 subagent 后验证断线终态");
    // Once the provider receives the child request and keeps SSE open, the background agent is genuinely running; no post-tool display text is required.
    await waitFor(
      () => backgroundModel.activeBackgroundRequests === 1,
      20_000,
      "background child provider request",
    );
    let backgroundClosedPath;
    let backgroundPhase = "before disconnect";
    try {
      await waitForAssistantText(backgroundPage, "background job accepted", 15_000);
      const running = await visibleBackgroundStatus(backgroundPage, "运行中");
      const originalAgentId = await running.getAttribute("data-agent-id");
      assert.ok(originalAgentId, "background status must identify the worker");
      assert.equal(backgroundModel.activeBackgroundRequests, 1);
      backgroundPhase = "reconnect";
      backgroundClosedPath = await reconnectBackground();
      const reconnected = await visibleBackgroundStatus(backgroundPage, "运行中");
      assert.equal(await reconnected.getAttribute("data-agent-id"), originalAgentId);
      assert.equal(backgroundModel.activeBackgroundRequests, 1);
      finishBackground = true;
      backgroundPhase = "terminal projection";
      const completed = await visibleBackgroundStatus(backgroundPage, "完成");
      assert.equal(await completed.getAttribute("data-agent-id"), originalAgentId);
    } catch (error) {
      const diagnostic = await browserDiagnostic(backgroundPage);
      await context.writeArtifactJson(
        "background-job-terminal-diagnostic.json",
        diagnostic,
      );
      await backgroundPage.screenshot({
        path: context.pathInArtifacts("background-job-terminal-failure.png"),
        fullPage: true,
      });
      throw new Error(
        `Background reconnect failed during ${backgroundPhase}: ${error.message}`,
        { cause: error },
      );
    }
    await captureCase(
      backgroundPage,
      context,
      "background-job",
      "background-completed.png",
    );

    return {
      chromiumCdpPort: chromium.cdpPort,
      activeTurn: {
        closedSocketPath: busyClosedPath,
        reconnected: true,
        originalTurnCompleted: true,
        nextTurnCompleted: true,
      },
      backgroundJob: {
        closedSocketPath: backgroundClosedPath,
        preservedAcrossReconnect: true,
        terminalState: "completed",
      },
    };
  },
);

async function seedThreads(context, gateway, count) {
  const token = await waitForGatewayRpcToken(context, gateway);
  const rpc = await openRpc(gatewayRpcUrl(gateway, "local", token));
  await initializeRpc(rpc, "kcoder-e2e-renderer-reconnect-seeder");
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const started = await rpc.request("thread/start", {});
    const turn = await rpc.request("turn/start", {
      threadId: started.thread.id,
      input: [
        { type: "text", text: `初始化 renderer 重连测试线程 ${index + 1}` },
      ],
    });
    await rpc.waitFor(
      (message) =>
        message.method === "turn/completed" &&
        message.params?.turnId === turn.turn.id,
      30_000,
      `renderer seed turn ${index + 1}`,
    );
    await rpc.request("thread/metadata/update", {
      threadId: started.thread.id,
      title: `Renderer Reconnect E2E ${index + 1}`,
    });
    ids.push(started.thread.id);
  }
  rpc.close();
  await waitFor(
    () => rpc.socket.readyState === rpc.socket.constructor.CLOSED,
    5_000,
    "renderer seed RPC close",
  );
  return ids;
}

async function newTrackedPage(chromium) {
  const page = await chromium.newPage({
    viewport: { width: 1280, height: 800 },
  });
  await page.addInitScript(() => {
    localStorage.setItem("wework:debug-runtime", "1");
    window.__KCODER_E2E_RUNTIME_DEBUG_LOGS__ = [];
    const nativeDebug = console.debug.bind(console);
    console.debug = (...args) => {
      window.__KCODER_E2E_RUNTIME_DEBUG_LOGS__.push(
        args
          .map((value) => {
            if (typeof value === "string") return value;
            try {
              return JSON.stringify(value);
            } catch {
              return String(value);
            }
          })
          .join(" "),
      );
      nativeDebug(...args);
    };
  });
  let turnConnection;
  let heldThreadId;
  let releaseResume;
  await page.routeWebSocket(url => url.pathname === "/rpc", socket => {
    const upstream = socket.connectToServer();
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      const threadId = frame.params?.threadId;
      if (frame.method === "turn/start" && threadId) {
        turnConnection = { threadId, socket, upstream };
      }
      if (heldThreadId && threadId === heldThreadId && frame.method === "thread/resume") {
        heldThreadId = null;
        releaseResume = () => upstream.send(raw);
        return;
      }
      upstream.send(raw);
    });
  });
  return {
    page,
    async reconnect() {
      assert.ok(turnConnection, "expected the conversation's turn/start socket");
      const { socket, upstream, threadId } = turnConnection;
      heldThreadId = threadId;
      socket.close({ code: 4001, reason: "Owned browser test disconnect" });
      upstream.close();
      const notice = page.getByTestId("task-connection-notice");
      try {
        await waitFor(() => releaseResume, 10_000, "recovery sent thread/resume for the same thread");
        await notice.waitFor({ state: "visible", timeout: 5_000 });
        assert.equal(await notice.getAttribute("role"), "status");
      } finally {
        heldThreadId = null;
        releaseResume?.();
        releaseResume = null;
      }
      await notice.waitFor({ state: "hidden", timeout: 15_000 });
      return new URL(socket.url()).pathname;
    },
  };
}

async function openSeededTask(page, baseUrl, threadId) {
  const testId = `runtime-local-task-row-kcoder:local:${threadId}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await page.goto(`${baseUrl}/?e2e=1`, {
      waitUntil: "domcontentloaded",
    });
    if (response?.status() !== 200) continue;
    const task = page.getByTestId(testId);
    try {
      await task.waitFor({ state: "visible", timeout: 5_000 });
      await task.evaluate((node) => node.click());
      await page
        .getByTestId("chat-message-input")
        .waitFor({ state: "visible", timeout: 10_000 });
      return;
    } catch {
      // Reload the same dynamic gateway before cold-start thread enumeration completes.
    }
  }
  throw new Error(`seeded renderer task ${threadId} did not appear`);
}

async function openNewTask(page, baseUrl) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await page.goto(`${baseUrl}/?e2e=1`, {
      waitUntil: "domcontentloaded",
    });
    if (response?.status() !== 200) continue;
    try {
      const button = page.getByTestId("project-new-conversation-button");
      await button.waitFor({ state: "visible", timeout: 5_000 });
      await button.click();
      await page
        .getByTestId("chat-message-input")
        .waitFor({ state: "visible", timeout: 10_000 });
      return;
    } catch {
      // Reload the same dynamic gateway during app-server cold start.
    }
  }
  throw new Error("renderer new task entry did not become ready");
}

async function sendPrompt(page, prompt) {
  const composer = page.getByTestId("chat-message-input");
  await composer.click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="chat-message-input"]')
        ?.getAttribute("contenteditable") === "true",
    undefined,
    { timeout: 30_000 },
  );
  await page.keyboard.insertText(prompt);
  await page.waitForFunction(
    () => {
      const button = document.querySelector(
        '[data-testid="send-message-button"]',
      );
      return button instanceof HTMLButtonElement && !button.disabled;
    },
    undefined,
    { timeout: 30_000 },
  );
  await page.getByTestId("send-message-button").click();
}

async function waitForAssistantText(page, expected, timeoutMs) {
  await page.waitForFunction(
    (value) => {
      const messages = [
        ...document.querySelectorAll('[data-testid="message-assistant"]'),
      ];
      return messages.at(-1)?.textContent?.includes(value);
    },
    expected,
    { timeout: timeoutMs },
  );
}

async function visibleBackgroundStatus(page, status) {
  const toggle = page.getByTestId("subagent-status-toggle-button");
  await toggle.waitFor({ state: "visible", timeout: 15_000 });
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  const item = page.getByTestId("subagent-status-item").filter({
    has: page.getByText(status, { exact: true }),
  });
  await item.waitFor({ state: "visible", timeout: 15_000 });
  return item;
}

async function captureCase(page, context, slug, filename) {
  const screenshot = context.pathInCase("system-chromium", slug, filename);
  await mkdir(resolve(screenshot, ".."), { recursive: true });
  await page.screenshot({ path: screenshot, fullPage: true });
}

async function browserDiagnostic(page) {
  return page.evaluate(() => ({
    body: document.body.innerText.slice(0, 10_000),
    composer: document.querySelector('[data-testid="chat-message-input"]')
      ?.outerHTML,
    send: document.querySelector('[data-testid="send-message-button"]')
      ?.outerHTML,
    reconnect: [
      ...document.querySelectorAll(
        '[data-testid="task-connection-notice"]',
      ),
    ].map((node) => node.textContent),
    subagents: [
      ...document.querySelectorAll('[data-testid="subagent-status-item"]'),
    ].map((node) => ({
      id: node.getAttribute("data-agent-id"),
      text: node.textContent,
    })),
    runtimeDebugLogs: window.__KCODER_E2E_RUNTIME_DEBUG_LOGS__ ?? [],
  }));
}
