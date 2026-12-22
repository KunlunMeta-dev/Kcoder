import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { appRoot, repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'fork-and-rewind', tier: 'full-integration',
  modelPolicy: 'Loopback SSE with a real file patch, an image rejection and independent history continuations.',
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  const edited = resolve(workspace, 'notes.txt');
  const created = resolve(workspace, 'added.txt');
  await writeFile(edited, 'original\n', { flag: 'wx' });
  const patch = [
    '*** Begin Patch', '*** Update File: notes.txt', '@@', '-original', '+changed',
    '*** Add File: added.txt', '+created', '*** End Patch', '',
  ].join('\n');
  const model = await startApprovalModelFixture(context, {
    httpErrorPrompt: 'OVERSIZED_ATTACHMENT', httpErrorStatus: 413, httpErrorMatchLimit: 1,
    responseSteps: ({ requestNumber }) => requestNumber === 2 ? [
      { delta: { role: 'assistant', tool_calls: [{
        index: 0, id: 'owned-patch', type: 'function',
        function: { name: 'apply_patch', arguments: JSON.stringify({ patch }) },
      }] } },
      { delta: {}, finishReason: 'tool_calls' },
    ] : [
      { delta: { role: 'assistant', content: 'COMPLETE_REPLY_' + requestNumber } },
      { delta: {}, finishReason: 'stop' },
    ],
  });
  const settingsFile = await context.writeStateJson('profile/settings.json', {
    active_provider: 'fixture', credential_store: 'file', permission_mode: 'accept_edits',
    max_retries: 0, tools: { file_edit_tool: 'apply_patch' }, session_memory: { enabled: false },
    providers: { fixture: {
      api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl,
      default_model: 'fixture', context_window_tokens: 128000, max_output_tokens: 8192,
      output_headroom_tokens: 8192, discover_models: false, no_proxy: true,
    } },
  });
  const kcoderBin = process.env.KCODER_E2E_KCODER_BIN ?? resolve(repoRoot, 'target/debug/kcoder');
  const serversFile = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Local', transport: 'local', command: kcoderBin, workspace, settingsFile },
  ]);
  const gateway = await startGateway(context, { workspace, serversFile, kcoderBin,
    env: { KCODER_CONFIG_DIR: context.pathInState('profile') } });
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const traffic = { applies: 0, starts: 0, forks: 0, terminals: [] };
  page.on('websocket', socket => {
    socket.on('framesent', ({ payload }) => {
      let frame;
      try { frame = JSON.parse(payload.toString()); } catch { return; }
      if (frame.method === 'thread/rewind/apply') traffic.applies++;
      if (frame.method === 'thread/fork') traffic.forks++;
      if (frame.method === 'turn/start') traffic.starts++;
    });
    socket.on('framereceived', ({ payload }) => {
      let frame;
      try { frame = JSON.parse(payload.toString()); } catch { return; }
      if (frame.method === 'turn/completed') traffic.terminals.push(frame.params.turn.status);
      if (frame.method === 'item/completed' && frame.params?.item?.id === 'owned-patch') {
        const { status, output } = frame.params.item;
        traffic.patchStatus = status;
        if (status !== 'completed') traffic.patchDiagnostic = context.redactText(String(output).slice(0, 650));
      }
    });
  });
  const input = page.getByTestId('chat-message-input').first();
  const assistant = text => page.getByTestId('message-assistant').filter({ hasText: text }).first();
  const send = async (prompt, status = 'completed') => {
    const before = traffic.terminals.length;
    await input.fill(prompt);
    await page.getByTestId('send-message-button').first().click();
    await waitFor(() => traffic.terminals.length > before, 25000, 'turn completion for ' + prompt);
    assert.equal(traffic.terminals.at(-1), status);
    await page.getByTestId('pause-response-button').waitFor({ state: 'hidden' });
  };
  const command = async text => {
    await input.fill(text);
    await input.press('Enter');
    await page.getByTestId('rewind-dialog').waitFor();
  };
  const checkContext = prompt => {
    const wire = JSON.stringify(model.requests.at(-1).messages);
    assert.ok(wire.includes('KEEP_ORIGINAL') && wire.includes(prompt));
    for (const excluded of ['CHANGE_FILES', 'OVERSIZED_ATTACHMENT', 'owned-image.png']) {
      assert.ok(!wire.includes(excluded), 'excluded input was replayed');
    }
  };
  try {
    await page.goto(gateway.baseUrl);
    // The standalone draft can allocate a private folder. Start from the
    // registered project whose real files this test owns and later restores.
    const project = page.getByTestId('project-item').filter({ hasText: 'Local' }).first();
    await project.hover({ timeout: 15000 });
    await project.getByTestId('project-new-conversation-button').click();
    await send('KEEP_ORIGINAL');
    await send('CHANGE_FILES');
    assert.equal(traffic.patchStatus, 'completed', 'the edit tool must succeed before the rewind scenario');
    assert.equal(await readFile(edited, 'utf8'), 'changed\n');
    assert.equal(await readFile(created, 'utf8'), 'created\n');
    await page.getByTestId('attachment-file-input').first().setInputFiles([{
      name: 'owned-image.png', mimeType: 'image/png',
      buffer: await readFile(resolve(appRoot, 'renderer/src/assets/kunlunmeta-logo.png')),
    }]);
    await page.getByTestId('remove-attachment-button').first().waitFor();
    await send('OVERSIZED_ATTACHMENT', 'failed');
    await page.getByTestId('assistant-error-card').filter({ hasText: '413' }).first().waitFor();
    const original = new URL(page.url());
    await assistant('COMPLETE_REPLY_1').getByTestId('message-hover-region').first().hover();
    await page.getByTestId('fork-message-button').first().click();
    await page.waitForURL(url => url.searchParams.has('taskId') && url.searchParams.get('taskId') !== original.searchParams.get('taskId'));
    await assistant('COMPLETE_REPLY_1').waitFor();
    await send('FORK_FOLLOW_UP');
    checkContext('FORK_FOLLOW_UP');
    assert.equal(traffic.forks, 1);
    assert.equal(await readFile(edited, 'utf8'), 'changed\n');
    await page.goto(original.href);
    await page.getByText('CHANGE_FILES', { exact: true }).first().waitFor();
    await command('/rewind');
    await page.getByTestId('rewind-turn-2').filter({ hasText: 'CHANGE_FILES' }).click();
    await page.getByTestId('rewind-confirm').waitFor();
    await page.keyboard.press('Escape');
    await page.getByTestId('rewind-dialog').waitFor({ state: 'hidden' });
    assert.equal(traffic.applies, 0);
    assert.equal(await readFile(created, 'utf8'), 'created\n');
    await command('/rewind 2');
    await page.getByTestId('rewind-confirm').click();
    await page.getByTestId('rewind-done').waitFor();
    assert.equal(await page.getByTestId('rewind-dialog').getByRole('alert').count(), 0);
    assert.equal(await readFile(edited, 'utf8'), 'original\n');
    await assert.rejects(readFile(created), { code: 'ENOENT' });
    await page.getByTestId('rewind-done').click();
    await page.getByText('CHANGE_FILES', { exact: true }).first().waitFor({ state: 'hidden' });
    await send('CONTINUE_ORIGINAL');
    checkContext('CONTINUE_ORIGINAL');
    await page.reload();
    await page.getByText('CONTINUE_ORIGINAL', { exact: true }).first().waitFor();
    assert.equal(await page.getByTestId('assistant-error-card').count(), 0);
    assert.equal(await page.getByText('CHANGE_FILES', { exact: true }).count(), 0);
    assert.equal(traffic.applies, 1);
    assert.equal(traffic.starts, 5);
    return traffic;
  } catch (error) {
    await context.writeArtifactJson('observed-actions.json', traffic);
    await page.screenshot({ path: context.pathInArtifacts('rewind-failure.png') }).catch(() => {});
    throw error;
  } finally {
    await page.close();
  }
});
