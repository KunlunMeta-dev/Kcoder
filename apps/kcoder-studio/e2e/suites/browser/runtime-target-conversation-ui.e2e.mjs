import assert from "node:assert/strict";
import { mkdir, open, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { startApprovalModelFixture } from "../../harness/approval-model.mjs";
import { startChromium } from "../../harness/chromium.mjs";
import { startGateway } from "../../harness/gateway.mjs";
import { freezeLargeHistoryRenderer } from "../../harness/migration-large-history.mjs";
import { assertRendererBuildFresh } from "../../harness/renderer-build.mjs";
import { appRoot, repoRoot, runE2E, waitFor } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";
import { startSourceDesktop } from "../../harness/source-desktop.mjs";
import { closeRpcAndWait, openRpc } from "../../harness/rpc.mjs";

const KCODER_PROMPT = "[KCoder Web E2E] 请只回复标记 KCODER_WEB_UI_REPLY_E2E";
const KCODER_REPLY = "KCODER_WEB_UI_REPLY_E2E";
const KCODER_EDITED_PROMPT =
  "[KCoder Web E2E Edited] 请只回复标记 KCODER_WEB_UI_EDITED_REPLY_E2E";
const KCODER_EDITED_REPLY = "KCODER_WEB_UI_EDITED_REPLY_E2E";
const KCODER_RENAMED_TITLE = "KCoder Web 高级操作闭环";
const KCODER_WORKSPACE_IMAGE_PROMPT = "KCODER_WORKSPACE_MARKDOWN_IMAGE_E2E";
const KCODER_WORKSPACE_IMAGE_FILENAME = "workspace-markdown-image.png";
const KCODER_CHAT_PASTE_PROMPT = "KCODER_CHAT_PASTE_IMAGE_E2E";
const KCODER_CHAT_PASTE_REPLY = "KCODER_CHAT_PASTE_IMAGE_REPLY";
const desktopClipboard = process.env.KCODER_E2E_VARIANT_ID === "desktop-clipboard";
const clipboardOnly = desktopClipboard || process.env.KCODER_E2E_VARIANT_ID === "clipboard";

// The native workspace-metadata reader requires a private run-owned profile.
process.umask(0o077);

const externalRenderer = process.env.KCODER_E2E_RENDERER_ROOT;
const rendererBuild = externalRenderer || resolve(appRoot, "renderer/dist");
await assertRendererBuildFresh({ buildRoot: rendererBuild });

await runE2E(
  import.meta.url,
  {
    testId: "kcoder-real-app-server-web-conversation-history",
    tier: "pr-smoke",
    modelPolicy:
      "model-independent deterministic provider with a real KCoder app-server process",
    retainSuccessLogs: true,
  },
  async (context) => {
    const renderer = await freezeLargeHistoryRenderer(context, rendererBuild,
      context.pathInState("renderer"), "renderer-assets.json");
    const { path: workspace } = await materializeWorkspace(context, "minimal", {
      instanceId: "kcoder-runtime-web-conversation",
    });
    const kcoderConfigDir = context.pathInState("kcoder-config");
    await mkdir(kcoderConfigDir, { recursive: true, mode: 0o700 });
    await context.writeStateJson("kcoder-config/settings.json", {});
    await context.writeStateJson("kcoder-config/credentials.json", {
      "kcoder-runtime-web-e2e": {
        type: "api",
        key: "deterministic-local-fixture",
      },
    });

    const kcoderModel = await startApprovalModelFixture(context, {
      textOnly: true,
      textOnlyResponse: ({ userText }) => {
        if (userText.includes(KCODER_WORKSPACE_IMAGE_PROMPT))
          return `![workspace markdown image](${KCODER_WORKSPACE_IMAGE_FILENAME})`;
        if (userText.includes(KCODER_CHAT_PASTE_PROMPT)) return KCODER_CHAT_PASTE_REPLY;
        return `deterministic renderer response: ${userText}`;
      },
    });
    const workspaceImageBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const workspaceImagePath = resolve(
      workspace,
      "workspace-markdown-image.png",
    );
    await writeFile(workspaceImagePath, workspaceImageBytes);
    const kcoderSettings = await context.writeStateJson(
      "kcoder-settings.json",
      {
        active_provider: "kcoder-runtime-web-e2e",
        providers: {
          "kcoder-runtime-web-e2e": {
            api_format: "openai_chat_completions",
            endpoint: kcoderModel.baseUrl,
            default_model: "kcoder-runtime-web-e2e-model",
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
    const kcoderBin = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder");
    const serversFile = await context.writeStateJson("servers.json", [
      {
        id: "local",
        label: "KCoder Web E2E",
        runtime: "kcoder",
        transport: "local",
        command: kcoderBin,
        workspace,
        settingsFile: kcoderSettings,
      },
    ]);
    const desktop = desktopClipboard ? await startSourceDesktop(context, {
      label: "clipboard-studio-electron",
      profile: kcoderConfigDir,
      workspace,
      servers: serversFile,
      kcoderBin,
      rendererRoot: renderer.root,
      retireNativeScope: true,
    }) : null;
    const gateway = desktop ? null : await startGateway(context, {
      workspace,
      serversFile,
      serversStore: context.pathInState("studio/servers.json"),
      auth: true,
      env: { KCODER_CONFIG_DIR: kcoderConfigDir, KCODER_STUDIO_WEB_ROOT: renderer.root },
    });
    const page = desktop?.page ?? await (await startChromium(context, {
      label: "kcoder-runtime-web-chromium",
    })).newPage({ viewport: { width: 1280, height: 800 } });
    const browserErrors = [];
    const browserErrorTimeline = [];
    const failedRequests = [];
    const uploadProbe = { armed: false, held: null, cancelled: false, attachmentReads: 0 };
    const runtimeRpcTrace = {
      captureFork: false,
      fork: null,
      captureWorkspaceReads: false,
      workspaceReads: [],
      workspaceLookups: [],
      threadLists: [],
      lifecycleRequests: [],
    };
    await page.routeWebSocket("**/rpc*", (route) => {
      const upstream = route.connectToServer();
      let heldChunkId;
      let forkRequestId;
      const workspaceReadsById = new Map();
      const workspaceLookupsById = new Map();
      const threadListsById = new Map();
      const lifecycleById = new Map();
      route.onMessage((message) => {
        const frame = JSON.parse(String(message));
        const observedAt = new Date().toISOString();
        if (frame.method === "thread/workspace/lookup") {
          const entry = { id: frame.id, at: observedAt, url: page.url(), params: frame.params, response: null };
          runtimeRpcTrace.workspaceLookups.push(entry);
          workspaceLookupsById.set(frame.id, entry);
        }
        if (frame.method === "thread/list") {
          const entry = { id: frame.id, at: observedAt, url: page.url(), params: frame.params, response: null };
          runtimeRpcTrace.threadLists.push(entry);
          threadListsById.set(frame.id, entry);
        }
        if (["thread/archive", "thread/unarchive", "thread/delete", "thread/dispose"].includes(frame.method)) {
          const entry = { id: frame.id, at: observedAt, url: page.url(), method: frame.method, params: frame.params, response: null };
          runtimeRpcTrace.lifecycleRequests.push(entry);
          lifecycleById.set(frame.id, entry);
        }
        if (runtimeRpcTrace.captureFork && frame.method === "thread/fork") {
          runtimeRpcTrace.captureFork = false;
          forkRequestId = frame.id;
          runtimeRpcTrace.fork = {
            request: { id: frame.id, method: frame.method, params: frame.params },
            response: null,
          };
        }
        if (
          runtimeRpcTrace.captureWorkspaceReads &&
          frame.method === "device/execute" &&
          frame.params?.command_key === "workspace_read_file_chunk"
        ) {
          const workspaceRead = {
            id: frame.id,
            request: frame.params,
            response: null,
          };
          runtimeRpcTrace.workspaceReads.push(workspaceRead);
          workspaceReadsById.set(frame.id, workspaceRead);
        }
        if (uploadProbe.armed && frame.method === "attachment/upload/chunk") {
          uploadProbe.armed = false;
          heldChunkId = frame.id;
        }
        if (frame.method === "attachment/upload/cancel") uploadProbe.cancelled = true;
        if (frame.method === "attachment/read" || frame.method === "attachment/read/chunk") {
          uploadProbe.attachmentReads++;
        }
        upstream.send(message);
      });
      upstream.onMessage((message) => {
        const frame = JSON.parse(String(message));
        if (forkRequestId !== undefined && forkRequestId === frame.id) {
          runtimeRpcTrace.fork.response = frame;
          forkRequestId = undefined;
        }
        const workspaceLookup = workspaceLookupsById.get(frame.id);
        if (workspaceLookup) {
          workspaceLookup.response = frame.error
            ? { error: frame.error.message ?? String(frame.error) }
            : { completeness: frame.result?.completeness, issueCount: frame.result?.issueCount,
                candidateCount: frame.result?.candidates?.length, threadId: frame.result?.threadId };
          workspaceLookupsById.delete(frame.id);
        }
        const threadList = threadListsById.get(frame.id);
        if (threadList) {
          threadList.response = frame.error
            ? { error: frame.error.message ?? String(frame.error) }
            : { threadIds: frame.result?.threads?.map(thread => thread.id),
                count: frame.result?.threads?.length, completeness: frame.result?.completeness,
                issueCount: frame.result?.issueCount };
          threadListsById.delete(frame.id);
        }
        const lifecycle = lifecycleById.get(frame.id);
        if (lifecycle) {
          lifecycle.response = frame.error
            ? { error: frame.error.message ?? String(frame.error) }
            : { accepted: frame.result?.accepted, archived: frame.result?.archived,
                disposed: frame.result?.disposed, success: frame.result?.success };
          lifecycleById.delete(frame.id);
        }
        const workspaceRead = workspaceReadsById.get(frame.id);
        if (workspaceRead) {
          workspaceRead.response = frame;
          workspaceReadsById.delete(frame.id);
        }
        if (heldChunkId !== undefined && frame.id === heldChunkId) {
          heldChunkId = undefined;
          uploadProbe.held = () => route.send(message);
          return;
        }
        route.send(message);
      });
    });
    page.on("pageerror", (error) =>
      browserErrors.push(`pageerror: ${error.stack || error.message}`),
    );
    page.on("console", (message) => {
      if (message.type() === "error") {
        browserErrors.push(`console: ${message.text()}`);
        browserErrorTimeline.push({ at: new Date().toISOString(), url: page.url(), message: message.text() });
      }
    });
    page.on("requestfailed", (request) => {
      failedRequests.push({
        url: request.url(),
        resourceType: request.resourceType(),
        errorText: request.failure()?.errorText ?? "unknown",
      });
    });

    try {
      if (gateway) await login(page, gateway.baseUrl, gateway.authToken);
      else await page.getByTestId("desktop-sidebar").waitFor({ state: "visible", timeout: 30_000 });
    } catch (error) {
      await context.writeArtifactJson("login-readiness-failure.json", {
        url: page.url(),
        body: (
          await page
            .locator("body")
            .innerText()
            .catch(() => "")
        ).slice(0, 12_000),
        html: (
          await page
            .locator("html")
            .innerHTML()
            .catch(() => "")
        ).slice(0, 20_000),
        browserErrors,
        failedRequests,
      });
      await capture(page, context, "login-readiness-failure.png");
      throw error;
    }
    if (clipboardOnly) {
      return { actualElectron: Boolean(desktop), chatPaste: await verifyChatPasteImage(page, context, kcoderModel, {
        browserErrors,
        failedRequests,
        uploadProbe,
        desktop,
      }) };
    }
    const settingsLayouts = await verifyRuntimeTargetSettings(page, context, renderer.root);
    const kcoder = await runConversation(page, context, {
      projectLabel: "KCoder Web E2E",
      taskPrefix: "kcoder:local:",
      prompt: KCODER_PROMPT,
      reply: KCODER_REPLY,
      screenshot: "kcoder-conversation.png",
      uploadProbe,
    });
    const responsiveShell = await verifyResponsiveShell(page);
    await context.writeArtifactJson("conversation-responsive-shell.json", responsiveShell);
    await page.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    const row = page.getByTestId(`runtime-local-task-row-${kcoder.taskId}`);
    try {
      await row.waitFor({ state: "visible", timeout: 60_000 });
    } catch (error) {
      await context.writeArtifactJson(
        "restored-history-failure.json",
        await page.evaluate(
          (taskId) => ({
            url: location.href,
            body: document.body.innerText.slice(0, 12_000),
            taskRows: [
              ...document.querySelectorAll(
                '[data-testid^="runtime-local-task-row-"]',
              ),
            ].map((item) => ({
              testId: item.getAttribute("data-testid"),
              text: item.textContent,
            })),
            expectedTaskId: taskId,
          }),
          kcoder.taskId,
        ),
      );
      await context.writeArtifactJson("restored-history-network-failure.json", {
        browserErrors,
        failedRequests,
      });
      await capture(page, context, "restored-history-failure.png");
      throw error;
    }
    await row.evaluate((node) => node.click());
    await assertConversationVisible(page, kcoder.prompt, kcoder.reply, 30_000);
    await capture(page, context, "restored-history.png");

    const advancedActions = await verifyAdvancedConversationActions(
      page,
      context,
      {
        sourceTaskId: kcoder.taskId,
        originalPrompt: kcoder.prompt,
        runtimeRpcTrace,
      },
    ).catch(async (error) => {
      await context.writeArtifactJson(
        "advanced-actions-state-failure.json",
        await page.evaluate(async () => ({
          body: document.body.innerText.slice(0, 12000),
          taskRows: [...document.querySelectorAll('[data-testid^="runtime-local-task-row-"]')]
            .map((row) => ({ testId: row.getAttribute("data-testid"), text: row.textContent })),
        })),
      );
      await context.writeArtifactJson("advanced-actions-rpc-failure.json", {
        fork: runtimeRpcTrace.fork,
      });
      await capture(page, context, "advanced-actions-state-failure.png");
      throw error;
    });
    await verifyWorkspaceMarkdownImage(
      page,
      context,
      workspaceImagePath,
      workspaceImageBytes,
      runtimeRpcTrace,
    );
    await context.writeArtifactJson("conversation-runtime-rpc-trace.json", {
      fork: runtimeRpcTrace.fork,
      workspaceReads: runtimeRpcTrace.workspaceReads.map(({ request, response }) => ({
        request,
        response: response?.error
          ? { error: response.error.message ?? String(response.error) }
          : { received: Boolean(response), resultType: typeof response?.result },
      })),
    });
    const pluginManagement = await verifyPluginManagement(page, workspace, context);
    const chatPaste = await verifyChatPasteImage(page, context, kcoderModel, {
      browserErrors,
      failedRequests,
      uploadProbe,
    });

    assert.ok(
      kcoderModel.requests.length >= 2,
      "KCoder provider did not receive the edited browser turn",
    );
    await context.writeArtifactJson("runtime-workspace-lookup-diagnostics.json", {
      browserErrors: browserErrorTimeline,
      workspaceLookups: runtimeRpcTrace.workspaceLookups,
      threadLists: runtimeRpcTrace.threadLists,
      lifecycleRequests: runtimeRpcTrace.lifecycleRequests,
    });
    assert.deepEqual(
      browserErrors,
      [],
      `failed requests: ${JSON.stringify(failedRequests)}`,
    );
    return {
      targets: [
        {
          runtime: "kcoder",
          taskId: kcoder.taskId,
          restoredAfterReload: true,
          renamedAndPinnedAfterReload: true,
          editedLastTurn: true,
          forkedTaskId: advancedActions.forkedTaskId,
        },
      ],
      providerRequests: { kcoder: kcoderModel.requests.length },
      settingsLayouts,
      pluginManagement,
      chatPaste,
      browserErrors,
      failedRequests,
    };
  },
);

async function verifyPluginManagement(page, workspace, context) {
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}/plugins/manage`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("kcoder-plugin-management").waitFor({ timeout: 30000 });
  await page.waitForFunction(expected =>
    document.querySelector('[data-testid="plugins-install-target"]')?.textContent?.includes(expected),
  workspace, { timeout: 30000 });
  const installTarget = page.getByTestId("plugins-install-target");
  const targetIsOpen = await installTarget.evaluate(element => element.open);
  if (!targetIsOpen) await installTarget.locator("summary").click();
  await page.waitForFunction(({ expected }) => {
    const details = document.querySelector('[data-testid="plugins-install-target"]');
    const description = details?.querySelector("p");
    return details instanceof HTMLDetailsElement && details.open &&
      description?.innerText.includes(expected);
  }, { expected: workspace }, { timeout: 30000 });
  try {
    assert.ok((await installTarget.innerText()).includes(workspace),
      "Plugin management must retain the conversation workspace target");
  } catch (error) {
    await context.writeArtifactJson("plugin-management-target-failure.json", await page.evaluate(() => {
      const target = document.querySelector('[data-testid="plugins-install-target"]');
      return {
        targetOpen: target instanceof HTMLDetailsElement ? target.open : null,
        targetText: target?.textContent ?? null,
        targetVisibleText: target?.innerText ?? null,
        summary: target?.querySelector("summary")?.textContent ?? null,
        currentTarget: document.querySelector('[data-testid="kcoder-plugin-current-target"]')?.textContent ?? null,
      };
    }));
    await capture(page, context, "plugin-management-target-failure.png");
    throw error;
  }
  for (const tab of ["skills", "mcp", "hooks", "plugins"]) {
    const button = page.getByTestId(`kcoder-plugin-tab-${tab}`);
    await button.click();
    assert.equal(await button.getAttribute("aria-selected"), "true");
    if (tab === "skills") await page.getByTestId("kcoder-skill-import").waitFor();
    if (tab === "mcp") {
      await page.getByTestId("kcoder-mcp-management").getByRole("button", { name: /添加 MCP|Add MCP/ }).click();
      await page.getByTestId("kcoder-mcp-install-form").waitFor();
    }
  }
  return { retainedWorkspace: true, tabs: ["plugins", "skills", "mcp", "hooks"] };
}

async function waitForProviderRequestCount(model, expectedCount, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (model.requests.length >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`provider request count did not reach ${expectedCount}`);
}

async function verifyChatPasteImage(page, context, model, diagnostics) {
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  const composer = page.getByTestId("chat-message-input");
  try {
    await composer.waitFor({ state: "visible", timeout: 30_000 });
  } catch (error) {
    // Collect only after the original timeout, without changing reload timing.
    const snapshot = await page
      .evaluate(() => {
        const inspect = (selector) =>
          [...document.querySelectorAll(selector)].map((node) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return {
              testId: node.getAttribute("data-testid"),
              hidden: node.hidden,
              display: style.display,
              visibility: style.visibility,
              width: rect.width,
              height: rect.height,
            };
          });
        const clone = document.body.cloneNode(true);
        clone
          .querySelectorAll("script, style, img, iframe")
          .forEach((node) => node.remove());
        clone
          .querySelectorAll("input, textarea, [contenteditable]")
          .forEach((node) => {
            node.removeAttribute("value");
            node.textContent = "[REDACTED INPUT]";
          });
        clone.querySelectorAll("*").forEach((node) => {
          for (const attribute of [...node.attributes]) {
            if (
              ![
                "data-testid",
                "role",
                "aria-hidden",
                "aria-busy",
                "class",
              ].includes(attribute.name)
            ) {
              node.removeAttribute(attribute.name);
            }
          }
        });
        return {
          url: `${location.origin}${location.pathname}`,
          readyState: document.readyState,
          body: clone.textContent.slice(0, 12000),
          html: clone.innerHTML.slice(0, 20000),
          composers: inspect('[data-testid="chat-message-input"]'),
          loading: inspect('[data-testid="desktop-workbench-loading"]'),
          taskRows: inspect('[data-testid^="runtime-local-task-row-"]'),
        };
      })
      .catch((failure) => ({ diagnosticError: String(failure) }));
    await context
      .writeArtifactJson("chat-paste-readiness-failure.json", {
        error: String(error),
        snapshot,
        browserErrors: diagnostics.browserErrors.slice(-100),
        failedRequests: diagnostics.failedRequests
          .slice(-100)
          .map((request) => {
            let url;
            try {
              const parsed = new URL(request.url);
              url = `${parsed.origin}${parsed.pathname}`;
            } catch {
              url = "[invalid URL]";
            }
            return { ...request, url };
          }),
      })
      .catch((failure) =>
        console.warn(
          context.redactText(`Readiness diagnostic failed: ${failure}`),
        ),
      );
    await capture(page, context, "chat-paste-readiness-failure.png", {
      mask: [page.locator("input, textarea, [contenteditable]")],
    }).catch((failure) =>
      console.warn(
        context.redactText(`Readiness screenshot failed: ${failure}`),
      ),
    );
    throw error;
  }
  if (!diagnostics.desktop) await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const { desktopImage, ...image } = await page.evaluate(async useSystemClipboard => {
    const canvas = document.createElement("canvas");
    canvas.width = 1440;
    canvas.height = 900;
    const context = canvas.getContext("2d");
    const pixels = context.createImageData(canvas.width, canvas.height);
    let seed = 19542;
    for (let offset = 0; offset < pixels.data.length; offset += 4) {
      // Add detail to a portion of the capture while staying inside the fixture's body budget.
      if (offset < canvas.width * 240 * 4) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        pixels.data[offset] = seed & 255;
        pixels.data[offset + 1] = (seed >>> 8) & 255;
        pixels.data[offset + 2] = (seed >>> 16) & 255;
      } else {
        pixels.data[offset] = 242;
        pixels.data[offset + 1] = 244;
        pixels.data[offset + 2] = 248;
      }
      pixels.data[offset + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    if (useSystemClipboard) return {
      width: canvas.width,
      height: canvas.height,
      bytes: blob.size,
      desktopImage: canvas.toDataURL("image/png"),
    };
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return { width: canvas.width, height: canvas.height, bytes: blob.size };
  }, Boolean(diagnostics.desktop));
  if (diagnostics.desktop) await writeDesktopClipboardImage(context, diagnostics.desktop, desktopImage);
  assert.ok(image.bytes > 256 * 1024, "test must exercise a chunked image if the renderer reads it back");
  await composer.click();
  const { uploadProbe } = diagnostics;
  uploadProbe.held = null;
  uploadProbe.armed = true;
  let previewSource;
  try {
    await page.keyboard.press("Control+V");
    await waitFor(() => uploadProbe.held, 15_000, "clipboard upload chunk acknowledgement held");
    await page.waitForFunction(() => {
      const preview = document.querySelector('[data-testid="uploading-attachment-image-preview"]');
      return preview instanceof HTMLImageElement && preview.complete && preview.naturalWidth > 0;
    }, undefined, { timeout: 10_000 });
    previewSource = await page.getByTestId("uploading-attachment-image-preview").getAttribute("src");
    assert.equal(await page.getByTestId("send-message-button").isDisabled(), true);
  } finally {
    uploadProbe.armed = false;
    uploadProbe.held?.();
    uploadProbe.held = null;
  }
  await page
    .getByTestId("attachment-badge")
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
  const uploadedPreview = page.getByTestId("attachment-image-preview");
  await uploadedPreview.waitFor({ state: "visible", timeout: 30_000 });
  assert.equal(await uploadedPreview.getAttribute("src"), previewSource,
    "confirmed draft reuses the preview displayed before the upload acknowledgement");
  assert.equal(
    await page.getByTestId("attachment-error-badge").count(),
    0,
    "普通聊天框直接粘贴图片上传失败",
  );

  const beforeRequests = model.requests.length;
  const beforeReads = uploadProbe.attachmentReads;
  await page.keyboard.insertText(KCODER_CHAT_PASTE_PROMPT);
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
  const sentAt = Date.now();
  await page.getByTestId("send-message-button").click();
  const userMessage = page
    .getByTestId("message-user")
    .filter({ hasText: KCODER_CHAT_PASTE_PROMPT })
    .last();
  await userMessage.waitFor({ state: "visible", timeout: 60_000 });
  await userMessage.getByTestId("message-image-attachments").scrollIntoViewIfNeeded();
  const sentPreview = userMessage.getByTestId("message-image-preview");
  await sentPreview.waitFor({ state: "visible", timeout: 30_000 });
  await waitFor(() => sentPreview.evaluate((node, width) => node.complete && node.naturalWidth === width, image.width),
    15_000, "sent image has decoded from the local preview");
  const sentPreviewMs = Date.now() - sentAt;
  await waitForProviderRequestCount(model, beforeRequests + 1, 60_000);
  await page.getByTestId("message-assistant")
    .filter({ hasText: KCODER_CHAT_PASTE_REPLY })
    .waitFor({ state: "visible", timeout: 30_000 });
  const providerRequest = model.requests.slice(beforeRequests).at(-1);
  const serialized = JSON.stringify(providerRequest ?? {});
  const containsAttachmentEnvelope = serialized.includes(
    "kcoder_attachments version",
  );
  const containsImageMime = serialized.includes("image/png");
  const readsForSentPreview = uploadProbe.attachmentReads - beforeReads;
  assert.equal(readsForSentPreview, 0, "a freshly sent image must display without downloading the attachment again");
  const readsBeforeReload = uploadProbe.attachmentReads;
  await page.reload({ waitUntil: "domcontentloaded" });
  await userMessage.waitFor({ state: "visible", timeout: 60_000 });
  await userMessage.getByTestId("message-image-attachments").scrollIntoViewIfNeeded();
  await sentPreview.waitFor({ state: "visible", timeout: 30_000 });
  await waitFor(() => sentPreview.evaluate((node, width) => node.complete && node.naturalWidth === width, image.width),
    15_000, "restored history image decodes after restarting the page");
  const readsForHistoryPreview = uploadProbe.attachmentReads - readsBeforeReload;
  assert.ok(readsForHistoryPreview > 0, "reloading the page reads the image through the original history");
  await context.writeArtifactJson("chat-paste-image-transport.json", {
    entryPoint: "normal-chat-composer -> clipboard image paste",
    browserAction: diagnostics.desktop ? "Owned system clipboard + Electron Control+V" : "navigator.clipboard.write + Chromium Control+V",
    image,
    sentPreviewMs,
    readsForSentPreview,
    readsForHistoryPreview,
    previewVisibleBeforeUploadAcknowledgement: true,
    uploadPreviewVisible: true,
    sentMessagePreviewVisible: true,
    restoredMessagePreviewVisible: true,
    providerRequestCount: model.requests.length,
    containsAttachmentEnvelope,
    containsImageMime,
  });
  assert.equal(
    containsAttachmentEnvelope,
    true,
    "普通聊天框粘贴图片未进入 Provider attachment envelope",
  );
  assert.equal(
    containsImageMime,
    true,
    "普通聊天框粘贴图片 Provider 请求缺少 image/png",
  );
  return {
    entryPoint: "chat-clipboard-paste",
    uploadPreviewVisible: true,
    sentMessagePreviewVisible: true,
    restoredMessagePreviewVisible: true,
    providerRequestContainsAttachment: true,
  };
}

async function writeDesktopClipboardImage(context, desktop, dataUrl) {
  assert.match(dataUrl, /^data:image\/png;base64,/);
  const path = context.pathInState("clipboard-image.png");
  await writeFile(path, Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"), { mode: 0o600 });
  const address = desktop.output().match(/Debugger listening on (ws:\/\/127\.0\.0\.1:[^\s]+)/)?.[1];
  assert.ok(address, "The owned Electron host exposes an inspector for clipboard seeding");
  context.registerPort("clipboard-electron-main-inspector", Number(new URL(address).port));
  const rpc = await openRpc(address);
  try {
    const params = {
      expression: `(() => {
        const require = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json');
        const { clipboard, nativeImage } = require('electron');
        const image = nativeImage.createFromPath(${JSON.stringify(path)});
        if (image.isEmpty()) throw new Error('Invalid test image');
        clipboard.writeImage(image);
        return image.getSize();
      })()`,
      returnByValue: true,
    };
    rpc.socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params }));
    const response = await rpc.waitFor(message => message.id === 1, 10000, "write the owned system clipboard");
    assert.ok(!response.error && !response.result?.exceptionDetails && response.result?.result?.value?.width === 1440,
      "The dedicated desktop clipboard must contain the operation's image");
  } finally {
    await closeRpcAndWait(rpc, "owned Electron clipboard inspector");
  }
}

async function verifyAdvancedConversationActions(page, context, options) {
  const sourceRow = page.getByTestId(
    `runtime-local-task-row-${options.sourceTaskId}`,
  );

  await sourceRow.dblclick();
  const renameInput = page.getByTestId(
    `rename-runtime-local-task-input-${options.sourceTaskId}`,
  );
  await renameInput.waitFor({ state: "hidden", timeout: 10_000 });
  await sourceRow.click({ button: "right" });
  await page
    .getByTestId(`runtime-local-task-menu-rename-${options.sourceTaskId}`)
    .click();
  await renameInput.waitFor({ state: "visible", timeout: 10_000 });
  await renameInput.fill(KCODER_RENAMED_TITLE);
  await page
    .getByTestId(`confirm-rename-runtime-local-task-${options.sourceTaskId}`)
    .click();
  await sourceRow
    .filter({ hasText: KCODER_RENAMED_TITLE })
    .waitFor({ state: "visible", timeout: 30_000 });
  await page
    .getByTestId("workbench-pane-task-title")
    .filter({ hasText: KCODER_RENAMED_TITLE })
    .waitFor({ state: "visible", timeout: 30_000 });

  await sourceRow.hover();
  await page
    .getByTestId(`runtime-local-task-mark-${options.sourceTaskId}`)
    .click();
  await page.waitForFunction(
    (taskId) =>
      document
        .querySelector(
          `[data-testid="runtime-local-task-row-${CSS.escape(taskId)}"]`,
        )
        ?.getAttribute("data-marked") === "true",
    options.sourceTaskId,
    { timeout: 30_000 },
  );
  await capture(page, context, "advanced-actions-renamed-pinned.png");

  // The marker is optimistic; wait for the acknowledged mutation before reload.
  await page.waitForFunction(
    (taskId) => {
      const button = document.querySelector(
        `[data-testid="runtime-local-task-mark-${CSS.escape(taskId)}"]`,
      );
      return button instanceof HTMLButtonElement && !button.disabled;
    },
    options.sourceTaskId,
    { timeout: 30_000 },
  );

  await page.reload({ waitUntil: "domcontentloaded" });
  const persistedSourceRow = page.getByTestId(
    `runtime-local-task-row-${options.sourceTaskId}`,
  );
  try {
    await persistedSourceRow
      .filter({ hasText: KCODER_RENAMED_TITLE })
      .waitFor({ state: "visible", timeout: 60_000 });
  } catch (error) {
    await context.writeArtifactJson(
      "advanced-actions-reload-failure.json",
      await page.evaluate(
        (taskId) => ({
          url: location.href,
          body: document.body.innerText.slice(0, 12_000),
          taskRows: [
            ...document.querySelectorAll(
              '[data-testid^="runtime-local-task-row-"]',
            ),
          ]
            .map((row) => ({
              testId: row.getAttribute("data-testid"),
              text: row.textContent,
            }))
            .filter((row) => row.testId?.includes(taskId)),
        }),
        options.sourceTaskId,
      ),
    );
    await capture(page, context, "advanced-actions-reload-failure.png");
    throw error;
  }
  // Restored task rows can precede their asynchronously loaded preferences.
  await page.waitForFunction(
    (taskId) =>
      document
        .querySelector(
          `[data-testid="runtime-local-task-row-${CSS.escape(taskId)}"]`,
        )
        ?.getAttribute("data-marked") === "true",
    options.sourceTaskId,
    { timeout: 30_000 },
  );
  assert.equal(await persistedSourceRow.getAttribute("data-marked"), "true");
  await persistedSourceRow.click();
  await assertConversationVisible(
    page,
    options.originalPrompt,
    KCODER_REPLY,
    30_000,
  );

  const editButton = page.getByTestId("edit-message-button");
  await page
    .getByTestId("message-user")
    .filter({ hasText: options.originalPrompt })
    .last()
    .hover();
  await editButton.waitFor({ state: "visible", timeout: 10_000 });
  await editButton.click();
  const editTextarea = page.getByTestId("edit-user-message-textarea");
  await editTextarea.fill(KCODER_EDITED_PROMPT);
  await page.getByTestId("submit-edit-user-message-button").click();
  await assertConversationVisible(
    page,
    KCODER_EDITED_PROMPT,
    KCODER_EDITED_REPLY,
    60_000,
  );
  await assertUserAttachmentsVisible(page, KCODER_EDITED_PROMPT, 30_000);
  assert.equal(
    await page
      .getByTestId("message-user")
      .filter({ hasText: options.originalPrompt })
      .count(),
    0,
    "editing the last user turn left the original prompt in the transcript",
  );
  await capture(page, context, "advanced-actions-edited-turn.png");

  const knownTaskIds = await runtimeTaskIds(page);
  const lastAssistant = page.getByTestId("message-assistant").last();
  await lastAssistant.hover();
  const forkButton = page.getByTestId("fork-message-button").last();
  await forkButton.waitFor({ state: "visible", timeout: 10_000 });
  await traceForkRequest(options.runtimeRpcTrace);
  await forkButton.click();
  await page.waitForFunction(
    (sourceTaskId) => {
      const taskId = new URL(location.href).searchParams.get("taskId");
      return Boolean(taskId && taskId !== sourceTaskId);
    },
    options.sourceTaskId,
    { timeout: 30_000 },
  );
  const forkTrace = options.runtimeRpcTrace.fork;
  assert.equal(forkTrace?.request?.method, "thread/fork");
  assert.ok(forkTrace?.request?.params?.lastTurnId, "fork request omitted lastTurnId");
  assert.ok(forkTrace?.request?.params?.clientRequestId, "fork request omitted clientRequestId");
  assert.equal(forkTrace?.response?.error, undefined,
    `fork request failed: ${JSON.stringify(forkTrace)}`);
  const forkedThreadId = forkTrace?.response?.result?.thread?.id || "";
  assert.ok(forkedThreadId, `fork receipt omitted thread id: ${JSON.stringify(forkTrace)}`);
  const forkedTaskId = `kcoder:local:${forkedThreadId}`;
  assert.equal(
    await page.evaluate(() => new URL(location.href).searchParams.get("taskId")),
    forkedTaskId,
    "UI did not open the task associated with the accepted fork receipt",
  );
  assert.ok(
    forkedTaskId.startsWith("kcoder:local:"),
    `unexpected forked task id ${forkedTaskId}`,
  );
  assert.equal(
    knownTaskIds.has(forkedTaskId),
    false,
    `fork reused an existing task: ${JSON.stringify({ forkedTaskId, knownTaskIds: [...knownTaskIds], forkTrace })}`,
  );
  await page.waitForFunction(
    (expectedTaskId) =>
      new URL(location.href).searchParams.get("taskId") === expectedTaskId,
    forkedTaskId,
    { timeout: 60_000 },
  );
  await page
    .getByTestId(`runtime-local-task-row-${forkedTaskId}`)
    .waitFor({ state: "visible", timeout: 60_000 });
  await assertConversationVisible(
    page,
    KCODER_EDITED_PROMPT,
    KCODER_EDITED_REPLY,
    30_000,
  );
  await capture(page, context, "advanced-actions-forked-task.png");

  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .getByTestId(`runtime-local-task-row-${forkedTaskId}`)
    .waitFor({ state: "visible", timeout: 60_000 });
  await assertConversationVisible(
    page,
    KCODER_EDITED_PROMPT,
    KCODER_EDITED_REPLY,
    30_000,
  );
  const sourceAfterFork = page.getByTestId(
    `runtime-local-task-row-${options.sourceTaskId}`,
  );
  await sourceAfterFork
    .filter({ hasText: KCODER_RENAMED_TITLE })
    .waitFor({ state: "visible", timeout: 30_000 });
  assert.equal(await sourceAfterFork.getAttribute("data-marked"), "true");
  await sourceAfterFork.click();
  await page.waitForFunction(
    (expectedTaskId) =>
      new URL(location.href).searchParams.get("taskId") === expectedTaskId,
    options.sourceTaskId,
    { timeout: 30_000 },
  );
  await assertConversationVisible(
    page,
    KCODER_EDITED_PROMPT,
    KCODER_EDITED_REPLY,
    30_000,
  );
  const forkAfterSourceRestore = page.getByTestId(
    `runtime-local-task-row-${forkedTaskId}`,
  );
  await forkAfterSourceRestore.waitFor({ state: "visible", timeout: 30_000 });
  await forkAfterSourceRestore.click();
  await page.waitForFunction(
    (expectedTaskId) =>
      new URL(location.href).searchParams.get("taskId") === expectedTaskId,
    forkedTaskId,
    { timeout: 30_000 },
  );
  await assertConversationVisible(
    page,
    KCODER_EDITED_PROMPT,
    KCODER_EDITED_REPLY,
    30_000,
  );
  await capture(
    page,
    context,
    "advanced-actions-source-and-fork-independent.png",
  );

  return { forkedTaskId };
}

async function runtimeTaskIds(page) {
  return new Set(
    await page
      .locator('[data-testid^="runtime-local-task-row-"]')
      .evaluateAll((rows) =>
        rows
          .map((row) =>
            row
              .getAttribute("data-testid")
              ?.slice("runtime-local-task-row-".length),
          )
          .filter(Boolean),
      ),
  );
}

async function traceForkRequest(runtimeRpcTrace) {
  runtimeRpcTrace.captureFork = true;
  runtimeRpcTrace.fork = null;
}

async function rendererIncludesNarrowMobileSettings(rendererRoot) {
  if (!externalRenderer) {
    // The public source export deliberately omits this responsive shell.
    const source = resolve(appRoot, "renderer/src/components/layout/MobileWorkbenchLayout.tsx");
    return (await stat(source).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    }))?.isFile() === true;
  }
  // An explicitly supplied renderer can come from a different source export.
  // Derive the expectation from the frozen JS assets before visiting the narrow page.
  const assets = resolve(rendererRoot, "assets");
  for (const file of await readdir(assets, { withFileTypes: true })) {
    if (file.isFile() && /\.m?js$/.test(file.name) &&
      (await readFile(resolve(assets, file.name))).includes("mobile-settings-page")) return true;
  }
  return false;
}

async function verifyRuntimeTargetSettings(page, context, rendererRoot) {
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}/settings/general`, {
    waitUntil: "domcontentloaded",
  });
  await page
    .getByTestId("general-settings-page")
    .waitFor({ state: "visible", timeout: 30_000 });
  for (const testId of [
    "general-show-main-window-on-launch-toggle",
    "general-system-drag-toggle",
    "general-tray-unread-toggle",
    "general-tray-running-toggle",
    "general-tray-usage-toggle",
  ]) {
    assert.equal(
      await page.getByTestId(testId).count(),
      0,
      `HTTP Gateway General 设置不应显示原生 Electron 控件 ${testId}`,
    );
  }
  await page.goto(`${origin}/settings/kcoder-servers`, {
    waitUntil: "domcontentloaded",
  });
  try {
    await page
      .getByTestId("runtime-target-list")
      .waitFor({ state: "visible", timeout: 30_000 });
  } catch (error) {
    await context.writeArtifactJson(
      "runtime-target-settings-navigation-failure.json",
      {
        url: page.url(),
        gatewayMeta: await page
          .locator('meta[name="kcoder-rpc-token"]')
          .count(),
        body: (
          await page
            .locator("body")
            .innerText()
            .catch(() => "")
        ).slice(0, 12_000),
      },
    );
    await capture(
      page,
      context,
      "runtime-target-settings-navigation-failure.png",
    );
    throw error;
  }
  await page.getByTestId("runtime-target-add").click();
  assert.equal(
    await page
      .getByTestId("runtime-target-label")
      .evaluate((node) => node === document.activeElement),
    true,
  );
  await page.getByTestId("runtime-target-label").fill("Browser E2E draft");
  await page.getByTestId("runtime-target-id").fill("browser-e2e-draft");
  await page.getByTestId("runtime-target-host").fill("100.64.0.99");
  assert.equal(await page.getByTestId("runtime-target-advanced").count(), 0);
  await page.getByTestId("runtime-target-advanced-toggle").press("Enter");
  await page
    .getByTestId("runtime-target-command")
    .fill("/usr/local/bin/kcoder");
  await page.getByTestId("runtime-target-advanced-toggle").click();
  assert.equal(await page.getByTestId("runtime-target-command").count(), 0);
  await scrollSettingsToTop(page);
  await capture(page, context, "runtime-target-settings-desktop.png");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.classList.add("dark");
    document.documentElement.style.colorScheme = "dark";
  });
  await capture(page, context, "runtime-target-settings-dark.png");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
    document.documentElement.classList.remove("dark");
    document.documentElement.style.colorScheme = "light";
  });
  await page.getByTestId("runtime-target-host").fill("");
  await page.getByTestId("runtime-target-save").click();
  await page
    .getByText("请输入 SSH 主机")
    .waitFor({ state: "visible", timeout: 10_000 });
  await capture(page, context, "runtime-target-settings-error.png");
  await page.getByTestId("runtime-target-host").fill("100.64.0.99");

  await page.setViewportSize({ width: 768, height: 900 });
  await scrollSettingsToTop(page);
  await capture(page, context, "runtime-target-settings-768.png");
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
  });
  const scaledSave = await page
    .getByTestId("runtime-target-save")
    .boundingBox();
  assert.ok(
    scaledSave && scaledSave.width > 0 && scaledSave.height > 0,
    "save action is not available at 200% text size",
  );
  await capture(page, context, "runtime-target-settings-200-percent-text.png");
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "";
  });
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.getByTestId("runtime-target-close").click();
  const discardDialog = page.getByTestId("runtime-target-discard-dialog");
  await discardDialog.waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId("runtime-target-discard-dialog-confirm").click();
  await page
    .getByTestId("runtime-target-editor")
    .waitFor({ state: "detached", timeout: 10_000 });

  // Both product layouts must render settings at 767 px without reopening the closed editor.
  const narrowLayout = await rendererIncludesNarrowMobileSettings(rendererRoot) ? "mobile" : "desktop";
  const settingsPage = narrowLayout === "mobile" ? "mobile-settings-page" : "studio-settings-page";
  await page.setViewportSize({ width: 767, height: 900 });
  await page.goto(new URL("/settings", page.url()).href, {
    waitUntil: "domcontentloaded",
  });
  await page
    .getByTestId(settingsPage)
    .waitFor({ state: "visible", timeout: 30_000 });
  assert.equal(await page.getByTestId("runtime-target-editor").count(), 0);
  await capture(page, context, `runtime-target-settings-767-${narrowLayout}-layout.png`);
  await page.setViewportSize({ width: 1280, height: 800 });
  return { narrowLayout, narrowWidth: 767 };
}

