import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile, chmod, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssignmentPool } from '../src/team-worker-pilot/assignment-pool.mjs';
import { hash, openStore } from '../src/team-worker-pilot/storage.mjs';
import { assignmentPolicy } from '../src/team-worker-pilot/assignment-policy.mjs';
import {
  validateAssignmentHello,
  validateAssignmentReceipt,
} from '../src/team-worker-pilot/assignment-transport.mjs';
import { validAssignmentRequest, validAssignmentView } from '../shared/teamAssignment.mjs';
import { pinnedTeamWorkerLaunch } from '../src/remotes/pinned-ssh-launch.mjs';
import {
  backendInitializeParams,
  clientExperimentalChoices,
} from '../src/broker-initialize-capabilities.js';
import { fixture } from './work-broker.test-support.js';
import { captureNativeRemoteSourceClient } from '../src/remotes/source-client-owner.mjs';

const linux = { skip: process.platform !== 'linux' ? 'Linux pilot' : false };
const worker = {
  workerId: 'worker-1',
  targetId: 'target-1',
  targetPlatform: 'linux',
  targetRevision: hash('target'),
  expectedNativeSha256: hash('binary'),
  epoch: 1,
  artifact: hash('files'),
  uid: 1000,
  mode: 'open',
  tasks: ['text-metrics'],
  priceMicros: 18,
};
const peer = {
  version: 2,
  workerId: worker.workerId,
  epoch: 1,
  artifact: worker.artifact,
  uid: worker.uid,
  status: 'ready',
  available: 1,
  tasks: worker.tasks,
  workspace: '/docs',
  expiresAt: 253402300799,
  witness: hash('witness'),
};
const config = () => ({
  version: 1,
  source: { targetId: 'source', workspace: '/source' },
  mode: 'open',
  budget: 10,
  projectBudget: 6,
  approval: false,
  roles: ['read', 'execute', 'results'],
  principal: 'localOs',
  projects: ['team-project-A', 'team-project-B'],
  workers: [structuredClone(worker)],
});

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'team-pool-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const policy = config();
  const pools = [];
  let now = 1700000000;
  const open = (name, project = 'A', priority = 'normal', account = 'os') => {
    const pool = createAssignmentPool({
      root,
      account: hash(account),
      id: hash([name, project]),
      project: hash(project),
      task: 'text-metrics',
      priority,
      policy,
      clock: () => now,
    });
    pools.push(pool);
    return pool;
  };
  t.after(() => {
    for (const p of pools) p.close();
  });
  return {
    root,
    policy,
    open,
    later: (n) => {
      now += n;
    },
  };
}
const change = (pool, action) =>
  pool.change(action, pool.placement(), true, peer, pool.read()?.rev ?? 0);
const inspect = (pool) => pool.decision(pool.placement(), true);
const choices = (pool) => pool.actions(pool.placement(), true, peer);
function responder(leaseUntil = 1700000045) {
  let state = 'absent',
    starts = 0,
    released = false;
  const calls = [];
  const send = async (action, row) => {
    calls.push(action);
    if (action === 'claim') state = 'claimed';
    if (action === 'execute') {
      assert.equal(state, 'claimed');
      state = 'completed';
      starts = 1;
    }
    if (action === 'stop' && !starts) state = 'cancelled';
    if (action === 'release') released = true;
    return {
      state,
      starts,
      task: row.task,
      binding: row.binding,
      permit: row.permit,
      actual: released ? starts : null,
      leaseUntil,
      receipt: released ? hash([row.binding, starts]) : null,
    };
  };
  return { calls, send };
}

test('team assignment capability stays local to Gateway, needs opt-in and cannot pass commands', async (t) => {
  const caps = { teamWorkAssignmentV1: true };
  assert.equal(clientExperimentalChoices({}).teamWorkAssignmentV1, false);
  assert.equal(clientExperimentalChoices(caps).teamWorkAssignmentV1, true);
  assert.equal(
    backendInitializeParams({ capabilities: { experimental: caps } }).capabilities.experimental
      .teamWorkAssignmentV1,
    undefined,
  );
  const f = fixture();
  t.after(() => f.broker.clearTransientState());
  const c = f.client('owner');
  const sent = await f.request(c, 1, 'initialize', {
    protocolVersion: '2026-07-27',
    clientInfo: { name: 'worker', version: '1' },
    capabilities: { experimental: caps },
  });
  await f.respond(sent.id, {
    result: { protocolVersion: '2026-07-27', capabilities: { experimental: caps } },
  });
  assert.equal(c.messages.at(-1).result.capabilities.experimental.teamWorkAssignmentV1, undefined);
  const p = {
    graphId: 'g',
    nodeId: 'n',
    workId: 'team-project-A',
    threadId: 'thread',
    requestId: 'i',
    task: 'text-metrics',
    graphRevision: 1,
    action: 'inspect',
  };
  assert.equal(validAssignmentRequest(p), true);
  for (const extra of [
    { command: 'input' },
    { account: 'foreign' },
    { ticket: null },
    { action: 'run' },
    { task: 'shell' },
    { targetId: 'other' },
  ])
    assert.equal(validAssignmentRequest({ ...p, ...extra }), false);
  assert.equal(validAssignmentView(p, { ...p, state: 'completed' }), false);
  assert.equal(await f.request(c, 2, 'team/assignment', p), null);
  for (let i = 0; !c.messages.some((v) => v.id === 2) && i < 30; i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.messages.find((v) => v.id === 2)?.error.code, -32601);
  assert.equal(
    f.requests.some((r) => r.method === 'team/assignment'),
    false,
  );
});

