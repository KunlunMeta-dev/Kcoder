import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './work-broker.test-support.js';

test('only a real Electron host needs Node mode in the otherwise private worker environment', async () => {
  const { workerEnvironment } = await import('../src/team-worker-pilot/channel.mjs');
  const worker = 'a'.repeat(64);
  const expected = { KCODER_CONFIG_DIR: '/private', KCODER_TEAM_WORKER_ID: worker };
  assert.deepEqual(workerEnvironment('/private', worker, { node: '24' }), expected);
  assert.deepEqual(workerEnvironment('/private', worker, { electron: '42.3.3', node: '24' }), {
    ...expected,
    ELECTRON_RUN_AS_NODE: '1',
  });
});

const graph = {
  graphId: 'graph-1',
  graphRevision: 1,
  workId: 'work-1',
  threadId: 'thread-1',
  title: 'Private pilot text',
  state: 'draft',
  attempts: [],
  nodes: [
    { nodeId: 'check', sourceThreadId: 't1', workId: 'w1', dependsOn: ['build'] },
    { nodeId: 'build', sourceThreadId: 't2', workId: 'w2', dependsOn: [] },
  ],
};
const ref = { graphId: graph.graphId, workId: graph.workId, threadId: graph.threadId };
const job = {
  ...ref,
  graphRevision: 1,
  assignmentId: 'a1',
  generation: 1,
  attemptId: 'e1',
  reservationId: 'r1',
  workerId: 'worker1',
  units: 5,
};
function env(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    process.env[key] = value;
  }
}

async function setup(t, existingDirectory) {
  const dir = existingDirectory ?? (await mkdtemp(join(tmpdir(), 'kcoder-worker-pilot-')));
  if (!existingDirectory) t.after(() => rm(dir, { recursive: true, force: true }));
  env(t, {
    KCODER_CONFIG_DIR: dir,
    KCODER_TEAM_PILOT: '1',
    KCODER_TEAM_WORKER_PILOT: '1',
    KCODER_TEAM_WORKER_BUDGET: '8',
  });
  const f = fixture();
  t.after(() => f.broker.clearTransientState());
  const c = f.client('owner');
  const caps = { teamWorkReadV1: true, teamWorkRunV1: true, teamWorkLocalCheckV1: true };
  const protocolVersion = '2026-07-27';
  const sent = await f.request(c, 'i', 'initialize', {
    protocolVersion,
    clientInfo: { name: 'worker-test', version: '1' },
    capabilities: { experimental: caps },
  });
  await f.respond(sent.id, {
    collectionScope: 'team',
    result: { protocolVersion, capabilities: { experimental: { residentThreads: true, ...caps } } },
  });
  f.broker.threadOwners.set(graph.threadId, c);
  const call = (phase, input = job) => f.broker.teamWorkerPilot(c, phase, input);
  const read = async () => {
    const query = await f.request(c, 'r', 'team/read', ref);
    await f.respond(query.id, { result: { graph }, collectionScope: 'team' });
  };
  return { ...f, c, call, read, dir };
}

test('private worker pilot is off by default and checks a real broker owner and observed graph', async (t) => {
  const f = await setup(t);
  await assert.rejects(f.call('run'), /PILOT_GRAPH/);
  await f.read();
  env(t, { KCODER_TEAM_WORKER_PILOT: '0' });
  await assert.rejects(f.call('run'), /PILOT_DISABLED/);
  env(t, { KCODER_TEAM_WORKER_PILOT: '1' });
  await assert.rejects(f.call('run', { ...job, command: 'untrusted' }), /PILOT_JOB/);
  await assert.rejects(f.call('run', { ...job, graphRevision: 2 }), /PILOT_GRAPH/);
  f.broker.threadOwners.clear();
  await assert.rejects(f.call('run'), /PILOT_OWNER/);
});

test('two actual processes inspect a claimed graph after restart without replay or charging twice', async (t) => {
  const f = await setup(t);
  await f.read();
  const first = await f.call('run');
  assert.equal(first.state, 'released');
  assert.equal(first.actual, 3);
  assert.equal(first.available, 5);
  assert.equal(first.starts, 1);
  assert.equal(first.order.length, 2);
  assert.doesNotMatch(JSON.stringify(first), /Private pilot text|build|check/);
  const next = await setup(t, f.dir);
  await next.read();
  const recovered = await next.call('inspect');
  assert.deepEqual(recovered, first);
  assert.deepEqual(await next.call('run'), first);
  await assert.rejects(next.call('run', { ...job, attemptId: 'e2' }), /PILOT_CONFLICT/);
});

test('contending initiators cannot overbook one ledger and a lost permit keeps its reservation', async (t) => {
  const f = await setup(t),
    other = await setup(t, f.dir);
  await f.read();
  await other.read();
  const jobs = [
    job,
    { ...job, workerId: 'worker2', assignmentId: 'a2', attemptId: 'e2', reservationId: 'r2' },
  ];
  const outcomes = await Promise.allSettled([f.call('prepare', jobs[0]), other.call('prepare', jobs[1])]);
  assert.equal(outcomes.filter((x) => x.status === 'fulfilled').length, 1);
  assert.match(outcomes.find((x) => x.status === 'rejected').reason.message, /PILOT_BUDGET/);
  const winner = jobs[outcomes.findIndex((x) => x.status === 'fulfilled')];
  assert.equal((await f.call('permit', winner)).state, 'permitted');
  const fresh = await setup(t, f.dir);
  await fresh.read();
  const pending = await fresh.call('inspect', winner);
  assert.equal(pending.available, 3);
  assert.equal(pending.starts, 0);
  const stopped = await fresh.call('stop', winner);
  assert.equal(stopped.available, 8);
  assert.equal(stopped.starts, 0);
  assert.equal((await fresh.call('run', winner)).starts, 0);
});

