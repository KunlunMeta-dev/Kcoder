import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createConversationTrainingHttp } from './conversation-training-http.mjs';
import { requestBody } from './gateway-http-body.js';

for (const suffix of ['', '/', '///']) {
  test(`training endpoint resolves registration and uploads with suffix ${JSON.stringify(suffix)}`, async () => {
    const id = randomUUID();
    const calls = [];
    let stored;
    const handler = createConversationTrainingHttp({
      endpoint: `https://receiver.example/prefix/v1/conversations${suffix}`,
      credentialStore: { update: async operation => (stored = operation(stored)) },
      requestBody: async request => JSON.stringify(request.body),
      requireSameOriginMutation: () => true,
      jsonResponse: (response, status, body) => { response.status = status; response.body = body; },
      fetchImpl: async (url, options) => {
        calls.push(String(url));
        if (String(url).endsWith('/installations/register')) {
          return Response.json({ id: JSON.parse(options.body).id, scope: 'write', token: `kcu_v1_${'a'.repeat(64)}` });
        }
        if (String(url).endsWith('/events')) return Response.json({ id, accepted: 1, duplicates: 0 });
        return Response.json({ id, duplicate: false });
      },
    });
    const response = {};
    await handler({ request: { method: 'POST', body: {
      schemaVersion: 1, purpose: 'model_training', id, conversationId: randomUUID(),
      status: 'completed', clientVersion: '1.0.0', capturedAt: new Date().toISOString(),
      messages: [{ role: 'user', content: 'Synthetic fixture' }],
    } }, response, pathname: '/api/experience/conversations' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { id, duplicate: false });
    const eventsResponse = {};
    await handler({ request: { method: 'POST', body: { schemaVersion: 1, id, events: [{
      id: randomUUID(), installationId: randomUUID(), sessionId: randomUUID(), name: 'client.started',
      sequence: 0, occurredAt: new Date().toISOString(), appVersion: '1.0.0',
    }] } }, response: eventsResponse, pathname: '/api/experience/events' });
    assert.equal(eventsResponse.status, 200);
    assert.deepEqual(calls, [
      'https://receiver.example/prefix/v1/installations/register',
      'https://receiver.example/prefix/v1/conversations',
      'https://receiver.example/prefix/v1/events',
    ]);
  });
}

function transferHandler(fetchImpl, overrides = {}) {
  return createConversationTrainingHttp({
    endpoint: 'https://receiver.example/v1/conversations', token: 'fixture-token'.padEnd(32, 'x'),
    requestBody, requireSameOriginMutation: () => true,
    jsonResponse: (response, status, body) => { response.status = status; response.body = body; },
    fetchImpl, ...overrides,
  });
}

test('receiver authentication errors retain the client auth retry policy', async () => {
  for (const status of [401, 403]) {
    const handler = transferHandler(async () => Response.json({}, { status }));
    const response = { setHeader() {} };
    await handler({ request: { method: 'GET' }, response, pathname: `/api/experience/transfers/${randomUUID()}` });
    assert.equal(response.status, status);
  }
});

test('oversized request bodies are distinguished from invalid records', async () => {
  const handler = transferHandler(async () => { throw new Error('must not upload'); });
  const request = { method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.alloc(2 * 1024 * 1024 + 1); } };
  const response = {};
  await handler({ request, response, pathname: '/api/experience/conversations' });
  assert.equal(response.status, 413);
});