async function scrollSettingsToTop(page) {
  await page
    .locator('[data-testid="studio-settings-page"] > main')
    .evaluate((node) => node.scrollTo({ top: 0, behavior: "instant" }));
}

async function login(page, baseUrl, token) {
  const response = await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200);
  await page.locator('input[name="token"]').fill(token);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith("/login"), {
      timeout: 20_000,
    }),
    page.locator('button[type="submit"]').click(),
  ]);
  await page
    .getByTestId("desktop-sidebar")
    .waitFor({ state: "visible", timeout: 30_000 });
}

async function runConversation(page, context, options) {
  await page.goto(contextUrl(page), { waitUntil: "domcontentloaded" });
  const project = page
    .getByTestId("project-item")
    .filter({ hasText: options.projectLabel })
    .first();
  try {
    await project.waitFor({ state: "visible", timeout: 60_000 });
  } catch (error) {
    const diagnostic = await page.evaluate(async () => ({
      url: location.href,
      body: document.body.innerText.slice(0, 10_000),
      projects: [
        ...document.querySelectorAll('[data-testid="project-item"]'),
      ].map((node) => node.textContent?.trim()),
      servers: await fetch("/api/servers")
        .then((response) => response.json())
        .catch((fetchError) => ({
          error: String(fetchError),
        })),
    }));
    await context.writeArtifactJson(
      "kcoder-project-diagnostic.json",
      diagnostic,
    );
    await capture(page, context, "kcoder-project-failure.png");
    throw error;
  }
  await project.hover();
  const newConversation = project.getByTestId(
    "project-new-conversation-button",
  );
  await newConversation.waitFor({ state: "visible", timeout: 20_000 });
  await newConversation.click();
  await verifyAttachmentRecovery(page, context, options.uploadProbe);
  await uploadConversationAttachments(page);
  await sendPrompt(page, options.prompt);
  await assertConversationVisible(page, options.prompt, options.reply, 60_000);
  await assertUserAttachmentsVisible(page, options.prompt, 30_000);
  const taskId = new URL(page.url()).searchParams.get("taskId") || "";
  assert.ok(
    taskId.startsWith(options.taskPrefix),
    `unexpected task id ${taskId}`,
  );
  await capture(page, context, options.screenshot);

  await page.reload({ waitUntil: "domcontentloaded" });
  await assertConversationVisible(page, options.prompt, options.reply, 60_000);
  await assertUserAttachmentsVisible(page, options.prompt, 30_000);
  return { taskId, prompt: options.prompt, reply: options.reply };
}

