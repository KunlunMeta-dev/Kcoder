import assert from 'node:assert/strict';
import test from 'node:test';
import { win32 } from 'node:path';
import { createLocalWorkspaceHandover } from './local-workspace-handover.mjs';

const route = '/api/startup/local-workspace-handover';
const cwd = 'D:\\owned\\workspace';
const signature = target => JSON.stringify(target);
const workspaceFor = (target, reported = target.cwd) => win32.resolve(reported).toLowerCase();
const keyFor = target => JSON.stringify([signature(target), workspaceFor(target)]);
const target = (id, path = cwd) => ({ id, cwd: path, transport: 'local', runtime: 'kcoder', image: 'installed' });
const backend = (target, experimental = { integrationScopeV1: true, connectivityV1: true }) => ({
  targetId: target.id, agentMessageTargetSignature: signature(target), child: { exitCode: null, signalCode: null },
  ownsChannelHost: true, idleShutdown: {}, closed: false, acceptsClient: true,
  initializeResponse: { result: { cwd: target.cwd, capabilities: { experimental } } },
  close() { this.closed = true; this.child.exitCode = 0; },
});
const pause = () => {
  let resolve;
  const lock = new Promise(accept => { resolve = accept; });
  return { lock, resolve };
};

function fixture() {
  const source = target('local'), destination = target('alias', 'D:\\owned\\other\\..\\WORKSPACE');
  const unrelated = target('unrelated', 'D:\\elsewhere');
  const configured = new Map([source, destination, unrelated].map(value => [value.id, value]));
  const original = backend(source), brokers = [original];
  let allowed = 'owned-session', stopCalls = 0, startCalls = 0;
  let release = async verify => {
    if (!await verify()) return { status: 'changed' };
    original.close();
    return { status: 'stopped' };
  };
  let connect = async (target, reservation) => {
    api.admit(target, keyFor(target), reservation);
    const started = backend(target);
    brokers.push(started);
    return started;
  };
  original.stopWhenIdle = async verify => { stopCalls++; return release(verify); };
  const api = createLocalWorkspaceHandover({
    authorize: async () => allowed, sameOrigin: req => req.origin === 'owned',
    readBody: async req => req.body, respond: (res, code, body) => Object.assign(res, { code, body }),
    getTarget: id => configured.get(id), matchesInstalledImage: target => target.image === 'installed',
    workspaceFor, signature, brokersInWorkspace: workspace => brokers.filter(broker => {
      const owner = configured.get(broker.targetId);
      return owner && workspaceFor(owner) === workspace;
    }),
    connect: async (...args) => { startCalls++; return connect(...args); },
  });
  async function request(intent = { destinationTargetId: destination.id }, options = {}) {
    const response = {};
    await api.handle({ method: 'POST', origin: 'owned', body: JSON.stringify(intent), ...options }, response, route);
    return response;
  }
  return {
    api, request, source, destination, unrelated, original, configured, brokers,
    revoke: () => { allowed = null; }, injectRelease: fn => { release = fn; }, injectConnect: fn => { connect = fn; },
    counts: () => [stopCalls, startCalls],
  };
}

test('eager warmup leaves a shared installed workspace for the first actual connection', () => {
  const f = fixture();
  const thirdAlias = target('third-alias', 'd:\\owned\\WORKSPACE');
  const unverified = { ...target('unverified', f.unrelated.cwd), image: 'other-program' };
  const remote = { ...target('remote', f.unrelated.cwd), transport: 'ssh' };
  const secured = { ...target('secured', f.unrelated.cwd), security: {} };
  const invalid = { ...target('invalid'), get cwd() { throw new Error('workspace missing'); } };
  const targets = [f.source, f.unrelated, unverified, remote, f.destination, secured, invalid, thirdAlias];
  assert.deepEqual([...f.api.sharedDefaultWorkspaces(targets)], [[workspaceFor(f.source), [f.source, f.destination, thirdAlias]]]);
  assert.deepEqual([...f.api.sharedDefaultWorkspaces([f.source, f.unrelated])], []);
  assert.doesNotThrow(() => f.api.admit(f.source, keyFor(f.source)));
  assert.doesNotThrow(() => f.api.admit(f.destination, keyFor(f.destination)));
  assert.deepEqual(f.counts(), [0, 0]);
});

