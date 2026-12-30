import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, readFile, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { once } from 'node:events';
import { createAssignmentPool } from '../src/team-worker-pilot/assignment-pool.mjs';
import { validateAssignmentReceipt } from '../src/team-worker-pilot/assignment-transport.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const binary = process.env.KCODER_TEST_TEAM_ASSIGNMENT_BIN;
const skip =
  !binary || process.platform !== 'linux' ? 'requires KCODER_TEST_TEAM_ASSIGNMENT_BIN on Linux' : false;

async function fixture(t, bulk = false, workerId = 'a') {
  const root = await mkdtemp(join(tmpdir(), 'team-assignment-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile'),
    workspace = join(root, 'documents');
  await mkdir(profile, { mode: 0o700 });
  await mkdir(workspace);
  const files = [
    ['input.json', '{"private":"do not share"}\n'],
    ['second.txt', 'hello world'],
  ];
  if (bulk) for (let i = 0; i < 12; i++) files.push(['load-' + i + '.txt', 'many words '.repeat(90000)]);
  for (const [name, body] of files) await writeFile(join(workspace, name), body);
  const grant = {
    version: 2,
    workerId,
    epoch: 5,
    expiresAt: Math.floor(Date.now() / 1000) + 1000,
    workspace,
    tasks: ['text-metrics', 'json-audit'],
    mode: 'ready',
    inputs: files.map(([name, body]) => [name, sha(body)]),
  };
  const approve = (mode) =>
    writeFile(join(profile, 'team-worker-grant-v2.json'), JSON.stringify({ ...grant, mode }), {
      mode: 0o600,
    });
  await approve('ready');
  const artifact = sha(JSON.stringify([grant.tasks, grant.inputs]));
  const connect = async (use) => {
    const child = spawn(resolve(binary), ['--internal-team-worker-v2', '--cwd', workspace], {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: root, KCODER_CONFIG_DIR: profile, PATH: '/usr/bin:/bin' },
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async () => {
      const { value } = await lines.next();
      assert.ok(value && value.length <= 16384, 'missing bounded Worker reply');
      assert.doesNotMatch(value, /hello|do not share|input\.json|second\.txt/);
      return JSON.parse(value);
    };
    try {
      const peer = await read();
      assert.equal(peer.version, 2);
      assert.equal(peer.artifact, artifact);
      await use(
        async (action, data = {}) => {
          const message = {
            action,
            task: 'text-metrics',
            artifact,
            binding: sha('project-A'),
            permit: sha('permit'),
            epoch: 5,
            ...data,
          };
          child.stdin.write(JSON.stringify(message) + '\n');
          const reply = await read();
          if (reply.ok) validateAssignmentReceipt(message, reply.ok);
          return reply;
        },
        peer,
        child,
      );
    } finally {
      child.stdin.end();
      await closed;
      clearTimeout(timer);
    }
  };
  return {
    connect,
    approve,
    workspace,
    state: () => readFile(join(profile, 'team-worker-state-v2.json'), 'utf8'),
  };
}

test(
  'native read-only Worker binds file evidence and recovers the original execution once',
  { skip },
  async (t) => {
    const { connect, state, approve } = await fixture(t);
    await connect(async (send) => {
      assert.equal((await send('inspect')).ok.state, 'absent');
      assert.equal((await send('claim', { path: 'bad' })).error, 'PILOT_ENVELOPE');
      assert.equal((await send('claim', { epoch: 7 })).error, 'PILOT_STALE');
      assert.equal((await send('claim')).ok.state, 'claimed');
      assert.equal((await send('execute', { permit: sha('other') })).error, 'PILOT_STALE');
    });
    await connect(async (send) => {
      assert.equal((await send('inspect')).ok.starts, 0);
      assert.equal((await send('execute')).ok.starts, 1);
    });
    const saved = await state();
    await connect(async (send) => {
      assert.equal((await send('execute')).ok.starts, 1);
      assert.equal((await send('inspect')).ok.summary, null);
      assert.equal(await state(), saved);
      assert.equal((await send('release')).ok.actual, 1);
      const result = (await send('fetch')).ok;
      assert.equal(result.summary.words, 5);
      assert.equal(result.summary.lines, 2);
      assert.equal(result.summary.files, 2);
      assert.equal((await send('release')).ok.receipt, result.receipt);
    });
    await approve('revoked');
    await connect(async (send) => {
      assert.equal((await send('fetch')).error, 'PILOT_REVOKED');
      assert.equal((await send('inspect')).ok.summary, null);
      assert.equal((await send('claim', { binding: sha('next') })).error, 'PILOT_REVOKED');
    });
  },
);

test(
  'native stop is permanent before launch, JSON runs only on approved regular leaves',
  { skip },
  async (t) => {
    const { connect, workspace } = await fixture(t);
    await connect(async (send) => {
      await send('claim');
      assert.equal((await send('stop')).ok.state, 'cancelled');
      assert.equal((await send('release')).ok.actual, 0);
      assert.equal((await send('execute')).error, 'PILOT_STOPPED');
      const json = { task: 'json-audit', binding: sha('project-B'), permit: sha('permit-B') };
      assert.equal((await send('claim', json)).ok.state, 'claimed');
      assert.equal((await send('execute', json)).ok.state, 'completed');
      await send('release', json);
      const { summary } = (await send('fetch', json)).ok;
      assert.equal(summary.valid, 1);
      assert.equal(summary.invalid, 1);
      await unlink(join(workspace, 'second.txt'));
      await symlink('input.json', join(workspace, 'second.txt'));
      const bad = { binding: sha('project-C'), permit: sha('permit-C') };
      await send('claim', bad);
      assert.equal((await send('execute', bad)).ok.state, 'failed');
      assert.equal((await send('release', bad)).ok.summary, null);
    });
  },
);

test(
  'native stop survives transport loss while the exact execution lease is still held',
  { skip },
  async (t) => {
    const { connect, state } = await fixture(t, true);
    await connect(async (send, _peer, child) => {
      await send('claim');
      await connect(async (other) => {
        const outcome = send('execute').catch(() => null);
        try {
          // Publishing running precedes releasing the short journal mutex.
          // Stop only after another process has acquired that mutex and
          // observed the active job. Do not retry stop or release.
          const end = performance.now() + 3000;
          while (
            performance.now() < end &&
            JSON.parse(await state()).jobs[sha('project-A')].state !== 'running'
          )
            await new Promise((resolve) => setTimeout(resolve, 1));
          assert.equal(JSON.parse(await state()).jobs[sha('project-A')].state, 'running');
          let observed = await other('inspect');
          for (let i = 0; i < 64 && observed.error === 'PILOT_CAPACITY'; i++) {
            await new Promise((resolve) => setTimeout(resolve, 2));
            observed = await other('inspect');
          }
          assert.equal(observed.ok?.state, 'running');
          assert.equal(observed.ok.starts, 1);
          assert.equal(child.kill('SIGSTOP'), true);
          assert.equal(JSON.parse(await state()).jobs[sha('project-A')].state, 'running');
          assert.equal((await other('stop', { permit: sha('another') })).error, 'PILOT_STALE');
          assert.equal((await other('stop')).ok.state, 'stopping');
          assert.equal((await other('release')).error, 'PILOT_STALE');
        } finally {
          child.kill('SIGKILL');
          await outcome;
        }
      });
    });
    await connect(async (send) => {
      assert.equal((await send('inspect')).ok.state, 'stopping');
      assert.equal((await send('stop')).ok.state, 'interrupted');
      assert.equal((await send('release')).ok.actual, 1);
      assert.equal((await send('execute')).ok.state, 'interrupted');
      assert.equal((await send('fetch')).error, 'PILOT_REVOKED');
    });
  },
);

test(
  'two projects get independent live Worker slots. Draining never resends or discards actuals',
  { skip },
  async (t) => {
    const [first, second] = await Promise.all([fixture(t, false, 'one'), fixture(t, false, 'two')]);
    const controller = await mkdtemp(join(tmpdir(), 'pool-scheduler-'));
    t.after(() => rm(controller, { recursive: true, force: true }));
    await first.connect(async (sendA, a, childA) =>
      second.connect(async (sendB, b, childB) => {
        assert.notEqual(childA.pid, childB.pid);
        assert.notEqual(a.witness, b.witness);
        const workers = [a, b].map((peer, i) => ({
          ...peer,
          targetId: 'receiver-' + i,
          mode: 'open',
          targetRevision: sha('target-' + i),
          expectedNativeSha256: sha('test-image'),
          priceMicros: i === 0 ? 42 : null,
        }));
        const policy = {
          mode: 'open',
          budget: 2,
          projectBudget: 1,
          approval: false,
          roles: ['read', 'execute', 'results'],
          workers,
        };
        const pools = [];
        function open(project) {
          const pool = createAssignmentPool({
            root: controller,
            account: sha('local'),
            project: sha(project),
            id: sha('job-' + project),
            task: 'text-metrics',
            policy,
          });
          pools.push(pool);
          return pool;
        }
        try {
          const A = open('A'),
            B = open('B'),
            C = open('C');
          assert.equal(A.placement().workerId, 'one');
          A.change('queue', workers[0], true, a, 0);
          assert.equal(B.placement().workerId, 'two');
          B.change('queue', workers[1], true, b, 0);
          A.change('run', workers[0], true, a, 1);
          B.change('run', workers[1], true, b, 1);
          const { stats, reason } = C.decision(C.placement(), true);
          assert.equal(stats.held, 2);
          assert.equal(stats.idle, 0);
          assert.equal(reason, 'budget');
          assert.throws(() => C.change('queue', C.placement(), true, a, 0));
          let arrivals = 0,
            release;
          const bothClaimed = new Promise((resolve) => {
            release = resolve;
          });
          const dispatch = (send) => async (action, row) => {
            if (action === 'execute') {
              if (++arrivals === 2) release();
              await bothClaimed;
            }
            const { ok } = await send(action, { binding: row.binding, permit: row.permit });
            assert.ok(ok);
            return ok;
          };
          await Promise.all([
            A.advance('run', a, dispatch(sendA)),
            B.advance('run', b, dispatch(sendB)),
          ]);
          policy.mode = 'draining';
          const snapshotA = A.read(),
            snapshotB = B.read();
          assert.equal(snapshotA.actual, 1);
          assert.equal(snapshotB.actual, 1);
          assert.equal(snapshotA.price, 42);
          assert.equal(snapshotB.price, null);
          assert.notEqual(snapshotA.receipt, snapshotB.receipt);
          assert.deepEqual(C.actions(C.placement(), true, a), []);
          await Promise.all([
            A.advance('reconcile', a, dispatch(sendA)),
            B.advance('reconcile', b, dispatch(sendB)),
          ]);
          assert.equal(A.decision(workers[0], true).stats.spent, 2);
          assert.equal(B.decision(workers[1], true).stats.held, 0);
          assert.equal(arrivals, 2);
          assert.deepEqual(A.read(), snapshotA);
          assert.deepEqual(B.read(), snapshotB);
        } finally {
          for (const pool of pools) pool.close();
        }
      }),
    );
  },
);

test(
  'a full Worker ledger drains and retains verifiable cancellation of the last unclaimed hold',
  { skip },
  async (t) => {
    const f = await fixture(t);
    let witness;
    await f.connect(async (_send, p) => {
      witness = p.witness;
    });
    const path = join(f.workspace, '..', 'profile', 'team-worker-state-v2.json');
    const jobs = Object.fromEntries(
      Array.from({ length: 2048 }, (_, i) => [
        sha('past-' + i),
        {
          permit: sha('historical-' + i),
          task: 'text-metrics',
          until: 1700000000,
          state: 'failed',
          released: true,
          summary: null,
        },
      ]),
    );
    await writeFile(path, JSON.stringify({ version: 2, witness, jobs }), { mode: 0o600 });
    let receipt;
    await f.connect(async (send, p) => {
      assert.equal(p.status, 'draining');
      assert.equal(p.available, 0);
      assert.equal((await send('claim')).error, 'PILOT_CAPACITY');
      assert.equal((await send('inspect')).ok.state, 'absent');
      assert.equal((await send('stop')).ok.state, 'cancelled');
      const proof = (await send('release')).ok;
      assert.equal(proof.starts, 0);
      assert.equal(proof.actual, 0);
      receipt = proof.receipt;
    });
    await f.connect(async (send, p) => {
      assert.equal(p.status, 'draining');
      assert.equal(p.available, 0);
      assert.equal((await send('inspect')).ok.receipt, receipt);
      assert.equal((await send('execute')).error, 'PILOT_STOPPED');
      assert.equal(
        (await send('claim', { binding: sha('late'), permit: sha('late-permit') })).error,
        'PILOT_CAPACITY',
      );
    });
  },
);

test(
  'a grant revoked while the summary is in transit suppresses its body and retains the bill',
  { skip },
  async (t) => {
    const f = await fixture(t);
    const root = await mkdtemp(join(tmpdir(), 'in-transit-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await f.connect(async (send, p) => {
      const ref = {
        ...p,
        targetId: 'receiver',
        mode: 'open',
        targetRevision: sha('target'),
        expectedNativeSha256: sha('image'),
        priceMicros: null,
      };
      const policy = {
        mode: 'open',
        budget: 1,
        projectBudget: 1,
        approval: false,
        roles: ['read', 'execute', 'results'],
        workers: [ref],
      };
      const pool = createAssignmentPool({
        root,
        account: sha('local'),
        project: sha('project'),
        id: sha('in-transit'),
        task: 'text-metrics',
        policy,
      });
      const calls = [];
      let revoke = false;
      const ask = async (action, row) => {
        calls.push(action);
        const { ok, error } = await send(action, { binding: row.binding, permit: row.permit });
        if (error) throw Error(error);
        if (action === 'fetch' && revoke) {
          assert.equal(ok.summary.words, 5);
          await f.approve('revoked');
        }
        return ok;
      };
      try {
        pool.change('queue', ref, true, p, 0);
        pool.change('run', ref, true, p, 1);
        await pool.advance('run', p, ask);
        const bill = pool.read();
        const success = await pool.fetch(p, ask, () => calls.push('source-check'));
        assert.equal(success.words, 5);
        assert.deepEqual(calls.slice(-3), ['fetch', 'source-check', 'inspect']);
        revoke = true;
        await assert.rejects(pool.fetch(p, ask), /PILOT_REVOKED/);
        assert.deepEqual(calls.slice(-2), ['fetch', 'inspect']);
        assert.equal(calls.filter((a) => a === 'execute').length, 1);
        assert.equal(bill.actual, 1);
        assert.deepEqual(pool.read(), bill);
      } finally {
        pool.close();
      }
    });
  },
);

test(
  'only a new preview may leave a draining native Worker for an explicitly confirmed peer',
  { skip },
  async (t) => {
    const first = await fixture(t, false, 'first');
    const second = await fixture(t, false, 'second');
    await first.approve('draining');
    const controller = await mkdtemp(join(tmpdir(), 'pool-preview-'));
    t.after(() => rm(controller, { recursive: true, force: true }));
    await first.connect(async (dispatchFirst, a) =>
      second.connect(async (dispatchSecond, b) => {
        assert.equal(a.status, 'draining');
        assert.equal(b.status, 'ready');
        const workers = [a, b].map((peer, index) => ({
          ...peer,
          mode: 'open',
          targetId: 'receiver-' + index,
          targetRevision: sha('target-' + index),
          expectedNativeSha256: sha('test-image'),
          priceMicros: 10 + index,
        }));
        const policy = {
          mode: 'open',
          budget: 2,
          projectBudget: 1,
          approval: false,
          roles: ['read', 'execute', 'results'],
          workers,
        };
        const pool = createAssignmentPool({
          root: controller,
          account: sha('local'),
          project: sha('two-host-project'),
          id: sha('new-job'),
          task: 'text-metrics',
          policy,
        });
        try {
          const observed = [];
          const preview = await pool.preview(async (worker) => {
            observed.push(worker.workerId);
            const peer = worker.workerId === a.workerId ? a : b;
            return {
              worker,
              view: {
                state: 'new',
                connection: peer.status,
                reason: peer.status === 'draining' ? 'draining' : 'ready',
              },
            };
          });
          assert.deepEqual(observed, ['first', 'second']);
          assert.equal(pool.read(), undefined);
          assert.equal(preview.worker, workers[1]);
          const queued = await pool.admit(async () =>
            pool.change('queue', preview.worker, true, b, 0, preview.skipped),
          );
          assert.equal(queued.starts, 0);
          assert.equal(queued.worker, b.workerId);
          assert.equal(pool.placement(), preview.worker);
          pool.change('run', preview.worker, true, b, queued.rev);
          await pool.advance('run', b, async (action, row) => {
            const { ok } = await dispatchSecond(action, {
              binding: row.binding,
              permit: row.permit,
            });
            assert.ok(ok);
            return ok;
          });
          const original = pool.read();
          const { ok } = await dispatchFirst('inspect', {
            binding: original.binding,
            permit: original.permit,
          });
          assert.equal(ok.state, 'absent');
          assert.equal(original.starts, 1);
          assert.equal(original.actual, 1);
          assert.equal(original.worker, b.workerId);
        } finally {
          pool.close();
        }
      }),
    );
  },
);