async function verifyResponsiveShell(page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  const desktop = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
  }));
  assert.equal(desktop.scrollWidth, desktop.width, "desktop shell must not overflow horizontally");
  assert.equal(desktop.scrollHeight, desktop.height, "desktop shell must fit the viewport");

  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
  }));
  assert.equal(mobile.scrollWidth, mobile.width, "narrow shell must not overflow horizontally");
  assert.equal(mobile.scrollHeight, mobile.height, "narrow shell must fit the viewport");
  await page.setViewportSize({ width: 1280, height: 800 });
  return { desktop, mobile };
}

async function verifyAttachmentRecovery(page, context, probe) {
  const oversized = context.pathInState("oversized-attachment.csv");
  const handle = await open(oversized, "wx", 0o600);
  try {
    await handle.truncate(101 * 1024 * 1024);
  } finally {
    await handle.close();
  }
  // The harness uses a local Chromium over CDP; Playwright's transfer wrapper
  // refuses files over 50 MiB even when both processes share this owned path.
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: '[data-testid="attachment-file-input"]',
    });
    assert.ok(nodeId, "The actual composer file input must be mounted");
    await cdp.send("DOM.setFileInputFiles", { nodeId, files: [oversized] });
  } finally {
    await cdp.detach();
  }
  await page.getByTestId("attachment-error-badge").waitFor({ timeout: 10_000 });
  await page.getByTestId("dismiss-attachment-error").click();
  assert.equal(await page.getByTestId("attachment-error-badge").count(), 0);

  probe.armed = true;
  await page.getByTestId("attachment-file-input").setInputFiles({
    name: "cancel-large-attachment.csv",
    mimeType: "text/csv",
    buffer: Buffer.alloc(4 * 1024 * 1024, 65),
  });
  const deadline = Date.now() + 20_000;
  while (!probe.held && Date.now() < deadline) await page.waitForTimeout(50);
  assert.ok(probe.held, "The real first chunk receipt must be held before cancellation");
  await page.getByTestId("cancel-upload-button").click({ timeout: 5_000 });
  await page.getByTestId("uploading-attachment-badge").waitFor({ state: "detached", timeout: 5_000 });
  probe.held();
  const cancelDeadline = Date.now() + 10_000;
  while (!probe.cancelled && Date.now() < cancelDeadline) await page.waitForTimeout(50);
  assert.equal(probe.cancelled, true, "Cancellation must reach the original app-server upload");
  assert.equal(await page.getByTestId("attachment-badge").count(), 0);
  assert.equal(await page.getByTestId("attachment-error-badge").count(), 0);
  await context.writeArtifactJson("composer-attachment-recovery.json", {
    oversizedBytes: 101 * 1024 * 1024,
    oversizedErrorDismissed: true,
    stalledChunkCancelled: true,
    lateReceiptReleased: true,
    scope: "Browser UI, real Gateway and app-server; model-independent, not native Electron",
  });
}

