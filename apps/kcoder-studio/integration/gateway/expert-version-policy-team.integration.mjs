import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../e2e/harness/approval-model.mjs';
import { startGateway } from '../../e2e/harness/gateway.mjs';
import { login } from '../../e2e/harness/http.mjs';
import { closeRpcAndWait, gatewayRpcUrl, openRpc } from '../../e2e/harness/rpc.mjs';
import { repoRoot, requireExecutable, runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

const expertId = 'personal.owned-policy-expert';
const peerId = 'personal.owned-team-peer';
const teamId = 'personal.owned-policy-team';
const expertMetadata = 'x-kcoder-expert';
const response = 'Owned expert policy result';
const capabilities = { experimental: { agentDefinitionsV1: true, agentDefinitionManagementV1: true,
  agentTurnConfigurationV1: true, threadCreationReceiptsV1: true } };

await runIntegration(import.meta.url, {
  testId: 'expert-version-archive-tool-policy-and-team-workspace-storage', tier: 'full-integration',
  modelPolicy: 'Owned Native and Gateway against deterministic loopback SSE. Exact tool advertisement, version ownership, history recovery and team member persistence. No tool execution, model behavior evaluation, external network or team scheduling.',
}, async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN ?? resolve(repoRoot, 'target/debug/kcoder'), 'owned Native CLI');
  if (process.env.KCODER_E2E_KCODER_BIN_SHA256) {
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(binary)) hash.update(bytes);
    assert.equal(hash.digest('hex'), process.env.KCODER_E2E_KCODER_BIN_SHA256, 'Native test image must match its pin');
  }
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'expert-policy-home' });
  const { path: otherWorkspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'expert-policy-other' });
  let releaseOriginal = false;
  const model = await startApprovalModelFixture(context, { responseSteps: ({ requestNumber }) => [
    { ready: () => requestNumber !== 1 || releaseOriginal, delta: { role: 'assistant', content: response }, finishReason: 'stop' },
  ] });
  const profile = context.pathInState('profile');
  const settingsFile = await context.writeStateJson('profile/settings.json', {
    active_provider: 'fixture', model: 'expert-fixture', max_retries: 0, credential_store: 'file',
    tools: { profile: 'full', studio: { kcoder: ['read', 'write'] } },
    memory: { observer_mode: 'disabled', structured_enabled: false, legacy_prompt_enabled: false }, session_memory: { enabled: false },
    integrations: { office: { enabled: false }, connectivity: { enabled: false }, services: { enabled: false } },
    providers: { fixture: { api_format: 'openai_chat_completions', endpoint: model.baseUrl, default_model: 'expert-fixture',
      authentication: { mode: 'none' }, discover_models: false, no_proxy: true, context_window_tokens: 128000,
      output_headroom_tokens: 1024, max_output_tokens: 128, request_timeout_secs: 25 } },
  });
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Owned expert policy target', transport: 'local', command: binary, workspace, settingsFile }]);
  const options = { auth: true, workspace, serversFile, kcoderBin: binary, env: {
    KCODER_CONFIG_DIR: profile, KCODER_NATIVE_CONNECTIVITY_BINDING_V1: Buffer.from('{}').toString('base64url'),
  } };
  const gateway = await startGateway(context, { ...options, label: 'expert-policy-gateway' });
  const connect = async (owner, label, path) => {
    const cookie = await login(owner.baseUrl, owner.authToken);
    context.registerSecret(cookie);
    const address = new URL(gatewayRpcUrl(owner, 'local', 'cookie-auth'));
    address.searchParams.set('workspace', path);
    const rpc = await openRpc(address.href, { headers: { Cookie: cookie, Origin: owner.baseUrl } });
    context.addCleanup(`close ${label}`, () => closeRpcAndWait(rpc));
    const initialized = await rpc.request('initialize', { protocolVersion: '2026-07-27', clientInfo: { name: label, version: '1' }, capabilities });
    assert.equal(initialized.capabilities.experimental.agentDefinitionManagementV1, true);
    assert.equal(initialized.cwd, path);
    return { rpc, scope: await rpc.request('agentDefinitions/scope/read') };
  };
  const home = await connect(gateway, 'expert-policy-original', workspace);
  const other = await connect(gateway, 'expert-policy-other', otherWorkspace);
  assert.equal(home.scope.targetId, other.scope.targetId);
  assert.equal(home.scope.accountId, other.scope.accountId);
  assert.notEqual(home.scope.workspaceId, other.scope.workspaceId);

  let sequence = 0;
  const office = async (client, method, payload, mutation) => {
    const requestId = `owned-expert-policy-${++sequence}`;
    const result = await client.rpc.request(`integrations/assistant/${method}`, { contractVersion: 'parallel-v1',
      requestId, scope: client.scope, timeoutMs: 30000, payload,
      ...(mutation && { operationId: requestId, ...mutation }),
    });
    assert.equal(result.status, 'completed', JSON.stringify(result.error));
    return result.result;
  };
  const definition = (id, title, instructions, tools, metadata) => ({ schemaVersion: 1, id, scope: 'personal', title,
    description: 'Owned expert policy fixture', language: 'en', instructions,
    inputSchema: { type: 'object', ...(metadata && { [expertMetadata]: metadata }) }, skills: [], allowedTools: tools,
    modelSelection: { kind: 'inherit_current' }, outputKinds: ['document'], acceptanceCriteria: ['Observe the owned policy'], externalSend: 'deny' });
  const publish = async (client, value, version, previous) => {
    const { draft } = await office(client, 'saveDraft', { definition: value }, previous
      ? { expectedRevision: String(previous.revision) } : {});
    const { saved } = await office(client, 'saveVersion', { id: value.id, version }, { expectedRevision: String(draft.revision) });
    return { draft, saved, pin: { id: value.id, version, definitionSha256: saved.definitionSha256 } };
  };
  const archived = async client => (await office(client, 'read', { id: expertId, version: '1' })).saved;
  const startThread = (client, label, pin) => client.rpc.request('thread/start', { clientRequestId: label, agentDefinition: pin });
  const startTurn = (client, thread, label) => client.rpc.request('turn/start', { threadId: thread.id,
    clientMessageId: label, input: [{ type: 'text', text: label }] });
  const finishTurn = async (client, thread, turn) => {
    const frame = await client.rpc.waitFor(item => item.method === 'turn/completed' && item.params?.threadId === thread.id
      && item.params?.turnId === turn.id, 30000, 'owned expert turn completed');
    assert.equal(frame.params.turn.status, 'completed', JSON.stringify(frame.params.error));
  };
  const runTurn = async (client, thread, label) => {
    const { turn } = await startTurn(client, thread, label);
    await finishTurn(client, thread, turn);
  };
  const assertProvider = (index, includes, excludes, allow) => {
    const request = model.requests[index];
    assert.ok(request, `missing owned model request ${index}`);
    const body = JSON.stringify(request.messages);
    assert.ok(body.includes(includes));
    assert.equal(body.includes(excludes), false);
    const tools = (request.tools ?? []).map(tool => tool.function?.name ?? tool.name).sort();
    assert.deepEqual(tools, allow);
    return tools;
  };

  const first = await publish(home, definition(expertId, 'Owned Expert R1', 'OWNED_EXPERT_READ_ONLY', ['read']), '1');
  const peer = await publish(home, definition(peerId, 'Owned Second Member', 'OWNED_PEER_INSTRUCTIONS', []), '1');
  const members = [peerId, expertId];
  const team = await publish(home, definition(teamId, 'Owned Team R1', 'OWNED_TEAM_METADATA', [], { kind: 'team', members }), '1');
  const reorderedMembers = [expertId, peerId];
  const teamUpdate = await publish(home, definition(teamId, 'Owned Team R2', 'OWNED_TEAM_METADATA', [],
    { kind: 'team', members: reorderedMembers }), '2', team.draft);
  const empty = await office(other, 'list', { personalOnly: true });
  assert.equal(empty.storageState, 'not_initialized');
  assert.deepEqual(empty.items, []);
  const alien = await publish(other, definition(expertId, 'Owned Isolated Expert', 'OWNED_OTHER_WORKSPACE', []), '1');
  assert.notEqual(first.pin.definitionSha256, alien.pin.definitionSha256);
  assert.deepEqual((await office(other, 'list', { personalOnly: true })).items.map(item => item.definition.id), [expertId]);
  await assert.rejects(startThread(other, 'other-workspace-rejects-home-version', first.pin), /AGENT_DEFINITION_UNAVAILABLE/);

  const { thread: original } = await startThread(home, 'home-original-expert', first.pin);
  const { turn: held } = await startTurn(home, original, 'first-expert-turn-held');
  await waitFor(() => model.requests.length === 1, 15000, 'first original provider request admitted', 40, context.abortSignal);
  const firstTools = assertProvider(0, 'OWNED_EXPERT_READ_ONLY', 'OWNED_EXPERT_WRITE_ONLY', ['read']);
  const second = await publish(home, definition(expertId, 'Owned Expert R2', 'OWNED_EXPERT_WRITE_ONLY', ['write']), '2', first.draft);
  const { thread: current } = await startThread(home, 'home-new-expert', second.pin);
  await runTurn(home, current, 'other-expert-thread-keeps-progress');
  const secondTools = assertProvider(1, 'OWNED_EXPERT_WRITE_ONLY', 'OWNED_EXPERT_READ_ONLY', ['write']);
  assert.equal(model.requestOutcomes[0].closed, false, 'first admitted model response remains held');
  releaseOriginal = true;
  await finishTurn(home, original, held);
  await runTurn(home, original, 'next-original-turn-adopts-current-policy');
  const oldSessionNextTools = assertProvider(2, 'OWNED_EXPERT_WRITE_ONLY', 'OWNED_EXPERT_READ_ONLY', ['write']);
  assert.deepEqual((await home.rpc.request('thread/expert', { threadId: original.id })).expert.definition, first.pin);

  const { saved: retired } = await office(home, 'archive', { id: expertId, version: '1' }, {});
  assert.equal(retired.archived, true);
  assert.deepEqual(await archived(home), { ...first.saved, archived: true });
  await assert.rejects(startThread(home, 'archived-expert-cannot-bind', first.pin), /AGENT_DEFINITION_UNAVAILABLE/);
  const denied = await startTurn(home, original, 'archived-expert-cannot-execute').then(async ({ turn }) => {
    const frame = await home.rpc.waitFor(item => item.method === 'turn/completed' && item.params?.threadId === original.id
      && item.params?.turnId === turn.id, 15000, 'archived expert continuation refusal');
    assert.equal(frame.params.turn.status, 'failed');
    return JSON.stringify(frame.params.error);
  }, error => error.message);
  assert.match(denied, /AGENT_DEFINITION_UNAVAILABLE|CHANNEL_ASSISTANT_VERSION_CHANGED/);
  assert.equal(model.requests.length, 3, 'an archived version never reaches the provider');

  await runTurn(home, current, 'active-version-remains-usable');
  assertProvider(3, 'OWNED_EXPERT_WRITE_ONLY', 'OWNED_EXPERT_READ_ONLY', ['write']);
  const { thread: isolated } = await startThread(other, 'other-workspace-same-expert-id', alien.pin);
  await runTurn(other, isolated, 'isolated-workspace-uses-its-own-policy');
  const otherTools = assertProvider(4, 'OWNED_OTHER_WORKSPACE', 'OWNED_EXPERT_WRITE_ONLY', []);
  assert.equal(model.requests.length, 5);

  await closeRpcAndWait(other.rpc);
  await closeRpcAndWait(home.rpc);
  await context.stopOwned('expert-policy-gateway');
  const restarted = await startGateway(context, { ...options, label: 'expert-policy-cold-gateway' });
  const cold = await connect(restarted, 'expert-policy-cold', workspace);
  assert.deepEqual(await archived(cold), retired);
  const { saved: savedTeam } = await office(cold, 'read', { id: teamId, version: '1' });
  assert.deepEqual(savedTeam, team.saved);
  assert.deepEqual(savedTeam.definition.inputSchema[expertMetadata], { kind: 'team', members });
  const { saved: updatedTeam } = await office(cold, 'read', { id: teamId, version: '2' });
  assert.deepEqual(updatedTeam, teamUpdate.saved);
  assert.deepEqual(updatedTeam.definition.inputSchema[expertMetadata], { kind: 'team', members: reorderedMembers });
  assert.equal((await office(cold, 'read', { id: peerId, version: '1' })).saved.definitionSha256, peer.pin.definitionSha256);
  const history = await cold.rpc.request('thread/read', { threadId: original.id });
  for (const entry of ['first-expert-turn-held', 'next-original-turn-adopts-current-policy', response]) {
    assert.ok(JSON.stringify(history).includes(entry), `historical entry ${entry} must remain readable`);
  }
  assert.equal(model.requests.length, 5, 'cold reads never replay model requests');
  const evidence = { originalTools: firstTools, currentVersionTools: secondTools, oldSessionNextTools, otherWorkspaceTools: otherTools,
    pinnedOriginalVersion: first.pin, activeVersion: second.pin, archivedVersionReadable: true, archivedContinuationRefused: true,
    teamMemberOrderByVersion: { 1: members, 2: reorderedMembers }, teamVersionsReloaded: true,
    sameTargetProjectScopesIsolated: true, historyAfterRestart: true,
    localFixtureRequests: model.requests.length, externalRequests: 0, teamSchedulingTested: false };
  await context.writeArtifactJson('expert-version-policy-team.json', evidence);
  return evidence;
});
