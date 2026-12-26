import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../harness/gateway.mjs';
import { waitForSelectedModel } from '../../harness/model-selector.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'background-command-timing',
  tier: 'full-integration',
  modelPolicy: 'model-independent real command handoff, completion and reload with a fixed loopback provider',
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  const shell = process.platform === 'win32' ? 'PowerShell' : 'bash';
  const calls = ['explicit', 'promoted'];
  const model = await startApprovalModelFixture(context, { responseSteps: ({ requestNumber }) => {
    if (requestNumber > 1) return [
      { delta: { role: 'assistant', content: requestNumber === 2 ? 'FINISHED_PARENT' : 'COMMAND_OBSERVED' } },
      { finishReason: 'stop' },
    ];
    return [{ delta: { role: 'assistant', tool_calls: calls.map((id, index) => ({
      type: 'function', id, index, function: { name: shell, arguments: JSON.stringify({
        command: shell === 'bash'
          ? 'while [ ! -f release-clock ]; do sleep 0.1; done; printf clock-' + id + '; exit ' + (index * 7)
          : 'while (-not (Test-Path release-clock)) { Start-Sleep -Milliseconds 100 }; Write-Output clock-' + id + '; exit ' + (index * 7),
        run_in_background: index === 0, timeout: 45000,
      }) },
    })) } }, { finishReason: 'tool_calls' }];
  } });
  const home = context.pathInState('config');
  await context.writeStateJson('config/settings.json', {
    active_provider: 'fixture', permission_mode: 'yolo', max_retries: 0,
    tool_limits: { foreground_budget_ms: { default_ms: 300000, tools: { [shell]: 250 } } },
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: model.baseUrl, default_model: 'fixture', context_window_tokens: 64000,
      output_headroom_tokens: 1024, max_output_tokens: 1024, no_proxy: true } },
  });
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const gateway = await startGateway(context, { workspace, kcoderBin: binary, env: { KCODER_CONFIG_DIR: home } });
  await waitForGatewayRpcToken(context, gateway);
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const timings = [];
  let parentCompleted = false;
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    let frame;
    try { frame = JSON.parse(String(payload)); } catch { return; }
    if (frame.method === 'turn/completed' && frame.params?.turn?.status === 'completed') parentCompleted = true;
    const event = frame.params?.event;
    if (event?.type === 'background_tool_timing') timings.push(event.timing);
  }));
  const row = id => page.locator('[data-processing-block-id="' + id + '"]').filter({ visible: true }).first();
  const elapsed = async id => Number.parseFloat(await row(id).getByTestId('tool-block-duration').innerText({ timeout: 5000 }));
  const reveal = async () => {
    for (const id of ['final-processing-toggle', 'process-activity-toggle']) {
      const toggle = page.getByTestId(id).first();
      if (await toggle.count() && await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    }
    await row(calls[0]).waitFor({ state: 'visible', timeout: 5000 });
  };
  const release = () => writeFile(resolve(workspace, 'release-clock'), 'ready', { flag: 'wx' });
  try {
    await page.goto(gateway.baseUrl);
    await waitForSelectedModel(page, 'fixture', 15000);
    await page.getByTestId('chat-message-input').fill('TWO_COMMANDS');
    await page.getByTestId('send-message-button').click();
    await page.getByText('FINISHED_PARENT', { exact: true }).waitFor({ timeout: 15000 });
    // Text and tool deltas can precede the terminal frame. Wait for the
    // settled disclosure before interacting with it.
    await waitFor(() => parentCompleted, 15000, 'parent completion frame');
    await page.getByTestId('pause-response-button').waitFor({ state: 'hidden', timeout: 4000 });
    await page.getByTestId('thinking-indicator').waitFor({ state: 'hidden', timeout: 4000 });
    await reveal();
    assert.equal(await page.getByTestId('subagent-status-toggle-button').count(), 0);
    await waitFor(() => calls.every(id => timings.some(t => t.toolCallId === id && t.status === 'running')),
      4000, 'the native launch and budget promotion publish separate clocks');
    const initial = await Promise.all(calls.map(elapsed));
    await waitFor(async () => (await Promise.all(calls.map(elapsed))).every((value, i) => value >= initial[i] + 0.5),
      5000, 'both clocks advance after parent completion');
    await page.screenshot({ path: context.pathInArtifacts('commands-running.png') });
    await release();
    await waitFor(() => timings.some(item => item.toolCallId === 'explicit' && item.status === 'completed') &&
      timings.some(item => item.toolCallId === 'promoted' && item.status === 'failed'), 15000, 'native command terminal receipts');
    const expected = calls.map(id => {
      const records = timings.filter(item => item.toolCallId === id);
      assert.equal(records.length, 2, 'one start and terminal per launch');
      assert.equal(records[0].run.runId, records[1].run.runId);
      return Number(((records[1].completedAtMs - records[1].startedAtMs) / 1000).toFixed(1));
    });
    const accurate = async () => (await Promise.all(calls.map(elapsed))).every((v, i) => v === expected[i]);
    await waitFor(accurate, 5000, 'displayed terminal times match the native runs');
    await page.reload();
    await page.getByText('FINISHED_PARENT', { exact: true }).waitFor({ timeout: 15000 });
    await reveal();
    await waitFor(accurate, 5000, 'restored command times match the native runs');
    assert.equal(await page.getByTestId('subagent-status-toggle-button').count(), 0);
    await page.screenshot({ path: context.pathInArtifacts('commands-complete.png') });
    return { initial, expected };
  } catch (error) {
    await release().catch(() => {});
    await page.screenshot({ path: context.pathInArtifacts('commands-failure.png') });
    throw error;
  } finally {
    await context.writeArtifactJson('command-timing.json', { timings });
  }
});
