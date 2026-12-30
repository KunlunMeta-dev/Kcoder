import test from 'node:test';
import assert from 'node:assert/strict';
import { brokerFixture, fakeClient, validInitializeParams } from './workspace-app-server-broker.test-support.js';
import { gatewayRequestOutcome } from '../shared/gatewayRequestDeadline.js';
import { STANDALONE_THREAD_INDEX_CAPABILITY as capability, STANDALONE_THREAD_LIST_METHOD as method } from '../src/broker-standalone-thread-index.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const page = { items: [{ threadId: 'original', workspacePath: '/owned/chats/one', title: 'Title', updatedAtMs: 1 }],
  completeness: 'complete', issueCount: 0, scannedProjects: 1 };

async function connect(f, { offered, search = false, owner = () => true, channel = 'runtime' } = {}) {
  const client = Object.assign(fakeClient(channel), { standaloneThreadIndexOwnerCurrent: owner });
  f.broker.attach(client);
  const params = validInitializeParams();
  if (offered !== undefined) params.capabilities = { experimental: { [capability]: offered, threadStandaloneSearchV1: search } };
  await f.broker.receive(client, JSON.stringify({ id: 'init', method: 'initialize', params }));
  if (f.upstream.at(-1)?.method === 'initialize' && !f.broker.initializeResponse) {
    assert.equal(f.upstream.at(-1).params.capabilities.experimental[capability], true);
    f.respond({ id: f.upstream.at(-1).id, result: { protocolVersion: '2026-07-27', capabilities: {
      experimental: { residentThreads: true, [capability]: true, threadStandaloneSearchV1: true },
    } } });
    await tick();
  }
  return client;
}

function list(f, client, params) {
  return f.broker.receive(client, JSON.stringify({ jsonrpc: '2.0', id: 'standalone', method, params }));
}

test('only the authenticated client’s opt-in is projected even after a legacy warmup', async () => {
  const f = brokerFixture();
  try {
    const legacy = await connect(f);
    const client = await connect(f, { offered: true });
    assert.equal(legacy.messages[0].result.capabilities.experimental[capability], false);
    assert.equal(client.messages[0].result.capabilities.experimental[capability], true);
    await list(f, legacy, {});
    assert.equal(legacy.messages.at(-1).error.code, -32602);
    assert.equal(f.upstream.length, 1);
    f.broker.threadOwners.set('original', legacy);
    await list(f, client, { limit: 12 });
    assert.deepEqual(f.upstream.at(-1).params, { limit: 12 });
    assert.equal(f.upstream.at(-1).method, method);
    const firstPage = { ...page, nextCursor: 'original_cursor' };
    f.respond({ id: f.upstream.at(-1).id, result: firstPage });
    await tick();
    assert.deepEqual(client.messages.at(-1).result, firstPage);
    assert.equal(f.broker.threadOwners.get('original'), legacy);
  } finally { f.broker.clearTransientState(); }
});

test('missing auth, wrong channel, unknown selectors and invalid pagination never reach Native', async () => {
  const f = brokerFixture();
  try {
    const unauthenticated = await connect(f, { offered: true, owner: () => false });
    assert.equal(unauthenticated.messages[0].result.capabilities.experimental[capability], false);
    await list(f, unauthenticated, {});
    assert.equal(unauthenticated.messages.at(-1).error.code, -32023);
    const terminal = await connect(f, { offered: true, channel: 'terminal' });
    assert.equal(terminal.messages[0].result.capabilities.experimental[capability], false);
    await list(f, terminal, {});
    assert.equal(terminal.messages.at(-1).error.code, -32023);
    const client = await connect(f, { offered: true });
    for (const params of [{ workspacePath: '/another' }, { profile: 'another' }, { threadId: 'another' },
      { cursor: '../../another' }, { cursor: 'unissued' }, { limit: 0 }, { limit: 65 }, { limit: '10' }, []]) {
      await list(f, client, params);
      assert.equal(client.messages.at(-1).error.code, -32602, JSON.stringify(params));
    }
    await f.broker.receive(client, JSON.stringify({ jsonrpc: '2.0', method, params: {} }));
    assert.equal(f.upstream.length, 1);
    assert.equal(gatewayRequestOutcome(method), 'readOnly');
    assert.equal(gatewayRequestOutcome(`${method}/write`), 'unknown');
  } finally { f.broker.clearTransientState(); }
});

test('text filtering requires its own negotiation, a current owner and a bounded query', async () => {
  const f = brokerFixture();
  try {
    const legacy = await connect(f, { offered: true });
    await list(f, legacy, { searchQuery: '到店人数' });
    assert.equal(legacy.messages.at(-1).error.code, -32602);
    let authorized = true;
    const client = await connect(f, { offered: true, search: true, owner: () => authorized });
    assert.equal(client.messages[0].result.capabilities.experimental.threadStandaloneSearchV1, true);
    for (const searchQuery of [' ', '', 's'.repeat(257)]) {
      await list(f, client, { searchQuery });
      assert.equal(client.messages.at(-1).error.code, -32602);
    }
    assert.equal(f.upstream.length, 1);
    await list(f, client, { searchQuery: '到店人数' });
    assert.deepEqual(f.upstream.at(-1).params, { searchQuery: '到店人数' });
    authorized = false;
    f.respond({ id: f.upstream.at(-1).id, result: page });
    await tick();
    assert.equal(client.messages.at(-1).error.code, -32023);
  } finally { f.broker.clearTransientState(); }
});

test('a cursor issued by a shared Native host belongs to the WebSocket that received it', async () => {
  const f = brokerFixture();
  try {
    const owner = await connect(f, { offered: true });
    const other = await connect(f, { offered: true });
    await list(f, owner, {});
    f.respond({ id: f.upstream.at(-1).id, result: { ...page, nextCursor: 'owned_cursor' } });
    await tick();
    await list(f, other, { cursor: 'owned_cursor' });
    assert.equal(other.messages.at(-1).error.code, -32602);
    assert.equal(f.upstream.length, 2);
    await list(f, owner, { cursor: 'owned_cursor' });
    assert.deepEqual(f.upstream.at(-1).params, { cursor: 'owned_cursor' });
    f.respond({ id: f.upstream.at(-1).id, result: page });
    await tick();
    await list(f, owner, { cursor: 'owned_cursor' });
    assert.equal(owner.messages.at(-1).error.code, -32602);
    assert.equal(f.upstream.length, 3);
  } finally { f.broker.clearTransientState(); }
});

test('rejects invalid pages and withholds an otherwise valid page after target revocation', async () => {
  const f = brokerFixture();
  let current = true;
  try {
    const client = await connect(f, { offered: true, owner: () => current });
    await list(f, client, {});
    f.respond({ id: f.upstream.at(-1).id, result: { ...page, items: [{ ...page.items[0], cwd: '/foreign' }] } });
    await tick();
    assert.equal(client.messages.at(-1).error.code, -32057);
    await list(f, client, {});
    current = false;
    f.respond({ id: f.upstream.at(-1).id, result: page });
    await tick();
    assert.equal(client.messages.at(-1).error.code, -32023);
    assert.equal(client.messages.at(-1).result, undefined);
  } finally { f.broker.clearTransientState(); }
});
