import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { WorkspaceAppServerBroker } from '../workspace-app-server-broker.js';
import { gatewayRequestOutcome, gatewayRequestTimeoutMs } from '../../shared/gatewayRequestDeadline.js';
import {
  KNOWLEDGE_HUB_CHAT_METHODS, KNOWLEDGE_HUB_METHODS, KNOWLEDGE_HUB_SENSITIVE_METHODS,
  KNOWLEDGE_HUB_WRITE_METHODS, isKnowledgeHubMethod, isKnowledgeHubMobileMethod, isUnlistedKnowledgeHubMethod,
  redactKnowledgeHubParams,
} from '../../shared/knowledgeHubMethods.mjs';
import { resourceKeyFromMessage } from '../broker-resource-ownership.js';

const protocolSource = readFileSync(new URL('../../../../crates/kcoder_app_protocol/src/knowledge_hub.rs', import.meta.url), 'utf8');

function rustMethodTable() {
  const constants = new Map([...protocolSource.matchAll(/pub const ([A-Z_]+): &str = "(knowledgeHub\/[^"]+)";/g)]
    .map(([, name, value]) => [name, value]));
  const table = /pub const KNOWLEDGE_HUB_METHODS: &\[\(&str, bool\)\] = &\[([\s\S]*?)\];/.exec(protocolSource)?.[1] ?? '';
  const methods = [...table.matchAll(/knowledge_hub_method::([A-Z_]+), (true|false)/g)]
    .map(([, name, readOnly]) => [constants.get(name), readOnly === 'true']);
  const sensitiveTable = /pub const KNOWLEDGE_HUB_SENSITIVE_METHODS: &\[&str\] = &\[([^\]]*)\]/.exec(protocolSource)?.[1] ?? '';
  const sensitive = [...sensitiveTable.matchAll(/knowledge_hub_method::([A-Z_]+)/g)].map(([, name]) => constants.get(name));
  return { methods, sensitive };
}

test('the Gateway allow-list mirrors the protocol method table and read-only flags', () => {
  const rust = rustMethodTable();
  assert.ok(rust.methods.length >= 37, 'the Rust table must be parsed');
  assert.deepEqual(KNOWLEDGE_HUB_METHODS.map(entry => [...entry]), rust.methods);
  assert.deepEqual([...KNOWLEDGE_HUB_SENSITIVE_METHODS], rust.sensitive);
  for (const [method, readOnly] of KNOWLEDGE_HUB_METHODS) {
    assert.equal(gatewayRequestOutcome(method), readOnly ? 'readOnly' : 'unknown', method);
    assert.ok(gatewayRequestTimeoutMs(method) >= 30_000, method);
  }
  assert.equal(gatewayRequestOutcome('knowledgeHub/doc/upload'), 'unknown');
  assert.equal(gatewayRequestOutcome('knowledgeHub/operation/reconcile'), 'unknown');
  assert.equal(gatewayRequestOutcome('knowledgeHub/operation/list'), 'readOnly');
  assert.equal(isKnowledgeHubMethod('knowledgeHub/doc/move'), false);
  assert.equal(isUnlistedKnowledgeHubMethod('knowledgeHub/doc/move'), true);
  assert.equal(isUnlistedKnowledgeHubMethod('knowledgeHub/operation/progress'), false);
  assert.equal(isUnlistedKnowledgeHubMethod('knowledgeHub/connection/changed'), false);
  assert.equal(isUnlistedKnowledgeHubMethod('knowledge/list'), false);
});

test('sign-in params are redacted entirely, other params stay intact', () => {
  const login = { baseUrl: 'http://kb.test', username: 'alice', password: 'secret-password' };
  assert.equal(redactKnowledgeHubParams('knowledgeHub/account/login', login), '[redacted]');
  assert.equal(JSON.stringify(redactKnowledgeHubParams('knowledgeHub/account/login', login)).includes('alice'), false);
  const list = { connectionId: 'c1', kbId: 'kb' };
  assert.equal(redactKnowledgeHubParams('knowledgeHub/doc/list', list), list);
});

