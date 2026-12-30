import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskBoardReader, TASK_BOARD_READ_CAPABILITY, validTaskBoardRequest } from './agent-message-router-task-board.js';
import { ROUTER_METHODS } from './agent-message-router-private.js';

const scope = (targetId, workspaceId) => ({ targetId, workspaceId });
const endpoint = (targetId, workspaceId, supported = true) => ({
  workspace: scope(targetId, workspaceId),
  identity: { ...scope(targetId, workspaceId), principal: { kind: 'localOs' },
    identityEpoch: 'owned-epoch', publicKey: new Array(32).fill(1) },
  supported,
});
const item = (workspace, threadId, updatedAtMs) => ({
  threadId, address: { ...workspace, threadId }, title: threadId, updatedAtMs,
  state: 'waiting', stateReason: 'answer', latestTurnStatus: null,
  goal: { availability: 'unavailable' }, pendingApprovals: null, pendingQuestions: 1, work: null,
});

function fixture(beforeRequest = async () => {}) {
  const own = endpoint('local', 'home');
  const otherWorkspace = endpoint('local', 'other');
  const ssh = endpoint('ssh-target', 'remote');
  const old = endpoint('old-target', 'remote', false);
  const endpoints = [own, otherWorkspace, ssh, old];
  const observations = new Map([
    [own, [item(own.workspace, 'owned', 100)]],
    [otherWorkspace, [item(otherWorkspace.workspace, 'other-work', 200)]],
    [ssh, [item(ssh.workspace, 'ssh-work', 300)]],
  ]);
  const denied = new Set();
  const hidden = new Set();
  const requests = [];
  let activeLeases = 0;
  let directoryReads = 0;
  let retired = false;
  let clock = 1;
  const source = {
    endpoint: own, address: { ...own.workspace, threadId: 'source' }, sourceThreadId: 'source',
    authorizationId: 'current-authority', bindingHandle: {},
    verify() { assert.equal(retired, false, 'source retired'); },
    async checkCurrentAuthority() { this.verify(); },
  };
  const read = createTaskBoardReader({
    async candidateEndpoints(authenticated) {
      authenticated.verify();
      directoryReads++;
      return { entries: endpoints, complete: true };
    },
    async refreshEndpoint(authenticated) { authenticated.verify(); },
    async endpointFeatureCapabilities(target) {
      return new Set(target.supported ? [TASK_BOARD_READ_CAPABILITY] : []);
    },
    acquireEndpoint() {
      let held = true;
      activeLeases++;
      return { verify() { assert.equal(held, true); }, release() { assert.equal(held, true); held = false; activeLeases--; } };
    },
    async nativeRequest(target, method, request, proof) {
      assert.equal(method, ROUTER_METHODS.taskBoard);
      assert.deepEqual(proof.source, own.identity);
      assert.deepEqual(proof.destination, target.identity);
      assert.deepEqual(request.workspace, target.workspace);
      assert.equal(request.sourceThreadId, 'source');
      requests.push({ target, verifyOnly: request.verifyOnly, threadIds: request.verifyThreadIds });
      await beforeRequest(target, request);
      if (denied.has(target)) return { workspace: target.workspace, status: 'denied', observedAtMs: null, items: [] };
      if (request.verifyThreadIds?.some(id => hidden.has(id)))
        return { workspace: target.workspace, status: 'unavailable', observedAtMs: null, items: [] };
      return { workspace: target.workspace, status: 'observed', observedAtMs: 900,
        items: request.verifyOnly ? [] : observations.get(target) };
    },
    authorityStamp: () => 'held',
    now: () => clock,
  });
  return { own, otherWorkspace, ssh, denied, hidden, observations, source, read, requests,
    leases: () => activeLeases, directoryReads: () => directoryReads, retire() { retired = true; },
    advanceClock(milliseconds) { clock += milliseconds; } };
}

test('task board observes other workspaces and targets with one held, ordered page', async () => {
  const f = fixture();
  const request = { scope: { kind: 'visible' }, states: ['waiting'], limit: 1 };
  const first = await f.read(f.source, request);
  assert.equal(first.coverage, 'partial');
  assert.deepEqual(first.items.map(item => item.threadId), ['ssh-work']);
  assert.equal(first.scopes.find(scope => scope.workspace.targetId === 'old-target').status, 'unsupported');
  assert.ok(first.nextCursor);
  const observations = f.requests.filter(request => !request.verifyOnly).length;
  const second = await f.read(f.source, { ...request, cursor: first.nextCursor });
  assert.deepEqual(second.items.map(item => item.threadId), ['other-work']);
  assert.equal(f.requests.filter(request => !request.verifyOnly).length, observations);
  assert.deepEqual(f.requests.filter(request => request.threadIds).map(request => request.threadIds), [['other-work']]);
  assert.equal(f.directoryReads(), 1);
  assert.equal(f.leases(), 0);
});