test('host registration pins version, binary, workspace, UID, epoch and task', () => {
  const ref = { ...worker, protocol: 2, workspace: '/docs' };
  const target = {
    transport: 'ssh',
    runtime: 'kcoder',
    command: '/usr/bin/kcoder',
    remoteCwd: ref.workspace,
    user: 'worker',
    host: 'example.invalid',
    remotePlatform: 'linux',
  };
  assert.match(pinnedTeamWorkerLaunch(target, ref).args.at(-1), /--internal-team-worker-v2/);
  assert.match(pinnedTeamWorkerLaunch(target, worker).args.at(-1), /--internal-team-worker-v1/);
  assert.equal(validateAssignmentHello(ref, peer), peer);
  for (const change of [
    { epoch: 2 },
    { version: 1 },
    { tasks: ['other'] },
    { tasks: ['text-metrics', 'text-metrics'] },
    { tasks: ['text-metrics', 'shell'] },
    { uid: 1001 },
    { workspace: '/renamed' },
    { artifact: hash(42) },
  ])
    assert.throws(() => validateAssignmentHello(ref, { ...peer, ...change }), /PILOT_REGISTRATION/);
  const request = {
    binding: hash(1),
    permit: hash(2),
    artifact: hash(3),
    task: 'json-audit',
    action: 'fetch',
  };
  const summary = { files: 1, bytes: 10, lines: 0, words: 0, valid: 1, invalid: 0 };
  const resultRef = hash(summary);
  const receipt = hash([
    request.binding,
    request.permit,
    request.artifact,
    request.task,
    'completed',
    1,
    resultRef,
  ]);
  const r = {
    binding: request.binding,
    permit: request.permit,
    task: request.task,
    state: 'completed',
    starts: 1,
    leaseUntil: 1700000045,
    receipt,
    actual: 1,
    summary,
    resultRef,
  };
  assert.equal(validateAssignmentReceipt(request, r), r);
  for (const change of [
    { starts: 0 },
    { permit: hash(5) },
    { actual: 2 },
    { summary: { ...summary, bytes: 15 } },
    { resultRef: hash(6) },
    { receipt: hash(7) },
  ])
    assert.throws(() => validateAssignmentReceipt(request, { ...r, ...change }), /PILOT_RECEIPT/);
});

test(
  'project fairness defeats a stream of high priority tasks and obeys project and account limits',
  linux,
  async (t) => {
    const f = await setup(t);
    f.policy.projectBudget = 2;
    f.policy.budget = 3;
    const first = f.open('first', 'A', 'high'),
      next = f.open('next', 'A', 'high'),
      other = f.open('other', 'B', 'low');
    for (const p of [first, next, other]) change(p, 'queue');
    change(first, 'run');
    assert.equal(inspect(other).reason, 'occupied');
    await first.advance('run', peer, responder().send);
    assert.equal(inspect(next).reason, 'fairness');
    const another = f.open('third', 'A', 'high');
    change(another, 'queue');
    assert.throws(() => change(another, 'run'), /PILOT_CONTROL_CHANGED/);
    change(other, 'run');
    await other.advance('run', peer, responder().send);
    change(next, 'run');
    assert.equal(inspect(another).reason, 'budget');
    await next.advance('run', peer, responder().send);
    f.policy.budget = 4;
    assert.equal(inspect(another).reason, 'quota');
    assert.equal(inspect(another).stats.available, 1);
    assert.equal(inspect(f.open('first', 'A', 'high', 'another')).state, 'new');
  },
);

test(
  'a late release settles once, including after restart. Unknown prices stay unknown',
  linux,
  async (t) => {
    const f = await setup(t);
    f.policy.workers[0].priceMicros = null;
    const job = f.open('job'),
      remote = responder();
    change(job, 'queue');
    change(job, 'run');
    await assert.rejects(
      job.advance('run', peer, async (action, row) => {
        const result = await remote.send(action, row);
        if (action === 'release') throw Error('disconnected');
        return result;
      }),
      /disconnected/,
    );
    const reopened = f.open('job');
    assert.equal(inspect(reopened).stats.held, 1);
    assert.equal(reopened.read().starts, null);
    assert.equal(reopened.read().actual, null);
    f.later(60);
    assert.equal(inspect(reopened).reason, 'expired');
    assert.throws(() => change(reopened, 'run'));
    await reopened.advance('reconcile', peer, remote.send);
    const result = reopened.read();
    await reopened.advance('reconcile', peer, remote.send);
    assert.deepEqual(reopened.read(), result);
    assert.equal(result.price, null);
    assert.equal(inspect(reopened).stats.held, 0);
    assert.equal(inspect(reopened).stats.spent, 1);
    assert.equal(remote.calls.filter((v) => v === 'execute').length, 1);
    await assert.rejects(
      reopened.advance('reconcile', peer, async (...args) => ({
        ...(await remote.send(...args)),
        receipt: hash(99),
      })),
      /PILOT_BILL/,
    );
  },
);

test(
  'partition before execution, persisted stop while disconnected, fail closed on lost journal',
  linux,
  async (t) => {
    const f = await setup(t);
    const first = f.open('before'),
      remote = responder();
    change(first, 'queue');
    change(first, 'run');
    await assert.rejects(
      first.advance('run', peer, (action, row) => {
        if (action === 'execute') throw Error('offline');
        return remote.send(action, row);
      }),
      /offline/,
    );
    f.policy.mode = 'draining';
    change(first, 'stop');
    assert.equal(inspect(first).reason, 'stop_pending');
    const reopened = f.open('before');
    await assert.rejects(reopened.advance('reconcile', peer, responder().send), /PILOT_STALE/);
    await assert.rejects(
      reopened.advance('reconcile', { ...peer, witness: hash('replacement') }, remote.send),
      /PILOT_STALE/,
    );
    assert.equal(inspect(reopened).stats.held, 1);
    await reopened.advance('reconcile', peer, remote.send);
    assert.equal(reopened.read().actual, 0);
    assert.equal(remote.calls.includes('execute'), false);
    assert.equal(inspect(reopened).stats.available, 10);
    assert.deepEqual(choices(f.open('new')), []);
  },
);