test('a status read of shared workspaces only reports current brokers and preserves the caller scope', () => {
  const f = fixture();
  const targets = [f.source, f.destination, f.unrelated];
  const shared = f.api.sharedDefaultWorkspaces(targets);
  assert.deepEqual([...f.api.observeSharedWorkspaceHealth(shared, [f.destination])], [[f.destination, null]]);
  assert.deepEqual([...f.api.observeSharedWorkspaceHealth(shared, [f.source, f.unrelated])],
    [[f.source, f.original.initializeResponse.result]]);
  f.configured.set(f.source.id, { ...f.source, profile: 'changed' });
  assert.equal(f.api.observeSharedWorkspaceHealth(shared, targets).size, 0);
  f.configured.set(f.source.id, f.source);
  f.original.close();
  assert.equal(f.api.observeSharedWorkspaceHealth(shared, targets).size, 0);
  assert.deepEqual(f.counts(), [0, 0]);
});

test('shared-root automatic connections cannot create or borrow a sibling runtime', () => {
  const f = fixture();
  const catalog = [...f.configured.values()];
  assert.equal(f.api.restrictsAutomaticConnection(f.source, undefined, catalog), true);
  assert.equal(f.api.restrictsAutomaticConnection(f.destination, undefined, catalog), true);
  assert.equal(f.api.restrictsAutomaticConnection(f.unrelated, undefined, catalog), false);
  assert.equal(f.api.restrictsAutomaticConnection(f.unrelated, cwd, catalog), true);
  assert.equal(f.api.restrictsAutomaticConnection({ ...f.destination, image: 'external' }, undefined, catalog), false);
  assert.equal(f.api.existingRuntimeForObservation(f.destination, keyFor(f.destination)), null);
  assert.equal(f.api.existingRuntimeForObservation(f.destination, keyFor(f.destination), f.brokers), null);
  assert.equal(f.api.existingRuntimeForObservation(f.source, keyFor(f.source), f.brokers), f.original);
  for (const stale of [
    { ...f.original, initializeResponse: null },
    { ...f.original, acceptsClient: false },
    { ...f.original, idleShutdown: { closing: true } },
    { ...f.original, agentMessageTargetSignature: 'obsolete' },
    { ...f.original, child: { exitCode: 1, signalCode: null } },
  ]) assert.equal(f.api.existingRuntimeForObservation(f.source, keyFor(f.source), [stale]), null);
  f.configured.set(f.source.id, { ...f.source, profile: 'changed' });
  assert.equal(f.api.existingRuntimeForObservation(f.source, keyFor(f.source), f.brokers), null);
  assert.deepEqual(f.counts(), [0, 0]);
});

test('destination-only handover reserves the canonical root until a fresh verified Native is listening', async () => {
  const f = fixture(), waiting = pause(), launched = pause(), closeOriginal = pause(), finishLaunch = pause();
  f.injectRelease(async verify => {
    waiting.resolve();
    await closeOriginal.lock;
    assert.equal(await verify(), true);
    f.original.close();
    return { status: 'stopped' };
  });
  f.injectConnect(async (destination, reservation) => {
    assert.equal(f.original.closed, true);
    f.api.admit(destination, keyFor(destination), reservation);
    assert.throws(() => f.api.admit(f.source, keyFor(f.source), reservation), /HANDOVER_IN_PROGRESS/);
    launched.resolve();
    await finishLaunch.lock;
    const ready = backend(destination);
    f.brokers.push(ready);
    return ready;
  });
  const pending = f.request();
  await waiting.lock;
  assert.deepEqual(await f.request(), { code: 409, body: { status: 'busy', destinationTargetId: 'alias' } });
  assert.equal(f.api.existingRuntimeForObservation(f.source, keyFor(f.source), f.brokers), null);
  assert.throws(() => f.api.admit(f.source, keyFor(f.source)), /HANDOVER_IN_PROGRESS/);
  assert.throws(() => f.api.admit(f.destination, keyFor(f.destination)), /HANDOVER_IN_PROGRESS/);
  assert.doesNotThrow(() => f.api.admit(f.unrelated, keyFor(f.unrelated)));
  assert.deepEqual(f.counts(), [1, 0]);
  closeOriginal.resolve();
  await launched.lock;
  assert.throws(() => f.api.admit(f.source, keyFor(f.source)), /HANDOVER_IN_PROGRESS/);
  finishLaunch.resolve();
  assert.deepEqual(await pending, { code: 200, body: { status: 'ready', destinationTargetId: 'alias' } });
  assert.doesNotThrow(() => f.api.admit(f.destination, keyFor(f.destination)));
  assert.deepEqual(await f.request(), { code: 200, body: { status: 'ready', destinationTargetId: 'alias' } });
  assert.deepEqual(f.counts(), [1, 1], 'No repeated stop/start for the current destination owner');
});

