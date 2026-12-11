import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  cleanupOwnedBrowserSessions,
  runBrowserScenarioLifecycle,
  settleLifecycleStep,
} from "../browser-lifecycle.mjs";
import { browserLaunchOptions, parseArgs, shellQuote, verifyPrebuiltKcoder } from "../runner-options.mjs";
import { createRunContext } from "../run-context.mjs";
import { defaultWorkspaceTemplate, runContextRuntime } from "../runtime-paths.mjs";
import { extractTuiSessionId, waitForProjectDirForSession } from "../session-memory-evidence.mjs";
import { startSession } from "../session.mjs";
import { submitTerminalLine, waitForComposerText, waitForTerminalText } from "../terminal-interaction.mjs";

assert.equal(process.platform, "linux", "This fixture uses a Linux PTY and an owned shell write.");
const options = parseArgs(["interrupted-turn-recovery", ...process.argv.slice(2)], { defaultWorkspaceTemplate });
const binary = await verifyPrebuiltKcoder();
const artifacts = await createRunContext(options, "interrupted-turn-recovery", runContextRuntime());
const original = "KCODER_RECOVERY_ORIGINAL_INPUT";
const recoveryDraftPrefix = "Review the saved progress";
const recovered = "KCODER_RECOVERY_FINISHED";
const toolId = "fixture-once";
const workspaceMarker = path.join(artifacts.workspace, ".kcoder-recovery-step");
const requests = [];
const sessions = [];
let browser;
let page;

function sendResponse(response, model, delta, finish) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (value, finish_reason) => ({
    id: "recovery-fixture",
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: value, finish_reason }],
  });
  response.end(
    `data: ${JSON.stringify(chunk(delta, null))}\n\n` +
    `data: ${JSON.stringify(chunk({}, finish))}\n\ndata: [DONE]\n\n`,
  );
}

const provider = createServer(async (request, response) => {
  try {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/chat/completions");
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      assert.ok(body.length <= 2 * 1024 * 1024);
    }
    const { messages, model } = JSON.parse(body);
    const userTexts = messages.filter(message => message.role === "user").map(message =>
      typeof message.content === "string"
        ? message.content
        : message.content.map(block => block.text || "").join(""),
    );
    const hasToolResult = messages.some(message => message.role === "tool" && message.tool_call_id === toolId);
    const latestUser = userTexts.at(-1) || "";
    requests.push({ originalCount: userTexts.filter(text => text === original).length, latestUser, hasToolResult });
    if (latestUser.startsWith(recoveryDraftPrefix)) {
      sendResponse(response, model, { role: "assistant", content: recovered }, "stop");
    } else if (latestUser === original && !hasToolResult) {
      sendResponse(response, model, {
        role: "assistant",
        tool_calls: [{
          index: 0,
          id: toolId,
          type: "function",
          function: {
            name: "bash",
            arguments: JSON.stringify({
              command: "printf 'once\\n' >> .kcoder-recovery-step",
              description: "Write one fixture marker",
            }),
          },
        }],
      }, "tool_calls");
    } else {
      assert.equal(latestUser, original);
      assert.ok(hasToolResult);
      // Keep the next model step in flight after the real shell result was saved.
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
    }
  } catch {
    response.writeHead(400).end();
  }
});

async function writeJson(name, value) {
  await writeFile(path.join(artifacts.dir, name), JSON.stringify(value, null, 2) + "\n");
}

async function openTerminal(resume) {
  const command = `exec ${shellQuote(binary.path)} --training-mode --cwd {workspace}${resume ? " --resume latest" : ""}`;
  const session = await startSession({
    ...options,
    commandOverride: command,
    runDir: artifacts.dir,
    workspaceDir: artifacts.workspace,
    configHome: artifacts.configHome,
    requestsDir: artifacts.requestsDir,
  });
  sessions.push(session);
  page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  await page.goto(session.url);
  await page.waitForFunction(() => window.tuiLab?.ready);
  await waitForTerminalText(page, "Ask KCoder", options.timeoutMs);
  return session;
}

await runBrowserScenarioLifecycle({
  execute: async () => {
    await writeJson("meta.start.json", { binary, workspace: artifacts.workspace, mode: "real-pty-process-exit" });
    await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
    await mkdir(artifacts.configDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(artifacts.configDir, "settings.json"), JSON.stringify({
      active_provider: "fixture",
      credential_store: "file",
      permission_mode: "yolo",
      max_retries: 0,
      providers: {
        fixture: {
          api_format: "openai_chat_completions",
          endpoint: `http://127.0.0.1:${provider.address().port}/v1`,
          default_model: "fixture-model",
          context_window_tokens: 128000,
          max_output_tokens: 1024,
          output_headroom_tokens: 1024,
          capabilities: { text: true, tools: true },
          no_proxy: true,
        },
      },
    }), { mode: 0o600 });
    await writeFile(path.join(artifacts.configDir, "credentials.json"),
      JSON.stringify({ fixture: { type: "api", key: "synthetic-fixture" } }), { mode: 0o600 });

    browser = await chromium.launch(browserLaunchOptions(options));
    const originalTerminal = await openTerminal(false);
    const sessionId = extractTuiSessionId(await page.evaluate(() => window.tuiLab.text()));
    await submitTerminalLine(page, original);
    await expect.poll(() => requests.length, { timeout: options.timeoutMs }).toBe(2);
    assert.equal(requests[1].hasToolResult, true);
    assert.equal(await readFile(workspaceMarker, "utf8"), "once\n");
    const projectDir = await waitForProjectDirForSession(artifacts.configDir, sessionId, options.timeoutMs);
    const history = path.join(projectDir, `${sessionId}.jsonl`);
    await expect.poll(async () => (await readFile(history, "utf8")).includes('"tool_use_id":"fixture-once"'),
      { timeout: options.timeoutMs }).toBe(true);
    originalTerminal.ptyProcess.kill("SIGKILL");
    const exit = await settleLifecycleStep("original-pty-exit", () => originalTerminal.exitPromise);
    assert.equal(exit.status, "completed");
    await page.close();

    await openTerminal(true);
    await waitForTerminalText(page, "The previous turn has no confirmed result", options.timeoutMs);
    assert.equal(requests.length, 2);
    await submitTerminalLine(page, "/continue");
    await waitForComposerText(page, "/continue confirm", options.timeoutMs);
    assert.equal(requests.length, 2);
    await page.keyboard.press("Enter");
    await waitForTerminalText(page, recovered, options.timeoutMs);
    assert.equal(requests.length, 3);
    assert.equal(requests[2].originalCount, 1);
    assert.equal(requests[2].hasToolResult, true);
    assert.equal(await readFile(workspaceMarker, "utf8"), "once\n");
    await page.screenshot({ path: artifacts.afterEnterScreenshot });
  },
  cleanup: async () => {
    const result = await cleanupOwnedBrowserSessions({ browser, sessions });
    provider.closeAllConnections();
    const stop = await settleLifecycleStep("loopback-provider", () => new Promise(resolve => provider.close(resolve)));
    result.steps.push(stop);
    await writeJson("cleanup.json", result);
    return result;
  },
  onFailure: async error => {
    await writeJson("failure.json", { error: String(error), requests });
    console.error(artifacts.dir);
  },
  onSuccess: async () => {
    await writeJson("assertions.json", {
      ok: true,
      restartWasQuiet: true,
      userConfirmationRequired: true,
      originalInputCount: requests[2].originalCount,
      savedToolResultRetained: requests[2].hasToolResult,
      toolWriteCount: 1,
    });
    console.log(artifacts.dir);
  },
});
