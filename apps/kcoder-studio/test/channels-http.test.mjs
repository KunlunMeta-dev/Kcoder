import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelRuntime } from '../../kcoder-channel-host/src/channels/runtime.mjs';
import { createChannelsHttpHandler } from '../src/channels-http.mjs';
import { createChannelsController } from '../src/channels-controller.mjs';
import { WEIXIN_CONNECTION_REASON_CODES } from '../../kcoder-channel-host/src/adapters/weixin.mjs';

function fixture(t, accountPrincipal = () => undefined) {
  const directory = mkdtempSync(join(tmpdir(), 'channel-http-'));
  const runtime = new ChannelRuntime({ directory, tasks: { run: async () => {}, recover: async () => ({ state: 'unknown' }) } });
  t.after(async () => { await runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  const validated = [], resolved = [];
  const descriptions = [];
  const controller = { runtime, validateTarget: async target => validated.push(target), bindingChanged: async () => {},
    activeInput: () => null,
    describeTarget: async target => { descriptions.push(target); return { title: 'Original task title' }; } };
  const handler = createChannelsHttpHandler({ controller,
    targetLabel: id => `Computer ${id}`,
    requestBody: async request => JSON.stringify(request.body), requireSameOriginMutation: request => request.sameOrigin !== false,
    jsonResponse: (response, status, body) => Object.assign(response, { status, body }),
    resolveTarget: async (target, context) => {
      resolved.push(context);
      const accountPrincipalId = accountPrincipal();
      return { ...target, loginOwner: 'private-target-login-owner', ...(accountPrincipalId ? { accountPrincipalId } : {}) };
    },
  });
  async function call(body, options = {}) {
    const response = {};
    await handler({ request: { method: 'POST', body, ...options }, response, pathname: '/api/channels', session: 'authenticated-session', loginOwner: 'owner' });
    return response;
  }
  return { runtime, handler, call, validated, resolved, controller, descriptions };
}
const configured = { id: 'bot', platform: 'qq', label: 'Test bot', configuration: { appId: 'fixture-app' } };
const event = { platform: 'qq', eventId: 'observed', conversationId: 'chat', senderId: 'user', text: 'private-input' };

test('the task inbox keeps claimed but unadmitted input queued and fences original sources by scope', async t => {
  let principal = 'private-original-principal';
  const { runtime: { store }, handler, controller, descriptions } = fixture(t, () => principal);
  store.saveConnection(configured, { appSecret: 'FIXTURE_SECRET' });
  const target = { serverId: 'local', workspacePath: '/project', threadId: 'owned-thread',
    loginOwner: 'private-target-login-owner', accountPrincipalId: principal };
  const chat = store.observeChat('bot', event);
  store.bind(chat.id, target, 0);
  const input = store.receive('bot', { ...event, receivedAtMs: 42, replyRef: 'PRIVATE_REFERENCE' });
  const id = `channel-${input.id}`;
  let changes = 0, current = true;
  store.onChanged = () => changes++;
  const read = async (fields = {}) => {
    const response = {};
    const query = new URLSearchParams({ serverId: target.serverId, workspacePath: target.workspacePath,
      threadId: target.threadId, clientMessageId: id, ...fields });
    await handler({ request: { method: 'GET', url: `/api/channels/inbox?${query}` }, response,
      pathname: '/api/channels/inbox', session: 'current-account', authorizeInbox: async () => current });
    return response;
  };
  assert.equal(store.claimInput(input.id), true);
  assert.equal(store.claimInput(input.id), false);
  assert.equal(changes, 0, 'claiming the same queued projection does not invalidate it');
  const waiting = await read();
  assert.deepEqual(waiting.body.items, [{ id, platform: 'qq', preview: 'private-input', receivedAtMs: 42, state: 'queued' }]);
  assert.equal(waiting.body.active, null);
  assert.deepEqual(waiting.body.sources, []);
  assert.equal(JSON.stringify(waiting.body).includes('PRIVATE_REFERENCE'), false);
  assert.equal(JSON.stringify(waiting.body).includes('private-target-login-owner'), false);
  assert.equal(JSON.stringify(waiting.body).includes(principal), false);

  store.recordAcceptance(input.id, { id: 'native-turn' });
  store.recordAcceptance(input.id, { id: 'native-turn' });
  assert.equal(changes, 1, 'only the authoritative acceptance publishes a new queue phase');
  controller.activeInput = scope => scope.threadId === 'owned-thread' && scope.workspacePath === '/project'
    ? { id, turnId: 'native-turn' } : null;
  assert.deepEqual((await read()).body.active, { id, turnId: 'native-turn' });
  assert.equal((await read()).body.items[0].state, 'running');

  controller.activeInput = () => null;
  store.settleInput(input.id, 'completed', { turnId: 'native-turn' });
  assert.deepEqual((await read()).body, { version: 1, items: [], sources: [{ id, platform: 'qq' }], hasMore: false, active: null });
  const reads = descriptions.length;
  assert.deepEqual((await read({ workspacePath: '/other-project' })).body.sources, []);
  assert.deepEqual((await read({ threadId: 'other-thread' })).body.sources, []);
  principal = 'private-replacement-principal';
  assert.deepEqual((await read()).body.sources, [], 'switching the remote account in the same browser session cannot show the old source');
  principal = target.accountPrincipalId;
  assert.equal(descriptions.length, reads, 'empty foreign projections need no Native request');

  controller.describeTarget = async () => { current = false; return {}; };
  assert.deepEqual((await read()).body, { code: 'CHANNEL_TASK_TARGET_UNAVAILABLE' });
});

test('the scoped inbox limits the list and candidate lookups without writing the ledger', async t => {
  const { runtime: { store }, handler } = fixture(t);
  store.saveConnection(configured, { appSecret: 'FIXTURE_SECRET' });
  const target = { serverId: 'local', workspacePath: '/project', threadId: 'owned-thread', loginOwner: 'private-target-login-owner' };
  store.bind(store.observeChat('bot', event).id, target, 0);
  for (let i = 0; i < 34; i++) store.receive('bot', { ...event, eventId: `queued-${i}`, text: '🌱'.repeat(300) });
  const query = new URLSearchParams({ serverId: target.serverId, workspacePath: target.workspacePath, threadId: target.threadId });
  const read = async () => {
    const response = {};
    await handler({ request: { method: 'GET', url: `/api/channels/inbox?${query}` }, response,
      pathname: '/api/channels/inbox', authorizeInbox: async () => true });
    return response;
  };
  const before = store.db.prepare('SELECT total_changes() AS count').get().count;
  const result = await read();
  assert.equal(result.body.items.length, 32);
  assert.equal(result.body.items[0].preview, '🌱'.repeat(80));
  assert.equal(result.body.hasMore, true);
  for (let i = 0; i <= 40; i++) query.append('clientMessageId', `channel-${'f'.repeat(64)}`);
  assert.equal((await read()).status, 400);
  assert.equal(store.db.prepare('SELECT total_changes() AS count').get().count, before);
});

test('the authenticated Gateway can bind an observed chat directly without channel grants or signatures', async t => {
  const { runtime, call, validated, resolved } = fixture(t);
  runtime.store.saveConnection(configured, { appSecret: 'FIXTURE_SECRET' });
  const chat = runtime.store.observeChat('bot', event);
  const target = { serverId: 'local', workspacePath: '/project', threadId: 'original-task' };
  const response = await call({ action: 'bind', chatId: chat.id, target, expectedBindingRevision: 0 });
  assert.equal(response.status, 200); assert.deepEqual(response.body.target, target);
  assert.equal(validated.length, 1); assert.equal(resolved[0].session, 'authenticated-session');
  assert.equal(JSON.stringify(response.body).includes('private-target-login-owner'), false);
  assert.equal(runtime.store.binding(chat.id).target.threadId, 'original-task');
  assert.equal((await call({ action: 'unbind', chatId: chat.id, expectedBindingRevision: response.body.revision })).status, 200);
  assert.equal(runtime.store.binding(chat.id), null);
});

test('a stale browser cannot replace or remove another client\'s newer chat binding', async t => {
  const { runtime, call } = fixture(t);
  runtime.store.saveConnection(configured, { appSecret: 'FIXTURE_SECRET' });
  const chat = runtime.store.observeChat('bot', event);
  const target = { serverId: 'local', workspacePath: '/project', threadId: 'first-task' };
  const first = await call({ action: 'bind', chatId: chat.id, target, expectedBindingRevision: 0 });
  assert.equal(first.status, 200);
  const replaced = await call({ action: 'bind', chatId: chat.id, target: { ...target, threadId: 'second-task' }, expectedBindingRevision: first.body.revision });
  assert.equal(replaced.status, 200);
  const stale = await call({ action: 'unbind', chatId: chat.id, expectedBindingRevision: first.body.revision });
  assert.equal(stale.body.code, 'CHANNEL_BINDING_CHANGED');
  assert.equal(runtime.store.binding(chat.id).target.threadId, 'second-task');
});

test('inventory exposes bounded human message previews, excluding credentials and SDK context fields', async t => {
  const { runtime, handler } = fixture(t);
  runtime.store.saveConnection(configured, { appSecret: 'FIXTURE_SECRET' });
  runtime.store.observeChat('bot', { ...event, replyRef: 'PRIVATE_REPLY_REF', contextToken: 'PRIVATE_TOKEN', raw: { secret: 'PRIVATE_ENVELOPE' } });
  runtime.store.putContext('bot', 'reply-context', { contextToken: 'FIXTURE_CONTEXT' });
  const response = {};
  await handler({ request: { method: 'GET' }, response, pathname: '/api/channels' });
  assert.equal(response.status, 200); assert.equal(response.body.connections[0].hasCredential, true);
  assert.equal(response.body.chats[0].lastMessage.text, 'private-input');
  for (const privateValue of ['FIXTURE_SECRET', 'FIXTURE_CONTEXT', 'PRIVATE_REPLY_REF', 'PRIVATE_TOKEN', 'PRIVATE_ENVELOPE']) assert.equal(JSON.stringify(response.body).includes(privateValue), false);
});

test('renames are revision checked and do not restart connected workers or change their credentials', async t => {
  const { runtime, call } = fixture(t);
  const saved = runtime.store.saveConnection({ ...configured, enabled: true }, { appSecret: 'PRESERVED' });
  const chat = runtime.store.observeChat('bot', event);
  const response = await call({ action: 'rename_connection', connectionId: 'bot', label: 'Human readable bot', expectedRevision: saved.revision });
  assert.equal(response.status, 200); assert.equal(response.body.enabled, true);
  assert.equal(runtime.store.credentials('bot').appSecret, 'PRESERVED');
  assert.equal((await call({ action: 'rename_connection', connectionId: 'bot', label: 'stale', expectedRevision: saved.revision })).status, 409);
  assert.equal((await call({ action: 'rename_chat', chatId: chat.id, alias: 'My phone', expectedAliasRevision: 0 })).body.alias, 'My phone');
  assert.equal((await call({ action: 'rename_chat', chatId: chat.id, alias: 'stale', expectedAliasRevision: 0 })).status, 409);
  assert.equal((await call({ action: 'rename_connection', connectionId: 'bot', label: 'No', expectedRevision: response.body.revision }, { sameOrigin: false })).status, 403);
});

test('chat details read at most three Inbox messages and resolve only the authorized original target on demand', async t => {
  const { runtime, handler, descriptions } = fixture(t);
  runtime.store.saveConnection(configured, { appSecret: 'PRIVATE_CREDENTIAL' });
  let input;
  for (let n = 0; n < 5; n++) input = runtime.store.receive('bot', { ...event, eventId: `message-${n}`, text: `input ${n}`, receivedAtMs: n + 1,
    replyRef: 'PRIVATE_REPLY', attachments: [{ kind: 'file', filename: 'report.txt', mediaId: 'PRIVATE_MEDIA' }] });
  runtime.store.bind(input.chatId, { serverId: 'local', workspacePath: '/owned/project', threadId: 'original', loginOwner: 'private-target-login-owner' }, 0);
  const inventory = {}; await handler({ request: { method: 'GET' }, response: inventory, pathname: '/api/channels' });
  assert.equal(descriptions.length, 0);
  const response = {}; await handler({ request: { method: 'GET', url: `/api/channels?chatId=${input.chatId}` }, response, pathname: '/api/channels', session: 'current', loginOwner: 'owner' });
  assert.equal(response.status, 200); assert.equal(response.body.bindingInfo.title, 'Original task title');
  assert.equal(response.body.bindingInfo.serverLabel, 'Computer local');
  assert.deepEqual(response.body.messages.map(message => message.text), ['input 4', 'input 3', 'input 2']);
  assert.equal(descriptions[0].workspacePath, '/owned/project');
  for (const secret of ['PRIVATE_CREDENTIAL', 'PRIVATE_REPLY', 'PRIVATE_MEDIA', 'private-target-login-owner']) assert.equal(JSON.stringify(response.body).includes(secret), false);
});

test('a changed binding or target login cannot publish a stale or foreign task title', async t => {
  const { runtime, handler, controller, descriptions } = fixture(t);
  runtime.store.saveConnection(configured, { appSecret: 'secret' });
  const chat = runtime.store.observeChat('bot', event);
  runtime.store.bind(chat.id, { serverId: 'local', threadId: 'foreign', loginOwner: 'another-account' }, 0);
  const read = async () => {
    const response = {}; await handler({ request: { method: 'GET', url: `/api/channels?chatId=${chat.id}` }, response, pathname: '/api/channels', loginOwner: 'owner' }); return response;
  };
  assert.equal((await read()).body.bindingInfo.status, 'unavailable'); assert.equal(descriptions.length, 0);
  runtime.store.bind(chat.id, { serverId: 'local', threadId: 'original', loginOwner: 'private-target-login-owner' }, 1);
  controller.describeTarget = async () => {
    runtime.store.unbind(chat.id, 2); return { title: 'STALE_PRIVATE_TITLE' };
  };
  const changed = await read(); assert.equal(changed.status, 409); assert.equal(changed.body.code, 'CHANNEL_BINDING_CHANGED');
  assert.equal(JSON.stringify(changed.body).includes('STALE_PRIVATE_TITLE'), false);
});

test('origin rejection and stale revisions cannot modify platform credentials', async t => {
  const { runtime, call } = fixture(t);
  assert.equal((await call({ action: 'save', connection: configured }, { sameOrigin: false })).status, 403);
  assert.deepEqual(runtime.store.connections(), []);
  runtime.store.saveConnection(configured, { appSecret: 'ORIGINAL' });
  const stale = await call({ action: 'save', connection: { ...configured, label: 'Changed' },
    credentials: { appSecret: 'REPLACEMENT' }, expectedRevision: 0 });
  assert.equal(stale.body.code, 'CHANNEL_CONNECTION_STATE_CHANGED');
  assert.deepEqual(runtime.store.credentials('bot'), { appSecret: 'ORIGINAL' });
});

test('one Gateway setting controls all client mirrors and requires a same-origin boolean update', async t => {
  const { runtime, call, handler } = fixture(t);
  const response = {};
  await handler({ request: { method: 'GET' }, response, pathname: '/api/channels' });
  assert.equal(response.body.settings.mirrorClientTurns, false);
  assert.equal(response.body.settings.toolRestrictions.enabled, true);
  assert.equal((await call({ action: 'settings', settings: { mirrorClientTurns: true } }, { sameOrigin: false })).status, 403);
  for (const settings of [{ mirrorClientTurns: 'true' }, { mirrorClientTurns: true, secret: 'no' }, null])
    assert.deepEqual((await call({ action: 'settings', settings })).body, { code: 'CHANNEL_SETTINGS_INVALID' });
  assert.equal((await call({ action: 'settings', settings: { mirrorClientTurns: true } })).body.mirrorClientTurns, true);
  assert.equal(runtime.store.settings().mirrorClientTurns, true);
  await call({ action: 'settings', settings: { mirrorClientTurns: false } });
  assert.equal(runtime.store.settings().mirrorClientTurns, false);
});

test('a settings commit receipt loss stays unknown over HTTP without replaying the mutation or exposing its cause', async t => {
  const { runtime, call, handler, controller } = fixture(t);
  let bindingChanges = 0;
  controller.bindingChanged = async () => { bindingChanges++; };
  const exec = runtime.store.db.exec.bind(runtime.store.db);
  const commit = t.mock.method(runtime.store.db, 'exec', sql => {
    exec(sql);
    if (sql === 'COMMIT') throw new Error('PRIVATE_COMMIT_PATH_CANARY');
  });
  const response = await call({ action: 'settings', settings: { mirrorClientTurns: true } });
  commit.mock.restore();
  assert.equal(response.status, 409);
  assert.deepEqual(response.body, { code: 'CHANNEL_SETTINGS_PUBLICATION_UNCONFIRMED', externalOutcome: 'unknown' });
  assert.equal(bindingChanges, 0);
  assert.equal(JSON.stringify(response.body).includes('CANARY'), false);
  const publication = runtime.store.mirrorPublication();
  assert.equal(publication.enabled, true);
  const observation = {};
  await handler({ request: { method: 'GET' }, response: observation, pathname: '/api/channels' });
  assert.equal(observation.body.settings.mirrorClientTurns, true);
  assert.deepEqual(Object.keys(observation.body.settings).sort(), ['mirrorClientTurns', 'toolRestrictions']);
  assert.equal(JSON.stringify(observation.body).includes(publication.generation), false);
  assert.equal(bindingChanges, 0, 'GET observes the file without retrying settings or starting mirror sync');
  assert.deepEqual(runtime.store.mirrorPublication(), publication);
  const retry = await call({ action: 'settings', settings: { mirrorClientTurns: true } });
  assert.equal(retry.status, 200);
  assert.equal(bindingChanges, 1);
  assert.deepEqual(runtime.store.mirrorPublication(), publication);
});

test('a real mirror watch failure after settings publication reports unknown without replaying settings', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'channel-settings-watch-'));
  let selections = 0;
  const controller = createChannelsController({ directory,
    selectBroker: async () => { selections++; throw new Error('PRIVATE_BROKER_PATH_CANARY'); },
    workerFactory: () => ({ async start() {}, async stop() {}, connectionState: () => 'connected' }),
  });
  t.after(async () => { await controller.close(); rmSync(directory, { recursive: true, force: true }); });
  const { runtime } = controller;
  runtime.store.saveConnection(configured, { appSecret: 'PRIVATE_CREDENTIAL_CANARY' });
  const chat = runtime.store.observeChat('bot', { ...event, botId: 'fixture-app' });
  runtime.bind(chat.id, { serverId: 'local', threadId: 'original', loginOwner: 'owner' });
  await runtime.connect('bot');
  const handler = createChannelsHttpHandler({ controller,
    requestBody: async request => JSON.stringify(request.body), requireSameOriginMutation: () => true,
    jsonResponse: (response, status, body) => Object.assign(response, { status, body }), resolveTarget: async target => target,
  });
  const response = {};
  await handler({ request: { method: 'POST', body: { action: 'settings', settings: { mirrorClientTurns: true } } }, response, pathname: '/api/channels' });
  assert.equal(runtime.store.settings().mirrorClientTurns, true);
  assert.equal(selections, 1);
  assert.equal(response.status, 409);
  assert.deepEqual(response.body, { code: 'CHANNEL_SETTINGS_PUBLICATION_UNCONFIRMED', externalOutcome: 'unknown' });
  assert.equal(JSON.stringify(response.body).includes('CANARY'), false);
});

