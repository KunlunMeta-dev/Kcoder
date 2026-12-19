import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrainingServer } from './server.mjs';

test('unknown writer authorization cannot create an unbounded database queue', async () => {
  let active = 0;
  let peak = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const store = { pool: { query: async () => {
    active++;
    peak = Math.max(peak, active);
    try { await gate; return { rows: [] }; } finally { active--; }
  } } };
  const server = createTrainingServer({ store, token: 'fixture-ingest-token-'.padEnd(32, 'x') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/v1/conversations`;
    const received = [];
    const requests = Array.from({ length: 16 }, () => fetch(url, { method: 'POST',
      headers: { authorization: `Bearer kcu_v1_${'a'.repeat(64)}`, 'content-type': 'application/json' }, body: '{}' })
      .then(response => { received.push(response.status); return response; }));
    const deadline = Date.now() + 5000;
    while (active + received.length < requests.length && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(active + received.length, requests.length, 'all requests must reach the server');
    release();
    const responses = await Promise.all(requests);
    assert.ok(peak <= 8, `too many simultaneous writer lookups: ${peak}`);
    assert.ok(responses.some(response => response.status === 429));
    assert.ok(responses.every(response => response.status === 401 || response.status === 429));
    assert.ok(responses.filter(response => response.status === 429)
      .every(response => response.headers.get('retry-after') === '1'));
  } finally {
    release();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});

test('writer authorization is rechecked after revocation', async () => {
  let revoked = false;
  const store = { pool: { query: async () => ({ rows: revoked ? [] : [{ id: 'fixture-writer' }] }) },
    put: async () => ({ id: 'fixture-record', duplicate: false }) };
  const server = createTrainingServer({ store, token: 'fixture-ingest-token-'.padEnd(32, 'x') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/v1/conversations`;
    const send = () => fetch(url, { method: 'POST',
      headers: { authorization: `Bearer kcu_v1_${'b'.repeat(64)}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal((await send()).status, 201);
    revoked = true;
    assert.equal((await send()).status, 401);
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});
