import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as next } from 'node:timers/promises';
import { fixture } from './work-broker.test-support.js';
import { captureNativeRemoteSourceClient } from '../src/remotes/source-client-owner.mjs';
import { createMobileDeviceAuth } from '../src/mobile-device-auth.js';
import { createMobileDeviceLifecycle } from '../src/mobile-device-lifecycle.js';
import { createAccountLoginContexts } from '../src/account-login-context.js';

const capabilities = { teamWorkReadV1: true, teamWorkReviewV1: true, teamDeviceReviewV1: true };
const address = { threadId: 'review-original', workId: 'work', graphId: 'project' };
const review = { ...address, graphRevision: 9, resultId: 'reviewed', action: 'approve' };
const graph = {
  ...address,
  graphRevision: 9,
  resultId: 'reviewed',
  title: 'Verifier',
  state: 'waiting_review',
  nodes: [{ nodeId: 'impl', sourceThreadId: 'a', workId: 'member', dependsOn: [] }],
  attempts: [{ nodeId: 'impl', attemptId: 'first', generation: 1, state: 'verified' }],
};
const answer = { graph, outputs: [{ nodeId: 'impl', attemptId: 'first', text: 'Inspected local output' }] };

async function device(t, enabled = true) {
  for (const key of ['KCODER_TEAM_PILOT', 'KCODER_TEAM_DEVICE_REVIEW_PILOT']) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    process.env[key] = enabled ? '1' : '0';
  }
  const directory = await mkdtemp(join(tmpdir(), 'kcoder-device-review-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const auth = createMobileDeviceAuth({ directory, identity: 'review-fixture' });
  const lifecycle = createMobileDeviceLifecycle({
    families: new Map(),
    authSessions: new Map(),
    sessionSockets: new Map(),
    loginContexts: createAccountLoginContexts(),
    mobileDeviceAuth: auth,
    getServerIds: () => ['local'],
    allowsSurface: () => true,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
  });
  const grant = await auth.pair();
  const { session } = lifecycle.registerGrant(grant);
  const owner = await lifecycle.captureOriginalOperationOwner(grant.accessToken, session);
  const f = fixture();
  t.after(() => f.broker.clearTransientState());
  const c = f.client('paired');
  const target = { id: 'local', runtime: 'kcoder', transport: 'local' };
  c.nativeRemoteSourceOwner = captureNativeRemoteSourceClient({
    client: c,
    broker: f.broker,
    sourceTarget: target,
    sourceWorkspace: '/fixture',
    session,
    authorizationOwner: c.authorizationOwner,
    verifySession: () => true,
    getTarget: (id) => (id === 'local' ? target : null),
    targetSignature: () => JSON.stringify(target),
    accountIdentity: () => null,
    accountGeneration: () => 1,
    originalDeviceOwner: owner,
  });
  const protocolVersion = '2026-07-27';
  const initialize = await f.request(c, 1, 'initialize', {
    protocolVersion,
    clientInfo: { name: 'mobile', version: '1' },
    capabilities: { experimental: capabilities },
  });
  assert.equal(initialize.params.capabilities.experimental.teamDeviceReviewV1, undefined);
  await f.respond(initialize.id, {
    result: { protocolVersion, capabilities: { experimental: { ...capabilities, residentThreads: true } } },
  });
  assert.equal(c.messages.at(-1).result.capabilities.experimental.teamDeviceReviewV1 === true, enabled);
  f.broker.threadOwners.set(address.threadId, c);
  let seq = 1;
  const request = async (method, p) => {
    const before = f.requests.length;
    const id = ++seq;
    const submitted = await f.request(c, id, method, p);
    if (submitted || method !== 'team/review/record') return submitted;
    const end = performance.now() + 3000;
    while (performance.now() < end) {
      if (f.requests.length > before) return f.requests.at(-1);
      if (c.messages.at(-1)?.id === id) return null;
      await next();
    }
    assert.fail('No admission decision for the mobile review');
  };
  const show = async (result = answer) => {
    const read = await request('team/result/read', address);
    await f.respond(read.id, { result });
  };
  const begin = async (p = review) => {
    assert.equal(await request('team/review/challenge', p), null);
    assert.equal(c.messages.at(-1).id, seq);
    return c.messages.at(-1).result?.reviewChallenge;
  };
  const prove = async (reviewChallenge, extra = {}) => {
    const { confirmTeamReview } = await import('../src/team-device-review.mjs');
    return confirmTeamReview({
      reviewChallenge,
      deviceId: grant.deviceId,
      refreshToken: grant.refreshToken,
      ...extra,
    });
  };
  return { ...f, c, request, show, begin, prove, auth, grant };
}

test('a paired phone needs a fresh grant for just the version it inspected', async (t) => {
  const d = await device(t);
  const record = (p) => d.request('team/review/record', p);
  assert.equal(await record({ ...review, requestId: 'direct' }), null);
  assert.equal(await d.begin(), undefined);
  await d.show();
  for (const delta of [
    { action: 'approve_and_complete' },
    { graphRevision: 8 },
    { resultId: 'stale' },
    { workId: 'other' },
  ]) {
    assert.equal(await d.begin({ ...review, ...delta }), undefined);
  }
  const challenge = await d.begin();
  assert.match(challenge, /^[0-9a-f-]{36}$/);
  const verified = await d.prove(challenge);
  assert.deepEqual(Object.keys(verified), ['requestId']);
  await assert.rejects(d.prove(challenge));
  const payload = { ...review, ...verified };
  const pending = await record(payload);
  assert.deepEqual(pending.params, payload);
  await d.respond(pending.id, {
    result: {
      graph: { ...graph, graphRevision: 10, state: 'completed' },
      operation: {
        graphId: graph.graphId,
        method: 'team/review/record',
        requestId: verified.requestId,
        state: 'accepted',
      },
    },
  });
  assert.equal(d.c.messages.at(-1).result.graph.state, 'completed');
  assert.equal(await record(payload), null);
  assert.equal(d.requests.filter((r) => r.method === 'team/review/record').length, 1);
  assert.ok(!JSON.stringify(d.requests).includes(d.grant.refreshToken));
  const current = await d.auth.inspectAccessAuthorization(d.grant.accessToken);
  assert.equal(current.deviceId, d.grant.deviceId);
});

test('a mobile confirmation cannot cross actions, rotations, grants or devices', async (t) => {
  const d = await device(t);
  const other = await d.auth.pair();
  await d.show();
  await assert.rejects(d.prove(await d.begin(), { refreshToken: other.refreshToken }));
  await assert.rejects(d.prove(await d.begin(), { deviceId: other.deviceId }));
  await assert.rejects(d.prove(await d.begin(), { rotationId: 'do-not-rotate-with-approval' }));
  const verified = await d.prove(await d.begin());
  assert.equal(await d.request('team/review/record', { ...review, ...verified, action: 'reject' }), null);
  const rotated = await d.begin();
  await d.auth.refresh(d.grant.refreshToken, 'different-rotation-identity');
  await assert.rejects(d.prove(rotated));
  assert.equal(d.requests.filter((r) => r.method === 'team/review/record').length, 0);
});

test('a phone losing its thread or device grant can no longer approve', async (t) => {
  const d = await device(t);
  await d.show();
  const proof = await d.prove(await d.begin());
  d.broker.threadOwners.clear();
  assert.equal(await d.request('team/review/record', { ...review, ...proof }), null);
  d.broker.threadOwners.set(address.threadId, d.c);
  const challenge = await d.begin();
  await d.auth.revoke(d.grant.deviceId);
  await assert.rejects(d.prove(challenge));
  assert.equal(d.requests.filter((r) => r.method === 'team/review/record').length, 0);
});

test('the disabled mobile review pilot cannot be enabled by client capability flags', async (t) => {
  const d = await device(t, false);
  assert.equal(await d.begin(), undefined);
  assert.equal(await d.request('team/review/record', { ...review, requestId: 'direct' }), null);
});

test('a later revocation blocks even a valid outstanding decision before its native send', async (t) => {
  const d = await device(t);
  await d.show();
  const proof = await d.prove(await d.begin());
  await d.auth.revoke(d.grant.deviceId);
  assert.equal(await d.request('team/review/record', { ...review, ...proof }), null);
  assert.equal(d.requests.filter((r) => r.method === 'team/review/record').length, 0);
});

test('missing output or an expired challenge never grants approval', async (t) => {
  const d = await device(t);
  await d.show({ ...answer, outputs: [] });
  assert.equal(await d.begin(), undefined);
  await d.show();
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const challenge = await d.begin();
  now += 60001;
  await assert.rejects(d.prove(challenge));
  const replacement = await d.prove(await d.begin());
  now += 60001;
  assert.equal(await d.request('team/review/record', { ...review, ...replacement }), null);
  assert.equal(d.requests.filter((r) => r.method === 'team/review/record').length, 0);
});

test('a detached or replaced connection cannot complete an earlier challenge', async (t) => {
  const d = await device(t);
  await d.show();
  const challenge = await d.begin();
  d.broker.continuousWork.detach(d.c);
  await assert.rejects(d.prove(challenge));
});

test('a forwarding exception cannot be reported as a definite pre-admission refusal', async (t) => {
  const d = await device(t);
  await d.show();
  const proof = await d.prove(await d.begin());
  const forward = d.broker.forwardClientRequest.bind(d.broker);
  let called = 0;
  t.mock.method(d.broker, 'forwardClientRequest', (client, message) => {
    if (++called === 2) throw Error('unconfirmed handoff');
    return forward(client, message);
  });
  assert.equal(await d.request('team/review/record', { ...review, ...proof }), null);
  assert.equal(d.c.messages.at(-1).error.code, -32034);
});