function fixture(t, experimental = { knowledgeHubV1: true }, brokerOptions = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const broker = new WorkspaceAppServerBroker({ child, serverId: 'owned', residentThreads: true,
    ...brokerOptions,
    maxMessageBytes: 1024 * 1024, adapter: { rawPassthrough: true,
      toUpstream: message => ({ upstream: [message], client: [] }),
      fromUpstream: message => ({ upstream: [], client: [message] }) } });
  broker.initializeResponse = { result: { capabilities: { experimental } } };
  t.after(() => broker.clearTransientState());
  const upstream = [];
  child.stdin.on('data', chunk => upstream.push(...chunk.toString().trim().split('\n').map(JSON.parse)));
  const serverMessage = message => child.stdout.write(`${JSON.stringify(message)}\n`);
  const client = (options = {}) => {
    const value = { channel: 'runtime', messages: [], initialized: true, ...options,
      send(message) { this.messages.push(message); return true; }, pause() {}, resume() {}, close() {} };
    broker.attach(value);
    value.initialized = true;
    return value;
  };
  let sequence = 0;
  const send = (owner, method, params = {}) => {
    const id = ++sequence;
    broker.receive(owner, JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return id;
  };
  return { broker, upstream, serverMessage, client, send };
}

test('targets without knowledgeHubV1 and unlisted methods are refused before forwarding', t => {
  const legacy = fixture(t, {});
  const a = legacy.client();
  legacy.send(a, 'knowledgeHub/connection/list');
  assert.equal(legacy.upstream.length, 0);
  assert.match(a.messages.at(-1).error.message, /knowledgeHubV1/);
  const current = fixture(t);
  const b = current.client();
  current.send(b, 'knowledgeHub/doc/move', { connectionId: 'c1' });
  assert.equal(current.upstream.length, 0);
  assert.equal(b.messages.at(-1).error.code, -32601);
  current.send(b, 'knowledgeHub/kb/list', { connectionId: 'c1' });
  assert.equal(current.upstream.at(-1).method, 'knowledgeHub/kb/list');
});

test('management and the new optional request fields require their capability, without blocking older calls', t => {
  const legacy = fixture(t, { knowledgeHubV1: true, knowledgeHubChatV1: true, knowledgeHubWriteV1: true });
  const a = legacy.client();
  for (const [method, params] of [
    ['knowledgeHub/console/read', { action: 'account' }],
    ['knowledgeHub/console/write', { action: 'resetPassword' }],
    ['knowledgeHub/chat/start', { retryMessageId: 'answer' }],
    ['knowledgeHub/kb/create', { workspaceReadable: false }],
    ['knowledgeHub/kb/create', { embeddingModelId: 'embedding' }],
    ['knowledgeHub/kb/create', { chatModelId: 'chat' }],
    ['knowledgeHub/kb/create', { rerankModelId: 'rerank' }],
    ['knowledgeHub/kb/update', { workspaceReadable: true }],
  ]) {
    legacy.send(a, method, params);
    assert.equal(a.messages.at(-1).error.code, -32601);
    assert.match(a.messages.at(-1).error.message, /knowledgeHubConsoleV1/);
  }
  assert.equal(legacy.upstream.length, 0);
  legacy.send(a, 'knowledgeHub/chat/start', { connectionId: 'c1', sessionId: 's1', query: 'q' });
  assert.equal(legacy.upstream.at(-1).method, 'knowledgeHub/chat/start');
  legacy.send(a, 'knowledgeHub/kb/create', { connectionId: 'c1', name: 'new library' });
  assert.equal(legacy.upstream.at(-1).method, 'knowledgeHub/kb/create');

  const current = fixture(t, { knowledgeHubV1: true, knowledgeHubConsoleV1: true });
  const b = current.client();
  current.send(b, 'knowledgeHub/console/read', { connectionId: 'c1', action: 'account' });
  current.send(b, 'knowledgeHub/console/write', { connectionId: 'c1', action: 'updateAccount' });
  assert.deepEqual(current.upstream.map(message => message.method), ['knowledgeHub/console/read', 'knowledgeHub/console/write']);
});

test('Mobile admits only the existing browsing, connection and Q&A methods', t => {
  const f = fixture(t, { knowledgeHubV1: true, knowledgeHubChatV1: true, knowledgeHubConsoleV1: true, knowledgeHubWriteV1: true });
  const mobile = f.client({ knowledgeHubMobile: true });
  for (const method of ['knowledgeHub/console/read', 'knowledgeHub/console/write', 'knowledgeHub/kb/create',
    'knowledgeHub/doc/upload', 'knowledgeHub/doc/move', 'knowledgeHub/chat/event']) {
    assert.equal(isKnowledgeHubMobileMethod(method), false);
    f.send(mobile, method, { connectionId: 'c1', knowledgeHubMobile: false });
    assert.equal(mobile.messages.at(-1).error.code, -32601);
  }
  assert.equal(f.upstream.length, 0);
  f.broker.receive(mobile, JSON.stringify({ jsonrpc: '2.0', method: 'knowledgeHub/chat/start', params: { sessionId: 's1' } }));
  assert.equal(f.upstream.length, 0, 'a notification cannot start a Q&A run');
  f.send(mobile, 'knowledgeHub/doc/list', { connectionId: 'c1' });
  f.send(mobile, 'knowledgeHub/chat/start', { connectionId: 'c1', sessionId: 's1', query: 'q', retryMessageId: 'answer' });
  assert.deepEqual(f.upstream.map(message => message.method), ['knowledgeHub/doc/list', 'knowledgeHub/chat/start']);
});

test('management secrets only travel on the owned request and response', async t => {
  const f = fixture(t, { knowledgeHubV1: true, knowledgeHubConsoleV1: true });
  const owner = f.client(), peer = f.client();
  const log = [];
  t.mock.method(console, 'warn', (...args) => log.push(args));
  t.mock.method(process.stderr, 'write', chunk => { log.push(String(chunk)); return true; });
  const params = { connectionId: 'c1', action: 'resetPassword', input: { body: { newPassword: 'owned-test-request-secret' } } };
  assert.equal(redactKnowledgeHubParams('knowledgeHub/console/write', params), '[redacted]');
  const receipt = { connectionId: 'c1', data: { temporaryPassword: 'owned-test-response-secret' } };
  const localId = f.send(owner, 'knowledgeHub/console/write', params);
  const upstream = f.upstream.at(-1);
  assert.deepEqual(upstream.params, params);
  assert.deepEqual(f.broker.pending.get(upstream.id).params, {});
  f.serverMessage({ jsonrpc: '2.0', id: upstream.id, result: receipt });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(owner.messages.find(message => message.id === localId)?.result, receipt);
  assert.ok(!JSON.stringify(peer.messages).includes('owned-test-response-secret'));
  assert.equal(f.broker.pending.has(upstream.id), false);
  const errorId = f.send(owner, 'knowledgeHub/console/write', params);
  f.serverMessage({ jsonrpc: '2.0', id: f.upstream.at(-1).id, error: { code: -32040, message: 'owned-test-private-error' } });
  await flush();
  assert.equal(owner.messages.find(message => message.id === errorId)?.error.code, -32040);
  assert.doesNotMatch(JSON.stringify(log), /owned-test-(request-secret|response-secret|private-error)/);
  assert.ok(!JSON.stringify(peer.messages).includes('owned-test-private-error'));
});

const DOWNLOAD = 'knowledgeHub/console/read';
const downloadId = '11111111-1111-4111-8111-111111111111';
const downloadScope = { connectionId: 'c1', workspaceId: 'w1', expectedRevision: 1, action: 'download' };
function downloadParams(offset, input = {}, scope = {}) {
  return { ...downloadScope, ...scope, input: { docId: 'doc1', offset, ...(offset ? { downloadId } : {}), ...input } };
}
function downloadResponse(f, offset, total = 3) {
  const request = f.upstream.at(-1);
  f.serverMessage({ jsonrpc: '2.0', id: request.id, result: { connectionId: 'c1', workspaceId: 'w1', connectionRevision: 1,
    data: { downloadId, offset, total, base64: 'eA==' } } });
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('a download continuation is restricted to its original client, connection, document and offset', async t => {
  const f = fixture(t, { knowledgeHubV1: true, knowledgeHubConsoleV1: true });
  const owner = f.client(), peer = f.client();
  f.send(owner, DOWNLOAD, downloadParams(0));
  assert.deepEqual(f.broker.pending.get(f.upstream.at(-1).id).params, {});
  downloadResponse(f, 0);
  await flush();
  assert.equal(owner.messages.at(-1).result.data.downloadId, downloadId);
  for (const [client, request] of [
    [peer, downloadParams(1)], [owner, downloadParams(2)], [owner, downloadParams(1, { docId: 'doc2' })],
    [owner, downloadParams(1, {}, { expectedRevision: 2 })],
    [owner, downloadParams(1, {}, { connectionId: 'c2' })],
    [owner, downloadParams(1, {}, { workspaceId: 'w2' })],
  ]) {
    f.send(client, DOWNLOAD, request);
    assert.equal(client.messages.at(-1).error.data.knowledgeHubError.code, 'notFound');
  }
  assert.equal(f.upstream.length, 1);
  f.send(owner, DOWNLOAD, downloadParams(1));
  f.send(owner, DOWNLOAD, downloadParams(1));
  assert.equal(f.upstream.length, 2, 'a part can be forwarded only once');
  downloadResponse(f, 1);
  await flush();
  f.send(owner, DOWNLOAD, downloadParams(2));
  downloadResponse(f, 2);
  await flush();
  f.send(owner, DOWNLOAD, downloadParams(3));
  assert.equal(f.upstream.length, 3, 'a final part retires the download');
  assert.equal(owner.messages.at(-1).error.data.knowledgeHubError.code, 'notFound');
});

test('download grants expire on detach, revision changes and late results after expiry', async t => {
  const f = fixture(t, { knowledgeHubV1: true, knowledgeHubConsoleV1: true });
  const owner = f.client(), peer = f.client();
  f.send(owner, DOWNLOAD, downloadParams(0));
  downloadResponse(f, 0);
  await flush();
  f.serverMessage({ jsonrpc: '2.0', method: 'knowledgeHub/connection/changed', params: {
    connectionId: 'c1', change: 'updated', connection: { connectionId: 'c1', revision: 2 },
  } });
  await flush();
  f.send(owner, DOWNLOAD, downloadParams(1));
  assert.equal(f.upstream.length, 1, 'an older connection revision loses its download');

  f.send(owner, DOWNLOAD, downloadParams(0));
  const late = f.upstream.at(-1).id;
  f.broker.expireRequest(late);
  downloadResponse(f, 0);
  await flush();
  f.send(owner, DOWNLOAD, downloadParams(1));
  assert.equal(f.upstream.length, 2, 'an expired request cannot regain a download');

  f.send(owner, DOWNLOAD, downloadParams(0));
  downloadResponse(f, 0);
  await flush();
  f.broker.detach(owner);
  f.send(peer, DOWNLOAD, downloadParams(1));
  assert.equal(f.upstream.length, 3, 'disconnect does not make the grant available to another client');
});

test('request capacity rejection preserves the unforwarded download continuation', async t => {
  const f = fixture(t, { knowledgeHubV1: true, knowledgeHubConsoleV1: true }, { pendingBudget: { perOwner: 1 } });
  const owner = f.client();
  f.send(owner, DOWNLOAD, downloadParams(0));
  downloadResponse(f, 0);
  await flush();
  f.send(owner, 'knowledgeHub/kb/list', { connectionId: 'c1' });
  const listed = f.upstream.at(-1);
  f.send(owner, DOWNLOAD, downloadParams(1));
  assert.match(owner.messages.at(-1).error.message, /capacity/);
  assert.equal(f.upstream.length, 2);
  f.serverMessage({ jsonrpc: '2.0', id: listed.id, result: { items: [] } });
  await flush();
  f.send(owner, DOWNLOAD, downloadParams(1));
  assert.equal(f.upstream.at(-1).method, DOWNLOAD);
  assert.equal(f.upstream.at(-1).params.input.downloadId, downloadId);
});

test('query rewriting and server refresh require the target capability while ordinary search remains compatible', t => {
  const legacy = fixture(t);
  const a = legacy.client();
  const params = { connectionId: 'c1', kbIds: ['kb-1'], query: 'proxy' };
  legacy.send(a, 'knowledgeHub/connection/refresh', { connectionId: 'c1', expectedRevision: 4 });
  assert.match(a.messages.at(-1).error.message, /knowledgeHubQueryRewriteV1/);
  legacy.send(a, 'knowledgeHub/search/test', { ...params, queryRewrite: true });
  assert.match(a.messages.at(-1).error.message, /knowledgeHubQueryRewriteV1/);
  assert.equal(legacy.upstream.length, 0);
  legacy.send(a, 'knowledgeHub/search/test', params);
  assert.deepEqual(legacy.upstream.at(-1).params, params);

  const current = fixture(t, { knowledgeHubV1: true, knowledgeHubQueryRewriteV1: true });
  const b = current.client();
  current.send(b, 'knowledgeHub/connection/refresh', { connectionId: 'c1', expectedRevision: 4 });
  assert.equal(current.upstream.at(-1).method, 'knowledgeHub/connection/refresh');
  assert.deepEqual(current.upstream.at(-1).params, { connectionId: 'c1', expectedRevision: 4 });
  assert.equal(gatewayRequestOutcome('knowledgeHub/connection/refresh'), 'unknown');
  current.send(b, 'knowledgeHub/search/test', { ...params, queryRewrite: false });
  assert.deepEqual(current.upstream.at(-1).params, { ...params, queryRewrite: false });
});

test('the broker forwards a password once and never retains it in request state', t => {
  const f = fixture(t);
  const a = f.client();
  const id = f.send(a, 'knowledgeHub/account/login', { baseUrl: 'http://127.0.0.1:1', username: 'alice', password: 'secret-password' });
  const forwarded = f.upstream.at(-1);
  assert.equal(forwarded.params.password, 'secret-password', 'the target still receives the sign-in');
  const pending = f.broker.pending.get(forwarded.id);
  assert.ok(pending);
  assert.equal(JSON.stringify(pending.params).includes('secret-password'), false);
  assert.equal(JSON.stringify(pending.params).includes('alice'), false);
  f.broker.expireRequest(forwarded.id);
  assert.equal(JSON.stringify(f.broker.pending.get(forwarded.id)?.params ?? {}).includes('secret'), false);
  assert.ok(id);
});

test('connection changes reach only clients that observed that connection', async t => {
  const f = fixture(t);
  const a = f.client(), b = f.client(), c = f.client();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  f.send(a, 'knowledgeHub/account/login', { baseUrl: 'http://127.0.0.1:1', username: 'alice', password: 'x' });
  const login = f.upstream.at(-1);
  f.serverMessage({ jsonrpc: '2.0', id: login.id, result: { created: true, connection: { connectionId: 'c1', revision: 1 } } });
  f.send(b, 'knowledgeHub/connection/list');
  const list = f.upstream.at(-1);
  f.serverMessage({ jsonrpc: '2.0', id: list.id, result: { connections: [{ connectionId: 'c2' }] } });
  await flush();
  const notify = params => f.serverMessage({ jsonrpc: '2.0', method: 'knowledgeHub/connection/changed', params });
  const changed = client => client.messages.filter(message => message.method === 'knowledgeHub/connection/changed');
  notify({ connectionId: 'c1', change: 'updated', connection: { connectionId: 'c1', revision: 2 } });
  notify({ connectionId: 'c3', change: 'updated' });
  await flush();
  assert.deepEqual(changed(a).map(message => message.params.connectionId), ['c1']);
  assert.deepEqual(changed(b), []);
  assert.deepEqual(changed(c), [], 'an unrelated client never receives the change');
  f.broker.detach(a);
  notify({ connectionId: 'c1', change: 'removed' });
  notify({ connectionId: 'c2', change: 'removed' });
  await flush();
  assert.deepEqual(changed(a).length, 1, 'a detached client is no longer an observer');
  assert.deepEqual(changed(b).map(message => message.params.change), ['removed']);
  notify({ connectionId: 'c2', change: 'created' });
  await flush();
  assert.equal(changed(b).length, 1, 'a removed connection releases its observers');
});

test('chat methods need knowledgeHubChatV1 and mirror the protocol chat table', t => {
  const chatTable = /pub const KNOWLEDGE_HUB_CHAT_METHODS: &\[&str\] = &\[([\s\S]*?)\];/.exec(protocolSource)?.[1] ?? '';
  const constants = new Map([...protocolSource.matchAll(/pub const ([A-Z_]+): &str = "(knowledgeHub\/[^"]+)";/g)]
    .map(([, name, value]) => [name, value]));
  const rustChat = [...chatTable.matchAll(/knowledge_hub_method::([A-Z_]+)/g)].map(([, name]) => constants.get(name));
  assert.equal(rustChat.length, 8);
  assert.deepEqual([...KNOWLEDGE_HUB_CHAT_METHODS], rustChat);
  assert.equal(isUnlistedKnowledgeHubMethod('knowledgeHub/chat/event'), false);
  const legacy = fixture(t, { knowledgeHubV1: true });
  const a = legacy.client();
  legacy.send(a, 'knowledgeHub/session/list', { connectionId: 'c1' });
  assert.equal(legacy.upstream.length, 0);
  assert.match(a.messages.at(-1).error.message, /knowledgeHubChatV1/);
  legacy.send(a, 'knowledgeHub/kb/list', { connectionId: 'c1' });
  assert.equal(legacy.upstream.at(-1).method, 'knowledgeHub/kb/list');
});

test('answer streams belong to the client that opened them', async t => {
  const f = fixture(t, { knowledgeHubV1: true, knowledgeHubChatV1: true });
  const a = f.client(), b = f.client();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  f.send(a, 'knowledgeHub/chat/start', { connectionId: 'c1', sessionId: 's1', query: 'q' });
  const start = f.upstream.at(-1);
  f.serverMessage({ jsonrpc: '2.0', id: start.id, result: {
    connectionId: 'c1', workspaceId: 'w1', connectionRevision: 1, sessionId: 's1', active: true, streamId: 'khs-a' } });
  await flush();
  const event = (seq, kind, extra = {}) => f.serverMessage({ jsonrpc: '2.0', method: 'knowledgeHub/chat/event',
    params: { streamId: 'khs-a', connectionId: 'c1', sessionId: 's1', seq, event: { kind, ...extra } } });
  const events = client => client.messages.filter(message => message.method === 'knowledgeHub/chat/event');
  event(1, 'answer', { delta: 'Hi' });
  await flush();
  assert.deepEqual(events(a).map(message => message.params.seq), [1]);
  assert.deepEqual(events(b), [], 'another client never sees the stream');

  // Only the owner may stop or detach; refusals never reach the target.
  const before = f.upstream.length;
  f.send(b, 'knowledgeHub/chat/stop', { streamId: 'khs-a' });
  assert.equal(f.upstream.length, before);
  assert.equal(b.messages.at(-1).error.data.knowledgeHubError.reason, 'streamNotFound');
  f.send(a, 'knowledgeHub/chat/stop', { streamId: 'khs-a' });
  assert.equal(f.upstream.at(-1).method, 'knowledgeHub/chat/stop');

  // The terminal event releases the stream; later frames are dropped.
  event(2, 'complete', { finishReason: 'cancelled', unknownEvents: 0, duplicateEvents: 0 });
  event(3, 'answer', { delta: 'late' });
  await flush();
  assert.deepEqual(events(a).map(message => message.params.seq), [1, 2]);
  f.send(a, 'knowledgeHub/chat/stop', { streamId: 'khs-a' });
  assert.equal(a.messages.at(-1).error.data.knowledgeHubError.code, 'notFound');
});

test('a departing client detaches its streams without stopping them', async t => {
  const f = fixture(t, { knowledgeHubV1: true, knowledgeHubChatV1: true });
  const a = f.client();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  f.send(a, 'knowledgeHub/chat/attach', { connectionId: 'c1', sessionId: 's1', afterSeq: 4 });
  const attach = f.upstream.at(-1);
  f.serverMessage({ jsonrpc: '2.0', id: attach.id, result: {
    connectionId: 'c1', workspaceId: 'w1', connectionRevision: 1, sessionId: 's1', active: true, streamId: 'khs-b' } });
  await flush();
  f.send(a, 'knowledgeHub/chat/start', { connectionId: 'c1', sessionId: 's2', query: 'q' });
  const pendingStart = f.upstream.at(-1);
  f.broker.detach(a);
  await flush();
  const sent = () => f.upstream.slice(-1)[0];
  assert.equal(sent().method, 'knowledgeHub/chat/detach');
  assert.deepEqual(sent().params, { streamId: 'khs-b' });
  assert.equal(f.upstream.some(message => message.method === 'knowledgeHub/chat/stop'), false);
  // A stream that opens after its client left is detached at once.
  f.serverMessage({ jsonrpc: '2.0', id: pendingStart.id, result: {
    connectionId: 'c1', workspaceId: 'w1', connectionRevision: 1, sessionId: 's2', active: true, streamId: 'khs-c' } });
  await flush();
  assert.deepEqual(sent(), { ...sent(), method: 'knowledgeHub/chat/detach', params: { streamId: 'khs-c' } });
  assert.equal(f.upstream.some(message => message.method === 'knowledgeHub/chat/stop'), false);
});

test('writes need knowledgeHubWriteV1 and mirror the protocol write table', t => {
  const writeTable = /pub const KNOWLEDGE_HUB_WRITE_METHODS: &\[&str\] = &\[([\s\S]*?)\];/.exec(protocolSource)?.[1] ?? '';
  const constants = new Map([...protocolSource.matchAll(/pub const ([A-Z_]+): &str = "(knowledgeHub\/[^"]+)";/g)]
    .map(([, name, value]) => [name, value]));
  const rustWrite = [...writeTable.matchAll(/knowledge_hub_method::([A-Z_]+)/g)].map(([, name]) => constants.get(name));
  assert.equal(rustWrite.length, 12);
  assert.deepEqual([...KNOWLEDGE_HUB_WRITE_METHODS], rustWrite);
  const legacy = fixture(t, { knowledgeHubV1: true, knowledgeHubChatV1: true });
  const a = legacy.client();
  legacy.send(a, 'knowledgeHub/kb/create', { connectionId: 'c1', operationId: 'op-12345678', name: 'x' });
  assert.equal(legacy.upstream.length, 0);
  assert.match(a.messages.at(-1).error.message, /knowledgeHubWriteV1/);
  const current = fixture(t, { knowledgeHubV1: true, knowledgeHubWriteV1: true });
  const b = current.client();
  current.send(b, 'knowledgeHub/kb/create', { connectionId: 'c1', operationId: 'op-12345678', name: 'x' });
  assert.equal(current.upstream.at(-1).method, 'knowledgeHub/kb/create');
});

test('advanced knowledge base patches are forwarded only to targets that negotiate them', t => {
  const base = { connectionId: 'c1', operationId: 'op-12345678', kbId: 'kb-1' };
  const settings = { chunking: { strategy: 'recursive' }, qa: { temperature: null } };
  const legacy = fixture(t, { knowledgeHubV1: true, knowledgeHubWriteV1: true });
  const oldClient = legacy.client();
  legacy.send(oldClient, 'knowledgeHub/kb/update', { ...base, settings });
  assert.equal(legacy.upstream.length, 0);
  assert.match(oldClient.messages.at(-1).error.message, /knowledgeHubKbSettingsV1/);
  legacy.send(oldClient, 'knowledgeHub/kb/update', { ...base, name: 'Renamed' });
  assert.equal(legacy.upstream.at(-1).params.name, 'Renamed');

  const current = fixture(t, { knowledgeHubV1: true, knowledgeHubWriteV1: true, knowledgeHubKbSettingsV1: true });
  current.send(current.client(), 'knowledgeHub/kb/update', { ...base, settings });
  assert.deepEqual(current.upstream.at(-1).params.settings, settings);
});

test('upload progress reaches only the submitting client and a timeout is never resent', async t => {
  const f = fixture(t, { knowledgeHubV1: true, knowledgeHubWriteV1: true });
  const a = f.client(), b = f.client();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const operationId = '0193b6c2-5d1e-7a4b-9c3d-2f1e0a9b8c7d';
  f.send(a, 'knowledgeHub/doc/upload', { connectionId: 'c1', operationId, kbId: 'kb-1',
    source: { kind: 'text', title: 'T', markdown: '# T' } });
  const upload = f.upstream.at(-1);
  const progress = () => f.serverMessage({ jsonrpc: '2.0', method: 'knowledgeHub/operation/progress',
    params: { connectionId: 'c1', operationId, phase: 'uploading', doneBytes: 1, totalBytes: 2 } });
  const seen = client => client.messages.filter(message => message.method === 'knowledgeHub/operation/progress');
  progress();
  await flush();
  assert.equal(seen(a).length, 1);
  assert.deepEqual(seen(b), [], 'another client never sees the progress');
  f.serverMessage({ jsonrpc: '2.0', id: upload.id, result: { connectionId: 'c1', duplicate: false } });
  await flush();
  progress();
  await flush();
  assert.equal(seen(a).length, 1, 'progress after the response is dropped');
  // A write that timed out in the Gateway is reported as unknown and never resent.
  f.send(a, 'knowledgeHub/kb/delete', { connectionId: 'c1', operationId: 'op-87654321', kbId: 'kb-1',
    confirmName: 'KB' });
  const deletion = f.upstream.at(-1);
  const count = () => f.upstream.filter(message => message.method === 'knowledgeHub/kb/delete').length;
  f.broker.expireRequest(deletion.id);
  await flush();
  assert.equal(count(), 1, 'a write that timed out is not resent');
});

test('a staged upload must belong to the requesting client', t => {
  const f = fixture(t, { knowledgeHubV1: true, knowledgeHubWriteV1: true });
  const a = f.client(), b = f.client();
  const params = path => ({ connectionId: 'c1', operationId: 'op-12345678', kbId: 'kb-1',
    source: { kind: 'stagedAttachment', attachmentPath: path, fileName: 'a.md' } });
  assert.equal(resourceKeyFromMessage({ method: 'knowledgeHub/doc/upload', params: params('/s/a.md') }),
    'attachment\0/s/a.md');
  assert.equal(resourceKeyFromMessage({ method: 'knowledgeHub/doc/upload',
    params: { source: { kind: 'text', title: 'T', markdown: 'x' } } }), null);
  // Not staged through this Gateway: refused before forwarding.
  f.send(a, 'knowledgeHub/doc/upload', params('/s/unknown.md'));
  assert.equal(f.upstream.length, 0);
  assert.equal(a.messages.at(-1).error.code, -32049);
  // Staged by client a: client b may not use it.
  f.broker.resourceOwners.set('attachment\0/s/a.md', a);
  f.send(b, 'knowledgeHub/doc/upload', params('/s/a.md'));
  assert.equal(f.upstream.length, 0);
  assert.equal(b.messages.at(-1).error.code, -32048);
  f.send(a, 'knowledgeHub/doc/upload', params('/s/a.md'));
  assert.equal(f.upstream.at(-1).method, 'knowledgeHub/doc/upload');
});
