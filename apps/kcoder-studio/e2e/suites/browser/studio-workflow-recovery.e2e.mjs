import assert from 'node:assert/strict';
import { mkdir, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { openPageGatewayRpc, openRpc, closeRpcAndWait } from '../../harness/rpc.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { addLocalProject, holdProjectDirectory, observeProjectConnections } from '../../harness/workbench-project.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

// QA: image-only first/follow-up input, failed creation recovery, goal deletion,
// and settings unarchive must round-trip through the real Gateway and app-server.
// The fixture tests transport/state, not image recognition or model judgment.
await runE2E(import.meta.url, {
  testId: 'studio-image-goal-archive-recovery', tier: 'full-integration',
  modelPolicy: 'model-independent HTTP/SSE input and lifecycle verification', retainSuccessLogs: true,
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'workflow-recovery' });
  const projectPath = resolve(workspace, 'project');
  const recoveryPath = process.platform === 'win32' ? resolve(workspace, 'recovery') : projectPath;
  const profile = context.pathInState('profile');
  await mkdir(projectPath); await mkdir(profile);
  let initialGoalToolSeen = false;
  const model = await startApprovalModelFixture(context, { responseSteps: ({ body }) => {
    if (JSON.stringify(body.messages).includes('INITIAL_GOAL_PROTOCOL') && !body.messages.some(message => message.role === 'tool')) {
      assert.ok(body.tools.some(tool => tool.function?.name === 'update_goal'), 'Initial goal must expose its update tool in the first model request');
      initialGoalToolSeen = true;
      return [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'complete-fixture-goal', type: 'function', function: {
        name: 'update_goal', arguments: JSON.stringify({ status: 'complete' }),
      } }] } }, { finishReason: 'tool_calls' }];
    }
    return [{ delta: { role: 'assistant', content: 'WORKFLOW_REPLY' } }, { finishReason: 'stop' }];
  } });
  const settingsFile = await context.writeStateJson('profile/settings.json', { active_provider: 'fixture', providers: {
    fixture: { api_format: 'openai_chat_completions', endpoint: model.baseUrl, default_model: 'fixture',
      context_window_tokens: 128000, max_output_tokens: 1024, output_headroom_tokens: 8192, no_proxy: true, max_retries: 0 },
  } });
  await context.writeStateJson('profile/credentials.json', { fixture: { type: 'api', key: 'synthetic-workflow-fixture' } });
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Workflow host', transport: 'local',
    command: process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder'), workspace, settingsFile }]);
  const gateway = await startGateway(context, { workspace, serversFile, auth: true, env: { KCODER_CONFIG_DIR: profile,
    ...(process.platform === 'win32' ? { KCODER_STUDIO_APP_SERVER_IDLE_MS: '800' } : {}),
  } });
  const chromium = await startChromium(context);
  let stage = 'login';
  const wire = [];
  const errors = [];
  let socketId = 0;
  const openPage = async () => {
    const view = await chromium.newPersistentPage();
    await observeProjectConnections(view, gateway);
    await view.setViewportSize({ width: 1440, height: 960 });
    view.on('pageerror', error => errors.push({ stage, message: error.message }));
    view.on('response', response => { if (response.status() >= 400) errors.push({ stage, status: response.status(), path: new URL(response.url()).pathname }); });
    view.on('websocket', socket => {
      const id = ++socketId;
      const turnStarts = new Set();
      const record = (direction, event) => {
        try {
          const frame = JSON.parse(String(event.payload));
          if (direction === 'sent' && ['turn/start', 'thread/goal/set'].includes(frame.method)) turnStarts.add(frame.id);
          const startReply = direction === 'received' && turnStarts.delete(frame.id);
          const turnError = startReply ? frame.error : frame.method === 'turn/completed' ? frame.params?.error : undefined;
          wire.push({ at: Date.now(), stage, socket: id, direction, id: frame.id, method: frame.method,
            errorCode: frame.error?.code ?? turnError?.code,
            turnError: typeof turnError?.message === 'string' ? context.redactText(turnError.message).slice(0, 240) : undefined,
            resultKeys: frame.result ? Object.keys(frame.result) : undefined });
          if (wire.length > 500) wire.shift();
        } catch {}
      };
      socket.on('framesent', event => record('sent', event));
      socket.on('framereceived', event => record('received', event));
    });
    return view;
  };
  let page = await openPage();
  let moved = false;
  const currentTaskId = () => new URL(page.url()).searchParams.get('taskId');
  const threadIdFor = taskId => {
    assert.ok(taskId?.startsWith('kcoder:local:'));
    return taskId.slice('kcoder:local:'.length);
  };
  const openGoalRpc = async () => {
    const rpc = await openPageGatewayRpc(context, page, gateway, 'close workspace Goal RPC', {
      open: (url, options) => {
        const target = new URL(url);
        target.searchParams.set('workspace', projectPath);
        return openRpc(target.toString(), options);
      },
    });
    await rpc.request('initialize', {
      protocolVersion: '2026-07-27',
      clientInfo: { name: 'studio-workflow-recovery', version: '1' },
    });
    return rpc;
  };
  const withGoalMutation = async (threadId, mutate) => {
    const viewUrl = page.url();
    const rpc = await openGoalRpc();
    // Release the browser view before the authorized test client owns the thread.
    await page.close();
    try {
      const result = await waitFor(async () => {
        try {
          await rpc.request('thread/resume', { threadId }, 3000);
          return { value: await mutate(rpc) };
        } catch (error) {
          // This broker rejection confirms the request was not forwarded.
          if (error.message !== 'thread is already active in another Gateway client') throw error;
          return false;
        }
      }, 10000, 'the Gateway to release the closed browser conversation', 100, context.abortSignal);
      return result.value;
    } finally {
      await closeRpcAndWait(rpc);
      page = await openPage();
      await page.goto(viewUrl);
    }
  };
  const project = () => page.getByTestId('project-item').filter({ hasText: 'Workflow project' }).first();
  const goalStatus = () => page.getByTestId('composer-status-trigger-goal');
  const clearVisibleGoal = async () => {
    const trigger = goalStatus();
    await trigger.waitFor({ timeout: 30000 });
    if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
    await page.getByTestId('clear-goal-button').click();
    await trigger.waitFor({ state: 'detached', timeout: 30000 });
  };
  const expand = async () => { const toggle = project().getByTestId('project-item-button'); if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click(); };
  const settle = async count => {
    await page.waitForFunction(count => [...document.querySelectorAll('[data-testid="message-assistant"]')].filter(node => node.textContent.includes('WORKFLOW_REPLY')).length === count && !document.querySelector('[data-testid="pause-response-button"]'), count, { timeout: 45000 });
  };
  const input = async text => {
    const editor = page.getByTestId('chat-message-input');
    await page.waitForFunction(() => document.querySelector('[data-testid="chat-message-input"]')?.getAttribute('contenteditable') === 'true');
    await editor.click(); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.insertText(text);
    assert.equal((await editor.innerText()).trim(), text, 'Typed draft must remain in the composer');
  };
  const attach = async () => {
    await page.getByTestId('add-context-button').click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('attach-files-button').click();
    await (await chooser).setFiles({ name: 'only-image.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64') });
    await page.getByTestId('attachment-badge').first().waitFor({ timeout: 30000 });
    await page.waitForFunction(() => !document.querySelector('[data-testid="uploading-attachment-badge"]'));
  };
  try {
    await page.goto(gateway.baseUrl);
    await page.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([page.waitForURL(url => !url.pathname.startsWith('/login')), page.locator('button[type="submit"]').click()]);
    await page.getByTestId('desktop-sidebar').waitFor({ timeout: 30000 });
    stage = 'register-project';
    await addLocalProject(page, projectPath, 'Workflow project');
    stage = 'image-only-first';
    await project().getByTestId('project-new-conversation-button').click();
    await attach();
    assert.equal((await page.getByTestId('chat-message-input').innerText()).trim(), '');
    await page.getByTestId('send-message-button').click();
    await settle(1);
    const taskId = currentTaskId();
    const threadId = threadIdFor(taskId);
    const hasImage = request => request.messages.some(message => message.role === 'user' && Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));
    assert.ok(model.requests.some(hasImage), 'Image must reach the provider as an image block');
    stage = 'image-only-followup';
    await attach(); await page.getByTestId('send-message-button').click(); await settle(2);
    assert.ok(model.requests.at(-1).messages.filter(message => message.role === 'user').at(-1).content.some(part => part.type === 'image_url'));
    stage = 'text-after-image';
    await input('TEXT_AFTER_IMAGE'); await page.getByTestId('send-message-button').click(); await settle(3);
    stage = 'goal-clear';
    await withGoalMutation(threadId, rpc => rpc.request('thread/goal/set', {
      threadId, objective: 'Goal deletion fixture', status: 'active',
    }));
    await clearVisibleGoal();
    const verifyGoalRpc = await openGoalRpc();
    assert.equal((await verifyGoalRpc.request('thread/goal/get', { threadId })).goal, null);
    await closeRpcAndWait(verifyGoalRpc);
    await page.reload(); await page.getByTestId('message-user').filter({ hasText: 'TEXT_AFTER_IMAGE' }).waitFor({ timeout: 30000 });
    assert.equal(await goalStatus().count(), 0);
    stage = 'settings-unarchive';
    await expand();
    await page.getByTestId(`runtime-local-task-row-${taskId}`).hover();
    await page.getByTestId(`runtime-local-task-archive-${taskId}`).click();
    await page.getByTestId('settings-button').click();
    await page.getByTestId('settings-menu-button').click();
    await page.getByTestId('settings-nav-archived-conversations').click();
    const archivedTask = `local-${taskId}`.replace(/[^a-zA-Z0-9_-]/g, '-');
    const unarchive = page.getByTestId(`archived-unarchive-button-${archivedTask}`);
    await unarchive.click({ timeout: 30000 });
    await page.getByTestId('archived-unarchive-success').waitFor({ timeout: 30000 });
    await unarchive.waitFor({ state: 'detached', timeout: 30000 });
    await page.getByTestId('settings-back-button').click();
    await project().waitFor({ timeout: 30000 }); await expand();
    await page.getByTestId(`runtime-local-task-row-${taskId}`).click({ timeout: 30000 });
    await page.getByTestId('message-user').filter({ hasText: 'TEXT_AFTER_IMAGE' }).waitFor({ timeout: 30000 });
    assert.equal(currentTaskId(), taskId, 'Restore must open the original conversation');
    stage = 'creation-failure-retry';
    // Windows retains the working directory of the app-server serving the original thread.
    let recovery = project();
    if (recoveryPath !== projectPath) {
      await mkdir(recoveryPath);
      recovery = await addLocalProject(page, recoveryPath, 'Recovery project');
    }
    await recovery.getByTestId('project-new-conversation-button').click();
    await input('FAIL_BEFORE_CREATE');
    await holdProjectDirectory(page, recoveryPath, context.abortSignal); moved = true;
    const requestsBeforeFailure = model.requests.length;
    await page.getByTestId('send-message-button').click();
    const failedCreation = page.locator('[data-testid^="runtime-task-creation-error-"]').first();
    await failedCreation.waitFor({ timeout: 30000 });
    assert.ok(wire.some(call => call.direction === 'sent' && call.method === 'thread/start'));
    assert.ok(!wire.some(call => call.stage === stage && call.direction === 'sent' && call.method === 'thread/start'),
      'The absent workspace must fail before the browser submits a creation request');
    await rename(`${recoveryPath}.held`, recoveryPath); moved = false;
    const query = failedCreation.getByRole('button', { name: /^(查询创建状态|Check creation status)$/ });
    const canQuery = (await query.count()) > 0;
    if (canQuery && await query.isDisabled()) {
      // An unavailable workspace cannot reconcile yet. Reload below must retain the draft.
      assert.match(await failedCreation.getByTestId('failed-task-target-health').innerText(),
        /不可用|离线|未连接|unavailable|offline/i);
    } else if (canQuery) {
      await query.click({ timeout: 30000 });
      await failedCreation.getByText(/^(创建结果尚未确认|暂时无法核对原操作|The creation result is still unknown|The original operation could not be checked)/)
        .waitFor({ timeout: 30000 });
    }
    assert.equal(model.requests.length, requestsBeforeFailure, 'Creation reconciliation must not submit a model turn');
    await page.reload();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="chat-message-input"]')?.textContent.trim() === 'FAIL_BEFORE_CREATE',
    undefined, { timeout: 30000 });
    await input('RECOVERED_AFTER_CREATE_FAILURE');
    await page.getByTestId('send-message-button').click(); await settle(1);
    assert.notEqual(currentTaskId(), taskId);
    const recoveredId = currentTaskId();
    stage = 'initial-goal-completion';
    await project().getByTestId('project-new-conversation-button').click();
    await input('/goal INITIAL_GOAL_PROTOCOL');
    await page.getByTestId('send-message-button').click();
    await page.getByTestId('goal-draft-pill').waitFor({ timeout: 10000 });
    await page.getByTestId('send-message-button').click();
    await page.waitForFunction(previous => {
      const id = new URL(location.href).searchParams.get('taskId');
      return id?.startsWith('kcoder:local:') && id !== previous;
    }, recoveredId, { timeout: 30000 });
    const goalTaskId = currentTaskId();
    const goalRpc = await openGoalRpc();
    const readGoal = async taskId => (await goalRpc.request('thread/goal/get', { threadId: threadIdFor(taskId) })).goal;
    await waitFor(async () => (await readGoal(goalTaskId))?.status === 'complete', 30000, 'the original initial Goal to complete', 100, context.abortSignal);
    await goalStatus().waitFor({ state: 'detached', timeout: 30000 });
    assert.ok(initialGoalToolSeen);
    stage = 'initial-goal-pro-delete';
    await project().getByTestId('project-new-conversation-button').click();
    await input('/goal-pro STRICT_GOAL_DELETE_FIXTURE');
    await page.getByTestId('send-message-button').click();
    await page.getByTestId('goal-draft-pill').waitFor({ timeout: 10000 });
    await page.getByTestId('send-message-button').click();
    await page.waitForFunction(previous => {
      const id = new URL(location.href).searchParams.get('taskId');
      return id?.startsWith('kcoder:local:') && id !== previous;
    }, goalTaskId, { timeout: 30000 });
    const strictTaskId = currentTaskId();
    const strictGoal = await waitFor(() => readGoal(strictTaskId), 30000, 'the original strict Goal', 100, context.abortSignal);
    assert.equal(strictGoal.mode, 'strict');
    assert.equal(strictGoal.objective, 'STRICT_GOAL_DELETE_FIXTURE');
    await page.getByText('[goal_auto_continuation_limit] Automatic goal continuation stopped (limit: 8).', { exact: false })
      .first().waitFor({ state: 'visible', timeout: 30000 });
    assert.equal((await readGoal(strictTaskId)).status, 'active');
    await closeRpcAndWait(goalRpc);
    const strictThreadId = threadIdFor(strictTaskId);
    await assert.rejects(withGoalMutation(strictThreadId, rpc => rpc.request('thread/goal/set', {
      threadId: strictThreadId, objective: strictGoal.objective, mode: 'strict', status: 'complete',
    })), /strict goal completion must pass the update_goal verifier gate/);
    await clearVisibleGoal();
    const finalGoalRpc = await openGoalRpc();
    assert.equal((await finalGoalRpc.request('thread/goal/get', { threadId: strictThreadId })).goal, null);
    await page.screenshot({ path: context.pathInArtifacts('workflow-recovered.png') });
    return { imageOnlyFirst: true, imageOnlyFollowup: true, providerReceivedImages: true, goalClear: true,
      initialGoalToolSeen, initialGoalCompleted: true, initialGoalPro: true, goalProDefaultContinuationLimit: true,
      goalProClear: true, strictGatePreserved: true,
      settingsUnarchive: true, failedCreationRetry: true, requests: model.requests.length };
  } catch (error) {
    await context.writeArtifactJson('failure.json', { stage, error: error.message, body: await page.locator('body').innerText(), wire, errors });
    await page.screenshot({ path: context.pathInArtifacts('failure.png') });
    throw error;
  } finally {
    if (moved) await rename(`${recoveryPath}.held`, recoveryPath);
  }
});