test('inventory exposes only an approved ingress reason from the current connection worker and generation', async t => {
  const { runtime, handler } = fixture(t);
  const current = runtime.store.saveConnection(configured, { appSecret: 'PRIVATE_CREDENTIAL_CANARY' });
  let reason = 'CHANNEL_INGRESS_FAILED';
  const worker = { connection: current, generation: 1, connectionState: () => 'connected', connectionFailureReason: () => reason, stop: async () => {} };
  runtime.workers.set('bot', worker);
  const read = async () => {
    const response = {}; await handler({ request: { method: 'GET' }, response, pathname: '/api/channels' }); return response;
  };
  const approved = await read();
  assert.equal(approved.body.connections[0].state, 'connected');
  assert.equal(approved.body.connections[0].reasonCode, 'CHANNEL_INGRESS_FAILED');
  assert.equal(JSON.stringify(approved.body).includes('PRIVATE_CREDENTIAL_CANARY'), false);
  reason = 'PRIVATE_REASON_CANARY';
  assert.equal((await read()).body.connections[0].reasonCode, undefined);
  assert.equal(JSON.stringify((await read()).body).includes('PRIVATE_REASON_CANARY'), false);
  reason = 'CHANNEL_INGRESS_FAILED';
  worker.connection = { ...current, configuration: { appId: 'different-actor' } };
  assert.equal((await read()).body.connections[0].reasonCode, undefined);
  worker.connection = current;
  worker.connectionFailureReason = () => { worker.generation++; return reason; };
  assert.equal((await read()).body.connections[0].reasonCode, undefined);
});

test('inventory retains every published finite Weixin reason and still drops an SDK canary', async t => {
  const { runtime, handler } = fixture(t);
  const current = runtime.store.saveConnection({ id: 'weixin', platform: 'weixin', label: 'Weixin', configuration: { accountId: 'fixture-account' } }, { botToken: 'PRIVATE_TOKEN_CANARY' });
  let reason;
  runtime.workers.set('weixin', { connection: current, generation: 1, connectionState: () => 'connected', connectionFailureReason: () => reason, stop: async () => {} });
  for (reason of [...WEIXIN_CONNECTION_REASON_CODES, 'PRIVATE_REASON_CANARY']) {
    const response = {}; await handler({ request: { method: 'GET' }, response, pathname: '/api/channels' });
    assert.equal(response.body.connections[0].reasonCode, reason === 'PRIVATE_REASON_CANARY' ? undefined : reason);
    assert.equal(response.body.connections[0].state, 'connected');
    assert.equal(JSON.stringify(response.body).includes('CANARY'), false);
  }
});