test(
  'latest roles control approval, running, stop and retrieval. Offline approvers occupy no slot',
  linux,
  async (t) => {
    const f = await setup(t);
    f.policy.approval = true;
    const job = f.open('review');
    change(job, 'queue');
    assert.equal(inspect(job).reason, 'approval');
    assert.equal(inspect(job).stats.held, 0);
    assert.throws(() => change(job, 'approve'));
    f.policy.roles = ['read', 'approve'];
    assert.deepEqual(choices(job), ['approve']);
    change(job, 'approve');
    assert.deepEqual(choices(job), []);
    f.policy.roles = ['read', 'execute'];
    change(job, 'run');
    const remote = responder();
    await job.advance('run', peer, remote.send);
    assert.equal(await job.fetch(peer, remote.send), null);
    assert.ok(!remote.calls.includes('fetch'));
    f.policy.roles.push('results');
    assert.equal(await job.fetch({ ...peer, status: 'revoked' }, remote.send), null);
    assert.ok(!remote.calls.includes('fetch'));
  },
);

test(
  'pool filters by task and cost, pins its original target and respects queue expiry',
  linux,
  async (t) => {
    const f = await setup(t);
    f.policy.workers.push({ ...worker, workerId: 'worker-2', targetId: 'target-2', priceMicros: 2 });
    const job = f.open('pinned');
    assert.equal(job.placement().workerId, 'worker-2');
    change(job, 'queue');
    assert.equal(f.open('other').placement().workerId, 'worker-1');
    f.policy.workers[1].mode = 'draining';
    assert.equal(job.placement().workerId, 'worker-2');
    assert.equal(inspect(job).reason, 'draining');
    f.policy.workers[1].mode = 'open';
    f.later(601);
    assert.equal(inspect(job).reason, 'expired');
    assert.deepEqual(choices(job), ['queue', 'stop']);
    change(job, 'stop');
    assert.equal(inspect(job).state, 'withdrawn');
    f.policy.approval = true;
    change(job, 'queue');
    assert.equal(inspect(job).reason, 'approval');
    f.policy.workers[1].epoch = 2;
    assert.throws(() => job.placement(), /PILOT_STALE/);
  },
);

test(
  'policy verifies private file ownership, project binding, target visibility and principal on each read',
  linux,
  async (t) => {
    const { root, policy } = await setup(t);
    const original = process.env.KCODER_CONFIG_DIR;
    t.after(() => {
      if (original === undefined) delete process.env.KCODER_CONFIG_DIR;
      else process.env.KCODER_CONFIG_DIR = original;
    });
    process.env.KCODER_CONFIG_DIR = root;
    const path = join(root, 'team-assignment-pool-v1.json');
    await writeFile(path, JSON.stringify(policy), { mode: 0o600 });
    const source = {
      localPilotBinding: () => ({ principal: 'localOs', target: 'source', workspace: '/source' }),
      currentAllowedServerIds: () => new Set([worker.targetId]),
    };
    assert.equal(assignmentPolicy(source, 'team-project-A').workers.length, 1);
    assert.throws(() => assignmentPolicy(source, 'team-project-C'));
    assert.throws(() => assignmentPolicy({ ...source, currentAllowedServerIds: () => new Set() }));
    await writeFile(path, JSON.stringify({ ...policy, principal: 'different' }));
    assert.throws(() => assignmentPolicy(source));
    await writeFile(path, JSON.stringify(policy));
    await chmod(path, 0o644);
    assert.throws(() => assignmentPolicy(source));
    await chmod(path, 0o600);
    await link(path, join(root, 'alias'));
    assert.throws(() => assignmentPolicy(source));
  },
);

test(
  'an expired directory, revoked principal or unapproved workspace cannot reuse a read decision',
  linux,
  async (t) => {
    const { root, policy } = await setup(t);
    const original = process.env.KCODER_CONFIG_DIR;
    t.after(() => {
      if (original === undefined) delete process.env.KCODER_CONFIG_DIR;
      else process.env.KCODER_CONFIG_DIR = original;
    });
    process.env.KCODER_CONFIG_DIR = root;
    const file = join(root, 'team-assignment-pool-v1.json');
    const now = Math.floor(Date.now() / 1000);
    const workId = policy.projects[0];
    const identity = { principalId: 'operator', generation: 5 };
    const owner = {
      localPilotBinding: () => ({ principal: 'localOs', target: 'source', workspace: '/source' }),
      currentAllowedServerIds: () => new Set([worker.targetId, 'directory']),
      assignmentMemberBinding: () => identity,
    };
    policy.approval = true;
    policy.accounts = {
      targetId: 'directory',
      targetRevision: hash('enrolled'),
      expiresAt: now + 900,
      members: [
        {
          principalId: 'operator',
          projects: [workId],
          roles: ['read', 'execute'],
          expiresAt: now + 200,
        },
      ],
    };
    const write = () => writeFile(file, JSON.stringify(policy), { mode: 0o600 });
    await write();
    const current = () => assignmentPolicy(owner, workId);
    const prior = current();
    assert.equal(prior.generation, 5);
    assert.throws(() => assignmentPolicy(owner, policy.projects[1]));
    identity.generation++;
    assert.notDeepEqual(current(), prior);
    identity.principalId = 'other';
    assert.throws(current);
    identity.principalId = 'operator';
    policy.accounts.members[0].expiresAt = now;
    await write();
    assert.throws(current);
    policy.accounts.members[0].expiresAt = now + 10;
    policy.accounts.expiresAt = now;
    await write();
    assert.throws(current);
    policy.accounts.expiresAt = now + 900;
    policy.source.workspace = '/replaced';
    await write();
    assert.throws(current);
  },
);

