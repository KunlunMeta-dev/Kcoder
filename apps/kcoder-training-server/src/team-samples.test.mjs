import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createTrainingServer } from './server.mjs';
import { teamSamples } from './team-samples.mjs';

const token = 'test-ingest'.padEnd(32, 'x');
const reportToken = 'test-reports'.padEnd(32, 'x');
const teamToken = 'test-team'.padEnd(32, 'x');
const teamPolicy = {
  tenantId: randomUUID(),
  region: 'fixture',
  retentionDays: 30,
  deletionOwner: 'data',
  contact: 'team@example.invalid',
};
async function serve(t, enabled = true) {
  const calls = [];
  const store = {
    pool: {},
    async put() {
      calls.push('ordinary');
      return {};
    },
    async teamSamples(op, input) {
      calls.push({ op, input });
      return { state: 'recorded' };
    },
  };
  const server = createTrainingServer({
    store,
    token,
    reportToken,
    ...(enabled ? { teamToken, teamPolicy } : {}),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const post = (path, auth, body) =>
    fetch('http://127.0.0.1:' + server.address().port + '/v1/' + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { calls, post };
}

test('ordinary collector cannot admit restricted data even for a known installation', async (t) => {
  const f = await serve(t);
  for (const record of [{ collectionScope: 'team' }, { messages: [{ collectionScope: 'mixed' }] }])
    assert.equal((await f.post('conversations', token, record)).status, 403);
  assert.deepEqual(f.calls, []);
});

test('team ingestion is closed without an independent key and complete operator policy', async (t) => {
  const f = await serve(t, false);
  assert.equal((await f.post('team/grant', teamToken, {})).status, 404);
  for (const wrong of [token, reportToken])
    assert.throws(
      () => createTrainingServer({ store: {}, token, reportToken, teamToken: wrong, teamPolicy }),
      /TEAM/
    );
  assert.throws(() => createTrainingServer({ store: {}, token, reportToken, teamToken }), /TEAM/);
});

test('team governance requires a separate operator, never an installation or reporting credential', async (t) => {
  const f = await serve(t);
  const input = { grantId: randomUUID() };
  for (const wrong of [token, reportToken, 'kcu_v1_' + 'a'.repeat(64)])
    assert.equal((await f.post('team/status', wrong, input)).status, 401);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.post('team/status', teamToken, input)).status, 200);
  assert.deepEqual(f.calls, [{ op: 'status', input }]);
});

test('a team operator cannot reuse either installation or grant upload credentials', () => {
  for (const reserved of ['kcu_v1_' + 'a'.repeat(64), 'kct_v1_' + 'b'.repeat(43)])
    assert.throws(
      () => createTrainingServer({ store: {}, token, reportToken, teamToken: reserved, teamPolicy }),
      /TEAM/
    );
});

test('retention and downstream-copy records require governance credentials and are never an export', async (t) => {
  const routes = ['retention', 'copy-register', 'copy-disposition', 'copy-history'];
  const enabled = await serve(t);
  const disabled = await serve(t, false);
  const input = { grantId: randomUUID() };
  for (const route of routes) {
    const path = 'team/' + route;
    assert.equal((await disabled.post(path, teamToken, input)).status, 404);
    for (const credential of [token, reportToken, 'kct_v1_' + 'c'.repeat(43), 'kcu_v1_' + 'd'.repeat(64)])
      assert.equal((await enabled.post(path, credential, input)).status, 401, route);
    assert.equal((await enabled.post(path, teamToken, input)).status, 200);
  }
  assert.equal((await enabled.post('team/export', teamToken, input)).status, 404);
  assert.deepEqual(disabled.calls, []);
  assert.deepEqual(
    enabled.calls,
    routes.map((op) => ({ op, input }))
  );
});

test('copy requests reject arbitrary content and malformed evidence before storage', async () => {
  const pool = {
    connect() {
      throw new Error('Unexpected storage access');
    },
  };
  const ids = { grantId: randomUUID(), copyId: randomUUID() };
  const request = { ...ids, requestId: randomUUID(), evidenceRef: randomUUID() };
  const register = {
    ...request,
    recordId: randomUUID(),
    recipientRef: randomUUID(),
    datasetRef: randomUUID(),
    datasetVersion: 'sample.1',
    kind: 'export',
  };
  const dispose = { ...request, revision: 1, state: 'deletion_requested' };
  for (const [op, body] of [
    ['retention', { grantId: ids.grantId, raw: true }],
    ['retention', { grantId: ids.grantId, afterCopyId: 'invalid' }],
    ['copy-history', { ...ids, afterRevision: -1 }],
    ['copy-history', { ...ids, afterRevision: 1.1 }],
    ['copy-register', { ...register, kind: 'transmit' }],
    ['copy-register', { ...register, datasetVersion: 'Contact a third party' }],
    ['copy-register', { ...register, recipientRef: 'https://example.invalid' }],
    ['copy-register', { ...register, evidenceRef: undefined }],
    ['copy-register', { ...register, payload: 'Synthetic fixture' }],
    ['copy-disposition', { ...dispose, state: 'sent' }],
    ['copy-disposition', { ...dispose, state: 'deleted' }],
    ['copy-disposition', { ...dispose, state: 'retained' }],
    [
      'copy-disposition',
      { ...dispose, state: 'retained', basis: 'other', retainUntil: '2031-01-01T00:00:00.000Z' },
    ],
    [
      'copy-disposition',
      { ...dispose, state: 'retained', basis: 'legal', retainUntil: '2031-02-29T00:00:00.000Z' },
    ],
    ['copy-disposition', { ...dispose, revision: 0 }],
    ['copy-disposition', { ...dispose, requestId: ['aa'] }],
    ['copy-disposition', { ...dispose, evidenceRef: 'Missing receipt' }],
    ['copy-disposition', { ...dispose, note: 'Synthetic fixture' }],
  ])
    await assert.rejects(teamSamples(pool, op, body, teamPolicy), /INVALID_TEAM_SAMPLE/);
});

const user = { role: 'user', content: 'Synthetic question' };
const reply = { role: 'assistant', content: 'Synthetic reply' };
const tool = { toolName: 'Read', toolCallId: 'owned-call-1' };
const call = { ...tool, role: 'assistant', content: '', toolArguments: '{}' };
const output = { ...tool, role: 'tool', content: 'Synthetic output' };

async function rejectBeforeStorage(messages, other = {}) {
  const input = {
    grantId: randomUUID(),
    scopeId: randomUUID(),
    subjectId: randomUUID(),
    reviewRef: randomUUID(),
    record: {
      schemaVersion: 1,
      purpose: 'model_training',
      id: randomUUID(),
      conversationId: randomUUID(),
      capturedAt: new Date().toISOString(),
      clientVersion: '1.0.0',
      status: 'completed',
      messages,
      ...other,
    },
  };
  const pool = {
    connect() {
      throw new Error('Unexpected storage access');
    },
  };
  await assert.rejects(
    teamSamples(pool, 'receive', input, teamPolicy),
    /INVALID_(?:TRAINING_RECORD|TEAM_SAMPLE)/
  );
}

test('a completed status cannot substitute for a complete question and answer', async () => {
  for (const messages of [
    [reply, user, reply],
    [user, reply, user],
    [user, reply, user, { ...reply, content: ' ' }],
  ])
    await rejectBeforeStorage(messages);
  await rejectBeforeStorage([user, reply], { context: { complete: false } });
  for (const status of ['failed', 'interrupted']) await rejectBeforeStorage([user, reply], { status });
});

test('tool calls require matching results, unambiguous identities and a final answer', async () => {
  for (const middle of [
    [call],
    [output],
    [call, output, output],
    [call, output, call, output],
    [call, { ...output, toolName: 'Write' }],
    [call, { ...output, toolCallId: 'other' }],
    [
      { ...call, toolCallId: '' },
      { ...output, toolCallId: '' },
    ],
    [{ ...call, toolArguments: '{"missing":' }, output],
  ])
    await rejectBeforeStorage([user, ...middle, reply]);
  await rejectBeforeStorage([user, reply, call, output]);
});

test('reviewed bytes containing unredacted text, tool input or tool identifiers never reach storage', async () => {
  const secret = 'Bearer synthetic-sensitive';
  await rejectBeforeStorage([{ ...user, content: secret }, reply]);
  await rejectBeforeStorage([user, { ...call, toolArguments: '{"password":"fixture-only"}' }, output, reply]);
  await rejectBeforeStorage([user, call, { ...output, content: secret }, reply]);
  await rejectBeforeStorage([
    user,
    { ...call, toolCallId: secret },
    { ...output, toolCallId: secret },
    reply,
  ]);
});