async function uploadConversationAttachments(page) {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  await page.getByTestId("attachment-file-input").setInputFiles([
    { name: "kcoder-e2e-image.png", mimeType: "image/png", buffer: png },
    {
      name: "kcoder-e2e-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("KCODER_ATTACHMENT_TEXT_E2E\n"),
    },
    {
      name: "kcoder-e2e-discard.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n%%EOF\n"),
    },
  ]);
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="uploading-attachment-badge"]')
        .length === 0,
    undefined,
    { timeout: 30_000 },
  );
  assert.equal(
    await page.getByTestId("attachment-error-badge").count(),
    0,
    "真实 Gateway 附件上传出现错误",
  );
  assert.equal(await page.getByTestId("attachment-badge").count(), 3);
  const discarded = page
    .getByTestId("attachment-badge")
    .filter({ hasText: "kcoder-e2e-discard.pdf" });
  await discarded.getByTestId("remove-attachment-button").click();
  await discarded.waitFor({ state: "detached", timeout: 10_000 });
  assert.equal(
    await page.getByTestId("attachment-badge").count(),
    2,
    "移除草稿附件后 composer 数量不正确",
  );
  await page
    .getByTestId("attachment-image-preview")
    .waitFor({ state: "visible", timeout: 30_000 });
  assert.equal(
    await page.getByTestId("attachment-image-preview-error").count(),
    0,
    "HTTP Gateway 无法预览刚上传的图片附件",
  );
}