test('disconnect after target commits permits read-only reconciliation from a newly verified owner', async (t) => {
  const f = await setup(t);
  await f.read();
  const sent = await f.call('execute');
  assert.equal(sent.state, 'permitted');
  f.c.revoke();
  await assert.rejects(f.call('inspect'), /REMOTE_HOST_SOURCE_CLIENT_CHANGED/);
  const fresh = await setup(t, f.dir);
  await fresh.read();
  const recovered = await fresh.call('reconcile');
  assert.equal(recovered.state, 'released');
  assert.equal(recovered.available, 5);
  assert.equal(recovered.starts, 1);
  assert.deepEqual(await fresh.call('reconcile'), recovered);
});

test('explicit local-check requires a fresh native read and cannot start or overcharge a model', async (t) => {
  const f = await setup(t);
  assert.equal(f.c.messages.at(-1).result.capabilities.experimental.teamWorkLocalCheckV1, true);
  const params = { ...ref, graphRevision: 1, requestId: 'check-1', action: 'run' };
  await f.read();
  const run = async (seq, action) => {
    const upstream = await f.request(f.c, seq, 'team/local-check', { ...params, action });
    assert.equal(upstream.method, 'team/read');
    assert.deepEqual(upstream.params, ref);
    await f.respond(upstream.id, { result: { graph } });
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const poll = () => {
        if (f.c.messages.at(-1).id === seq) {
          resolve();
        } else if (Date.now() < deadline) setTimeout(poll, 5);
        else reject(Error('check timeout'));
      };
      poll();
    });
    return f.c.messages.at(-1);
  };
  const first = await run('req-1', 'run');
  assert.deepEqual(first.result.localCheck, {
    state: 'released',
    actual: 3,
    starts: 1,
    available: 5,
    order: [1, 0],
  });
  assert.deepEqual((await run('req-2', 'reconcile')).result, first.result);
  assert.equal(await f.request(f.c, 'req-3', 'team/local-check', { ...params, units: 0 }), null);
  assert.equal(f.c.messages.at(-1).error.code, -32602);
  assert.equal(
    f.requests.some((r) => ['team/start', 'turn/start'].includes(r.method)),
    false,
  );
});

test('two ended worker generations cannot borrow each other’s receipt', async (t) => {
  const f = await setup(t);
  await f.read();
  await f.call('prepare');
  assert.equal((await f.call('stop')).starts, 0);
  const retry = { ...job, generation: 2, attemptId: 'e2', reservationId: 'r2' };
  const next = await f.call('run', retry);
  assert.equal(next.registration, 2);
  assert.equal(next.starts, 1);
  assert.equal((await f.call('run')).starts, 0);
  assert.equal((await f.call('inspect', retry)).available, 5);
});

test('a completed target report can still be released after a stop crosses the last acknowledgement', async (t) => {
  const f = await setup(t);
  await f.read();
  const sent = await f.call('report');
  assert.equal(sent.state, 'reported');
  assert.equal(sent.available, 3);
  const fresh = await setup(t, f.dir);
  await fresh.read();
  const final = await fresh.call('stop');
  assert.equal(final.state, 'released');
  assert.equal(final.starts, 1);
  assert.equal(final.actual, 3);
  assert.equal(final.available, 5);
});

test('stale target ownership never opens a second run or reclaims the old budget', async (t) => {
  const f = await setup(t);
  await f.read();
  await f.call('permit');
  f.c.revoke();
  await assert.rejects(f.call('run'), /REMOTE_HOST_SOURCE_CLIENT_CHANGED/);
  const fresh = await setup(t, f.dir);
  await fresh.read();
  await assert.rejects(fresh.call('run'), /PILOT_NEEDS_RECONCILIATION/);
  await assert.rejects(
    fresh.call('run', { ...job, generation: 2, attemptId: 'e2', reservationId: 'r2' }),
    /PILOT_CONFLICT/,
  );
  assert.equal((await fresh.call('inspect')).available, 3);
});

test('three independent broker processes share one last reservation and reject a revoked owner', async (t) => {
  const { fork } = await import('node:child_process');
  const { once } = await import('node:events');
  const f = await setup(t);
  const owners = await Promise.all(
    [1, 2, 3].map(async (index) => {
      const proc = fork(new URL('./fixtures/worker-pilot-owner.mjs', import.meta.url), [], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: [],
        timeout: 10000,
        env: {
          KCODER_TEAM_PILOT: '1',
          KCODER_TEAM_WORKER_PILOT: '1',
          KCODER_CONFIG_DIR: f.dir,
          KCODER_TEAM_WORKER_BUDGET: '8',
        },
      });
      t.after(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill();
      });
      const next = () => once(proc, 'message', { signal: AbortSignal.timeout(5000) });
      assert.equal((await next())[0], 'ready');
      return async () => {
        const message = next(),
          exit = once(proc, 'exit');
        proc.send({ index, revoke: index === 3 });
        const [answer] = await message;
        assert.deepEqual(await exit, [0, null]);
        return answer;
      };
    }),
  );
  assert.deepEqual((await Promise.all(owners.map((run) => run()))).sort(), [
    'PILOT_BUDGET',
    'REMOTE_HOST_SOURCE_CLIENT_CHANGED',
    'claimed',
  ]);
});

