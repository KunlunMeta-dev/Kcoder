// Cut each side of execute on a private guest with its own kernel and disk.
// The owner and ledger are reopened between phases. No task body crosses SSH.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { captureNativeRemoteSourceClient } from '../../src/remotes/source-client-owner.mjs';
import { fixture } from '../../test/work-broker.test-support.js';
import { teamGuestTarget } from '../../e2e/harness/team-guest-worker.mjs';
import { withAssignment } from '../../src/team-worker-pilot/assignment-transport.mjs';
import { createAssignmentPool } from '../../src/team-worker-pilot/assignment-pool.mjs';
import { hash } from '../../src/team-worker-pilot/storage.mjs';

export async function verifyGuestAssignments(context, binary) {
  const { guest, controller, work, remote, first, pinMs, target, reference } = await teamGuestTarget(
    context,
    binary,
  );
  const grant = {
    version: 2,
    workerId: 'guest-reader',
    epoch: 1,
    workspace: work,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    tasks: ['text-metrics'],
    inputs: [['only-there', createHash('sha256').update('approved local output\n').digest('hex')]],
  };
  const publish = async (mode) => {
    const path = '/home/pilot/profile/team-worker-grant-v2.json';
    await remote(
      "umask 077; printf '%s' '" +
        JSON.stringify({ ...grant, mode }) +
        "' > " +
        path +
        '.next && mv ' +
        path +
        '.next ' +
        path,
    );
  };
  await publish('ready');
  const ref = {
    ...reference,
    protocol: 2,
    uid: 1000,
    workerId: grant.workerId,
    tasks: grant.tasks,
    artifact: hash([grant.tasks, grant.inputs]),
    workspace: work,
    mode: 'open',
    priceMicros: 15,
  };
  const source = { id: 'source', runtime: 'kcoder', transport: 'local' };
  const policy = {
    mode: 'open',
    budget: 2,
    projectBudget: 2,
    approval: false,
    workers: [ref],
    roles: ['read', 'execute', 'results'],
  };
  const ledger = async () =>
    JSON.parse(await remote('cat /home/pilot/profile/team-worker-state-v2.json'));
  const oldPath = process.env.PATH;
  process.env.PATH = guest.gatewayEnv.PATH;
  context.addCleanup('restore guest transport', () => {
    process.env.PATH = oldPath;
  });
  const transaction = async (name, run) => {
    const f = fixture();
    const client = f.client('owner');
    client.initialized = true;
    const owner = captureNativeRemoteSourceClient({
      client,
      broker: f.broker,
      sourceTarget: source,
      sourceWorkspace: work,
      authorizationOwner: client.authorizationOwner,
      session: { allowedServerIds: new Set([source.id, target.id]) },
      verifySession: () => true,
      getTarget: (id) => (id === source.id ? source : id === target.id ? target : null),
      targetSignature: JSON.stringify,
      accountIdentity: () => null,
      accountGeneration: () => 1,
    });
    const pool = createAssignmentPool({
      root: controller,
      account: hash('private'),
      project: hash('synthetic'),
      id: hash([name, grant.epoch, ref.artifact]),
      task: grant.tasks[0],
      priority: 'normal',
      policy,
    });
    const connect = (use) => withAssignment(owner, ref, () => owner.checkCurrentAuthority(), use);
    try {
      return await run(pool, connect);
    } finally {
      pool.close();
      f.broker.clearTransientState();
    }
  };
  const boots = new Set([first]);
  const receipts = new Set();
  const cases = [];
  for (const phase of ['before', 'after']) {
    let sent = 0;
    await transaction(phase, (pool, connect) =>
      connect(async (peer, send) => {
        assert.equal(peer.status, 'ready');
        pool.change('queue', ref, true, peer, 0);
        pool.change('run', ref, true, peer, 1);
        await assert.rejects(
          pool.advance('run', peer, async (action, job) => {
            if (action === 'execute' && phase === 'before') throw Error('before-cut');
            const receipt = await send(action, job);
            if (action === 'execute') {
              sent++;
              assert.equal(receipt.state, 'completed');
              throw Error('after-cut');
            }
            return receipt;
          }),
          new RegExp(phase + '-cut'),
        );
      }),
    );
    const prior = await ledger();
    const original = Object.values(prior.jobs).find((job) => !job.released);
    assert.equal(original.state, phase === 'after' ? 'completed' : 'claimed');
    assert.equal(sent, Number(phase === 'after'));
    await guest.shutdown();
    policy.mode = 'draining';
    await transaction('blocked-while-draining', (pool) => {
      assert.equal(pool.decision(ref, true).reason, 'draining');
      assert.deepEqual(pool.actions(ref, true, { status: 'ready', available: 1 }), []);
      assert.throws(() => pool.change('queue', ref, true, { status: 'ready', available: 1 }, 0));
      assert.equal(pool.read(), undefined);
    });
    await transaction(phase, (pool) => {
      assert.equal(pool.read().state, 'permitted');
      assert.equal(pool.read().starts, null);
      assert.equal(pool.read().actual, null);
      assert.equal(pool.decision(ref, true).stats.held, 1);
      assert.throws(() => pool.change('run', ref, true, null, pool.read().rev));
      if (phase === 'before') pool.change('stop', ref, true, null, pool.read().rev);
    });
    boots.add(await guest.boot());
    assert.deepEqual(await ledger(), prior);
    await transaction(phase, (pool, connect) =>
      connect(async (peer, send) => {
        const readOnly = async (action, row) => {
          assert.ok(!['execute', 'claim'].includes(action));
          return send(action, row);
        };
        assert.ok(pool.actions(ref, true, peer).includes('reconcile'));
        await pool.advance('reconcile', peer, readOnly);
        const result = pool.read();
        assert.equal(result.actual, sent);
        assert.equal(result.starts, sent);
        assert.equal(result.state, phase === 'before' ? 'cancelled' : 'completed');
        assert.equal(pool.decision(ref, true).stats.held, 0);
        assert.equal(pool.decision(ref, true).stats.spent, sent);
        await pool.advance('reconcile', peer, readOnly);
        assert.deepEqual(pool.read(), result);
        receipts.add(result.receipt);
        if (phase === 'after') {
          const summary = await pool.fetch(peer, readOnly);
          assert.deepEqual(summary, { bytes: 22, files: 1, lines: 1, words: 3, valid: 0, invalid: 0 });
          // Change the real guest grant after the response reached the
          // coordinator, but before publication to the requesting client.
          const requests = [];
          await assert.rejects(
            pool.fetch(peer, async (action, row) => {
              requests.push(action);
              const proof = await readOnly(action, row);
              if (action === 'fetch') await publish('revoked');
              return proof;
            }),
            /PILOT_REVOKED/,
          );
          assert.deepEqual(requests, ['fetch', 'inspect']);
          assert.deepEqual(pool.read(), result);
        }
        cases.push({
          phase,
          assignmentId: result.id,
          executionRequests: sent,
          cleanupDuringDrain: true,
          starts: sent,
          actual: result.actual,
          heldDuringCut: 1,
          duplicateCharges: 0,
        });
      }),
    );
    policy.mode = 'open';
  }
  assert.equal(boots.size, 3);
  assert.equal(receipts.size, 2);
  await transaction('after', (pool, connect) =>
    connect(async (peer, send) => {
      assert.equal(peer.status, 'revoked');
      assert.equal(await pool.fetch(peer, send), null);
      const original = await send('inspect', pool.read());
      assert.equal(original.summary, null);
      assert.ok(receipts.has(original.receipt));
    }),
  );
  const final = await ledger();
  assert.equal(Object.keys(final.jobs).length, 2);
  assert.ok(Object.values(final.jobs).every((job) => job.released));
  assert.doesNotMatch(JSON.stringify(final), /approved local output|only-there|only-here/);
  await assert.rejects(readFile(join(work, 'only-there')), { code: 'ENOENT' });
  await guest.shutdown();
  return {
    physicalHostCount: 1,
    kernels: 2,
    guestBoots: boots.size,
    pinMs,
    sharedFileSystem: false,
    assignmentV2: true,
    settledUnits: 1,
    repeatedLaunches: 0,
    withheldAfterRevocation: true,
    inTransitRevocation: true,
    admissionsBlockedWhileDraining: true,
    cases,
  };
}
