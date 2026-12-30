import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../e2e/harness/approval-model.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { hashHistoryFile } from '../../e2e/harness/migration-large-history.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { repoRoot, requireExecutable, runIntegration } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

const skill = 'owned-longitudinal-skill';
const skillMarker = 'OWNED_LONGITUDINAL_SKILL_BASE';
const memoryMarker = 'OWNED_LONGITUDINAL_MEMORY';
const preferenceMarker = 'OWNED_LONGITUDINAL_PREFERENCE';
const preferenceKey = 'pref.global.longitudinal-format';
const count = (text, marker) => text.split(marker).length - 1;

await runIntegration(import.meta.url, {
  testId: 'evolution-memory-two-restarts', tier: 'full-integration',
  modelPolicy: 'deterministic loopback SSE; real Native feedback and reviewed memory across distinct threads and OS process restarts',
  budgets: { modelRequests: 10, wallClockMs: 180_000 },
}, async context => {
  const defaultBinary = resolve(repoRoot, `target/debug/kcoder${process.platform === 'win32' ? '.exe' : ''}`);
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN ?? defaultBinary, 'Native app-server');
  const binarySha256 = await hashHistoryFile(binary);
  if (process.env.KCODER_E2E_KCODER_BIN_SHA256) assert.equal(binarySha256, process.env.KCODER_E2E_KCODER_BIN_SHA256);
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'memory-restart' });
  const profile = context.pathInState('profile');
  const skillRoot = resolve(profile, 'skills', skill);
  await mkdir(skillRoot, { recursive: true, mode: 0o700 });
  const skillSource = resolve(skillRoot, 'SKILL.md');
  const skillText = `---\nname: ${skill}\ndescription: Owned memory and feedback fixture\n---\n${skillMarker}\n`;
  await writeFile(skillSource, skillText, { mode: 0o600 });
  const model = await startApprovalModelFixture(context, {
    responseSteps: ({ body, requestNumber }) => {
      const index = body.messages.findLastIndex(message => message.role === 'user');
      const latest = JSON.stringify(body.messages[index]?.content ?? '');
      if (latest.includes('OWNED_RATE_SKILL_') && !body.messages.slice(index + 1).some(message => message.role === 'tool')) {
        return [{ delta: { role: 'assistant', tool_calls: [{
          index: 0, id: `owned-rate-${requestNumber}`, type: 'function',
          function: { name: 'Skill', arguments: JSON.stringify({ skill }) },
        }] }, finishReason: 'tool_calls' }];
      }
      return [{ delta: { role: 'assistant', content: 'Owned longitudinal fixture response.' }, finishReason: 'stop' }];
    },
  });
  const settingsFile = await context.writeStateJson('profile/settings.json', {
    active_provider: 'longitudinal-fixture', permission_mode: 'yolo', max_retries: 0,
    knowledge: { enabled: true }, session_memory: { enabled: false },
    integrations: { knowledge: { memory_center_enabled: true, publications_enabled: true } },
    evolution: { enabled: true, mode: 'propose', distill_min_usages: 20 },
    providers: { 'longitudinal-fixture': {
      api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl,
      default_model: 'longitudinal-fixture', context_window_tokens: 128_000, max_output_tokens: 4096,
      output_headroom_tokens: 8192, no_proxy: true, discover_models: false,
    } },
  });
  await context.writeStateJson('profile/credentials.json', {});
  const serversFile = await context.writeStateJson('servers.json', [{
    id: 'local', label: 'Owned memory and evolution', runtime: 'kcoder', transport: 'local', command: binary, workspace, settingsFile,
  }]);
  const processEpochs = [];
  const observations = [];
  const wireObservations = [];
  let current;
  let phase = 'boot';
  const open = async epoch => {
    const label = `longitudinal-gateway-${epoch}`;
    const gateway = await startGateway(context, { label, workspace, serversFile, kcoderBin: binary,
      env: { KCODER_CONFIG_DIR: profile } });
    const token = await waitForGatewayRpcToken(context, gateway);
    const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', token));
    context.addCleanup(`close epoch ${epoch} RPC`, () => closeRpcAndWait(rpc, label));
    await initializeRpc(rpc, label, {
      integrationScopeV1: true, memoryReviewV1: true, integrationOperationReceiptsV1: true, selfEvolutionV1: true,
    });
    const scope = await rpc.request('integrations/scope/read', {});
    const { processId } = await rpc.request('server/resources/read');
    assert.ok(Number.isSafeInteger(processId) && processId > 0);
    assert.ok(!processEpochs.some(previous => previous.nativePid === processId || previous.gatewayPid === gateway.child.pid));
    processEpochs.push({ epoch, gatewayPid: gateway.child.pid, nativePid: processId });
    current = { label, rpc, scope };
  };
  const stop = async () => {
    await closeRpcAndWait(current.rpc, current.label);
    await context.stopOwned(current.label);
  };
  const memoryCall = async (action, payload, { mutation, revision } = {}) => {
    const reply = await current.rpc.request(`integrations/memory/${action}`, {
      contractVersion: 'parallel-v1', requestId: randomUUID(), scope: current.scope, timeoutMs: 10_000, payload,
      ...(mutation ? { operationId: randomUUID() } : {}),
      ...(revision !== undefined ? { expectedRevision: String(revision) } : {}),
    });
    assert.equal(reply.status, 'completed', `${action}: ${reply.error?.code}`);
    return reply.result;
  };
  const listMemory = async () => (await memoryCall('list', { includeCandidates: true })).page.items;
  const listPreferences = () => current.rpc.request('evolution/preference/list', {});
  const observe = async (label, expectedMemory, expectedPreference, { rate = false, reuseThread } = {}) => {
    phase = label;
    const threadId = reuseThread ?? (await current.rpc.request('thread/start', { cwd: workspace })).thread.id;
    const marker = rate ? `OWNED_RATE_SKILL_${label}` : `OWNED_ORDINARY_${label}`;
    const before = model.requests.length;
    const existingEvents = new Set(current.rpc.messages());
    const { turn } = await current.rpc.request('turn/start', {
      threadId, input: [{ type: 'text', text: marker }],
    });
    const terminal = await current.rpc.waitFor(event => !existingEvents.has(event) && event.method === 'turn/completed' &&
      event.params.threadId === threadId && (event.params.turnId ?? event.params.turn?.id) === turn.id, 30_000, label);
    assert.equal(terminal.params.turn?.status ?? terminal.params.status, 'completed');
    assert.equal(model.requests.length - before, rate ? 2 : 1, label);
    assert.equal(observations.some(previous => previous.threadId === threadId), Boolean(reuseThread), 'unexpected Native thread reuse');
    for (const request of model.requests.slice(before)) {
      const system = JSON.stringify(request.messages.filter(message => message.role === 'system'));
      const remainder = JSON.stringify(request.messages.filter(message => message.role !== 'system'));
      const wire = {
        label, memoryInSystem: count(system, memoryMarker), preferenceInSystem: count(system, preferenceMarker),
        otherRoleMarkers: count(remainder, memoryMarker) + count(remainder, preferenceMarker),
        preferenceSection: system.includes('## Self-evolution preferences'),
      };
      wireObservations.push(wire);
      assert.equal(wire.memoryInSystem, Number(expectedMemory), label);
      assert.equal(wire.preferenceInSystem, Number(expectedPreference), label);
      assert.equal(wire.otherRoleMarkers, 0);
      assert.equal(wire.preferenceSection, expectedPreference);
    }
    if (rate) {
      const messages = model.requests.at(-1).messages;
      const tool = messages.find(message => message.role === 'tool');
      assert.ok(JSON.stringify(tool ?? '').includes(`Activated skill: ${skill}`),
        `the real Skill tool did not activate: ${JSON.stringify(tool?.content ?? '').slice(0, 240)}`);
      assert.ok(JSON.stringify(messages).includes(skillMarker), 'the owned skill body must reach the actual follow-up request');
    }
    const read = await current.rpc.request('thread/read', { threadId, limit: 20 });
    assert.ok(read.messages.some(message => message.role === 'assistant'));
    assert.equal(count(JSON.stringify(read.messages), memoryMarker) + count(JSON.stringify(read.messages), preferenceMarker), 0);
    observations.push({ label, threadId, turnId: turn.id, nativeEpoch: processEpochs.at(-1).epoch,
      memoryInSystem: expectedMemory, preferenceInSystem: expectedPreference, actualModelRequests: model.requests.length - before });
    return threadId;
  };
  const readRating = async threadId => {
    const result = await current.rpc.request('evolution/ratings/list', { threadId });
    assert.equal(result.items.length, 1);
    assert.ok(result.items[0].toolCallIds.length > 0);
    assert.equal(result.items[0].targetKeys.length, 1);
    return result.items[0];
  };
  const rate = async (threadId, rating) => {
    const { turnId, toolCallIds } = await readRating(threadId);
    assert.equal((await current.rpc.request('evolution/rate', { threadId, turnId, toolCallIds, rating })).recorded, true);
    assert.equal((await readRating(threadId)).rating, rating);
  };
  const checkLearningProgress = async () => {
    const status = await current.rpc.request('evolution/status', {});
    assert.equal(status.dailyReview.reviewedSessions, 0, 'daily review is opt-in');
    const progress = status.targets.find(row => row.type === 'skill').nextDistillation;
    assert.equal(progress.observations, 2, 'rating a turn again must not add another use');
    assert.equal(progress.requiredObservations, 20, 'an explicit partial threshold is literal');
    const detail = await current.rpc.request('evolution/target/read', { targetKey: progress.targetKey });
    assert.deepEqual(detail.summary.distillation, progress);
  };

  try {
    await open(1);
    const created = (await memoryCall('propose', { proposal: {
      title: 'Owned longitudinal memory', content: `Recall the synthetic reviewed marker ${memoryMarker}.`,
      category: 'preference', origin: 'observer', validUntilMs: null,
      provenance: [{ kind: 'native_user_request', sourceId: 'owned-longitudinal-test', sourceRevision: '1', description: 'Synthetic fixture observation' }],
    } }, { mutation: true })).memory;
    assert.equal(created.reviewStatus, 'candidate');
    assert.equal(created.enabled, false);
    await observe('candidate', false, false);
    const liked = await observe('liked', false, false, { rate: true });
    await rate(liked, 'up');
    const ratedAgain = await observe('rated-again', false, false, { rate: true });
    await rate(ratedAgain, 'up');
    await rate(ratedAgain, 'down');
    await checkLearningProgress();

    const accepted = (await memoryCall('review', { memoryId: created.id, review: { action: 'accept', editedContent: null } },
      { mutation: true, revision: created.revision })).memory;
    assert.equal(accepted.reviewStatus, 'confirmed');
    assert.equal(accepted.enabled, true);
    const initialPreferences = await listPreferences();
    assert.ok(!initialPreferences.items.some(item => item.key === preferenceKey));
    await current.rpc.request('evolution/preference/update', {
      key: preferenceKey, value: `Prefer the synthetic result format ${preferenceMarker}.`, expectedRevision: initialPreferences.revision,
    });
    await observe('accepted', true, true);
    await stop();

    await open(2);
    await checkLearningProgress();
    assert.equal((await listMemory()).find(item => item.id === accepted.id)?.revision, accepted.revision);
    assert.ok((await listPreferences()).items.some(item => item.key === preferenceKey && item.value.includes(preferenceMarker)));
    for (const [threadId, expected] of [[liked, 'up'], [ratedAgain, 'down']]) {
      await current.rpc.request('thread/resume', { threadId });
      assert.equal((await readRating(threadId)).rating, expected);
    }
    const previouslyAccepted = await observe('accepted-after-restart', true, true);
    const disabled = (await memoryCall('setEnabled', { memoryId: accepted.id, enabled: false },
      { mutation: true, revision: accepted.revision })).memory;
    assert.equal(disabled.enabled, false);
    await observe('memory-disabled-only', false, true);
    await memoryCall('forget', { memoryId: disabled.id }, { mutation: true, revision: disabled.revision });
    const beforeDelete = await listPreferences();
    await current.rpc.request('evolution/preference/update', { key: preferenceKey, value: null, expectedRevision: beforeDelete.revision });
    await observe('revoked-in-warm-thread', false, false, { reuseThread: previouslyAccepted });
    await stop();

    await open(3);
    assert.ok(!(await listMemory()).some(item => item.id === accepted.id));
    assert.ok(!(await listPreferences()).items.some(item => item.key === preferenceKey));
    await observe('revoked-after-restart', false, false);
    assert.equal(model.requests.length, 10);
    assert.equal(await readFile(skillSource, 'utf8'), skillText);
    await stop();
    return { binarySha256, processEpochs, observations, ratingsRestored: ['up', 'down'], exactLoopbackModelRequests: 10 };
  } finally {
    await context.writeArtifactJson('evolution-memory-restart.json', { phase, binarySha256, processEpochs, observations, wireObservations,
      modelRequests: model.requests.length });
  }
});