test(
  'aging and cross-project rotation prevent priority starvation; stale approvals cannot launch',
  linux,
  async (t) => {
    const f = await setup(t);
    f.policy.budget = 64;
    f.policy.projectBudget = 40;
    const waiting = f.open('slow', 'A', 'low');
    change(waiting, 'queue');
    const served = [];
    for (let i = 0; i < 20; i++) {
      const fast = f.open('fast' + i, 'A', 'high');
      change(fast, 'queue');
      const other = f.open('other' + i, 'B', 'high');
      change(other, 'queue');
      const candidates = [waiting, fast, other];
      for (let turn = 0; turn < 2; turn++) {
        const selected = candidates.find((p) => choices(p).includes('run'));
        assert.ok(selected);
        change(selected, 'run');
        await selected.advance('run', peer, responder(1700000045 + i * 15).send);
        served.push(selected === other ? 'B' : 'A');
        if (selected === waiting) break;
      }
      if (waiting.read().actual === 1) break;
      f.later(15);
    }
    assert.ok(served.length > 8 && served.length <= 20);
    assert.equal(waiting.read().actual, 1);
    assert.ok(
      Math.abs(served.filter((p) => p === 'A').length - served.filter((p) => p === 'B').length) <= 1,
    );
    const changed = f.open('changed', 'C', 'high');
    change(changed, 'queue');
    f.policy.approval = true;
    assert.equal(inspect(changed).reason, 'approval');
    assert.throws(() => change(changed, 'run'));
  },
);

test('a capacity race needs a durable cancellation before any zero adjustment', linux, async (t) => {
  const f = await setup(t);
  const pool = f.open('full');
  change(pool, 'queue');
  const draining = { ...peer, status: 'draining', available: 0 };
  assert.deepEqual(pool.actions(pool.placement(), true, draining), ['stop']);
  assert.throws(() => pool.change('run', pool.placement(), true, draining, pool.read().rev));
  change(pool, 'run');
  const worker = responder();
  await assert.rejects(
    pool.advance('run', peer, async (action, row) => {
      if (action === 'claim') throw Error('PILOT_CAPACITY');
      if (action === 'stop') throw Error('offline');
      return worker.send(action, row);
    }),
    /offline/,
  );
  assert.equal(pool.read().state, 'stopping');
  assert.equal(inspect(pool).stats.held, 1);
  assert.equal(pool.read().actual, null);
  await pool.advance('reconcile', draining, worker.send);
  assert.equal(pool.read().actual, 0);
  assert.equal(inspect(pool).stats.held, 0);
  const next = f.open('also-full');
  change(next, 'queue');
  change(next, 'run');
  const second = responder();
  await next.advance('run', peer, async (action, row) => {
    if (action === 'claim') throw Error('PILOT_CAPACITY');
    return second.send(action, row);
  });
  assert.deepEqual(second.calls, ['inspect', 'stop', 'release']);
  assert.equal(next.read().actual, 0);
  assert.equal(inspect(next).stats.held, 0);
});

test(
  'source labels cannot strand or duplicate a hold; account and project coordinates remain distinct',
  linux,
  async (t) => {
    const { assignmentIdentity } = await import('../src/team-worker-pilot/assignment-requests.mjs');
    const f = await setup(t);
    const source = {
      signature: JSON.stringify({ label: 'host' }),
      target: 'local',
      workspace: '/a',
      principal: 'verified-1',
    };
    const newSource = {
      ...source,
      signature: JSON.stringify({ label: 'renamed', description: 'new label' }),
    };
    const request = {
      threadId: 'parent',
      workId: 'team-project-one',
      graphId: 'graph',
      graphRevision: 1,
      nodeId: 'test-node',
      task: 'text-metrics',
    };
    const initial = assignmentIdentity(source, request);
    assert.deepEqual(assignmentIdentity(newSource, request), initial);
    for (const key of ['target', 'workspace', 'principal'])
      assert.notEqual(assignmentIdentity({ ...source, [key]: 'other' }, request).id, initial.id);
    for (const key of Object.keys(request))
      assert.notEqual(assignmentIdentity(source, { ...request, [key]: 'other' }).id, initial.id);
    const open = (origin) => {
      const pool = createAssignmentPool({
        ...assignmentIdentity(origin, request),
        root: f.root,
        task: request.task,
        policy: f.policy,
        priority: 'normal',
        clock: () => 1700000000,
      });
      t.after(() => pool.close());
      return pool;
    };
    const before = open(source);
    change(before, 'queue');
    change(before, 'run');
    const reopened = open(newSource);
    assert.equal(reopened.read().binding, before.read().binding);
    assert.throws(() => change(reopened, 'queue'));
    change(reopened, 'stop');
    await reopened.advance('reconcile', peer, responder().send);
    assert.equal(before.read().state, 'cancelled');
    assert.equal(before.read().actual, 0);
    assert.deepEqual(choices(open(source)), []);
  },
);

