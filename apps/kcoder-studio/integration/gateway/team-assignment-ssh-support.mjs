// Real pinned OpenSSH and Native receiver. The projected source graph is a
// deterministic broker fixture; this is not a multi-machine or model test.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { captureNativeRemoteSourceClient } from '../../src/remotes/source-client-owner.mjs';
import { createAccountLoginContexts } from '../../src/account-login-context.js';
import { fixture } from '../../test/work-broker.test-support.js';
import { workspaceCwdObservationTargetIdentity } from '../../src/workspace-cwd-observation.js';
import { handleAssignment } from '../../src/team-worker-pilot/assignment-requests.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function verifyAssignment(context, { peerRoot, controllerRoot, target, reference }) {
  const workspace = context.pathInState('plain-documents');
  await mkdir(workspace, { mode: 0o700 });
  const data = '{"private":"synthetic input"}\n';
  await writeFile(join(workspace, 'input.json'), data, { flag: 'wx' });
  const grant = {
    version: 2,
    workerId: 'receiver',
    epoch: 1,
    mode: 'ready',
    workspace,
    expiresAt: Math.floor(Date.now() / 1000) + 1200,
    tasks: ['text-metrics', 'json-audit'],
    inputs: [['input.json', sha(data)]],
  };
  const publish = (mode) =>
    writeFile(join(peerRoot, 'team-worker-grant-v2.json'), JSON.stringify({ ...grant, mode }), {
      mode: 0o600,
    });
  await publish('ready');
  const source = { id: 'source', runtime: 'kcoder', transport: 'local' };
  const remote = { ...target, remoteCwd: workspace };
  const worker = {
    ...reference,
    workerId: grant.workerId,
    epoch: grant.epoch,
    uid: process.geteuid(),
    mode: 'open',
    targetRevision: workspaceCwdObservationTargetIdentity(JSON.stringify(remote)),
    artifact: sha(JSON.stringify([grant.tasks, grant.inputs])),
    tasks: grant.tasks,
    priceMicros: null,
  };
  const workId = 'team-project-fixture';
  const directory = {
    id: 'directory',
    runtime: 'kcoder',
    transport: 'ssh',
    security: { authority: 'fixture' },
  };
  const logins = createAccountLoginContexts();
  const actors = ['runner', 'reviewer', 'reader', 'other'];
  const authenticate = (name, principalId = name) =>
    logins.publish(
      name,
      directory.id,
      { principalId, username: name },
      { password: randomBytes(32).toString('hex') },
    );
  for (const actor of actors) authenticate(actor);
  const expiresAt = Math.floor(Date.now() / 1000) + 1200;
  const policy = {
    version: 1,
    source: { targetId: 'source', workspace: '/source' },
    mode: 'open',
    budget: 3,
    projectBudget: 2,
    approval: true,
    roles: ['read', 'execute', 'approve', 'results'],
    principal: 'localOs',
    projects: [workId],
    workers: [worker],
    accounts: {
      targetId: directory.id,
      targetRevision: workspaceCwdObservationTargetIdentity(JSON.stringify(directory)),
      expiresAt,
      members: actors.map((principalId, i) => ({
        principalId,
        projects: [workId],
        expiresAt,
        roles: [
          ['read', 'execute', 'results', 'approve'],
          ['read', 'approve'],
          ['read'],
          ['read', 'execute'],
        ][i],
      })),
    },
  };
  const save = () =>
    writeFile(join(controllerRoot, 'team-assignment-pool-v1.json'), JSON.stringify(policy), {
      mode: 0o600,
    });
  await save();
  const previous = process.env.KCODER_TEAM_ASSIGNMENT;
  process.env.KCODER_TEAM_ASSIGNMENT = '1';
  context.addCleanup('restore assignment gate', () => {
    if (previous === undefined) delete process.env.KCODER_TEAM_ASSIGNMENT;
    else process.env.KCODER_TEAM_ASSIGNMENT = previous;
  });
  const graph = {
    workId,
    threadId: 'original',
    graphId: 'pool',
    graphRevision: 1,
    title: 'Private synthetic task',
    state: 'draft',
    attempts: [],
    nodes: [{ nodeId: 'review', sourceThreadId: 'member', workId: 'child', dependsOn: [] }],
  };
  let paused = false;
  const caps = {
    teamWorkReadV1: true,
    teamWorkPlanV1: true,
    teamWorkRunV1: true,
    teamWorkReviewV1: true,
    teamWorkCreateV1: true,
    teamWorkDeferredMembersV1: true,
    teamWorkPrepareV1: true,
    teamProjectLifecycleV1: true,
    teamRunV2: true,
    teamRunVerificationV1: true,
  };
  async function open(actor = 'runner') {
    const f = fixture();
    context.addCleanup('release assignment client', () => f.broker.clearTransientState());
    const client = f.client(actor);
    const allowedServerIds = new Set([source.id, remote.id, directory.id]);
    client.nativeRemoteSourceOwner = captureNativeRemoteSourceClient({
      client,
      broker: f.broker,
      sourceTarget: source,
      sourceWorkspace: '/source',
      authorizationOwner: client.authorizationOwner,
      session: { allowedServerIds },
      verifySession: () => true,
      getTarget: (id) =>
        id === source.id ? source : id === remote.id ? remote : id === directory.id ? directory : null,
      targetSignature: JSON.stringify,
      accountIdentity: logins.identity,
      accountGeneration: logins.generation,
    });
    const init = await f.request(client, 'initialize', 'initialize', {
      protocolVersion: '2026-07-27',
      clientInfo: { name: 'assignment-test', version: '1' },
      capabilities: { experimental: { ...caps, teamWorkAssignmentV1: true } },
    });
    assert.equal(init.params.capabilities.experimental.teamWorkAssignmentV1, undefined);
    await f.respond(init.id, {
      result: {
        protocolVersion: '2026-07-27',
        capabilities: { experimental: { residentThreads: true, ...caps } },
      },
    });
    const offered = client.messages.at(-1).result.capabilities.experimental;
    assert.equal(offered.teamProjectLifecycleV1, true);
    assert.equal(offered.teamWorkAssignmentV1, true);
    f.broker.threadOwners.set(graph.threadId, client);
    f.broker.sendInternalRequest = (method, params, { onResponse }) => {
      assert.ok(['team/project/listArchived', 'team/read', 'team/run/read'].includes(method));
      assert.equal(params.threadId, graph.threadId);
      assert.equal(params.workId, graph.workId);
      onResponse({
        jsonrpc: '2.0',
        id: 1,
        result:
          method === 'team/read'
            ? { graph }
            : method === 'team/run/read'
              ? {
                  graphId: graph.graphId,
                  graphRevision: graph.graphRevision,
                  state: paused ? 'paused' : 'ready',
                  runId: paused ? 'workspace-run' : null,
                  members: [{ nodeId: 'review', state: 'ready' }],
                  scheduled: false,
                  canStart: true,
                  canStop: false,
                  strict: false,
                }
              : { archivedWorkIds: [], restrictedWorkIds: [] },
      });
    };
    let seq = 0;
    return async (action, prior, refused = false) => {
      const id = ++seq;
      const params = {
        threadId: graph.threadId,
        workId,
        graphId: graph.graphId,
        graphRevision: 1,
        nodeId: 'review',
        requestId: 'request-' + id,
        task: 'text-metrics',
        action,
        ...(prior ? { ticket: prior.ticket } : {}),
      };
      await handleAssignment(f.broker, client, {
        id,
        jsonrpc: '2.0',
        method: 'team/assignment',
        params,
      });
      const reply = client.messages.at(-1);
      assert.equal(reply.id, id);
      if (refused) {
        assert.ok(reply.error);
        return;
      }
      assert.equal(reply.error, undefined);
      return reply.result.assignment;
    };
  }
  const act = await open();
  const preview = await act('inspect');
  assert.equal(preview.connection, 'ready');
  assert.deepEqual(preview.actions, ['queue']);
  const queued = await act('queue', preview);
  assert.equal(queued.state, 'waiting');
  assert.deepEqual(queued.actions, ['stop']);
  const review = await open('reviewer');
  const inspect = await open('reader');
  const other = await open('other');
  assert.deepEqual((await inspect('inspect')).actions, []);
  const claim = await review('inspect');
  assert.deepEqual(claim.actions, ['approve']);
  logins.invalidate('reviewer', directory.id);
  await review('approve', claim, true);
  authenticate('reviewer');
  await review('approve', claim, true);
  const reviewed = await review('approve', await review('inspect'));
  assert.equal(reviewed.state, 'queued');
  assert.deepEqual(reviewed.actions, []);
  assert.deepEqual((await other('inspect')).actions, []);
  const obsolete = await act('inspect');
  authenticate('runner', 'other');
  await act('run', obsolete, true);
  authenticate('runner');
  policy.accounts.members[1].roles = ['read'];
  await save();
  assert.equal((await act('inspect')).reason, 'approval');
  policy.accounts.members[1].roles = ['read', 'approve'];
  await save();
  const beforePause = await act('inspect');
  assert.ok(beforePause.actions.includes('run'));
  paused = true;
  await act('run', beforePause, true);
  assert.deepEqual((await act('inspect')).actions, ['stop']);
  paused = false;
  const ready = await act('inspect');
  assert.ok(ready.actions.includes('run'));
  const done = await act('run', ready);
  assert.equal(done.state, 'completed');
  assert.equal(done.actual, 1);
  assert.equal(done.summary.words, 2);
  assert.equal(done.summary.bytes, Buffer.byteLength(data));
  assert.equal(done.costMicros, null);
  await act('run', ready, true);
  source.label = 'renamed local source';
  await act('inspect', undefined, true);
  const reopen = await open();
  assert.equal((await reopen('inspect')).receipt, done.receipt);
  const restricted = await (await open('reader'))('inspect');
  assert.equal(restricted.summary, null);
  assert.equal(restricted.receipt, done.receipt);
  await publish('revoked');
  const revoked = await reopen('inspect');
  assert.equal(revoked.connection, 'revoked');
  assert.equal(revoked.receipt, done.receipt);
  assert.equal(revoked.summary, null);
  const ledger = await readFile(join(peerRoot, 'team-worker-state-v2.json'), 'utf8');
  assert.equal(Object.keys(JSON.parse(ledger).jobs).length, 1);
  assert.doesNotMatch(ledger, /synthetic|input\.json|Private/);
  return {
    assignmentV2: true,
    ordinaryDirectory: true,
    roleChanges: true,
    syntheticVerifiedPrincipals: actors.length,
    switchedLoginRejected: true,
    separateApproval: true,
    sourceRenameRecovered: true,
    pauseFencedAdmission: true,
    redactedAfterRevocation: true,
    workerStarts: 1,
    settledUnits: 1,
    summaryBytes: done.summary.bytes,
  };
}
