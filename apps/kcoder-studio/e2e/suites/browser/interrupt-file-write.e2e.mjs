import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { resolve, toNamespacedPath } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../harness/gateway.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'interrupt-file-write-and-reopen',
  tier: 'full-integration',
  modelPolicy: 'model-independent cancellation and file consistency with one controlled SSE tool request',
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  const directory = resolve(workspace, 'batch');
  await mkdir(directory);
  const count = 400;
  const filename = index => String(index).padStart(4, '0') + '.txt';
  const body = index => `Line ${index} ${'x'.repeat(128)}`;
  const patch = ['*** Begin Patch', ...Array.from({ length: count }, (_, index) =>
    [`*** Add File: batch/${filename(index)}`, `+${body(index)}`]).flat(), '*** End Patch', ''].join('\n');
  const threadRoots = new Map();
  let submittingThread;
  const ownedTurn = () => Boolean(submittingThread && threadRoots.get(submittingThread) === toNamespacedPath(workspace));
  const fixture = await startApprovalModelFixture(context, {
    responseSteps: ({ requestNumber }) => {
      assert.equal(requestNumber, 1, 'a stopped patch must not be replayed');
      return [
        { ready: ownedTurn, delta: { role: 'assistant', content: 'Writing the batch.' } },
        { delta: { tool_calls: [{
          index: 0, id: 'write-batch', type: 'function',
          function: { name: 'apply_patch', arguments: JSON.stringify({ patch }) },
        }] } },
        { delta: {}, finishReason: 'tool_calls' },
      ];
    },
  });
  const settingsFile = await context.writeStateJson('profile/settings.json', {
    active_provider: 'fixture', credential_store: 'file', permission_mode: 'yolo',
    max_retries: 0, tools: { file_edit_tool: 'apply_patch' },
    providers: { fixture: {
      api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: fixture.baseUrl,
      default_model: 'fixture', context_window_tokens: 262144, max_output_tokens: 32768,
      output_headroom_tokens: 8192, discover_models: false, no_proxy: true,
    } },
  });
  const kcoderBin = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const serversFile = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Batch fixture', transport: 'local', command: kcoderBin, workspace, settingsFile },
  ]);
  const gateway = await startGateway(context, {
    workspace, serversFile, kcoderBin, gatewayRoot: process.env.KCODER_E2E_GATEWAY_ROOT, env: { KCODER_CONFIG_DIR: context.pathInState('profile') },
  });
  await waitForGatewayRpcToken(context, gateway);
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  // A standalone chat has its own Documents directory. Require the native
  // thread identity and the expected folder before releasing a single tool call.
  page.on('websocket', socket => {
    socket.on('framereceived', ({ payload }) => {
      let frame;
      try { frame = JSON.parse(String(payload)); } catch { return; }
      const thread = frame.result?.thread ?? (frame.method === 'thread/started' ? frame.params?.thread : undefined);
      if (thread?.id && thread.cwd) threadRoots.set(thread.id, toNamespacedPath(resolve(thread.cwd)));
    });
    socket.on('framesent', ({ payload }) => {
      let frame;
      try { frame = JSON.parse(String(payload)); } catch { return; }
      if (frame.method === 'turn/start') submittingThread = frame.params?.threadId;
    });
  });
  await page.goto(gateway.baseUrl);
  const project = page.getByTestId('project-item').filter({ hasText: 'Batch fixture' }).first();
  await project.hover();
  await project.getByTestId('project-new-conversation-button').click();
  await page.getByTestId('chat-message-input').fill('Create the numbered text files.');
  // Interrupt on the first visible publication, without a timer or a mock
  // completion. The exact number of files that committed is intentionally free.
  let stop;
  const watcher = watch(directory, (_, leaf) => {
    if (!stop && leaf?.endsWith('.txt')) {
      stop = page.getByTestId('pause-response-button').evaluate(button => button.click());
      stop.catch(() => {});
    }
  });
  context.addCleanup('close file publication observer', () => watcher.close());
  try {
    await page.getByTestId('send-message-button').click();
    await waitFor(ownedTurn, 15000, 'the active native turn in the isolated batch workspace');
    // Windows validates the handles for the entire batch before publication.
    // Keep the interrupt tied to the first filesystem event at every speed.
    await waitFor(() => Boolean(stop), process.platform === 'win32' ? 90000 : 15000, 'first committed text file');
    await stop;
    await page.getByTestId('pause-response-button').waitFor({ state: 'hidden' });
    const files = (await readdir(directory)).sort();
    assert.ok(files.length > 0 && files.length < count, 'the batch must stop between commits');
    const checkFiles = async () => {
      assert.deepEqual((await readdir(directory)).sort(), files);
      for (const [index, file] of files.entries()) {
        assert.equal(file, filename(index), 'no temporary files or skipped output names');
        assert.equal(await readFile(resolve(directory, file), 'utf8'), body(index) + '\n');
      }
    };
    const checkConversation = async () => {
      await page.getByTestId('turn-process-summary').filter({ hasText: /请核对文件变更|Check file changes/ }).waitFor();
      const toggle = page.getByTestId('final-processing-toggle');
      if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
      for (const group of await page.getByTestId('process-activity-toggle').all())
        if (await group.getAttribute('aria-expanded') === 'false') await group.click();
      await page.getByText(/(?:结果待核实|Result unverified:)\s*apply_patch/).first().waitFor();
      assert.equal(await page.getByText(/(?:运行失败|Failed to run)\s*apply_patch/).count(), 0);
      assert.equal(await page.locator('[data-testid="chat-input-error"], [data-testid="assistant-error-card"]').count(), 0);
    };
    await checkFiles();
    await checkConversation();
    await page.reload();
    await page.locator('[data-testid^="runtime-local-task-row-"]:visible').first().click();
    await checkConversation();
    await checkFiles();
    assert.equal(fixture.requests.length, 1);
    return { filesCommitted: files.length, totalFiles: count, reopened: true };
  } catch (error) {
    const results = fixture.requests.flatMap(request => request.messages
      .filter(message => message.role === 'tool' && message.tool_call_id === 'write-batch')
      .map(message => String(message.content).slice(0, 320)));
    await context.writeArtifactJson('batch-observation.json', {
      published: (await readdir(directory)).length, stopIssued: Boolean(stop),
      threadObserved: Boolean(submittingThread), workspaceMatched: ownedTurn(),
      requests: fixture.requests.length, results,
    });
    await page.screenshot({ path: context.pathInArtifacts('interrupted-batch.png') }).catch(() => {});
    throw error;
  }
});