test('missing bills keep holds, late bills settle once, overspend closes admissions without truncation', async (t) => {
  const f = await setup(t);
  await f.read();
  const reported = await f.call('report');
  const { openStore, transaction } = await import('../src/team-worker-pilot/storage.mjs');
  const { applyBill, readBudget } = await import('../src/team-worker-pilot/budget.mjs');
  const db = openStore(f.dir, 'ledger-' + reported.budgetRef);
  t.after(() => db.close());
  const proof = db.prepare("SELECT result FROM reservations WHERE reservation='r1'").get().result;
  const bill = (actual, receipt = 'bill1') =>
    transaction(db, () =>
      applyBill(db, { binding: reported.binding, proof, actual, receipt, meter: 'topology-v1' }),
    );
  assert.equal(bill(null).state, 'pending');
  assert.deepEqual(readBudget(db), { limit: 8, held: 5, spent: 0, available: 3, closed: false });
  assert.equal(bill(6).state, 'released');
  assert.deepEqual(readBudget(db), { limit: 8, held: 0, spent: 6, available: 2, closed: true });
  assert.equal(bill(6).duplicate, true);
  assert.throws(() => bill(5), /PILOT_CONFLICT/);
  assert.throws(() => bill(6, 'bill2'), /PILOT_CONFLICT/);
  const ref2 = { ...ref, graphId: 'short' };
  const r = await f.request(f.c, 'short', 'team/read', ref2);
  await f.respond(r.id, { result: { graph: { ...graph, ...ref2, nodes: graph.nodes.slice(1) } } });
  await assert.rejects(
    f.call('run', {
      ...job,
      ...ref2,
      assignmentId: 'extra',
      reservationId: 'extra',
      workerId: 'worker2',
      units: 1,
    }),
    /PILOT_BUDGET/,
  );
  assert.deepEqual(readBudget(db), { limit: 8, held: 0, spent: 6, available: 2, closed: true });
});

test('an older reported revision can settle against its original anonymous plan without evaluating a new one', async (t) => {
  const f = await setup(t);
  await f.read();
  await f.call('execute');
  const next = { ...graph, graphRevision: 2, nodes: graph.nodes.slice(1) };
  const request = await f.request(f.c, 'v2', 'team/read', ref);
  await f.respond(request.id, { result: { graph: next } });
  await assert.rejects(f.call('run'), /PILOT_GRAPH/);
  const verified = await f.call('reconcile');
  assert.equal(verified.state, 'released');
  assert.equal(verified.actual, 3);
  assert.equal(verified.starts, 1);
  assert.deepEqual(verified.order, []);
  await assert.rejects(f.call('reconcile', { ...job, workId: 'other' }), /PILOT_GRAPH/);
});

// Two independently authenticated targets use the same private account ledger.
// The profile, RPC transport and workers are all local and run on synthetic data.
async function isolate(f, { targetId = 'first', principal = 'account-a', transport = 'local' } = {}) {
  const { captureNativeRemoteSourceClient } = await import('../src/remotes/source-client-owner.mjs');
  const target = { id: targetId, transport, runtime: 'kcoder', security: { mode: 'fixture' } };
  const allowed = new Set([targetId]);
  const identity = { principalId: principal };
  const owner = captureNativeRemoteSourceClient({
    client: f.c,
    broker: f.broker,
    sourceTarget: target,
    sourceWorkspace: '/fixture',
    authorizationOwner: f.c.authorizationOwner,
    session: { allowedServerIds: allowed },
    verifySession: () => true,
    getTarget: (id) => (id === targetId ? target : null),
    targetSignature: (candidate) => JSON.stringify(candidate),
    accountIdentity: () => identity,
    accountGeneration: () => 1,
  });
  f.c.nativeRemoteSourceOwner = owner;
  return {
    owner,
    revoke: () => allowed.delete(targetId),
    changeAccount: (id) => {
      identity.principalId = id;
    },
  };
}

test('remote_worker_revoked_after_queue leaves its accepted local claim unlaunched and isolated from a second target', async (t) => {
  const source = await setup(t),
    other = await setup(t, source.dir);
  const target = await isolate(source);
  await isolate(other, { targetId: 'second' });
  await source.read();
  await other.read();
  const claim = await source.call('prepare');
  assert.equal(claim.state, 'claimed');
  assert.equal(claim.starts, 0);
  target.revoke();
  for (const phase of ['permit', 'run', 'inspect'])
    await assert.rejects(source.call(phase), /REMOTE_HOST_SOURCE_CLIENT_CHANGED/);
  for (const phase of ['run', 'inspect', 'stop']) await assert.rejects(other.call(phase), /PILOT_CONFLICT/);
  const recovered = await setup(t, source.dir);
  await isolate(recovered);
  await recovered.read();
  const held = await recovered.call('inspect');
  assert.equal(held.targetState, 'claimed');
  assert.equal(held.available, 3);
  assert.equal(held.starts, 0);
  assert.equal((await recovered.call('stop')).actual, 0);
});