test('task board continuation checks the exact rows still belong to the destination', async () => {
  const f = fixture();
  const request = { scope: { kind: 'visible' }, limit: 1 };
  const first = await f.read(f.source, request);
  f.hidden.add('other-work');
  await assert.rejects(f.read(f.source, { ...request, cursor: first.nextCursor }), /TASK_BOARD_CURSOR_INVALID/);
  assert.equal(f.directoryReads(), 1);
  assert.equal(f.leases(), 0);
});

test('task board releases its held lease when the caller cancels an outstanding read', async () => {
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  const f = fixture(async () => { entered.resolve(); await held.promise; });
  const controller = new AbortController();
  const reading = f.read(f.source, { scope: { kind: 'workspace', ...f.ssh.workspace } }, controller.signal);
  try {
    await entered.promise;
    assert.equal(f.leases(), 1);
    controller.abort();
    await assert.rejects(reading, /TASK_BOARD_CANCELLED/);
    assert.equal(f.leases(), 0);
  } finally {
    held.resolve();
  }
});

test('task board discards a destination reply after the original source is retired', async () => {
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  const f = fixture(async () => { entered.resolve(); await held.promise; });
  const reading = f.read(f.source, { scope: { kind: 'workspace', ...f.ssh.workspace } });
  await entered.promise;
  f.retire();
  held.resolve();
  await assert.rejects(reading, /source retired/);
  assert.equal(f.leases(), 0);
});

test('task board continuation rechecks destination policy before returning held facts', async () => {
  const f = fixture();
  const request = { scope: { kind: 'visible' }, limit: 1 };
  const first = await f.read(f.source, request);
  f.denied.add(f.otherWorkspace);
  await assert.rejects(f.read(f.source, { ...request, cursor: first.nextCursor }), /TASK_BOARD_CURSOR_INVALID/);
  assert.equal(f.directoryReads(), 1);
  assert.equal(f.leases(), 0);
  await assert.rejects(f.read(f.source, { scope: { kind: 'workspace', ...f.otherWorkspace.workspace } }),
    /TASK_BOARD_NOT_PERMITTED/);
});

test('task board target scope selects its workspaces and binds cursors to the original owner', async () => {
  const f = fixture();
  const request = { scope: { kind: 'target', targetId: 'local' }, limit: 1 };
  const first = await f.read(f.source, request);
  assert.equal(first.coverage, 'complete');
  assert.deepEqual(first.items.map(row => row.threadId), ['other-work']);
  assert.ok(first.scopes.every(scope => scope.workspace.targetId === 'local'));
  await assert.rejects(f.read({ ...f.source, bindingHandle: {} }, { ...request, cursor: first.nextCursor }),
    /TASK_BOARD_CURSOR_INVALID/);
  f.advanceClock(120_001);
  await assert.rejects(f.read(f.source, { ...request, cursor: first.nextCursor }), /TASK_BOARD_CURSOR_INVALID/);
  assert.equal(f.directoryReads(), 1);
});

test('task board refuses forged selectors and drops rows attributed to another endpoint', async () => {
  assert.equal(validTaskBoardRequest({ scope: { kind: 'visible', targetId: 'local' } }), false);
  assert.equal(validTaskBoardRequest({ sourceThreadId: 'another' }), false);
  assert.equal(validTaskBoardRequest({ updatedFromMs: 20, updatedBeforeMs: 19 }), false);
  const f = fixture();
  f.observations.set(f.ssh, [item(f.own.workspace, 'misattributed', 500)]);
  const result = await f.read(f.source, { scope: { kind: 'visible' } });
  assert.equal(result.coverage, 'partial');
  assert.equal(result.items.some(row => row.threadId === 'misattributed'), false);
  assert.equal(result.scopes.find(scope => scope.workspace.targetId === 'ssh-target').status, 'unavailable');
  assert.equal(f.leases(), 0);
});
