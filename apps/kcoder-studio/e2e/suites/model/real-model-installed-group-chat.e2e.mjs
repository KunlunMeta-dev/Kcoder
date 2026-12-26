import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs';
import { runE2E } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { writeNativeFixtureSettings } from '../../harness/native-fixture-settings.mjs';
import { waitForStdioChildClose } from '../../harness/app-server-stdio.mjs';
import { realModelPreflight } from '../../harness/real-model.mjs';
import { startSourceDesktop } from '../../harness/source-desktop.mjs';
import { capturePageGatewayRpc, closeRpcAndWait, initializeRpc } from '../../harness/rpc.mjs';
import { createNativeHostPreparationObserver, observeGroupRpc } from '../../harness/group-rpc-observation.mjs';
import { createMeetingProgressRecorder, meetingCoverage, refreshMeetingTranscript,
  registerOwnedMeetingStop, reviewedFinalPlan } from './group-chat-plan/room-session.mjs';

await runE2E(import.meta.url, {
  testId: 'real-model-installed-chat-and-group', tier: 'manual-live', modelPolicy: 'real-model-required',
}, async context => {
  assert.equal(process.platform, 'win32');
  assert.equal(process.env.KCODER_E2E_REAL_MODEL, '1', 'Explicit real-model consent required');
  const root = process.env.KCODER_E2E_PACKAGED_DIR;
  assert.ok(root && isAbsolute(root), 'Pinned Windows package required');
  const credentialName = process.env.KCODER_E2E_MODEL_CREDENTIAL_ENV;
  assert.match(credentialName ?? '', /^[A-Za-z_][A-Za-z0-9_]*$/);
  const secret = process.env[credentialName];
  assert.ok(secret?.trim(), 'Protected test credential required');
  context.registerSecret(secret);
  const credentialEnv = { [credentialName]: secret };
  const binary = join(root, 'resources/bin/kcoder.exe');
  const binarySha256 = createHash('sha256').update(await readFile(binary)).digest('hex');
  assert.equal(binarySha256, process.env.KCODER_E2E_PACKAGED_NATIVE_SHA256);
  const { path: workspace } = await materializeWorkspace(context, 'git-history');
  const profile = context.pathInState('profile');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await writeFile(join(profile, '.env'), '# Owned real-model acceptance; credentials use isolated OS-store identities.\n', { flag: 'wx', mode: 0o600 });
  const endpoint = process.env.KCODER_E2E_MODEL_ENDPOINT;
  const prefix = `owned-live-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const models = process.env.KCODER_E2E_GROUP_MODELS
    ? JSON.parse(process.env.KCODER_E2E_GROUP_MODELS)
    : ['MiniMax-M3.1-Flash', 'deepseek-v4.1-flash-1017', 'qwen3.8-27b'];
  assert.ok(Array.isArray(models) && [3, 4, 5].includes(models.length) && models.every(model =>
    typeof model === 'string' && /^[A-Za-z0-9._/-]{1,128}$/.test(model)), 'Three to five deliberating model selections required');
  const reasoningEffort = process.env.KCODER_E2E_GROUP_REASONING_EFFORT;
  assert.ok(reasoningEffort === undefined || ['low', 'medium', 'high', 'xhigh', 'max'].includes(reasoningEffort),
    'The live test reasoning effort must be explicitly supported');
  const selections = models.map((model, index) => [`${prefix}-member-${index + 1}`, model]);
  const providers = Object.fromEntries(selections.map(([id, model]) => [id, {
    api_format: 'openai_chat_completions', endpoint, default_model: model, credential_env: [credentialName],
    discover_models: false, no_proxy: true, context_window_tokens: 262144,
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    max_output_tokens: 16384, output_headroom_tokens: 16384,
    extra_body: { max_tokens: null, max_completion_tokens: null, max_output_tokens: null,
      chat_template_kwargs: { enable_thinking: false } },
  }]));
  await writeNativeFixtureSettings(context, 'profile/settings.json', {
    active_provider: selections[0][0], max_retries: 0, providers,
    group_chat: { auto_adopt_decisions: true, quiet_countdown_secs: 2, bid_window_secs: 60 },
  }, { binary, workspace });
  const nativeEnv = context.isolatedEnvironment({ ...credentialEnv, KCODER_CONFIG_DIR: profile });
  const storedEnv = context.isolatedEnvironment({ KCODER_CONFIG_DIR: profile });
  for (const [provider] of selections) {
    // Scheduler-owned Core processes do not inherit the UI's temporary environment.
    // Use Native's OS credential store with unique IDs; never copy an existing store.
    context.addCleanup(`remove owned credential ${provider}`, async () => {
      const child = context.spawnCleanupOwned(`logout-${provider}`, binary,
        ['--cwd', workspace, 'auth', 'logout', '--provider', provider], { cwd: workspace, env: storedEnv });
      assert.equal((await waitForStdioChildClose(child, 10_000, 'Owned credential retirement')).code, 0);
    });
    const child = context.spawnOwned(`login-${provider}`, binary,
      ['--cwd', workspace, 'auth', 'login', '--provider', provider, '--store', 'keyring'], { cwd: workspace, env: nativeEnv });
    assert.equal((await waitForStdioChildClose(child, 10_000, 'Owned OS credential preparation')).code, 0,
      'Windows credential store is required; never fall back to plaintext');
  }
  for (const [provider] of selections) await realModelPreflight(provider, {
    cwd: workspace, env: { ...storedEnv, KCODER_E2E_REAL_MODEL: '1', KCODER_E2E_KCODER_BIN: binary,
      KCODER_E2E_ALLOW_INSECURE_REMOTE: process.env.KCODER_E2E_ALLOW_INSECURE_REMOTE },
  });
  const trust = context.spawnOwned('trust-real-model-workspace', binary,
    ['--cwd', workspace, 'trust', 'add', '--path', workspace], { cwd: workspace, env: nativeEnv });
  assert.equal(await new Promise((resolve, reject) => { trust.once('error', reject); trust.once('close', resolve); }), 0);
  const preparation = createNativeHostPreparationObserver();
  context.addCleanup('retain Native preparation diagnosis', () =>
    context.writeArtifactJsonInternal('native-preparation.json', preparation.snapshot()));
  const { page } = await startSourceDesktop(context, {
    label: 'real-model-installed-host', profile, workspace, installedDirectory: root, retireNativeScope: true,
    installedIdentity: { manifestSha256: process.env.KCODER_E2E_PACKAGED_MANIFEST_SHA256,
      hostSha256: process.env.KCODER_E2E_PACKAGED_HOST_SHA256 },
    env: { KCODER_E2E_AUTH_OBSERVE: '1' }, observeOutput: preparation.push,
    ownerLifetimeMs: 30 * 60_000,
  });
  await observeGroupRpc(context, page);
  await expect(page.getByTestId('group-chat-button')).toBeVisible({ timeout: 90_000 });
  const origin = new URL(page.url()).origin;
  await page.evaluate(workspacePath => window.__TAURI_INTERNALS__.invoke('local_executor_request', {
    method: 'runtime.projects.upsert_local', params: {
      projectKey: 'owned-live-model', name: 'Owned live-model acceptance', roots: [workspacePath], deviceId: 'local',
    },
  }), workspace);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const project = page.getByTestId('project-item').filter({ hasText: 'Owned live-model acceptance' }).first();
  await expect(project).toBeVisible({ timeout: 60_000 });
  await project.hover();
  await project.getByTestId('project-new-conversation-button').click();
  const composer = page.getByTestId('chat-message-input');
  await expect(composer).toHaveAttribute('contenteditable', 'true', { timeout: 30_000 });
  const marker = `KCLIVE_${randomUUID().replaceAll('-', '')}`;
  await composer.click();
  await page.keyboard.insertText(`这是隔离测试。不要调用工具，只回复标记 ${marker}，然后写出 17+25 的计算结果。`);
  await expect(page.getByTestId('send-message-button')).toBeEnabled({ timeout: 30_000 });
  const ordinaryStarted = Date.now();
  await page.getByTestId('send-message-button').click();
  const reply = page.getByTestId('message-assistant').filter({ hasText: marker }).last();
  let ordinaryFailure = null;
  try {
    await expect(reply).toBeVisible({ timeout: 60_000 });
    await expect(reply).toContainText('42');
    await context.writeArtifactJson('ordinary-response.json', {
      model: selections[0][1], markerObserved: true, arithmeticCorrect: true, elapsedMs: Date.now() - ordinaryStarted,
    });
  } catch (error) {
    // Keep the original deadline failure while exercising the independent meeting.
    // The existing turn may have executed; never submit it again to obtain a pass.
    ordinaryFailure = error;
    await context.writeArtifactJson('ordinary-response-deadline-failure.json', {
      model: selections[0][1], elapsedMs: Date.now() - ordinaryStarted, deadlineMs: 60_000,
      error: error.message,
    });
  }
  await page.screenshot({ path: context.pathInArtifacts('ordinary-response.png') });
  const open = await capturePageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') });
  let room, rpc;
  const connect = async label => {
    const client = await open(label);
    const initialized = await initializeRpc(client, label, { integrationScopeV1: true, groupChatSetupV1: true,
      groupChatRuntimeV1: true, groupChatArbitrationV1: true, groupChatDecisionPolicyV2: true });
    assert.equal(initialized.capabilities.experimental.groupChatDecisionPolicyV2, true);
    return client;
  };
  rpc = await connect('live-meeting-setup');
  const sharedProvider = process.env.KCODER_E2E_GROUP_SHARED_PROVIDER === '1';
  const members = selections.map(([provider, model], index) => ({
    provider: sharedProvider ? selections[0][0] : provider, model, workMode: 'kcoder',
    displayName: `群员${index + 1}`, ...(index === 1 ? { role: 'devils_advocate' } : {}) }));
  members.push({ ...members[0], displayName: '独立记录员', role: 'recorder' });
  const draft = { charter: { topic: 'Windows 办公文件每日备份小方案',
    background: '两名用户每日新增资料总量100MB。已有外置硬盘和公司NAS，允许Windows自带功能，不购买软件。这里只制订计划，禁止真实文件操作。',
    goal: '独立提案并匿名讨论。选择一个主方案和备选，写明每日操作、恢复验证、风险与回滚。每位成员主动争取一次正式发言，从不同角度核对。材料不足注明假设，不等待补充。达成结论后放弃重复发言。主持人必须收敛成可执行方案，复核通过后定稿。' },
    members, author: 0, language: 'zh-CN', allowMultipleProviders: true, budget: { discussionMessages: 6 } };
  assert.deepEqual((await rpc.request('group/validate', draft)).errors, []);
  room = (await rpc.request('group/create', { clientRequestId: randomUUID(), decisionPolicyV2: true, draft })).room;
  assert.equal(room.budget.totalTokens ?? null, null);
  assert.equal(room.policy.autoAdoptDecisions, true);
  await context.writeArtifactJson('meeting-created.json', { room, sharedProvider, reasoningEffort: reasoningEffort ?? null });
  await closeRpcAndWait(rpc);
  rpc = await connect('live-meeting-runtime');
  room = (await rpc.request('group/read', { roomId: room.roomId, limit: 1 })).room;
  await rpc.request('group/start', { roomId: room.roomId, expectedSequence: room.lastSequence });
  registerOwnedMeetingStop(context, rpc, () => room);
  const events = new Map(), started = Date.now(), deadline = started + 20 * 60_000;
  const recordProgress = createMeetingProgressRecorder(context);
  let cursor = 0, finalSequence = null, ready = false;
  context.addCleanup('retain owned meeting result', () => context.writeArtifactJsonInternal('meeting.json', { room,
    events: [...events.values()], coverage: meetingCoverage([...events.values()]) }));
  while (Date.now() < deadline && !context.abortSignal.aborted) {
    const read = await rpc.request('group/read', { roomId: room.roomId, afterSequence: cursor, limit: 16 }, 45_000);
    room = read.room;
    for (const event of read.events) events.set(event.sequence, event);
    cursor = read.nextAfterSequence;
    if (cursor < read.observedThrough) continue;
    assert.ok(!room.paused, `Meeting paused: ${room.paused}`);
    if (room.phase === 'finalized') room = await refreshMeetingTranscript(rpc, room.roomId, events);
    const coverage = meetingCoverage([...events.values()]);
    await recordProgress({ phase: room.phase, lastSequence: room.lastSequence,
      elapsedMs: Date.now() - started, coverage, members: room.members.map(member => ({
        model: member.profile.modelSelection.model, role: member.profile.role, speakCount: member.speakCount,
      })) });
    if (reviewedFinalPlan(room, coverage)) {
      if (finalSequence === room.lastSequence) { ready = true; break; }
      finalSequence = room.lastSequence;
    } else finalSequence = null;
    await delay(1000, undefined, { signal: context.abortSignal });
  }
  assert.ok(ready, 'Real meeting must finalize the reviewed plan without manual advancement');
  const speakers = room.members.filter(member => member.profile.role !== 'recorder');
  assert.equal(speakers.length, models.length);
  assert.equal(new Set(speakers.map(member => member.profile.memberId)).size, models.length);
  assert.equal(room.members.length, models.length + 1);
  assert.ok(speakers.every(member => member.speakCount > 0), 'Each real model must automatically speak');
  const ordinaryText = await reply.textContent({ timeout: 1000 }).catch(() => '');
  const ordinaryVisible = await reply.isVisible().catch(() => false);
  const functionalResult = { binarySha256, ordinaryReply: ordinaryVisible && ordinaryText.includes(marker) && ordinaryText.includes('42'),
    ordinaryDeadlinePassed: !ordinaryFailure, finalized: room.phase === 'finalized',
    automaticSpeakers: speakers.map(member => ({ model: member.profile.modelSelection.model, speakCount: member.speakCount })),
    meetingElapsedMs: Date.now() - started, tokenBudget: null,
    discussionMessageLimit: 6, limitation: 'Bounded live acceptance room; execution remains a separate user action.' };
  await context.writeArtifactJson('functional-result.json', functionalResult);
  await context.writeArtifactJson('ordinary-response-after-meeting.json', {
    model: selections[0][1], markerObserved: ordinaryText.includes(marker),
    visibleObserved: ordinaryVisible,
    arithmeticCorrect: ordinaryText.includes('42'), originalDeadlinePassed: !ordinaryFailure,
    elapsedMs: Date.now() - ordinaryStarted, observationOnly: true,
  });
  if (functionalResult.ordinaryReply) {
    await page.screenshot({ path: context.pathInArtifacts('ordinary-response-after-meeting.png') });
  }
  await page.getByTestId('group-chat-button').click();
  await page.getByTestId('group-chat-workspace')
    .getByRole('button', { name: draft.charter.topic, exact: true }).click({ timeout: 30_000 });
  await expect(page.getByTestId('group-chat-room')).toHaveAttribute('data-phase', 'finalized', { timeout: 30_000 });
  await page.screenshot({ path: context.pathInArtifacts('meeting-finalized.png') });
  await page.getByTestId('group-chat-tab-consult').click();
  const panel = page.getByTestId('group-chat-consult').filter({ visible: true });
  const recipients = room.members.filter(member => member.profile.role !== 'recorder').slice(0, 2);
  assert.equal(recipients.length, 2);
  for (const question of ['请各说一项本方案的恢复风险。', '接着上一问，怎么验证你刚才提出的风险？']) {
    await panel.getByTestId('group-chat-mention-toggle').click();
    for (const {profile} of recipients) {
      await panel.getByTestId('group-chat-consult-targets')
        .locator('[data-target-member-id="' + profile.memberId + '"]').click();
    }
    await panel.getByTestId('group-chat-consult-input').fill(question);
    await panel.getByTestId('group-chat-consult-submit').click();
    const exchange = panel.getByTestId('group-chat-consult-exchange').filter({has: page.getByText(question, {exact:true})});
    for (const {profile} of recipients) {
      const slot = exchange.locator('[data-member-id="' + profile.memberId + '"]');
      await expect(slot).toHaveCount(1);
      await expect(slot).toHaveAttribute('data-state', 'answered', {timeout:180_000});
      await expect(slot.locator('.group-chat-bubble')).toHaveText(/\S/);
    }
  }
  await page.screenshot({path:context.pathInArtifacts('consultation-follow-up.png')});
  if (ordinaryFailure) throw ordinaryFailure;
  assert.ok(functionalResult.ordinaryReply, 'The original ordinary reply must remain visible');
  return functionalResult;
});