test('other_account_cannot_claim using cached graph facts or an old registration', async (t) => {
  const original = await setup(t),
    peer = await setup(t, original.dir);
  const first = await isolate(original);
  await isolate(peer, { targetId: 'second', principal: 'account-b' });
  await original.read();
  await peer.read();
  const claim = await original.call('prepare');
  await assert.rejects(peer.call('inspect'), /PILOT_ABSENT/);
  first.changeAccount('account-b');
  await assert.rejects(original.call('permit'), /REMOTE_HOST_SOURCE_CLIENT_CHANGED/);
  // The newly authorized peer has the same local names but no new native read.
  await isolate(original, { principal: 'account-b' });
  await assert.rejects(original.call('run'), /PILOT_GRAPH/);
  await isolate(original);
  await original.read();
  const inspect = await original.call('inspect');
  assert.equal(inspect.binding, claim.binding);
  assert.equal(inspect.starts, 0);
  await original.call('stop');
});

test('worker_registration_replaced fences old heartbeats, claims and same-generation substitutions', async (t) => {
  const f = await setup(t);
  const { owner } = await isolate(f);
  await f.read();
  const { withWorker } = await import('../src/team-worker-pilot/channel.mjs');
  const old = await f.call('prepare');
  const previous = { binding: old.binding, registration: old.registration };
  await withWorker(
    f.dir,
    old.worker,
    () => owner.checkCurrentAuthority(),
    async (send) => {
      await send({ ...previous, action: 'heartbeat' });
      await f.call('stop');
      const retry = { ...job, generation: 2, attemptId: 'e2', reservationId: 'r2' };
      const next = await f.call('prepare', retry);
      assert.equal(next.worker, old.worker);
      assert.equal(next.registration, old.registration + 1);
      for (const action of ['heartbeat', 'register', 'claim'])
        await assert.rejects(send({ ...previous, action }), /PILOT_STALE/);
      const latest = { registration: next.registration, binding: next.binding };
      await send({ ...latest, action: 'heartbeat' });
      for (const action of ['inspect', 'heartbeat', 'claim', 'register', 'stop'])
        await assert.rejects(send({ ...latest, binding: old.binding, action }), /PILOT_STALE/);
      await assert.rejects(send({ ...latest, binding: 'f'.repeat(64), action: 'heartbeat' }), /PILOT_STALE/);
      const historical = await send({ ...previous, action: 'inspect' });
      assert.equal(historical.state, 'stopped');
      assert.equal(historical.registration, old.registration);
      assert.equal((await f.call('inspect', retry)).targetState, 'claimed');
      assert.equal((await f.call('stop', retry)).starts, 0);
    },
  );
});

test('last_budget_unit_is_reserved_once when two authenticated targets compete under one account', async (t) => {
  const a = await setup(t),
    b = await setup(t, a.dir);
  env(t, { KCODER_TEAM_WORKER_BUDGET: '1' });
  await isolate(a);
  await isolate(b, { targetId: 'second' });
  const targets = [a, b];
  const jobs = targets.map((_, i) => ({
    ...job,
    reservationId: 'reservation-' + i,
    workerId: 'worker-' + i,
    assignmentId: 'assignment-' + i,
    attemptId: 'attempt-' + i,
    units: 1,
  }));
  for (const f of targets) {
    const read = await f.request(f.c, 'read-one', 'team/read', ref);
    await f.respond(read.id, { result: { graph: { ...graph, nodes: graph.nodes.slice(1) } } });
  }
  const outcome = await Promise.allSettled(targets.map((f, i) => f.call('prepare', jobs[i])));
  assert.equal(outcome.filter((x) => x.status === 'fulfilled').length, 1);
  assert.match(outcome.find((x) => x.status === 'rejected').reason.message, /PILOT_BUDGET/);
  const winner = outcome.findIndex((x) => x.status === 'fulfilled');
  assert.equal(outcome[winner].value.available, 0);
  assert.equal((await targets[winner].call('permit', jobs[winner])).available, 0);
  const loser = 1 - winner;
  await assert.rejects(targets[loser].call('run', jobs[loser]), /PILOT_BUDGET/);
  assert.equal((await targets[winner].call('stop', jobs[winner])).available, 1);
  const final = await targets[loser].call('run', jobs[loser]);
  assert.equal(final.actual, 1);
  assert.equal(final.available, 0);
  assert.equal(final.starts, 1);
});