async function assertUserAttachmentsVisible(page, prompt, timeoutMs) {
  const message = page
    .getByTestId("message-user")
    .filter({ hasText: prompt })
    .last();
  try {
    // Transcript images are lazy-loaded. Bring the attachment strip into view
    // before waiting for an img element that does not exist offscreen yet.
    await message.getByTestId("message-image-attachments").scrollIntoViewIfNeeded();
    await message
      .getByTestId("message-image-preview")
      .waitFor({ state: "visible", timeout: timeoutMs });
  } catch (error) {
    const diagnostic = await page.evaluate(
      (expectedPrompt) => ({
        messages: [...document.querySelectorAll('[data-testid="message-user"]')]
          .filter((node) => node.textContent?.includes(expectedPrompt))
          .map((node) => ({
            text: node.textContent,
            testIds: [...node.querySelectorAll("[data-testid]")].map((child) =>
              child.getAttribute("data-testid"),
            ),
            images: [...node.querySelectorAll("img")].map((image) => ({
              src: image.getAttribute("src"),
              complete: image.complete,
              naturalWidth: image.naturalWidth,
            })),
          })),
      }),
      prompt,
    );
    throw new Error(
      `用户附件图片未显示：${JSON.stringify(diagnostic)}；${String(error)}`,
    );
  }
  await message
    .getByTestId("message-text-attachment")
    .waitFor({ state: "visible", timeout: timeoutMs });
  assert.match(
    await message.innerText(),
    /KCODER_ATTACHMENT_TEXT_E2E|kcoder-e2e-notes\.txt/,
  );
  assert.equal(
    await message.getByText("kcoder-e2e-discard.pdf", { exact: true }).count(),
    0,
    "已移除的草稿附件仍进入了已发送消息",
  );
}