test(
  'workspace facts supersede old report approvals and pause, stop, unknown or stale facts never dispatch',
  linux,
  async () => {
    const { assignmentReady } = await import('../src/team-worker-pilot/assignment-requests.mjs');
    const a = { nodeId: 'a', dependsOn: [] },
      b = { nodeId: 'b', dependsOn: ['a'] };
    const graph = { graphId: 'graph', graphRevision: 2, state: 'draft', nodes: [a, b], attempts: [] };
    const verification = {
      status: 'verified',
      file: 'ok.txt',
      digest: hash('bytes'),
      command: 'test',
      exitCode: 0,
    };
    const member = { nodeId: 'a', threadId: 't', turnId: 'turn-1', state: 'completed', verification };
    const selected = { nodeId: 'b', state: 'ready' };
    const run = {
      graphId: 'graph',
      graphRevision: 2,
      runId: 'run',
      state: 'running',
      scheduled: true,
      members: [member, selected],
    };
    assert.equal(assignmentReady(graph, b, run), true);
    assert.equal(
      assignmentReady(graph, b, { ...run, members: [{ ...member, verification: null }, selected] }),
      true,
    );
    graph.attempts = [{ nodeId: 'a', generation: 1, state: 'verified' }];
    for (const invalid of [
      { state: 'paused' },
      { state: 'stopping' },
      { state: 'stopped' },
      { state: 'unknown' },
      { state: 'blocked' },
      { graphId: 'old' },
      { graphRevision: 1 },
      { runId: null },
      { scheduled: false },
      { members: [selected] },
      { members: [member, { ...selected, state: 'blocked' }] },
      { members: [member, { ...selected, state: 'running', threadId: 'child' }] },
      { state: 'completed', scheduled: false },
      { members: [member, member] },
      ...[
        { turnId: null },
        { threadId: null },
        { state: 'failed' },
        { state: 'running' },
        ...[
          { status: 'pending' },
          { status: 'file_changed' },
          { status: 'command_failed' },
          { digest: null },
          { exitCode: 1 },
        ].map((v) => ({ verification: { ...verification, ...v } })),
      ].map((row) => ({ members: [{ ...member, ...row }, selected] })),
    ])
      assert.equal(assignmentReady(graph, b, { ...run, ...invalid }), false);
    const report = {
      ...run,
      runId: null,
      state: 'ready',
      scheduled: false,
      members: [
        { nodeId: 'a', state: 'ready' },
        { nodeId: 'b', state: 'blocked' },
      ],
    };
    assert.equal(assignmentReady(graph, b, report), true);
    graph.attempts.push({ nodeId: 'a', generation: 2, state: 'failed' });
    assert.equal(assignmentReady(graph, b, report), false);
    assert.equal(assignmentReady(graph, b, undefined), false);
  },
);

