import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { waitFor } from '../../e2e/harness/run-context.mjs';
import { teamGuestTarget } from '../../e2e/harness/team-guest-worker.mjs';
const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const actor = fileURLToPath(new URL('./team-guest-coordinator.mjs', import.meta.url));
export async function verifyTeamWorkerGuest(context, binary) {
  const {
    guest,
    controller,
    work,
    remote,
    git,
    original,
    first,
    commit,
    pinMs,
    target,
    reference,
    artifact,
    authorize,
    journal,
  } = await teamGuestTarget(context, binary);
  let sequence = 0;
  const run = async (action, slot = 'a', options = {}) => {
    const label = 'guest-controller-' + ++sequence;
    const file = context.pathInState(label + '.json');
    const child = context.spawnOwned(
      label,
      process.execPath,
      [
        actor,
        action,
        slot,
        options.deny ? 'denied' : 'allowed',
        file,
        ...(options.expected ? [JSON.stringify(options.expected)] : []),
      ],
      {
        env: context.isolatedEnvironment({
          ...guest.gatewayEnv,
          NODE_ENV: 'test',
          KCODER_TEST_TEAM_GUEST: '1',
          KCODER_TEST_TEAM_TARGET: JSON.stringify(target),
          KCODER_CONFIG_DIR: controller,
          KCODER_TEAM_PILOT: '1',
          KCODER_TEAM_WORKER_PILOT: '1',
          KCODER_TEAM_WORKER_BUDGET: '12',
          KCODER_TEAM_WORKER_PEER: JSON.stringify(
            options.wrong ? { ...reference, artifact: sha(original) } : reference
          ),
        }),
      }
    );
    await waitFor(
      () => child.exitCode !== null || child.signalCode !== null,
      75000,
      label,
      100,
      context.abortSignal
    );
    assert.equal(child.exitCode, 0);
    const result = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(
      !!result.refused,
      !!options.refuse,
      label + ' ' + action + ' ' + (result.reason ?? result.state)
    );
    return result;
  };
  await run('prepare', 'wrong', { wrong: true, refuse: true });
  const claimed = await run('prepare');
  assert.equal(claimed.state, 'claimed');
  assert.equal(claimed.artifact, artifact);
  assert.equal(claimed.starts, 0);
  await run('run', 'a', { deny: true, refuse: true });
  const ledger = () => remote('cat ' + journal);
  const before = await ledger();
  await authorize(false);
  await run('prepare', 'other', { refuse: true });
  await run('inspect', 'a', { refuse: true });
  await run('run', 'a', { refuse: true });
  assert.equal(await ledger(), before);
  await authorize(true);
  assert.equal((await run('inspect')).starts, 0);
  const executed = await run('execute');
  assert.equal(executed.actual, null);
  const atCut = await ledger();
  assert.doesNotMatch(atCut, /private source|approved local output|only-here|only-there/);
  assert.equal(Object.values(JSON.parse(atCut).runs).filter((r) => r.result).length, 1);
  const cutAt = new Date().toISOString();
  await guest.shutdown();
  const offline = await run('journal');
  assert.equal(offline.actual, null);
  assert.equal(offline.starts, null);
  assert.equal(offline.available, 9);
  const crossDay = process.env.KCODER_TEST_TEAM_GUEST_CROSS_DAY === '1';
  if (crossDay) {
    const next = new Date(cutAt);
    next.setUTCHours(24, 0, 0, 0);
    const waitMs = next.getTime() - Date.now();
    assert.ok(waitMs < 11 * 3600 * 1000, 'Start within the lifetime of the isolated guest authorization');
    await context.writeArtifactJson('offline.json', {
      cutAt,
      bootClosed: true,
      started: offline.starts,
      actual: offline.actual,
      held: 3,
    });
    if (waitMs > 0) await wait(waitMs + 1000, undefined, { signal: context.abortSignal });
    assert.notEqual(new Date().toISOString().slice(0, 10), cutAt.slice(0, 10));
    assert.deepEqual(await run('journal'), offline);
  }
  const second = await guest.boot();
  assert.notEqual(first, second);
  assert.equal(await ledger(), atCut);
  const restored = await run('reconcile');
  assert.equal(restored.binding, claimed.binding);
  assert.equal(restored.starts, 1);
  assert.equal(restored.actual, 3);
  assert.equal(restored.available, 9);
  assert.equal(restored.state, 'released');
  assert.deepEqual(restored.order, [0, 1]);
  assert.ok(restored.receipt);
  const replay = await run('run');
  assert.equal(replay.receipt, restored.receipt);
  assert.equal(replay.starts, 1);
  assert.equal((await run('prepare', 'b')).starts, 0);
  const previous = await ledger();
  await authorize(false);
  assert.equal((await run('pause', 'b')).paused, true);
  await run('stop', 'b', { refuse: true });
  assert.equal(await ledger(), previous);
  await authorize(true);
  const stopped = await run('reconcile', 'b');
  assert.equal(stopped.state, 'released');
  assert.equal(stopped.starts, 0);
  assert.equal(stopped.actual, 0);
  assert.equal(stopped.available, 9);
  const permitCut = process.env.KCODER_TEST_TEAM_GUEST_PERMIT_CUT === '1';
  if (permitCut) {
    const originalClaim = await run('prepare', 'c');
    const earlyControl = {
      state: originalClaim.state,
      paused: originalClaim.paused,
      registration: originalClaim.registration,
      generation: 1,
      controlEpoch: 0,
    };
    assert.equal(originalClaim.state, 'claimed');
    assert.equal(originalClaim.starts, 0);
    const granted = await run('permit', 'c', { expected: earlyControl });
    assert.equal(granted.binding, originalClaim.binding);
    assert.equal(granted.state, 'permitted');
    assert.equal(granted.available, 6);
    const prior = await ledger();
    await guest.shutdown();
    const held = await run('journal', 'c');
    assert.equal(held.starts, null);
    assert.equal(held.actual, null);
    assert.equal(held.available, 6);
    assert.equal(held.recovery, 'manual');
    await run('retry', 'c', { refuse: true });
    assert.deepEqual(await run('journal', 'c'), held);
    await run('stop', 'c', { refuse: true });
    const pending = await run('journal', 'c');
    assert.equal(pending.state, 'stopping');
    assert.equal(pending.recovery, 'stop_pending');
    assert.equal(pending.available, 6);
    assert.equal(pending.actual, null);
    assert.equal(pending.starts, null);
    const third = await guest.boot();
    assert.ok(third !== first && third !== second);
    assert.equal(await ledger(), prior);
    const cancelled = await run('reconcile', 'c');
    assert.equal(cancelled.binding, held.binding);
    assert.equal(cancelled.starts, 0);
    assert.equal(cancelled.state, 'released');
    assert.equal(cancelled.recovery, 'retry_allowed');
    assert.equal(cancelled.actual, 0);
    assert.equal(cancelled.available, 9);
    assert.ok(cancelled.receipt);
    assert.deepEqual(await run('reconcile', 'c'), cancelled);
    const next = await run('retry', 'c');
    assert.equal(next.state, 'claimed');
    assert.equal(next.starts, 0);
    assert.equal(next.available, 6);
    assert.notEqual(next.binding, originalClaim.binding);
    assert.notEqual(next.registration, originalClaim.registration);
    const beforeReplay = await ledger();
    for (const action of ['run', 'stop']) {
      const stale = await run(action, 'c', { expected: earlyControl, refuse: true });
      assert.equal(stale.reason, 'PILOT_CONTROL_CHANGED');
    }
    assert.equal(await ledger(), beforeReplay);
    const final = await run('stop', 'c');
    assert.equal(final.binding, next.binding);
    assert.equal(final.starts, 0);
    assert.equal(final.actual, 0);
    assert.equal(final.available, 9);
    assert.equal(final.state, 'released');
    assert.ok(final.receipt && final.receipt !== cancelled.receipt);
    await context.writeArtifactJson('permit-cut.json', {
      heldDuringOutage: 3,
      preCutControlEpoch: earlyControl.controlEpoch,
      offlineRetryRefused: true,
      offlineStopPersisted: true,
      delayedControlsRefused: 2,
      unstartedGenerations: 2,
      zeroChargeReceipts: 2,
      remaining: final.available,
    });
  }
  const entries = Object.values(JSON.parse(await ledger()).runs);
  assert.equal(entries.length, permitCut ? 4 : 2);
  assert.ok(entries.every((row) => row.released));
  assert.equal(entries.filter((row) => row.result).length, 1);
  assert.equal(await git('rev-parse', 'HEAD'), original);
  assert.equal(await git('status', '--porcelain'), '');
  assert.equal(await remote("cd '" + work + "' && git rev-parse HEAD && git status --porcelain"), commit);
  await guest.shutdown();
  return {
    physicalHostCount: 1,
    kernels: 2,
    guestBoots: permitCut ? 3 : 2,
    coordinatorProcesses: sequence,
    crossDay,
    samePath: true,
    sharedFileSystem: false,
    distinctCommits: true,
    wrongRepositoryRejected: true,
    revokedClaimsRejected: true,
    revokedReadsRejected: true,
    pinMs,
    cutAt,
    reconciledAt: new Date().toISOString(),
    heldWhileOffline: 3,
    starts: 1,
    releaseReceipts: entries.length,
    settledUnits: 3,
    duplicateCharges: 0,
    privateDataTransferred: false,
  };
}