test('local-only admission does not send private text to any model, accept a cheaper route or exceed a hard ceiling', async (t) => {
  const { ChildProcess } = await import('node:child_process');
  const { withWorker } = await import('../src/team-worker-pilot/channel.mjs');
  const { hash } = await import('../src/team-worker-pilot/storage.mjs');
  const f = await setup(t);
  const { owner } = await isolate(f);
  const request = { ...ref, graphRevision: 1, requestId: 'check-1', action: 'run' };
  const privateText = 'synthetic-restricted-private-input';
  const pinned = { model: 'pinned-internal', input: privateText };
  const cheaper = { provider: 'external', model: 'untrusted-model', region: 'other', estimatedPrice: 0 };
  const forwarded = [];
  const original = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, 'spawn', function (...args) {
    const result = original.apply(this, args);
    const send = this.send;
    if (send)
      this.send = function (message, ...rest) {
        forwarded.push(structuredClone(message));
        return send.call(this, message, ...rest);
      };
    return result;
  });
  for (const params of [
    { ...request, ...pinned },
    { ...request, ...cheaper },
    { ...request, units: 0 },
    { ...request, targetId: 'elsewhere' },
  ]) {
    assert.equal(await f.request(f.c, 1, 'team/local-check', params), null);
    assert.equal(f.c.messages.at(-1).error.code, -32602);
  }
  const read = await f.request(f.c, 2, 'team/read', ref);
  await f.respond(read.id, {
    result: {
      graph: { ...graph, title: privateText, nodes: graph.nodes.map((n) => ({ ...n, title: privateText })) },
    },
  });
  await assert.rejects(f.call('run', { ...job, ...pinned }), /PILOT_JOB/);
  await assert.rejects(f.call('run', { ...job, ...cheaper }), /PILOT_JOB/);
  await assert.rejects(f.call('run', { ...job, units: 2 }), /PILOT_BUDGET/);
  assert.equal(forwarded.length, 0);
  const claim = await f.call('prepare');
  await withWorker(
    f.dir,
    claim.worker,
    () => owner.checkCurrentAuthority(),
    async (send) => {
      const msg = { binding: claim.binding, registration: claim.registration, action: 'heartbeat' };
      const count = forwarded.length;
      await assert.rejects(send({ ...msg, ...pinned }), /PILOT_ENVELOPE/);
      await assert.rejects(send({ ...msg, ...cheaper }), /PILOT_ENVELOPE/);
      await assert.rejects(
        send({
          ...msg,
          action: 'execute',
          permit: '1'.repeat(64),
          edges: [[privateText]],
          planHash: hash([[privateText]]),
        }),
        /PILOT_ENVELOPE/,
      );
      assert.equal(forwarded.length, count);
    },
  );
  const released = await f.call('run');
  assert.equal(released.starts, 1);
  const executed = forwarded.filter((message) => message.action === 'execute');
  assert.equal(executed.length, 1);
  assert.deepEqual(executed[0].edges, [[1], []]);
  assert.doesNotMatch(
    JSON.stringify(forwarded),
    /synthetic-restricted|untrusted-model|pinned-internal|thread-1|graph-1/,
  );
  assert.equal(
    f.requests.some((r) => ['team/start', 'turn/start', 'team/plan/suggest'].includes(r.method)),
    false,
  );
});

test('target revocation during the native read prevents admission and creates no worker files', async (t) => {
  const { readdir } = await import('node:fs/promises');
  const f = await setup(t);
  const target = await isolate(f);
  const pending = await f.request(f.c, 'pending', 'team/local-check', {
    ...ref,
    graphRevision: 1,
    requestId: 'pending',
    action: 'run',
  });
  assert.equal(pending.method, 'team/read');
  target.revoke();
  await f.respond(pending.id, { result: { graph }, collectionScope: 'team' });
  const reply = f.c.messages.at(-1);
  assert.equal(reply.id, 'pending');
  assert.equal(reply.error.code, -32034);
  assert.equal(reply.result, undefined);
  assert.deepEqual(await readdir(f.dir), []);
});

test('a pre-upgrade worker recovers its generation only from the single persisted binding', async (t) => {
  const { openStore } = await import('../src/team-worker-pilot/storage.mjs');
  const { withWorker } = await import('../src/team-worker-pilot/channel.mjs');
  const f = await setup(t);
  const { owner } = await isolate(f);
  await f.read();
  const held = await f.call('prepare');
  const db = openStore(f.dir, 'executor-' + held.worker);
  try {
    // These are the two columns of the original private worker schema.
    db.exec('ALTER TABLE worker DROP COLUMN binding');
  } finally {
    db.close();
  }
  await withWorker(
    f.dir,
    held.worker,
    () => owner.checkCurrentAuthority(),
    async (send) => {
      const registered = { registration: held.registration, action: 'heartbeat' };
      await assert.rejects(send({ ...registered, binding: 'a'.repeat(64) }), /PILOT_STALE/);
      assert.equal((await send({ ...registered, binding: held.binding })).state, 'claimed');
    },
  );
  const done = await f.call('run');
  assert.equal(done.binding, held.binding);
  assert.equal(done.starts, 1);
  assert.equal(done.actual, 3);
});

// Restart the initiator for every observation. The fixture starts a fresh
// target itself and waits for that exact process before returning.
async function restartOwner(t, root, action, cut) {
  const { fork } = await import('node:child_process');
  const { once } = await import('node:events');
  const owner = fork(new URL('./fixtures/worker-pilot-owner.mjs', import.meta.url), [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: [],
    timeout: 12000,
    env: {
      KCODER_TEAM_PILOT: '1',
      KCODER_TEAM_WORKER_PILOT: '1',
      KCODER_CONFIG_DIR: root,
      KCODER_TEAM_WORKER_BUDGET: '8',
    },
  });
  const exit = once(owner, 'exit');
  t.after(async () => {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill();
    await exit;
  });
  const message = () => once(owner, 'message', { signal: AbortSignal.timeout(9000) });
  assert.equal((await message())[0], 'ready');
  const reply = message();
  owner.send({ index: 1, action, cut });
  const [answer] = await reply;
  assert.deepEqual(await exit, [0, null]);
  return answer;
}