test('handover accepts only authorized same-origin requests naming eligible saved targets', async () => {
  const f = fixture();
  for (const [body, options, status] of [
    [{ destinationTargetId: 'alias' }, { origin: 'outside' }, 403],
    [{ destinationTargetId: 'alias' }, { method: 'GET' }, 405],
    [{ destinationTargetId: 'alias', command: 'forged' }, {}, 400],
    [{ destinationTargetId: 'alias', sourceTargetId: 'alias' }, {}, 400],
    [{ destinationTargetId: 'alias', sourceTargetId: null }, {}, 400],
    [{ destinationTargetId: 'alias', sourceTargetId: 'unrelated' }, {}, 409],
    [{ destinationTargetId: 'missing' }, {}, 409],
    [{ destinationTargetId: 'unrelated' }, {}, 409],
  ]) assert.equal((await f.request(body, options)).code, status);
  f.configured.set('alias', { ...f.destination, transport: 'ssh' });
  assert.equal((await f.request()).body.status, 'unavailable');
  f.configured.set('alias', { ...f.destination, image: 'unverified' });
  assert.equal((await f.request()).body.status, 'unavailable');
  f.revoke();
  assert.deepEqual(await f.request(), { code: 403, body: { status: 'unavailable' } });
  assert.deepEqual(f.counts(), [0, 0]);
});

test('an authorized destination retains its own provider profile and settings overlay when starting', async () => {
  const f = fixture();
  const configuredAlias = { ...f.destination, profile: 'other', settingsFile: 'D:\\owned\\settings-overlay.jsonc' };
  f.configured.set('alias', configuredAlias);
  f.injectConnect(async (selected, reservation) => {
    assert.equal(selected, configuredAlias);
    f.api.admit(selected, keyFor(selected), reservation);
    const ready = backend(selected);
    f.brokers.push(ready);
    return ready;
  });
  assert.deepEqual(await f.request(), { code: 200, body: { status: 'ready', destinationTargetId: 'alias' } });
});

test('active resources, ambiguous owners and missing native workspace witnesses prevent release', async () => {
  const f = fixture();
  f.original.hasProtectedIdleResources = true;
  assert.equal((await f.request()).body.status, 'busy');
  f.original.hasProtectedIdleResources = false;
  f.original.idleShutdown.operation = Promise.resolve();
  assert.equal((await f.request()).body.status, 'busy');
  f.original.idleShutdown.operation = null;
  f.brokers.push(backend(f.destination));
  assert.equal((await f.request()).body.status, 'busy');
  f.brokers.pop();
  delete f.original.initializeResponse.result.cwd;
  assert.equal((await f.request()).body.status, 'unavailable');
  assert.deepEqual(f.counts(), [0, 0]);
});

test('a changed authority before actual idle shutdown cannot release the original', async () => {
  const f = fixture();
  f.injectRelease(async revalidate => {
    f.revoke();
    assert.equal(await revalidate(), false);
    return { status: 'changed' };
  });
  assert.deepEqual(await f.request(), { code: 409, body: { status: 'unavailable', destinationTargetId: 'alias' } });
  assert.equal(f.original.closed, false);
  assert.deepEqual(f.counts(), [1, 0]);
  assert.doesNotThrow(() => f.api.admit(f.source, keyFor(f.source)));
});

test('unconfirmed old exit or new initialization never asserts a successful handover', async () => {
  for (const status of ['unknown', 'stopped']) {
    const f = fixture();
    f.injectRelease(async () => ({ status }));
    assert.deepEqual(await f.request(), { code: 503, body: { status: 'unknown', destinationTargetId: 'alias' } });
    assert.deepEqual(f.counts(), [1, 0], 'The original never actually exited');
  }
  const f = fixture();
  f.injectConnect(async (destination, reservation) => {
    f.api.admit(destination, keyFor(destination), reservation);
    const incomplete = backend(destination, {});
    f.brokers.push(incomplete);
    return incomplete;
  });
  assert.deepEqual(await f.request(), { code: 503, body: { status: 'unknown', destinationTargetId: 'alias' } });
  assert.equal(f.original.closed, true);
});

test('an authorization or owner change after a confirmed release requires reconciliation', async () => {
  for (const changed of ['authority', 'owner']) {
    const f = fixture();
    f.injectRelease(async () => {
      f.original.close();
      if (changed === 'authority') f.revoke();
      else f.brokers.push(backend(f.source));
      return { status: 'stopped' };
    });
    assert.deepEqual(await f.request(), { code: 503, body: { status: 'unknown', destinationTargetId: 'alias' } });
    assert.deepEqual(f.counts(), [1, 0]);
  }
});