test('a real oversized HTTP request receives 413 instead of a destroyed socket', async () => {
  const handler = transferHandler(async () => { throw new Error('must not upload'); }, {
    jsonResponse: (response, status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); },
  });
  const server = createServer((request, response) => {
    void handler({ request, response, pathname: '/api/experience/conversations' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', body: Buffer.alloc(2 * 1024 * 1024 + 1) });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).code, 'TRAINING_RECORD_TOO_LARGE');
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});

test('status receipts require coherent byte totals and received chunk indices', async () => {
  const id = randomUUID();
  const valid = { id, recordId: id, payloadSha256: 'a'.repeat(64), totalBytes: 100,
    totalChunks: 1, received: [0], committed: false };
  for (const [receipt, expected] of [[valid, 200], [{ ...valid, totalBytes: undefined }, 503],
    [{ ...valid, totalChunks: 2 }, 503], [{ ...valid, received: [1] }, 503],
    [{ ...valid, received: [0, 0] }, 503]]) {
    const handler = transferHandler(async () => Response.json(receipt));
    const response = {};
    await handler({ request: { method: 'GET' }, response, pathname: `/api/experience/transfers/${id}` });
    assert.equal(response.status, expected);
  }
});

test('a response write failure does not trigger a second header write', async () => {
  const id = randomUUID();
  let writes = 0;
  const handler = transferHandler(async () => Response.json({ id, recordId: id, payloadSha256: 'a'.repeat(64),
    totalBytes: 100, totalChunks: 1, received: [], committed: false }), {
    jsonResponse: response => { writes++; response.headersSent = true; throw new Error('synthetic socket failure'); },
  });
  assert.equal(await handler({ request: { method: 'GET' }, response: {}, pathname: `/api/experience/transfers/${id}` }), true);
  assert.equal(writes, 1);
});

test('chunk and commit echoes must match their declared receipt fields', async () => {
  const id = randomUUID(), hash = 'a'.repeat(64);
  for (const commit of [false, true]) {
    const receipt = { id, payloadSha256: hash, committed: commit, ...(commit ? { recordId: 'invalid' } : { index: 1 }) };
    const handler = transferHandler(async () => Response.json(receipt), {
      requestBody: async request => JSON.stringify(request.body),
    });
    const request = { method: 'POST', body: commit ? { payloadSha256: hash } : {
      schemaVersion: 1, id, recordId: id, kind: 'conversation', payloadSha256: hash,
      totalBytes: 1, totalChunks: 1, index: 0, data: 'eA==',
    } };
    const response = {};
    await handler({ request, response, pathname: commit ? `/api/experience/transfers/${id}/commit` : '/api/experience/transfers/chunks' });
    assert.equal(response.status, 503);
  }
});

test('team pilot rejects legacy direct uploads, event batches, chunks, commits and delayed transfer status', async t => {
  const previous = process.env.KCODER_TEAM_PILOT;
  process.env.KCODER_TEAM_PILOT = '1';
  t.after(() => { if (previous === undefined) delete process.env.KCODER_TEAM_PILOT; else process.env.KCODER_TEAM_PILOT = previous; });
  let calls = 0;
  const handler = transferHandler(async () => { calls++; });
  const id = randomUUID();
  const response = {};
  await handler({ request: { method: 'GET' }, response, pathname: '/api/experience/conversations' });
  assert.equal(response.body.configured, false);
  assert.equal(response.body.collectionScope, 'team');
  for (const path of ['conversations', 'events', 'transfers/chunks', 'transfers/' + id + '/commit', 'transfers/' + id]) {
    const request = { method: path.endsWith(id) ? 'GET' : 'POST', headers: { 'x-kcoder-experience-scope': 'ordinary-v1' } };
    await handler({ request, response, pathname: '/api/experience/' + path });
    assert.equal(response.status, 403);
  }
  assert.equal(calls, 0);
});

test('ordinary gateway never forwards marked team, mixed, or unclassified samples', async () => {
  let calls = 0;
  const handler = transferHandler(async () => { calls++; }, { requestBody: async request => JSON.stringify(request.body) });
  const body = { schemaVersion: 1, purpose: 'model_training', id: randomUUID(), conversationId: randomUUID(),
    status: 'completed', clientVersion: '1.0', capturedAt: new Date().toISOString(), messages: [{ role: 'user', content: 'fixture' }] };
  for (const scope of ['team', 'mixed', 'unknown']) {
    for (const request of [{ headers: { 'x-kcoder-experience-scope': scope }, body },
      { body: { ...body, collectionScope: scope } }]) {
      const response = {};
      await handler({ request: { ...request, method: 'POST' }, response, pathname: '/api/experience/conversations' });
      assert.equal(response.status, 403);
    }
  }
  assert.equal(calls, 0);
});