test('partition_and_late_success_preserve_single_result across both restarted processes', async (t) => {
  for (const [cut, local, remote, finished] of [
    ['before:inspect', 'reserved', 'absent', false],
    ['after:claim', 'reserved', 'claimed', false],
    ['before:arm', 'permitted', 'claimed', false],
    ['after:arm', 'permitted', 'armed', false],
    ['after:execute', 'permitted', 'completed', true],
    ['after:report', 'permitted', 'reported', true],
    ['before:release', 'reported', 'reported', true],
    ['after:release', 'reported', 'reported', true],
  ]) {
    await t.test(cut, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'kcoder-partition-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const invoke = (action, cut) => restartOwner(t, dir, action, cut);
      assert.equal(await invoke('run', cut), 'PILOT_DISCONNECTED');
      const prior = await invoke('inspect');
      assert.equal(prior.state, local);
      assert.equal(prior.targetState, remote);
      assert.equal(prior.starts, Number(finished));
      assert.equal(prior.actual, null);
      assert.equal(prior.available, 3);
      assert.equal(prior.recovery, finished ? 'check_result' : 'observe');
      assert.equal(prior.billing.returned, null);
      assert.equal(prior.billing.reserved, 5);
      if (!finished) {
        assert.equal((await invoke('reconcile')).starts, 0);
        if (local === 'permitted') assert.equal(await invoke('run'), 'PILOT_NEEDS_RECONCILIATION');
        assert.equal(await invoke('stop', 'after:release'), 'PILOT_DISCONNECTED');
      }
      const [first, delayed] = await Promise.all([invoke('reconcile'), invoke('reconcile')]);
      assert.deepEqual(first, delayed);
      assert.deepEqual(await invoke('run'), first);
      assert.equal(first.state, 'released');
      assert.equal(first.actual, Number(finished));
      assert.equal(first.starts, Number(finished));
      assert.equal(first.available, 8 - Number(finished));
      assert.equal(first.recovery, finished ? 'settled' : 'retry_allowed');
      assert.equal(first.billing.returned, 5 - Number(finished));
      assert.equal(first.billing.meter, 'topology-v1');
      assert.match(first.billing.receipt, /^[0-9a-f]{64}$/);
      assert.deepEqual(first.order, finished ? [0] : []);
      const { openStore } = await import('../src/team-worker-pilot/storage.mjs');
      const db = openStore(dir, 'ledger-' + first.budgetRef);
      try {
        assert.equal(db.prepare('SELECT count(*) n FROM bills').get().n, 1);
        assert.equal(db.prepare('SELECT count(*) n FROM reservations').get().n, 1);
      } finally {
        db.close();
      }
    });
  }
});

test('a lost connection before inspect keeps the stop intent ahead of any new start', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kcoder-stopping-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const invoke = (action, cut) => restartOwner(t, dir, action, cut);
  assert.equal((await invoke('prepare')).state, 'claimed');
  assert.equal(await invoke('stop', 'before:inspect'), 'PILOT_DISCONNECTED');
  const inspected = await invoke('inspect');
  assert.equal(inspected.state, 'stopping');
  assert.equal(inspected.available, 3);
  assert.equal(inspected.recovery, 'stop_pending');
  const stopped = await invoke('run');
  assert.equal(stopped.actual, 0);
  assert.equal(stopped.starts, 0);
  assert.equal(stopped.recovery, 'retry_allowed');
});

test('redispatch needs an unchanged plan scope and a distinct attempt after a proven stop', async (t) => {
  const original = await setup(t);
  await isolate(original);
  await original.read();
  await original.call('prepare');
  await original.call('stop');
  const retry = { ...job, generation: 2, reservationId: 'retry' };
  await assert.rejects(original.call('run', retry), /PILOT_CONFLICT/);
  retry.attemptId = 'new-attempt';
  const target = await setup(t, original.dir);
  await isolate(target, { targetId: 'other' });
  await target.read();
  await assert.rejects(target.call('run', retry), /PILOT_CONFLICT/);
  const next = await original.call('run', retry);
  assert.equal(next.actual, 3);
  assert.equal(next.starts, 1);
  assert.equal((await original.call('inspect')).recovery, 'historical');
});

test('a missing target ledger after permit is not proof of non-execution', async (t) => {
  const { rename } = await import('node:fs/promises');
  const f = await setup(t);
  await f.read();
  const issued = await f.call('execute');
  const target = join(f.dir, 'team-worker-pilot-v1', 'executor-' + issued.worker + '.sqlite');
  await rename(target, target + '.offline');
  const unknown = await f.call('stop');
  assert.equal(unknown.recovery, 'manual');
  assert.equal(unknown.state, 'stopping');
  assert.equal(unknown.actual, null);
  assert.equal(unknown.available, 3);
  assert.equal((await f.call('inspect')).recovery, 'manual');
  await assert.rejects(
    f.call('run', { ...job, generation: 2, reservationId: 'next', attemptId: 'second' }),
    /PILOT_CONFLICT/,
  );
  await rename(target + '.offline', target);
  const delayed = await f.call('reconcile');
  assert.equal(delayed.actual, 3);
  assert.equal(delayed.available, 5);
  assert.equal(delayed.starts, 1);
  assert.equal(delayed.billing.returned, 2);
  assert.deepEqual(
    delayed.timeline.map(({ event }) => event),
    ['reserved', 'claimed', 'permitted', 'stopping', 'reported', 'released'],
  );
  assert.deepEqual(await f.call('reconcile'), delayed);
});

