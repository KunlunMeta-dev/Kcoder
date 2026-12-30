import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { KUNLUN_FIXTURE_USERNAME, startKunlunKbFixture } from '../../e2e/harness/kunlun-kb-fixture.mjs';
import { startLiveModelObserver } from '../../e2e/harness/live-model-observer.mjs';
import { prepareIsolatedRealModelConfig, realModelPreflight } from '../../e2e/harness/real-model.mjs';
import { gatewayRpcUrl, initializeRpc, isTurnCompletion, openRpc } from '../../e2e/harness/rpc.mjs';
import { runIntegration } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

await runIntegration(import.meta.url, {
  testId: 'real-model-knowledge-hub-citation', tier: 'real-model-credentialed',
  modelPolicy: 'One turn with a real provider and an owned synthetic handbook, at most four requests of 1536 output tokens, no retries.',
}, async context => {
  const model = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE || 'kunlunmeta');
  const isolated = await prepareIsolatedRealModelConfig(context, model);
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  const deployed = process.env.KCODER_E2E_LIVE_KNOWLEDGE === '1';
  const password = deployed ? process.env.KH_LIVE_PASSWORD : randomBytes(24).toString('hex');
  assert.ok(password, 'the selected knowledge server needs a test credential');
  context.registerSecret(password);
  const fixture = deployed ? null : await startKunlunKbFixture(context, { password });
  const baseUrl = deployed ? process.env.KH_LIVE_URL : fixture.baseUrl;
  if (fixture) assert.equal(baseUrl, `http://127.0.0.1:${fixture.port}`);
  const username = deployed ? process.env.KH_LIVE_USER : KUNLUN_FIXTURE_USERNAME;
  const kbId = deployed ? process.env.KH_LIVE_KB_ID : 'kb-handbook';
  const docId = deployed ? process.env.KH_LIVE_DOC_ID : 'doc-vpn';
  assert.ok(baseUrl && username && kbId && docId, 'supply the test server and the owned handbook and document IDs');
  const outputLimit = 1536;
  let firstToolList;
  const observer = await startLiveModelObserver(context, model.providerConfig.endpoint, 4, {
    requestTimeoutMs: 60000,
    observeKnowledgeTool: true,
    beforeForward({ model: requestedModel, outputTokenLimit, exposedToolNames, knowledgeSourceHints }) {
      assert.equal(requestedModel, model.model);
      assert.ok(outputTokenLimit > 0 && outputTokenLimit <= outputLimit);
      firstToolList ??= {
        attached: exposedToolNames.filter(name => name === 'LocalKnowledgeSearch').length,
        legacyAttached: exposedToolNames.includes('KnowledgeServer'),
        sourceHints: knowledgeSourceHints,
      };
    },
  });
  const provider = { ...model.providerConfig, endpoint: observer.endpoint, no_proxy: true,
    discover_models: false, max_output_tokens: outputLimit, output_headroom_tokens: outputLimit,
    models: { [model.model]: { ...model.providerConfig.models?.[model.model],
      max_output_tokens: outputLimit, output_headroom_tokens: outputLimit } } };
  const settingsFile = await context.writeStateJson('real-model-config/settings.json', {
    active_provider: model.provider, providers: { [model.provider]: provider },
    // Only the run-owned loopback handbook permits unattended search. Deployed servers retain approval.
    permission_mode: 'ask', ...(fixture ? { allowed_tools: ['local_knowledge_search'] } : {}),
    max_retries: 0, max_tokens: outputLimit, max_duration_secs: 180, tools: { profile: 'full', studio: { kcoder: ['read', 'glob', 'Wiki', 'WikiManage'] } },
    auto_memory_enabled: false, auto_tool_memory_enabled: false, session_memory: { enabled: false },
  }, 0o400);
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'knowledge', label: 'Knowledge test',
    transport: 'local', runtime: 'kcoder', command: model.kcoderBin, workspace, settingsFile }]);
  const credentialEnv = Object.fromEntries(model.credentialEnv.filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const gateway = await startGateway(context, { workspace, serversFile, kcoderBin: model.kcoderBin,
    env: { KCODER_CONFIG_DIR: isolated.configDir, ...credentialEnv } });
  const url = new URL(gatewayRpcUrl(gateway, 'knowledge', await waitForGatewayRpcToken(context, gateway)));
  url.searchParams.set('workspace', workspace);
  const rpc = await openRpc(url.href);
  context.addCleanup('close Knowledge Hub model RPC', () => rpc.close());
  const flags = { studioWorkModesV1: true, knowledgeHubV1: true, knowledgeHubAgentToolV1: true };
  const hello = await initializeRpc(rpc, 'knowledge-model', flags);
  for (const key of Object.keys(flags)) assert.equal(hello.capabilities.experimental[key], true);
  const { connection } = await rpc.request('knowledgeHub/account/login', {
    baseUrl, username, password,
  });
  const { connectionId, activeWorkspaceId: workspaceId } = connection;
  context.addCleanup('end the owned knowledge server session', () => rpc.request('knowledgeHub/account/logout', { connectionId }));
  const { thread } = await rpc.request('thread/start', { cwd: workspace, studioWorkMode: 'kcoder' });
  await rpc.request('thread/metadata/update', { threadId: thread.id,
    knowledgeHubSelection: [{ connectionId, workspaceId, kbIds: [kbId] }] });
  const { turn } = await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text:
    'According to the selected Engineering Handbook, when does IT open employee VPN accounts? Consult the handbook, answer in one sentence and cite the exact source handle supplied with the supporting passage.' }] });
  const completed = await rpc.waitFor(m => isTurnCompletion(m, thread.id, turn.id), 185000, 'handbook answer');
  await context.writeArtifactJson('handbook-turn.json', {
    status: completed.params.turn.status,
    firstToolList,
    requests: observer.observations.map(({ status, request, error, model, stopReason, outputTokenLimit, tools }) =>
      ({ status, request, error, model, stopReason, maxOutput: outputTokenLimit, tools: tools.map(tool => tool.name) })),
    fixtureSearchRequests: fixture?.requests.filter(row => row.path.endsWith('/search')).length,
    errors: rpc.messages().filter(row => row.method === 'error').map(row => ({
      code: row.params?.error?.code, category: row.params?.error?.category,
    })),
  });
  assert.equal(completed.params.turn.status, 'completed');
  assert.deepEqual(firstToolList, { attached: 1, legacyAttached: false,
    sourceHints: { selectedServer: true, personalWiki: true } },
  'the first provider request must describe the selected server knowledge tool and distinguish the personal Wiki');
  const history = await rpc.request('thread/read', { threadId: thread.id, limit: 32 });
  const answer = history.messages.filter(m => m.role === 'assistant' && (!m.turnId || m.turnId === turn.id)).at(-1)?.content ?? '';
  assert.match(answer, /first (?:working|business|work) day/i);
  const handle = answer.match(/kh1:(?:[A-Za-z0-9_-]+:){4}[A-Za-z0-9_-]+/g)
    ?.find(value => value.startsWith(`kh1:${connectionId}:${workspaceId}:${kbId}:${docId}:`));
  assert.ok(handle, 'the final answer must cite the selected VPN document');
  assert.ok(observer.observations.some(row => row.tools.some(tool => tool.name === 'LocalKnowledgeSearch' && tool.valid)),
    'the live provider must call LocalKnowledgeSearch');
  assert.ok(!observer.observations.some(row => row.tools.some(tool => ['ToolSearch', 'ToolExecute'].includes(tool.name))),
    'the selected knowledge base must be accessible without a discovery step');
  if (fixture) assert.ok(fixture.requests.some(row => row.method === 'POST' && row.path === '/api/v1/search' && row.status === 200),
    'the target must have searched the owned knowledge server');
  const resolved = await rpc.request('knowledgeHub/citation/resolve', { handle });
  assert.equal(resolved.available, true);
  assert.equal(resolved.citation.docId, docId);
  assert.equal(resolved.citation.kbId, kbId);
  assert.match(resolved.citation.excerpt, /opens VPN accounts on the first working day/i);
  return { provider: model.provider, model: model.model, requests: observer.observations.length,
    server: deployed ? 'deployment' : 'fixture', firstToolList, selectedKnowledgeBase: kbId,
    resolvedDocument: resolved.citation.docId, resolvedChunk: resolved.citation.chunkId };
});
