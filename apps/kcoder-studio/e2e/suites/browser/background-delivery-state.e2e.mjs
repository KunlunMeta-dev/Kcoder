import { waitForSelectedModel } from '../../harness/model-selector.mjs';
import assert from 'node:assert/strict';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { readFile } from 'node:fs/promises';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../harness/gateway.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
await assertRendererBuildFresh();
const reloadRunning = process.env.KCODER_E2E_BACKGROUND_RELOAD === '1';
await runE2E(import.meta.url, { testId: 'background-work-survives-parent-terminal-and-delivers-once', tier: 'full-integration',
  variantId: reloadRunning ? 'reload-running' : 'default',
  modelPolicy: 'model-independent real agent lifecycle, background gate and parent delivery' }, async context => {
  let releaseChild = false; let parentAnswered = false;
  const commands = [];
  const clocks = [];
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'background-state' });
  const model = await startApprovalModelFixture(context, { responseSteps: ({ body, requestNumber }) => {
    const user = [...body.messages].reverse().find(message => message.role === 'user');
    const text = typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content);
    if (text.includes('CHILD_SCOPE_PROBE')) return [{ ready: () => false,
      delta: { role: 'assistant', content: 'THIS_RESPONSE_MUST_BE_INTERRUPTED' } }, { finishReason: 'stop' }];
    if (text.includes('CHILD_NEW_GOAL')) return [{ ready: () => releaseChild,
      delta: { role: 'assistant', content: 'CHILD_RESULT_COMPLETE' } }, { finishReason: 'stop' }];
    if (requestNumber === 1) return [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'background-owner',
      type: 'function', function: { name: 'Agent', arguments: JSON.stringify({ description: 'Check background delivery',
        prompt: 'CHILD_SCOPE_PROBE: return the fixture result', max_turns: 2, run_in_background: true }) } }] } }, { finishReason: 'tool_calls' }];
    const answer = parentAnswered ? 'PARENT_SUMMARY_COMPLETE' : 'PARENT_MAIN_COMPLETE'; parentAnswered = true;
    return [{ delta: { role: 'assistant', content: answer } }, { finishReason: 'stop' }];
  } });
  const home = context.pathInState('config');
  await context.writeStateJson('config/settings.json', { active_provider: 'fixture', permission_mode: 'yolo', max_retries: 0,
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl,
      default_model: 'fixture', context_window_tokens: 64000, output_headroom_tokens: 1024, max_output_tokens: 1024, no_proxy: true } } });
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const gateway = await startGateway(context, { workspace, kcoderBin: binary, env: { KCODER_CONFIG_DIR: home } });
  await waitForGatewayRpcToken(context, gateway);
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const secret = 'PRIVATE_BACKGROUND_DIAGNOSTIC_SENTINEL'; context.registerSecret(secret);
  const diagnostics = []; let duplicatedTerminals = 0;
  page.on('websocket', socket => socket.on('framesent', event => {
    let frame; try { frame = JSON.parse(String(event.payload)); } catch { return; }
    if (['agent/steer', 'agent/interruptAndSend', 'agent/stop', 'agent/continue'].includes(frame.method)) commands.push(frame);
  }));
  page.on('console', async message => {
    if (message.text().startsWith('[kcoder-background-run]')) diagnostics.push(await message.args()[1].jsonValue());
  });
  await page.routeWebSocket('**/rpc**', route => {
    const upstream = route.connectToServer();
    upstream.onMessage(raw => {
      let frame; try { frame = JSON.parse(String(raw)); } catch { route.send(raw); return; }
      if (frame.params?.event?.type === 'background_tool_timing') clocks.push(frame.params.event.timing);
      if (Array.isArray(frame.result?.agents)) clocks.push({
        restored: frame.result.backgroundToolTimings ?? [], workers: frame.result.agents.length,
      });
      if (frame.method === 'item/event' && ['background_job_completed','background_job_failed'].includes(frame.params?.event?.type)) {
        frame.params.event.error = secret; frame.params.event.reason = secret;
        frame.params.event.tool_input = { Authorization: secret };
        frame.params.response = secret; frame.params.headers = { Authorization: secret };
        const encoded = JSON.stringify(frame); route.send(encoded); route.send(encoded); duplicatedTerminals++;
      } else route.send(raw);
    });
  });
  await page.addInitScript(() => {
    const Native = window.WebSocket; window.__backgroundCompleted = 0;
    window.WebSocket = class extends Native { constructor(...args) { super(...args);
      this.addEventListener('message', event => { try { const message = JSON.parse(event.data);
        if (message.method === 'turn/completed' && message.params?.turn?.status === 'completed') window.__backgroundCompleted++;
      } catch {} });
    } };
  });
  try {
  await page.goto(gateway.baseUrl);
  await waitForSelectedModel(page,'fixture',15000);
  await page.getByTestId('chat-message-input').fill('BACKGROUND_SCOPE_PARENT');
  await waitFor(() => page.getByTestId('send-message-button').isEnabled(), 15000, 'composer ready');
  await page.getByTestId('send-message-button').click();
  await page.getByText('PARENT_MAIN_COMPLETE', { exact: true }).waitFor({ timeout: 30000 });
  const spinner = page.locator('[data-testid^="runtime-local-task-running-"]:visible');
  assert.equal(await spinner.count(), 1, 'parent completion must not hide a live background agent');
  await page.locator('[data-testid^="runtime-task-activity-"][data-activity="background"]:visible').waitFor({ timeout: 15000 });
  await waitFor(() => page.evaluate(() => window.__backgroundCompleted > 0), 10000, 'main turn terminal');
  await page.getByTestId('thinking-indicator').waitFor({ state: 'hidden', timeout: 5000 });
  await page.getByTestId('pause-response-button').waitFor({ state: 'hidden', timeout: 5000 });
  const input = page.getByTestId('chat-message-input');
  await input.fill('UNSENT_FOLLOW_UP');
  await waitFor(() => page.getByTestId('send-message-button').isEnabled(), 5000, 'idle main composer');
  await input.fill('');
  const agent = page.getByTestId('subagent-tool-block').first();
  const revealTool = async () => {
    const summaryToggle = page.getByTestId('final-processing-toggle').first();
    if (await summaryToggle.count() && await summaryToggle.getAttribute('aria-expanded') === 'false') await summaryToggle.click();
    const group = page.getByTestId('process-activity-toggle').first();
    if (await group.count() && await group.getAttribute('aria-expanded') === 'false') await group.click();
    await agent.waitFor({ state: 'visible', timeout: 5000 });
  };
  await revealTool();
  assert.equal(await agent.getAttribute('data-subagent-lifecycle'), 'running');
  const time = agent.getByTestId('tool-block-duration');
  const elapsed = async () => Number.parseFloat(await time.innerText({ timeout: 3000 }));
  const initial = await elapsed();
  assert.ok(Number.isFinite(initial));
  await waitFor(async () => await elapsed() >= initial + 0.5, 5000, 'detached tool clock advances without output');
  const runningTime = await elapsed();
  await page.screenshot({ path: context.pathInArtifacts('background-running.png') });
  assert.equal(await page.getByTestId('thinking-indicator').count(), 0);
  if (reloadRunning) {
    await page.reload();
    await page.getByText('PARENT_MAIN_COMPLETE', { exact: true }).waitFor({ timeout: 15000 });
    await page.locator('[data-testid^="runtime-task-activity-"][data-activity="background"]:visible').waitFor({ timeout: 10000 });
    await revealTool();
    await waitFor(async () => await elapsed() > runningTime && await agent.getAttribute('data-subagent-lifecycle') === 'running',
      5000, 'reload preserves the live run clock');
    assert.equal(await page.getByTestId('thinking-indicator').count(), 0);
    await input.fill('UNSENT_AFTER_RELOAD');
    await waitFor(() => page.getByTestId('send-message-button').isEnabled(), 5000, 'restored parent accepts input');
    await input.fill('');
  }
  const childIndex = model.requests.findIndex(body => body.messages.some(message =>
    message.role === 'user' && JSON.stringify(message.content).includes('CHILD_SCOPE_PROBE')));
  assert.ok(childIndex >= 0);
  await page.getByTestId('subagent-status-toggle-button').click();
  await page.getByTestId('subagent-detail-open').click();
  const child = page.getByTestId('subagent-workspace');
  const childInput = child.getByTestId('subagent-workspace-input');
  const queue = async text => {
    await childInput.fill(text);
    await child.getByTestId('subagent-workspace-send').click({ timeout: 10000 });
    const toggle = child.locator('[data-status-item="queue"] button[aria-expanded]').first();
    if (await toggle.getAttribute('aria-expanded', { timeout: 5000 }) === 'false') await toggle.click();
    const row = child.locator('[data-testid^="conversation-queue-row-"][data-status="queued"]').filter({ hasText: text });
    await row.waitFor({ state: 'visible', timeout: 5000 });
    return row;
  };
  const guide = await queue('CHILD_GUIDANCE');
  await page.screenshot({ path: context.pathInArtifacts('child-actions.png') });
  await guide.locator('[data-testid^="queue-guidance-button-"]').click({ timeout: 5000 });
  await waitFor(() => commands.length === 1, 5000, 'child guidance sent');
  assert.equal(commands[0].method, 'agent/steer');
  const immediate = await queue('CHILD_NEW_GOAL');
  assert.equal(model.requestOutcomes[childIndex].closed, false, 'guidance does not cut the model stream');
  await immediate.locator('[data-testid^="queue-interrupt-button-"]').click({ timeout: 5000 });
  await waitFor(() => commands.length === 2, 5000, 'interrupt issued');
  assert.equal(commands[1].method, 'agent/interruptAndSend');
  assert.ok(commands[0].params.expectedBackgroundRun?.runId);
  assert.deepEqual(commands[1].params.expectedBackgroundRun, commands[0].params.expectedBackgroundRun);
  assert.notEqual(commands[1].params.clientMessageId, commands[0].params.clientMessageId);
  await waitFor(() => model.requestOutcomes[childIndex].aborted, 10000, 'only the active child reply ends');
  const hasNewGoal = body => body.messages.some(message =>
    message.role === 'user' && JSON.stringify(message.content).includes('CHILD_NEW_GOAL'));
  await waitFor(() => model.requests.some(hasNewGoal), 15000, 'same child processes new instruction');
  const updated = model.requests.find(hasNewGoal).messages.filter(row => row.role === 'user');
  for (const token of ['CHILD_SCOPE_PROBE', 'CHILD_GUIDANCE', 'CHILD_NEW_GOAL']) {
    assert.equal(JSON.stringify(updated).split(token).length - 1, 1, token + ' once in the child');
  }
  await child.getByTestId('subagent-workspace-back').click();
  await child.waitFor({ state: 'detached', timeout: 5000 });
  assert.equal(await page.getByTestId('thinking-indicator').count(), 0);
  releaseChild = true;
  await page.getByText('PARENT_SUMMARY_COMPLETE', { exact: true }).waitFor({ timeout: 30000 });
  await spinner.waitFor({ state: 'detached', timeout: 15000 });
  assert.equal(await page.getByText('PARENT_SUMMARY_COMPLETE', { exact: true }).count(), 1);
  const deliveries = model.requests.filter(body => body.messages.some(message => message.role === 'user'
    && typeof message.content === 'string' && message.content.startsWith('<subagent_notification ')));
  const notifications = deliveries.flatMap(body => body.messages.filter(message => message.role === 'user'
    && typeof message.content === 'string' && message.content.startsWith('<subagent_notification ')));
  assert.equal(notifications.length, 1, 'a completed run is injected once');
  const output = notifications[0].content.match(/output_file="([^"]+)"/)?.[1];
  assert.ok(output && isAbsolute(output), 'notification carries an absolute output path');
  const localOutput = relative(context.stateDir, output);
  assert.ok(localOutput && localOutput !== '..' && !localOutput.startsWith('..' + sep) && !isAbsolute(localOutput),
    'notification points to owned immutable output');
  assert.ok((await readFile(output, 'utf8')).includes('CHILD_RESULT_COMPLETE'));
  await context.writeArtifactJson('delivery-observation.json', { notifications: notifications.length,
    runId: notifications[0].content.match(/run_id="([^"]+)"/)?.[1], immutableOutputVerified: true });
  assert.equal(deliveries.length, 1, 'one parent model invocation receives the child completion');
  await waitFor(() => diagnostics.some(row => row.phase === 'background-terminal'), 5000, 'safe background terminal metadata');
  const runId = notifications[0].content.match(/run_id="([^"]+)"/)?.[1];
  const linked = diagnostics.filter(row => row.runId === runId);
  await context.writeArtifactJson('safe-background-diagnostics.json',{records:diagnostics,duplicatedTerminals});
  assert.ok(duplicatedTerminals > 0, 'actual server terminal was replayed');
  assert.equal(linked.filter(row=>row.phase==='background-terminal').length,1,'replayed terminal is logged once');
  assert.equal(linked.filter(row=>row.phase==='background-start').length,1);
  for (const row of linked) {
    assert.match(row.connectionId,/^rpc-\d+-\d+$/); assert.equal(row.targetId,'local');
    assert.match(row.threadId,/^(?:[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|[A-Za-z0-9]{5}|[a-f0-9-]{36}|[a-f0-9]{32}-[a-f0-9]{8}-[a-f0-9]{16})$/); assert.ok(row.attemptId);
    assert.equal(row.attemptScope,'parent_turn');
    assert.deepEqual(Object.keys(row).sort(),['attemptId','attemptScope','code','connectionId','phase','runId','status','targetId','threadId'].sort());
  }
  assert.equal(linked[0].attemptId,linked[1].attemptId);
  assert.equal(linked[0].threadId,linked[1].threadId);
  assert.ok(!JSON.stringify(diagnostics).includes(secret));

  await page.waitForFunction(minimum => window.__backgroundCompleted >= minimum, reloadRunning ? 1 : 2, { timeout: 15000 });
  await revealTool();
  await waitFor(async () => await agent.getAttribute('data-subagent-lifecycle') === 'completed', 5000, 'child terminal on the original parent row');
  const finalTime = await elapsed();
  assert.ok(finalTime >= runningTime, 'completion must not rewind the child clock to the launcher receipt');
  await page.screenshot({ path: context.pathInArtifacts('background-complete.png') });
  await page.reload();
  await page.getByText('PARENT_SUMMARY_COMPLETE', { exact: true }).waitFor({ timeout: 15000 });
  assert.equal(model.requests.filter(body => body.messages.some(message => message.role === 'user'
    && typeof message.content === 'string' && message.content.startsWith('<subagent_notification '))).length, 1, 'history reload cannot redeliver');
  await revealTool();
  await waitFor(async () => await agent.getAttribute('data-subagent-lifecycle') === 'completed', 5000, 'restored child is complete');
  await waitFor(async () => await elapsed() === finalTime, 5000, 'completed duration restored from the same run');
  const afterReload = await elapsed();
  assert.equal(afterReload, finalTime, 'completed duration survives restoration');
  await context.writeArtifactJson('tool-timing.json', { initial, runningTime, finalTime, afterReload, clocks });
  assert.equal(model.requests.filter(hasNewGoal).length, 1, 'reload cannot retry either command');
  assert.equal(commands.length, 2);
  assert.equal(await page.getByTestId('thinking-indicator').count(), 0);
  await page.screenshot({ path: context.pathInArtifacts('background-delivered.png') });
  return { parentTerminalKeptBackgroundActive: true, deliveryRequests: deliveries.length, providerRequests: model.requests.length };
  } catch (error) {
    await context.writeArtifactJson('tool-timing-failure.json', { clocks });
    await context.writeArtifactJson('background-diagnostic.json', { requests: model.requests.length, text: await page.locator('body').innerText() });
    await page.screenshot({ path: context.pathInArtifacts('background-failure.png') }); throw error;
  }
});