test('a new worker process must observe a fresh heartbeat before consuming a grant', async (t) => {
  const f = await setup(t);
  const { owner } = await isolate(f);
  await f.read();
  const granted = await f.call('permit');
  const { withWorker } = await import('../src/team-worker-pilot/channel.mjs');
  const { openStore, hash } = await import('../src/team-worker-pilot/storage.mjs');
  const ledger = openStore(f.dir, 'ledger-' + granted.budgetRef);
  const { permit } = ledger.prepare('SELECT permit FROM reservations WHERE binding=?').get(granted.binding);
  ledger.close();
  const edges = [[1], []];
  const ref = { registration: granted.registration, binding: granted.binding };
  const arm = { ...ref, action: 'arm', permit, planHash: hash(edges) };
  const use = (task) => withWorker(f.dir, granted.worker, () => owner.checkCurrentAuthority(), task);
  await use(async (send) => {
    await assert.rejects(send(arm), /PILOT_HEARTBEAT/);
    await send({ ...ref, action: 'heartbeat' });
    assert.equal((await send(arm)).state, 'armed');
  });
  await use(async (send) => {
    const start = { ...arm, action: 'execute', edges };
    await assert.rejects(send(start), /PILOT_HEARTBEAT/);
    await send({ ...ref, action: 'heartbeat' });
    await assert.rejects(send({ ...start, permit: 'f'.repeat(64) }), /PILOT_STALE/);
    assert.equal((await send({ ...ref, action: 'inspect' })).starts, 0);
    await f.call('stop');
    await assert.rejects(send(start), /PILOT_STOPPED/);
  });
  assert.equal((await f.call('inspect')).actual, 0);
});

test('an authorized pause survives owner loss and resume never executes or restores an old permit', async (t) => {
  const f = await setup(t);
  await f.read();
  await f.call('prepare');
  const paused = await f.call('pause');
  assert.equal(paused.paused, true);
  assert.equal(paused.controlEpoch, 1);
  assert.equal(paused.actual, null);
  assert.equal(paused.starts, 0);
  const next = await setup(t, f.dir);
  await next.read();
  await assert.rejects(next.call('run'), /PILOT_PAUSED/);
  assert.equal((await next.call('inspect')).recovery, 'paused');
  assert.deepEqual(await next.call('pause'), paused);
  const resumed = await next.call('resume');
  assert.equal(resumed.controlEpoch, 2);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.starts, 0);
  const held = await next.call('permit');
  await assert.rejects(next.call('pause'), /PILOT_NEEDS_RECONCILIATION/);
  await assert.rejects(next.call('resume'), /PILOT_NEEDS_RECONCILIATION/);
  assert.equal(held.state, 'permitted');
  assert.equal((await next.call('stop')).recovery, 'retry_allowed');
});

test('a launch waiting on a stale control epoch is denied even after another owner resumes', async (t) => {
  const f = await setup(t);
  const peer = await setup(t, f.dir);
  await f.read();
  await peer.read();
  const current = await f.call('prepare');
  const { pilot } = await import('../src/team-worker-pilot/index.mjs');
  const { hash } = await import('../src/team-worker-pilot/storage.mjs');
  const local = f.c.nativeRemoteSourceOwner.localPilotBinding();
  const scope = hash([current.budgetRef, local.target, local.signature, local.workspace]);
  let changed = false;
  await assert.rejects(
    pilot({
      graph,
      job,
      action: 'run',
      account: current.budgetRef,
      scope,
      verify: async () => {},
      channel: async (_dir, _worker, admit, run) =>
        run(async (payload) => {
          if (payload.action === 'claim' && !changed) {
            changed = true;
            await peer.call('pause');
            await peer.call('resume');
          }
          await admit(payload.action);
          return {
            state: 'claimed',
            starts: 0,
            binding: current.binding,
            registration: current.registration,
          };
        }),
    }),
    /PILOT_CONTROL_CHANGED/,
  );
  assert.equal(changed, true);
  assert.equal((await f.call('inspect')).starts, 0);
  assert.equal((await f.call('run')).starts, 1);
});

test('identical authorized project refreshes keep the same claim, inconsistent revisions invalidate it', async (t) => {
  const f = await setup(t);
  await f.read();
  const { rememberTeamGraph } = await import('../src/team-worker-pilot/gateway.mjs');
  rememberTeamGraph(
    f.c,
    { method: 'team/read' },
    { result: { graph: { ...graph, nodes: [{ nodeId: 'wrong', dependsOn: [] }] } } },
  );
  await assert.rejects(f.call('run'), /PILOT_GRAPH/);
});

test('a receipt with a conflicting permit, artifact or order cannot be used for release', async (t) => {
  const f = await setup(t);
  await f.read();
  const original = await f.call('execute');
  const { reconcileAttempt } = await import('../src/team-worker-pilot/recovery.mjs');
  const { openStore } = await import('../src/team-worker-pilot/storage.mjs');
  const store = openStore(f.dir, 'ledger-' + original.budgetRef);
  try {
    const row = store.prepare('SELECT * FROM reservations WHERE binding=?').get(original.binding);
    const remote = {
      binding: row.binding,
      registration: row.registration,
      permit: row.permit,
      starts: 1,
      state: 'completed',
      released: false,
      result: { order: [1, 0], actual: 3 },
    };
    assert.equal(reconcileAttempt(store, row, remote), 'check_result');
    for (const delta of [
      { permit: 'a'.repeat(64) },
      { starts: 0 },
      { result: { order: [0, 1], actual: 3 } },
      { result: { order: [1, 0], actual: 0 } },
      { released: true },
    ]) {
      assert.equal(reconcileAttempt(store, row, { ...remote, ...delta }), 'manual');
    }
  } finally {
    store.close();
  }
  assert.equal((await f.call('reconcile')).actual, 3);
});