function contextUrl(page) {
  const url = new URL(page.url());
  return `${url.origin}/`;
}

async function sendPrompt(page, prompt) {
  const composer = page.getByTestId("chat-message-input");
  await composer.waitFor({ state: "visible", timeout: 30_000 });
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

async function assertConversationVisible(page, prompt, reply, timeoutMs) {
  await page
    .getByTestId("message-user")
    .filter({ hasText: prompt })
    .last()
    .waitFor({ state: "visible", timeout: timeoutMs });
  await page.waitForFunction(
    (expected) => {
      const messages = [
        ...document.querySelectorAll('[data-testid="message-assistant"]'),
      ];
      return messages.some((message) =>
        message.textContent?.includes(expected),
      );
    },
    reply,
    { timeout: timeoutMs },
  );
}

async function verifyWorkspaceMarkdownImage(
  page,
  context,
  imagePath,
  expectedBytes,
  runtimeRpcTrace,
) {
  const filename = imagePath.split(/[\\/]/).pop();
  assert.equal(filename, KCODER_WORKSPACE_IMAGE_FILENAME);
  const prompt = KCODER_WORKSPACE_IMAGE_PROMPT;
  traceWorkspaceImageRequests(runtimeRpcTrace);
  await sendPrompt(page, prompt);
  await page
    .getByTestId("message-user")
    .filter({ hasText: KCODER_WORKSPACE_IMAGE_PROMPT })
    .last()
    .waitFor({ state: "visible", timeout: 30_000 });
  const imageButton = page
    .getByTestId("assistant-markdown-image-button")
    .last();
  try {
    await imageButton.waitFor({ state: "visible", timeout: 60_000 });
  } catch (error) {
    await context.writeArtifactJson(
      "workspace-markdown-image-failure.json",
      await page.evaluate(() => ({
        url: location.href,
        trace: runtimeRpcTrace.workspaceReads,
        assistantMessages: [
          ...document.querySelectorAll('[data-testid="message-assistant"]'),
        ]
          .slice(-3)
          .map((message) => ({
            text: message.textContent,
            testIds: [...message.querySelectorAll("[data-testid]")].map(
              (node) => node.getAttribute("data-testid"),
            ),
            images: [...message.querySelectorAll("img")].map((image) => ({
              src: image.getAttribute("src"),
              alt: image.getAttribute("alt"),
              complete: image.complete,
              naturalWidth: image.naturalWidth,
            })),
          })),
      })),
    );
    await capture(page, context, "workspace-markdown-image-failure.png");
    throw error;
  }
  const inlineImage = imageButton.locator("img");
  assert.match(await inlineImage.getAttribute("src"), /^blob:/);
  await inlineImage.evaluate((image) => {
    if (!(image instanceof HTMLImageElement))
      throw new Error("workspace Markdown preview is not an image");
    if (image.complete && image.naturalWidth > 0) return;
    return new Promise((resolveImage, rejectImage) => {
      image.addEventListener("load", resolveImage, { once: true });
      image.addEventListener(
        "error",
        () =>
          rejectImage(new Error("workspace Markdown preview failed to decode")),
        { once: true },
      );
    });
  });
  await imageButton.click();
  const lightbox = page.getByTestId("attachment-image-lightbox");
  await lightbox.waitFor({ state: "visible", timeout: 30_000 });
  await lightbox
    .getByTestId("attachment-image-lightbox-image")
    .evaluate((image) => {
      if (!(image instanceof HTMLImageElement))
        throw new Error("workspace Markdown lightbox is not an image");
      if (image.complete && image.naturalWidth > 0) return;
      return new Promise((resolveImage, rejectImage) => {
        image.addEventListener("load", resolveImage, { once: true });
        image.addEventListener(
          "error",
          () =>
            rejectImage(
              new Error("workspace Markdown lightbox failed to decode"),
            ),
          { once: true },
        );
      });
    });
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 30_000 }),
    page.getByTestId("attachment-image-download").click(),
  ]);
  assert.equal(download.suggestedFilename(), filename);
  const downloadedPath = await download.path();
  assert.ok(
    downloadedPath,
    "workspace Markdown image download did not produce a file",
  );
  assert.deepEqual(await readFile(downloadedPath), expectedBytes);
  await page.getByTestId("attachment-image-lightbox-close").click();
}

function traceWorkspaceImageRequests(runtimeRpcTrace) {
  runtimeRpcTrace.captureWorkspaceReads = true;
  runtimeRpcTrace.workspaceReads = [];
}

async function capture(page, context, filename, screenshotOptions = {}) {
  const path = context.pathInCase(
    "system-chromium",
    "kcoder-runtime-conversation",
    filename,
  );
  await mkdir(resolve(path, ".."), { recursive: true });
  await page.screenshot({ ...screenshotOptions, path, fullPage: true });
}
