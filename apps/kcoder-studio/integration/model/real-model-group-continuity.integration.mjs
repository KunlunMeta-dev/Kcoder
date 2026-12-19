import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerStdioClient, waitForStdioChildClose } from '../../e2e/harness/app-server-stdio.mjs';
import { prepareIsolatedRealModelConfig, realModelPreflight } from '../../e2e/harness/real-model.mjs';
import { liveModelRequestPath, startLiveModelObserver } from '../../e2e/harness/live-model-observer.mjs';
import { runIntegration } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';
import { meetingCoverage } from '../../e2e/suites/model/group-chat-plan/room-session.mjs';
import { capabilities, exerciseDiscussion, participants, readHistory, verifyRoomSelection } from './group-continuity.mjs';

await runIntegration(import.meta.url, {
  testId: 'real-model-group-continuity',
  tier: 'credentialed-integration',
  modelPolicy: 'real-model-required',
}, async context => {
  const formal = process.env.KCODER_E2E_VARIANT_ID === 'formal-decision';
  const ordered = process.env.KCODER_E2E_VARIANT_ID === 'dependent-tasks';
  const compareRecorder = process.env.KCODER_E2E_VARIANT_ID === 'record-compare';
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'group-continuity' });
  const model = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE || 'kunlunmeta', { cwd: workspace });
  const { configDir, settingsFile } = await prepareIsolatedRealModelConfig(context, model, { credentialSource: 'environment-only' });
  const settings = JSON.parse(await readFile(settingsFile, 'utf8'));
  const provider = settings.providers[model.provider];
  const credential = process.env.KCODER_E2E_MODEL_CREDENTIAL_ENV;
  assert.ok(model.credentialEnv.includes(credential) && process.env[credential], 'missing approved credential environment');
  assert.equal(provider.api_format, 'anthropic_messages');
  const limit = provider.models?.[model.model]?.max_output_tokens ?? provider.max_output_tokens;
  assert.ok(Number.isSafeInteger(limit) && limit > 0);
  const forwarded = [];
  // One room call can involve several provider steps (work plan, tool result,
  // final submission). The transport budget must include those continuations.
  const maxRequests = formal ? 120 : compareRecorder ? 4 : 8;
  const observer = await startLiveModelObserver(context, provider.endpoint, maxRequests, {
    allowedPaths: [liveModelRequestPath(provider.endpoint, provider.api_format)],
    upstreamHeaders: { 'x-api-key': process.env[credential] },
    // A healthy stream can last longer than the idle budget. The call and
    // the whole meeting still have absolute deadlines independent of progress.
    requestTimeoutMs: 360_000,
    anthropicProgressTimeoutMs: 120_000,
    observeTiming: true,
    observeGroupPlan: formal,
    beforeForward({ model: selected, bodyBytes, outputTokenLimit }) {
      assert.equal(selected, model.model);
      assert.ok(bodyBytes < 384 * 1024 && outputTokenLimit > 0 && outputTokenLimit <= limit);
      forwarded.push({ startMs: Math.round(performance.now()), inFlightBefore: forwarded.length - observer.observations.length });
    },
  });
  if (compareRecorder) {
    const { compareRecordGeneration } = await import('./record-generation.mjs');
    return compareRecordGeneration(context, observer, model.model, limit);
  }
  Object.assign(provider, { endpoint: observer.endpoint, credential_env: [credential], no_proxy: true, discover_models: false });
  const config = await context.writeStateJson('real-model-config/settings.json', {
    ...settings, model: model.model, group_chat: { enabled: true, auto_adopt_decisions: formal }, max_retries: 0,
    auto_memory_enabled: false, session_memory: { enabled: false },
  }, 0o400);
  await context.writeStateJson('real-model-config/trusted-folders.json', { trusted: [workspace], never: [] }, 0o400);
  const env = context.isolatedEnvironment({ KCODER_CONFIG_DIR: configDir, KCODER_MAX_RETRIES: '0',
    [credential]: observer.forwardToken });
  const deadline = Date.now() + (formal ? 1_200_000 : 360_000);
  let current;
  const facts = { calls: [], model: model.model, maxRequests, outcomes: [] };
  async function start(label) {
    const child = context.spawnOwned(label, model.kcoderBin, ['--cwd', workspace, '--settings-file', config, 'app-server'],
      { cwd: workspace, env, stdin: 'pipe' });
    const rpc = new AppServerStdioClient(label, child, { notificationHistoryLimit: 4096 });
    context.addCleanup('close ' + label, () => rpc.closeReader());
    current = { child, rpc };
    const result = await call('initialize', { protocolVersion: '2026-07-27',
      clientInfo: { name: label, version: '1' }, capabilities: { experimental: capabilities } });
    for (const flag of Object.keys(capabilities)) assert.equal(result.capabilities.experimental[flag], true, flag);
  }
  async function call(method, params) {
    const { result, error } = await current.rpc.request(method, params, 25_000);
    if (error) throw new Error(method + ' failed: ' + (error.message?.match(/^GROUP_CHAT_[A-Z_]+$/)?.[0] ?? error.code));
    return result;
  }
  async function stop() {
    current.child.stdin.end();
    assert.equal((await waitForStdioChildClose(current.child, 15_000, 'owned meeting server')).code, 0);
  }
  async function decide(members) {
    let room;
    const events = new Map();
    members[1].role = 'devils_advocate';
    members.push({ ...members[0], displayName: 'Recorder', role: 'recorder' });
    const draft = {
      charter: {
        topic: '培训教室选址',
        background: '实际到场37人，必须保证每人有座且不得拆班。预算硬上限850元。甲室32座、租金600元，乙室40座、租金740元，丙室60座、租金910元。没有其他费用，不允许预订，不操作文件。',
        goal: '仅以所给资料决定唯一合规教室，写清名称、容量、租金、空余座位和剩余预算的精确数字。说明另两间不合规的原因、交付检查和人数变动时停止条件。先独立提案，交叉复核，不重复发言。达成结论后请收敛成可核对的短方案并复核通过后定稿，不实际预订。',
      },
      members, author: 0, language: 'zh-CN', budget: { discussionMessages: 6 }, webEnabled: false,
    };
    const validation = await call('group/validate', draft);
    assert.deepEqual(validation.errors, []);
    ({ room } = await call('group/create', { clientRequestId: randomUUID(), decisionPolicyV2: true, draft }));
    assert.equal(room.policy.autoAdoptDecisions, true);
    assert.equal(room.budget.totalTokens ?? null, null);
    await call('group/start', { roomId: room.roomId, expectedSequence: room.lastSequence });
    let finalized;
    let pending = [];
    while (Date.now() < deadline && !context.abortSignal.aborted) {
      room = await readHistory(call, room.roomId, events);
      if (room.phase === 'finalized') {
        events.clear();
        room = await readHistory(call, room.roomId, events);
      }
      const rows = [...events.values()];
      const coverage = meetingCoverage(rows);
      const settled = new Set(rows.filter(e => e.kind === 'CallSettled').map(e => e.payload.callId));
      pending = rows.filter(e => e.kind === 'CallStarted' && !settled.has(e.payload.callId))
        .map(e => e.payload.purpose.type);
      const state = {
        phase: room.phase, paused: room.paused, lastSequence: room.lastSequence, coverage, pending,
        planVersion: room.plan?.version, actionCount: room.plan?.actions?.length ?? 0,
        requestsSent: forwarded.length, maxRequests,
        timings: rows.filter(e => e.kind === 'CallSettled').map(({ sequence, payload: p }) => ({
          sequence, purpose: p.purpose?.type, durationMs: p.durationMs, outcome: p.outcome,
          source: p.submission?.sourceSequence, through: p.submission?.coversThroughSequence,
        })),
        calls: rows.filter(e => e.kind === 'CallSettled').map(({ payload: p }) =>
          [p.purpose?.type, p.outcome, p.submission?.type, p.providerFailure ?? null]),
      };
      await context.writeProgressJson('decision.json', state);
      assert.ok(!observer.observations.some(row => row.request > maxRequests), 'test transport budget exhausted');
      assert.ok(!room.paused && room.phase !== 'closed', 'the meeting stopped without a decision');
      if (room.phase === 'finalized' && !coverage.active && !coverage.missing) {
        if (finalized === room.lastSequence) {
          const plan = room.plan.markdown;
          const { version, sha256, actions, conclusion, audits } = room.plan;
          // Preserve the actual reviewed answer even when a content assertion
          // fails. Only retain the audit bindings needed to inspect this fixture.
          await context.writeArtifactJson('reviewed-decision.json', {
            phase: room.phase, lastSequence: room.lastSequence, coverage,
            plan: { version, sha256, markdown: plan, conclusion, actions: actions ?? [],
              audits: audits.map(({ memberId, report }) => ({ memberId, report: {
                planVersion: report.planVersion, planSha256: report.planSha256, faithful: report.faithful,
              } })) },
          });
          const checks = verifyRoomSelection(room, coverage);
          await context.writeArtifactJson('decision.json', { ...state, checks, plan, conclusion: room.plan.conclusion });
          assert.ok(state.calls.filter(row => row[2] === 'proposal').length >= 2);
          await stop();
          await observer.stop();
          assert.ok(observer.observations.length > 0 && observer.observations.every(r =>
            r.status === 200 && r.stopReason && r.anthropicMessageStop && !r.providerStreamError));
          return { ...state, checks, reviewed: true, requests: observer.observations.length };
        }
        finalized = room.lastSequence;
      }
      await delay(1000, undefined, { signal: context.abortSignal });
    }
    assert.fail(`meeting did not finish in phase ${room.phase} with pending calls ${pending.join(', ') || 'none'}`);
  }
  try {
    await start('group-ordinary');
    if (formal) return await decide(participants(model));
    const result = await exerciseDiscussion({
      call, model, ordered, facts, deadline, signal: context.abortSignal,
      progress: value => context.writeProgressJson('group.json', value),
      async restart() {
        await stop();
        await start('group-restarted');
      },
    });
    await stop();
    await observer.stop();
    assert.equal(observer.observations.length, ordered ? 2 : 5, 'each member must run exactly once per question');
    assert.ok(observer.observations.every(row => row.status === 200 && row.stopReason === 'end_turn' &&
      row.anthropicMessageStop && !row.providerStreamError));
    return { ...result, overlappingProviderCalls: forwarded.some(row => row.inFlightBefore > 0) };
  } finally {
    await observer.stop();
    await context.writeArtifactJson('group-progress.json', { ...facts, forwarded, requests: observer.observations });
  }
});