test('the managed peer inspection creates no reservation and a retry can only advance an explicitly stopped generation', async (t) => {
  const f = await setup(t);
  const { owner } = await isolate(f);
  await f.read();
  const { pilot } = await import('../src/team-worker-pilot/index.mjs');
  const { hash, openStore } = await import('../src/team-worker-pilot/storage.mjs');
  const { principal, target, signature, workspace } = owner.localPilotBinding();
  const account = hash([principal, process.geteuid()]);
  const scope = hash([account, target, signature, workspace]);
  const peer = {
    workerId: 'approved',
    version: 1,
    epoch: 3,
    artifact: '1'.repeat(64),
    platform: 'linux',
    slots: 1,
    status: 'ready',
    available: 1,
    expiresAt: Math.floor(Date.now() / 1000) + 100,
  };
  const verify = () => owner.checkCurrentAuthority();
  const call = (action, expected) =>
    pilot({ graph, job, account, scope, action, verify, peer, managed: true, expected });
  const empty = await call('inspect');
  assert.equal(empty.state, 'unreserved');
  assert.equal(empty.generation, 1);
  assert.equal(empty.available, 8);
  const db = openStore(f.dir, 'ledger-' + account);
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM reservations').get().n, 0);
  } finally {
    db.close();
  }
  const first = await call('prepare', empty);
  await assert.rejects(call('prepare', empty), /PILOT_CONTROL_CHANGED/);
  const paused = await call('pause', first);
  const resumed = await call('resume', paused);
  await assert.rejects(call('run', first), /PILOT_CONTROL_CHANGED/);
  const stopped = await call('stop', resumed);
  assert.equal(stopped.recovery, 'retry_allowed');
  const replacement = await call('retry', stopped);
  assert.equal(replacement.generation, 2);
  assert.notEqual(replacement.binding, stopped.binding);
  assert.equal(replacement.starts, 0);
  assert.equal((await call('inspect')).generation, 2);
  await assert.rejects(call('retry', stopped), /PILOT_CONTROL_CHANGED/);
});

test('peer controls require source authorization and the enrolled SSH capability, not client hosts or program paths', async (t) => {
  const f = await setup(t);
  const { owner } = await isolate(f);
  await f.read();
  for (const action of ['inspect', 'prepare', 'run', 'retry', 'stop']) {
    assert.equal(
      await f.request(f.c, 53, 'team/peer-check', {
        ...ref,
        action,
        graphRevision: 1,
        requestId: 'submit',
        targetId: 'foreign',
        command: 'other',
      }),
      null,
    );
    assert.equal(f.c.messages.at(-1).error.code, -32601);
  }
  assert.equal(owner.localPilotBinding().target, 'first');
  assert.equal(
    f.requests.some((v) => v.method === 'team/peer-check'),
    false,
  );
});

test('an idle registration checks a 15 second monotonic heartbeat and three misses never imply release', async (t) => {
  const { admissionWatch } = await import('../src/team-worker-pilot/channel.mjs');
  let issued = 0,
    at = 0;
  const clock = () => at;
  const beat = async () => {
    issued++;
  };
  const original = admissionWatch(beat, clock);
  await original.admit();
  assert.equal(issued, 1);
  at = 14999;
  await original.admit();
  assert.equal(issued, 1);
  at = 15000;
  await original.admit();
  assert.equal(issued, 2);
  at += 45000;
  await assert.rejects(original.admit(), /PILOT_HEARTBEAT/);
  assert.equal(issued, 2);
  const replacement = admissionWatch(beat, clock);
  await replacement.admit();
  assert.equal(issued, 3);
  at -= 1;
  await assert.rejects(replacement.admit(), /PILOT_HEARTBEAT/);
  const lost = admissionWatch(async () => {
    at += 45001;
  }, clock);
  await assert.rejects(lost.admit(), /PILOT_HEARTBEAT/);
});

test('only complete pinned worker receipts and bounded artifact evidence are accepted', async () => {
  const { validatePeerHello, validatePeerReceipt } = await import('../src/team-worker-pilot/peer.mjs');
  const reference = { targetPlatform: 'linux', workerId: 'worker', epoch: 1, artifact: '4'.repeat(64) };
  const hello = {
    workerId: 'worker',
    version: 1,
    platform: 'linux',
    epoch: 1,
    artifact: reference.artifact,
    slots: 1,
    available: 1,
    expiresAt: 400,
    heartbeatMs: 15000,
    status: 'ready',
    capabilities: ['anonymous-dag', 'committed-artifact'],
  };
  const peer = validatePeerHello(reference, hello, 200000);
  for (const change of [
    { platform: 'other' },
    { epoch: 0 },
    { artifact: '0'.repeat(64) },
    { available: 2 },
    { expiresAt: 200 },
    { path: '/private' },
    { capabilities: ['terminal'] },
  ]) {
    assert.throws(() => validatePeerHello(reference, { ...hello, ...change }, 200000));
  }
  const input = { registration: 3, binding: '2'.repeat(64) };
  const valid = {
    ...input,
    permit: '1'.repeat(64),
    starts: 1,
    released: true,
    state: 'reported',
    result: { actual: 3, order: [1, 0], artifact: peer.artifact },
  };
  assert.deepEqual(validatePeerReceipt(peer, input, valid), valid);
  for (const patch of [
    { starts: 2 },
    { registration: 2 },
    { permit: null },
    { private: 'forbidden' },
    { result: { ...valid.result, artifact: '0'.repeat(64) } },
    { result: { ...valid.result, order: [1, 1] } },
    { result: { ...valid.result, title: 'original' } },
  ]) {
    assert.throws(() => validatePeerReceipt(peer, input, { ...valid, ...patch }));
  }
});