test('disabling the shared pool preserves cleanup for existing assignments only', linux, async (t) => {
  const f = await setup(t);
  const env = ['KCODER_CONFIG_DIR', 'KCODER_TEAM_ASSIGNMENT_POOL'].map((k) => [k, process.env[k]]);
  t.after(() => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.KCODER_CONFIG_DIR = f.root;
  const source = {
    localPilotBinding: () => ({ principal: 'localOs', target: 'source', workspace: '/source' }),
    currentAllowedServerIds: () => new Set([worker.targetId, 'second']),
  };
  f.policy.workers.push({ ...worker, targetId: 'second', workerId: 'worker-2' });
  await writeFile(join(f.root, 'team-assignment-pool-v1.json'), JSON.stringify(f.policy), {
    mode: 0o600,
  });
  process.env.KCODER_TEAM_ASSIGNMENT_POOL = '1';
  const config = () => assignmentPolicy(source, 'team-project-A');
  Object.assign(f.policy, config());
  const job = f.open('active'),
    remote = responder();
  change(job, 'queue');
  change(job, 'run');
  await assert.rejects(
    job.advance('run', peer, (action, row) => {
      if (action === 'execute') throw Error('offline');
      return remote.send(action, row);
    }),
    /offline/,
  );
  delete process.env.KCODER_TEAM_ASSIGNMENT_POOL;
  Object.assign(f.policy, config());
  const recovered = f.open('active');
  assert.equal(f.policy.mode, 'draining');
  assert.equal(inspect(recovered).stats.slots, 0);
  assert.equal(inspect(recovered).stats.idle, 0);
  assert.throws(() => f.open('never-queued').placement(), /PILOT_DISABLED/);
  assert.deepEqual(choices(recovered), ['stop', 'reconcile']);
  change(recovered, 'stop');
  assert.equal(inspect(recovered).stats.held, 1);
  await recovered.advance('reconcile', peer, remote.send);
  assert.equal(inspect(recovered).stats.held, 0);
  assert.equal(recovered.read().actual, 0);
  assert.equal(remote.calls.includes('execute'), false);
});

test('an occupied retired host cannot consume a different live host slot', linux, async (t) => {
  const f = await setup(t);
  const first = f.open('retiring');
  change(first, 'queue');
  change(first, 'run');
  f.policy.workers[0].mode = 'draining';
  f.policy.workers.push({ ...worker, workerId: 'live-worker', targetId: 'live-target' });
  const next = f.open('live');
  const { stats } = inspect(next);
  assert.equal(stats.slots, 1);
  assert.equal(stats.idle, 1);
  assert.equal(stats.held, 1);
  assert.deepEqual(choices(next), ['queue']);
  change(first, 'stop');
  await first.advance('reconcile', peer, responder().send);
  assert.equal(inspect(next).stats.held, 0);
});

async function archiveFixture(t, enrolled = false) {
  const f = await setup(t);
  const original = process.env.KCODER_CONFIG_DIR;
  process.env.KCODER_CONFIG_DIR = f.root;
  t.after(() => {
    if (original === undefined) delete process.env.KCODER_CONFIG_DIR;
    else process.env.KCODER_CONFIG_DIR = original;
  });
  const gateway = fixture();
  t.after(() => gateway.broker.clearTransientState());
  const c = gateway.client('operator');
  const configure = () =>
    writeFile(join(f.root, 'team-assignment-pool-v1.json'), JSON.stringify(f.policy), {
      mode: 0o600,
    });
  if (enrolled) {
    const enabled = process.env.KCODER_TEAM_ASSIGNMENT;
    t.after(() => {
      if (enabled === undefined) delete process.env.KCODER_TEAM_ASSIGNMENT;
      else process.env.KCODER_TEAM_ASSIGNMENT = enabled;
    });
    process.env.KCODER_TEAM_ASSIGNMENT = '1';
    const sourceTarget = { id: 'fixture-target', runtime: 'kcoder', transport: 'local' };
    f.policy.source = { targetId: sourceTarget.id, workspace: '/fixture' };
    await configure();
    c.nativeRemoteSourceOwner = captureNativeRemoteSourceClient({
      client: c,
      broker: gateway.broker,
      sourceTarget,
      sourceWorkspace: '/fixture',
      authorizationOwner: c.authorizationOwner,
      session: { allowedServerIds: new Set([sourceTarget.id, worker.targetId]) },
      verifySession: () => true,
      getTarget: (id) => (id === sourceTarget.id ? sourceTarget : undefined),
      targetSignature: JSON.stringify,
      accountIdentity: () => null,
      accountGeneration: () => 1,
    });
  }
  const experimental = {
    residentThreads: true,
    teamWorkReadV1: true,
    teamWorkPlanV1: true,
    teamWorkRunV1: true,
    teamWorkReviewV1: true,
    teamWorkCreateV1: true,
    teamWorkPrepareV1: true,
    teamWorkDeferredMembersV1: true,
    teamProjectLifecycleV1: true,
    teamRunV2: true,
    teamRunVerificationV1: true,
    teamWorkAssignmentV1: enrolled,
  };
  const sent = await gateway.request(c, 'init', 'initialize', {
    protocolVersion: '2026-07-27',
    clientInfo: { name: 'project', version: '1' },
    capabilities: { experimental },
  });
  await gateway.respond(sent.id, {
    result: { protocolVersion: '2026-07-27', capabilities: { experimental } },
  });
  const address = { threadId: 'thread', workId: 'team-project-A' };
  gateway.broker.threadOwners.set(address.threadId, c);
  const { assignmentIdentity } = await import('../src/team-worker-pilot/assignment-requests.mjs');
  const identity = assignmentIdentity(c.nativeRemoteSourceOwner.localPilotBinding(), {
    ...address,
    graphId: 'older',
    graphRevision: 3,
    nodeId: 'A',
    task: 'text-metrics',
  });
  const open = (options = {}) => {
    const job = createAssignmentPool({
      root: f.root,
      ...identity,
      task: 'text-metrics',
      policy: f.policy,
      ...options,
    });
    t.after(() => job.close());
    return job;
  };
  const archive = (requestId, archived = true) =>
    gateway.request(c, requestId, 'team/project/archive', {
      ...address,
      requestId,
      confirmed: true,
      archived,
    });
  const finish = (req, archived) => gateway.respond(req.id, { result: { ...address, archived } });
  const save = (requestId, graphId = 'older') =>
    gateway.request(c, requestId, 'team/plan/save', {
      ...address,
      requestId,
      title: 'Revised plan',
      ...(graphId && { graphId, graphRevision: 3 }),
      nodes: [
        {
          nodeId: 'B',
          sourceThreadId: 'slot-B',
          workId: 'slot-B',
          scopeRef: 'prepare',
          title: 'Only B remains',
          dependsOn: [],
        },
      ],
    });
  return { ...f, ...gateway, c, open, archive, finish, identity, save, configure };
}

test(
  'archive checks every graph and revision, even without a currently enabled Worker',
  linux,
  async (t) => {
    const f = await archiveFixture(t);
    const job = f.open();
    change(job, 'queue');
    assert.equal(await f.archive('queued'), null);
    assert.deepEqual(f.c.messages.at(-1).error, {
      code: -32602,
      message: 'team_assignment_pending',
    });
    change(job, 'run');
    const remote = responder(Math.floor(Date.now() / 1000) + 45);
    await assert.rejects(
      job.advance('run', peer, (action, row) => {
        if (action === 'execute') throw Error('lost');
        return remote.send(action, row);
      }),
      /lost/,
    );
    assert.equal(await f.archive('permitted'), null);
    change(job, 'stop');
    assert.equal(await f.archive('stopping'), null);
    assert.equal(inspect(job).stats.held, 1);
    const restore = await f.archive('restore', false);
    assert.ok(restore);
    await f.finish(restore, false);
    await job.advance('reconcile', peer, remote.send);
    assert.equal(inspect(job).stats.held, 0);
    const accepted = await f.archive('settled');
    assert.ok(accepted);
    await f.finish(accepted, true);
    assert.equal(remote.calls.includes('execute'), false);
  },
);

test(
  'archive and final native admission are ordered across owners, even after disconnect',
  linux,
  async (t) => {
    const f = await archiveFixture(t);
    const job = f.open();
    const pending = await f.archive('pending');
    assert.ok(pending);
    f.broker.detach(f.c);
    await assert.rejects(
      job.admit(async () => change(job, 'queue')),
      /PILOT_ARCHIVE/,
    );
    const source = new URL('../src/team-worker-pilot/assignment-archive.mjs', import.meta.url);
    const otherProcess = () =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { assignmentLease } from ${JSON.stringify(source.href)};
           try {
             assignmentLease(process.argv[1], process.argv[2])();
             process.stdout.write('free');
           } catch (error) {
             process.stdout.write(error.message);
           }`,
          f.root,
          f.identity.project,
        ],
        {
          encoding: 'utf8',
          timeout: 5000,
          cwd: f.root,
          env: { HOME: f.root, NODE_NO_WARNINGS: '1' },
        },
      );
    assert.equal(otherProcess(), 'PILOT_ARCHIVE');
    await f.finish(pending, true);
    assert.equal(otherProcess(), 'free');
    await job.admit(async () =>
      assert.throws(
        () => job.change('queue', job.placement(), false, peer, 0),
        /PILOT_CONTROL_CHANGED/,
      ),
    );
    assert.equal(job.read(), undefined);
  },
);

test(
  'a draining or occupied unassigned Worker can only yield a new explicit preview',
  linux,
  async (t) => {
    const f = await setup(t);
    for (let i = 2; i <= 5; i++) {
      f.policy.workers.push({ ...worker, workerId: 'worker-' + i, targetId: 'target-' + i });
    }
    const job = f.open('candidate');
    const seen = [];
    const reply = await job.preview(async (target) => {
      seen.push(target.workerId);
      return {
        view: {
          connection: seen.length === 1 ? 'draining' : 'ready',
          reason: ['draining', 'occupied', 'ready'][seen.length - 1],
          state: 'new',
        },
        worker: target,
      };
    });
    assert.deepEqual(seen, ['worker-1', 'worker-2', 'worker-3']);
    assert.equal(job.read(), undefined);
    assert.equal(reply.worker.workerId, 'worker-3');
    assert.throws(() => job.change('queue', reply.worker, true, peer, 0), /PILOT_STALE/);
    job.change('queue', reply.worker, true, peer, 0, reply.skipped);
    assert.equal(job.placement().workerId, 'worker-3');
    seen.length = 0;
    await job.preview(async (target) => {
      seen.push(target.workerId);
      return { view: { connection: 'draining', reason: 'draining', state: 'queued' } };
    });
    assert.deepEqual(seen, ['worker-3']);
    assert.equal(job.read().starts, 0);
  },
);

test(
  'inspection never probes past uncertainty, revocation, budget or the probe limit',
  linux,
  async (t) => {
    const f = await setup(t);
    for (let i = 2; i <= 5; i++) {
      f.policy.workers.push({ ...worker, workerId: 'worker-' + i, targetId: 'target-' + i });
    }
    const job = f.open('empty');
    for (const [connection, reason, count] of [
      ['offline', 'unavailable', 1],
      ['changed', 'unavailable', 1],
      ['revoked', 'unavailable', 1],
      ['ready', 'budget', 1],
      ['ready', 'historical', 1],
      ['draining', 'draining', 3],
    ]) {
      const seen = [];
      await job.preview(async (target) => {
        seen.push(target.workerId);
        return { view: { connection, reason, state: 'new' } };
      });
      assert.equal(seen.length, count);
      assert.equal(job.read(), undefined);
    }
  },
);

test(
  'an archive cannot enter between the final project read and a remote queue commit',
  linux,
  async (t) => {
    const f = await archiveFixture(t);
    const job = f.open();
    await job.admit(async () => {
      assert.equal(await f.archive('competing'), null);
      assert.equal(f.c.messages.at(-1).error.code, -32602);
      change(job, 'queue');
    });
    assert.equal(await f.archive('now-queued'), null);
    assert.equal(f.c.messages.at(-1).error.message, 'team_assignment_pending');
    change(job, 'stop');
    const accepted = await f.archive('withdrawn');
    assert.ok(accepted);
    f.broker.expireRequest(accepted.id);
    await assert.rejects(
      job.admit(async () => change(job, 'queue')),
      /PILOT_ARCHIVE/,
    );
    await f.finish(accepted, true);
    await job.admit(async () => assert.equal(job.read().state, 'withdrawn'));
  },
);

test(
  'ordinary projects need no pilot store and a broken optional ledger does not block restore',
  linux,
  async (t) => {
    const f = await archiveFixture(t);
    const ordinary = await f.archive('ordinary');
    assert.ok(ordinary);
    await f.finish(ordinary, true);
    const dir = join(f.root, 'team-worker-pilot-v1');
    const { stat } = await import('node:fs/promises');
    await assert.rejects(stat(dir), { code: 'ENOENT' });
    f.open();
    await chmod(join(dir, 'assignments-' + f.identity.account + '.sqlite'), 0o644);
    assert.equal(await f.archive('damaged'), null);
    assert.equal(f.c.messages.at(-1).error.code, -32602);
    const restore = await f.archive('restore', false);
    assert.ok(restore);
    await f.finish(restore, false);
  },
);

test(
  'an outstanding assignment fences its own graph edit, not a new graph or another plan',
  linux,
  async (t) => {
    const f = await archiveFixture(t);
    const job = f.open({ graphId: 'older' });
    change(job, 'queue');
    assert.equal(await f.save('drop-A'), null);
    assert.deepEqual(f.c.messages.at(-1).error, {
      code: -32602,
      message: 'team_assignment_pending',
    });
    for (const graph of [null, 'other-graph']) {
      const request = await f.save('other-' + graph, graph);
      assert.equal(request.method, 'team/plan/save');
      await f.respond(request.id, { error: { code: -32602, message: 'stale_revision' } });
    }
    assert.equal(job.read().state, 'queued');
    change(job, 'stop');
    const edit = await f.save('after-withdrawal');
    assert.equal(edit.method, 'team/plan/save');
    await assert.rejects(
      job.admit(async () => change(job, 'queue')),
      /PILOT_ARCHIVE/,
    );
    await f.respond(edit.id, { error: { code: -32602, message: 'stale_revision' } });
    await job.admit(async () => change(job, 'queue'));
    assert.equal(job.read().state, 'queued');
  },
);

test(
  'preparing a graph update on an ordinary unassigned project needs no Worker permission',
  linux,
  async (t) => {
    const f = await archiveFixture(t);
    const other = f.open({ project: hash('other-project'), id: hash('other-job') });
    change(other, 'queue');
    const edit = await f.save('ordinary');
    assert.equal(edit.method, 'team/plan/save');
    await f.respond(edit.id, { error: { code: -32602, message: 'stale_revision' } });
    assert.equal(other.read().state, 'queued');
  },
);

test(
  'only the authorized owner may withdraw expired never-sent legacy jobs without an old node ID',
  linux,
  async (t) => {
    const f = await archiveFixture(t, true);
    const job = f.open({ clock: () => Math.floor(Date.now() / 1000) - 610 });
    change(job, 'queue');
    f.policy.roles = ['read'];
    await f.configure();
    assert.equal(await f.save('read-only'), null);
    assert.equal(job.read().state, 'queued');
    f.policy.roles = ['read', 'execute'];
    await f.configure();
    const accepted = await f.save('withdraw');
    assert.equal(accepted.method, 'team/plan/save');
    await f.respond(accepted.id, { error: { code: -32602, message: 'stale_revision' } });
    const row = job.read();
    assert.equal(row.state, 'withdrawn');
    assert.equal(row.rev, 2);
    assert.equal(row.launched, 0);
    assert.equal(row.receipt, null);
    assert.equal(row.actual, null);
    assert.equal(inspect(job).stats.held, 0);
    assert.equal(inspect(job).stats.spent, 0);
    assert.deepEqual(
      f.requests.map((r) => r.method),
      ['initialize', 'team/plan/save'],
    );
    const archive = await f.archive('archive-after-expiry');
    assert.ok(archive);
    await f.finish(archive, true);
    assert.deepEqual(job.read(), row);
  },
);

test(
  'expiry never clears a reserved legacy attempt or an assigned task waiting for explicit stop',
  linux,
  async (t) => {
    const f = await archiveFixture(t, true);
    let now = Math.floor(Date.now() / 1000) - 800;
    const job = f.open({ clock: () => now });
    change(job, 'queue');
    change(job, 'run');
    now += 800;
    assert.equal(await f.save('held'), null);
    assert.equal(await f.archive('archive-held'), null);
    assert.equal(job.read().state, 'reserved');
    assert.equal(inspect(job).stats.held, 1);
  },
);

test(
  'original queue schema preserves approval history and requires the original actor or a manager',
  linux,
  async (t) => {
    const f = await archiveFixture(t, true);
    f.policy.approval = true;
    await f.configure();
    const job = f.open({
      clock: () => Math.floor(Date.now() / 1000) - 610,
      policy: { ...f.policy, actor: hash('previous-operator') },
    });
    change(job, 'queue');
    const db = openStore(f.root, 'assignments-' + f.identity.account);
    t.after(() => db.close());
    assert.equal(db.prepare('SELECT count(*) AS n FROM job_graphs').get().n, 0);
    // The original schema has only the hashed assignment ID and project key.
    db.exec('DROP TABLE job_graphs');
    assert.equal(await f.archive('other-executor'), null);
    assert.equal(job.read().state, 'waiting');
    f.policy.roles = ['read', 'manage'];
    f.policy.workers[0].epoch++;
    await f.configure();
    assert.equal(await f.archive('changed-registration'), null);
    assert.equal(job.read().state, 'waiting');
    f.policy.workers[0].epoch--;
    await f.configure();
    const archived = await f.archive('managed-expiry');
    assert.ok(archived);
    await f.finish(archived, true);
    assert.equal(job.read().state, 'withdrawn');
    assert.deepEqual(
      db
        .prepare('SELECT event FROM history WHERE id=? ORDER BY rev')
        .all(f.identity.id)
        .map((row) => row.event),
      ['waiting', 'withdrawn'],
    );
    assert.equal(db.prepare('SELECT count(*) AS n FROM bills').get().n, 0);
  },
);

test(
  'legacy cleanup rejects incomplete history and rolls back every partial withdrawal',
  linux,
  async (t) => {
    const f = await archiveFixture(t, true);
    const clock = () => Math.floor(Date.now() / 1000) - 610;
    const first = f.open({ clock });
    const second = f.open({ clock, id: hash('lost-evidence') });
    change(first, 'queue');
    change(second, 'queue');
    const db = openStore(f.root, 'assignments-' + f.identity.account);
    t.after(() => db.close());
    db.prepare("UPDATE history SET event='reserved' WHERE id=?").run(hash('lost-evidence'));
    assert.equal(await f.save('cannot-safely-expire'), null);
    assert.equal(first.read().state, 'queued');
    assert.equal(second.read().state, 'queued');
    assert.equal(first.read().rev, 1);
    assert.equal(second.read().rev, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM bills').get().n, 0);
  },
);

test('an empty optional database must not prevent an ordinary revision', linux, async (t) => {
  const f = await archiveFixture(t);
  openStore(f.root, 'assignments-' + f.identity.account).close();
  const request = await f.save('without-enrollment');
  assert.equal(request.method, 'team/plan/save');
  await f.respond(request.id, { error: { code: -32602, message: 'stale_revision' } });
});
