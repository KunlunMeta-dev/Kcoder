import assert from 'node:assert/strict';
import { writeFile, readFile, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runIntegration, repoRoot, requireExecutable } from '../../e2e/harness/run-context.mjs';
import { teamSshTarget } from '../../e2e/harness/team-ssh-target.mjs';
import { teamWorkerConnection } from './team-guest-coordinator.mjs';
await runIntegration(
  import.meta.url,
  {
    testId: 'team-worker-ssh',
    tier: 'full-integration',
    retainSuccessEvidence: true,
    modelPolicy:
      'Authenticated test owner, separate local profiles and a real pinned loopback SSH worker. No external agent, private checkout transfer or inference.',
  },
  async (context) => {
    const binary = await requireExecutable(
      process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder'),
      'KCoder'
    );
    if (process.env.KCODER_TEST_TEAM_GUEST === '1') {
      if (process.env.KCODER_TEST_TEAM_GUEST_ASSIGNMENT === '1') {
        const { verifyGuestAssignments } = await import('./team-assignment-guest-support.mjs');
        return verifyGuestAssignments(context, binary);
      }
      const { verifyTeamWorkerGuest } = await import('./team-worker-guest-support.mjs');
      return verifyTeamWorkerGuest(context, binary);
    }
    const { work, git, peerRoot, controllerRoot, grant, grantFile, ssh, target, reference, artifact } =
      await teamSshTarget(context, binary);
    const source = { id: 'local', runtime: 'kcoder', transport: 'local' };
    const endpoints = new Map([
      [source.id, source],
      [target.id, target],
    ]);
    const allowed = new Set(endpoints.keys());
    const env = {
      KCODER_TEAM_PILOT: '1',
      KCODER_TEAM_WORKER_PILOT: '1',
      KCODER_TEAM_WORKER_BUDGET: '12',
      KCODER_CONFIG_DIR: controllerRoot,
      KCODER_TEAM_WORKER_PEER: JSON.stringify(reference),
      PATH: ssh.gatewayEnv.PATH,
    };
    for (const [key, value] of Object.entries(env)) {
      const prior = process.env[key];
      context.addCleanup('restore ' + key, () => {
        if (prior === undefined) delete process.env[key];
        else process.env[key] = prior;
      });
      process.env[key] = value;
    }
    const ref = { threadId: 'original', workId: 'work', graphId: 'remote', graphRevision: 1 };
    const job = {
      ...ref,
      assignmentId: 'assignment',
      reservationId: 'reserved',
      attemptId: 'attempt1',
      workerId: 'peer',
      generation: 1,
      units: 3,
    };
    const graph = {
      ...ref,
      nodes: [
        { nodeId: 'one', dependsOn: [] },
        { nodeId: 'two', dependsOn: ['one'] },
      ],
      title: 'private material',
    };
    const connect = () =>
      teamWorkerConnection({
        source,
        sourceWorkspace: '/source',
        graph,
        allowed,
        endpoints,
        job,
        cleanup: (fn) => context.addCleanup('release coordinator', fn),
      });
    const run = connect();
    const claimed = await run('prepare');
    assert.equal(claimed.state, 'claimed');
    assert.equal(claimed.starts, 0);
    assert.equal(claimed.peer.platform, 'linux');
    assert.equal(claimed.peer.artifact, artifact);
    assert.equal(claimed.available, 9);
    allowed.delete(target.id);
    await assert.rejects(run('run'));
    allowed.add(target.id);
    const reopened = connect();
    assert.equal((await reopened('inspect')).starts, 0);
    const dirty = join(work, 'uncommitted');
    await writeFile(dirty, 'do not transfer', { flag: 'wx' });
    await assert.rejects(reopened('run'));
    assert.equal(await readFile(dirty, 'utf8'), 'do not transfer');
    await unlink(dirty);
    const reported = await reopened('execute');
    assert.equal(reported.actual, null);
    const settled = await connect()('reconcile');
    assert.deepEqual(settled.order, [0, 1]);
    assert.equal(settled.starts, 1);
    assert.equal(settled.actual, 3);
    assert.equal(settled.available, 9);
    assert.equal(settled.recovery, 'settled');
    assert.equal((await reopened('run')).billing.receipt, settled.billing.receipt);
    assert.equal(await git('status', '--porcelain'), '');
    const journal = await readFile(join(peerRoot, 'team-worker-state-v1.json'), 'utf8');
    assert.doesNotMatch(journal, /private material|do not transfer|approved output/);
    assert.equal(Object.keys(JSON.parse(journal).runs).length, 1);
    const second = { ...job, assignmentId: 'after', reservationId: 'after', attemptId: 'attempt-2' };
    const reserved = await reopened('prepare', second);
    assert.equal(reserved.starts, 0);
    const beforeCut = await readFile(join(peerRoot, 'team-worker-state-v1.json'), 'utf8');
    await writeFile(grantFile, JSON.stringify({ ...grant, expiresAt: 1 }));
    await assert.rejects(
      run('prepare', { ...job, assignmentId: 'other', reservationId: 'other', attemptId: 'new' })
    );
    assert.equal((await run('pause', second)).paused, true);
    await assert.rejects(run('stop', second));
    assert.equal(await readFile(join(peerRoot, 'team-worker-state-v1.json'), 'utf8'), beforeCut);
    await writeFile(grantFile, JSON.stringify(grant));
    const recovered = connect();
    const pending = await recovered('inspect', second);
    assert.equal(pending.recovery, 'stop_pending');
    assert.equal(pending.state, 'stopping');
    assert.equal(pending.starts, 0);
    const stopped = await recovered('reconcile', second);
    assert.equal(stopped.state, 'released');
    assert.equal(stopped.actual, 0);
    assert.equal(stopped.recovery, 'retry_allowed');
    assert.equal(stopped.available, 9);
    assert.equal((await run('inspect')).billing.receipt, settled.billing.receipt);
    const { verifyAssignment } = await import('./team-assignment-ssh-support.mjs');
    const assignment = await verifyAssignment(context, { peerRoot, controllerRoot, target, reference });
    return {
      assignment,
      realLoopbackSsh: true,
      physicalHostCount: 1,
      projectDataTransferred: false,
      workerStarts: 1,
      settledUnits: 3,
      repeatedLaunches: 0,
      revoked: true,
      unknownAfterLostReply: true,
      offlinePause: true,
      stoppedAfterReconnect: true,
    };
  }
);
