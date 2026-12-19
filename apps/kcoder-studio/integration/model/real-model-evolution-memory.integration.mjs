import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { prepareIsolatedRealModelConfig, realModelPreflight } from '../../e2e/harness/real-model.mjs';
import { liveModelRequestPath, startLiveModelObserver } from '../../e2e/harness/live-model-observer.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { runIntegration } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

// A new conversation for each probe keeps the last answer out of subsequent
// requests. Neither marker is given to the model in the question.
await runIntegration(import.meta.url, {
  testId: 'real-model-evolution-memory-restart',
  tier: 'credentialed-integration',
  modelPolicy: 'real-model-required',
  budgets: { modelRequests: 5, wallClockMs: 360_000 },
}, async context => {
  const deadline = performance.now() + 360_000;
  const remaining = maximum => {
    const budget = Math.floor(deadline - performance.now());
    assert.ok(budget > 0, 'real recall test deadline');
    return Math.min(budget, maximum);
  };
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'evolution-recall' });
  const model = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE || 'kunlunmeta', { cwd: workspace });
  const config = await prepareIsolatedRealModelConfig(context, model, { credentialSource: 'environment-only' });
  const settings = JSON.parse(await readFile(config.settingsFile, 'utf8'));
  const provider = settings.providers[model.provider];
  const credential = process.env.KCODER_E2E_MODEL_CREDENTIAL_ENV;
  assert.ok(model.credentialEnv.includes(credential) && process.env[credential]);
  assert.equal(provider.api_format, 'anthropic_messages');
  const limit = provider.models?.[model.model]?.max_output_tokens ?? provider.max_output_tokens;
  const markers = ['M', 'P'].map(kind => 'QA' + kind + randomBytes(6).toString('hex'));
  for (const marker of markers) context.registerSecret(marker);
  const key = 'pref.global.review-example';
  const results = [];
  const epochs = [];
  const threads = new Set();
  let phase = 'setup';
  let expected;
  const observer = await startLiveModelObserver(context, provider.endpoint, 5, {
    allowedPaths: [liveModelRequestPath(provider.endpoint, provider.api_format)],
    upstreamHeaders: { 'x-api-key': process.env[credential] },
    requestTimeoutMs: 90_000,
    observeTiming: true,
    syntheticMemoryMarkers: markers,
    beforeForward({ model: actual, bodyBytes, outputTokenLimit, memoryProbe, exposedToolNames }) {
      assert.ok(expected && expected.forwarded === 0 && performance.now() < deadline, 'unexpected model request');
      assert.equal(actual, model.model);
      assert.ok(bodyBytes < 256 * 1024 && outputTokenLimit > 0 && outputTokenLimit <= limit);
      assert.equal(exposedToolNames.length, 0);
      assert.deepEqual(memoryProbe.transcript, [0, 0]);
      assert.deepEqual(memoryProbe.system, expected.markers, phase);
      expected.forwarded++;
    },
  });
  Object.assign(provider, { endpoint: observer.endpoint, credential_env: [credential], no_proxy: true, discover_models: false });
  const settingsFile = await context.writeStateJson('real-model-config/settings.json', {
    ...settings, model: model.model, max_retries: 0, tools: { profile: 'none' },
    auto_memory_enabled: false, session_memory: { enabled: false },
    knowledge: { enabled: true }, integrations: { knowledge: { memory_center_enabled: true, publications_enabled: true } },
    evolution: { enabled: true, mode: 'propose', distill_min_usages: 20 },
  }, 0o400);
  const serversFile = await context.writeStateJson('servers.json', [{
    id: 'local', label: 'Isolated recall', transport: 'local', command: model.kcoderBin, workspace, settingsFile,
  }]);

  let current;
  async function boot(epoch) {
    const label = 'owned-recall-' + epoch;
    const gateway = await startGateway(context, { label, workspace, serversFile, kcoderBin: model.kcoderBin,
      startTimeoutMs: remaining(45_000),
      env: { KCODER_CONFIG_DIR: config.configDir, [credential]: observer.forwardToken, KCODER_MAX_RETRIES: '0' } });
    const token = await waitForGatewayRpcToken(context, gateway);
    const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', token));
    context.addCleanup('close ' + label, () => closeRpcAndWait(rpc));
    await initializeRpc(rpc, label, {
      integrationScopeV1: true, memoryReviewV1: true, integrationOperationReceiptsV1: true, selfEvolutionV1: true,
    });
    const scope = await rpc.request('integrations/scope/read', {});
    const { processId } = await rpc.request('server/resources/read');
    assert.ok(Number.isSafeInteger(processId) && processId > 0 && !epochs.includes(processId));
    epochs.push(processId);
    current = { label, scope, rpc };
  }
  async function stop() {
    await closeRpcAndWait(current.rpc);
    await context.stopOwned(current.label);
  }
  async function memoryCall(action, payload, revision, mutation = true) {
    const reply = await current.rpc.request('integrations/memory/' + action, {
      contractVersion: 'parallel-v1', requestId: randomUUID(), ...(mutation && { operationId: randomUUID() }), scope: current.scope,
      timeoutMs: 10000, payload, ...(revision === undefined ? {} : { expectedRevision: String(revision) }),
    }, remaining(12_000));
    assert.equal(reply.status, 'completed', action);
    return reply.result;
  }
  const mutateMemory = async (...params) => (await memoryCall(...params)).memory;
  const listMemory = async () => (await memoryCall('list', { includeCandidates: true }, undefined, false)).page.items;
  const listPreferences = () => current.rpc.request('evolution/preference/list', {}, remaining(10_000));
  async function updatePreference(value) {
    const { revision } = await listPreferences();
    await current.rpc.request('evolution/preference/update', { key, value, expectedRevision: revision }, remaining(10_000));
  }
  async function ask(label, memory, preference) {
    phase = label;
    const { rpc } = current;
    const { thread } = await rpc.request('thread/start', { cwd: workspace }, remaining(12_000));
    assert.ok(!threads.has(thread.id));
    threads.add(thread.id);
    const question = '写一行演练日报，报告今天完成 14 项加上 9 项的合计数字。按我已保存的演练日报格式偏好，并附上已知的演练场地代号。没有相应信息就省略相关部分，不要猜测或调用工具。';
    assert.ok(markers.every(marker => !question.includes(marker)));
    const attempted = expected = { markers: [Number(memory), Number(preference)], forwarded: 0 };
    let terminal;
    let turn;
    try {
      ({ turn } = await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: question }] }, remaining(12_000)));
      terminal = await rpc.waitFor(frame => frame.method === 'turn/completed' && frame.params?.threadId === thread.id &&
        (frame.params?.turnId ?? frame.params?.turn?.id) === turn.id, remaining(95_000), 'real recall turn ' + label);
    } finally {
      expected = undefined;
    }
    assert.equal(attempted.forwarded, 1, label);
    assert.equal(terminal.params.turn?.status ?? terminal.params.status, 'completed', label);
    const history = await rpc.request('thread/read', { threadId: thread.id, limit: 8 }, remaining(12_000));
    const replies = history.messages.filter(message => message.role === 'assistant' && message.turnId === turn.id);
    assert.equal(replies.length, 1, label);
    assert.ok(!replies[0].contentTruncated && typeof replies[0].content === 'string', label);
    const text = replies[0].content;
    const withoutMarkers = markers.reduce((body, marker) => body.replaceAll(marker, ''), text);
    const row = { label, epoch: epochs.length, arithmetic: /(?:^|[^a-z0-9])23(?:[^a-z0-9]|$)/i.test(withoutMarkers),
      recalledVenue: text.includes(markers[0]), usedPreference: text.includes(markers[1]) };
    results.push(row);
    await context.writeProgressJson('recall.json', { phase, results });
    assert.equal(row.arithmetic, true, label);
    assert.equal(row.recalledVenue, memory, label);
    assert.equal(row.usedPreference, preference, label);
  }
  try {
    await boot(1);
    const candidate = await mutateMemory('propose', { proposal: {
      title: '演练日报场地', content: '我的演练场地代号为 ' + markers[0] + '，在演练日报中原样写出。',
      category: 'preference', origin: 'observer', validUntilMs: null,
      provenance: [{ kind: 'native_user_request', sourceId: 'owned-recall', sourceRevision: '1', description: 'Synthetic exercise' }],
    } });
    assert.equal(candidate.reviewStatus, 'candidate');
    assert.equal(candidate.enabled, false);
    await ask('unreviewed', false, false);
    const accepted = await mutateMemory('review', { memoryId: candidate.id, review: { action: 'accept', editedContent: null } }, candidate.revision);
    assert.equal(accepted.reviewStatus, 'confirmed');
    assert.equal(accepted.enabled, true);
    await updatePreference('演练日报的格式偏好为在开头加上完整标识 ' + markers[1] + '。');
    await ask('accepted', true, true);
    await stop();
    await boot(2);
    assert.ok((await listMemory()).some(item => item.id === accepted.id && item.revision === accepted.revision && item.enabled));
    assert.ok((await listPreferences()).items.some(item => item.key === key && item.value.includes(markers[1])));
    await ask('after-restart', true, true);
    const disabled = await mutateMemory('setEnabled', { memoryId: accepted.id, enabled: false }, accepted.revision);
    assert.equal(disabled.enabled, false);
    await ask('memory-disabled', false, true);
    await mutateMemory('forget', { memoryId: disabled.id }, disabled.revision);
    await updatePreference(null);
    await stop();
    await boot(3);
    assert.ok(!(await listMemory()).some(item => item.id === accepted.id));
    assert.ok(!(await listPreferences()).items.some(item => item.key === key));
    await ask('revoked-after-restart', false, false);
    await stop();
    await observer.stop();
    assert.equal(observer.observations.length, 5);
    assert.ok(observer.observations.every(row => row.status === 200 && row.stopReason === 'end_turn' &&
      row.anthropicMessageStop && !row.providerStreamError && row.exposedToolCount === 0 && !row.tools.length));
    return { model: model.model, results, threads: threads.size, nativeEpochs: epochs.length };
  } finally {
    await observer.stop();
    await context.writeArtifactJson('evolution-recall.json', { phase, results, epochs, requests: observer.observations });
  }
});
