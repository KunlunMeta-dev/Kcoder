// One coordinator incarnation. The parent starts another process to reconcile
// a persisted operation, so no transport or in-memory owner survives the cut.
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { captureNativeRemoteSourceClient } from '../../src/remotes/source-client-owner.mjs';
import { fixture } from '../../test/work-broker.test-support.js';
import { rememberTeamGraph, teamWorkerPeer } from '../../src/team-worker-pilot/gateway.mjs';

export function teamWorkerConnection({ source, sourceWorkspace, graph, allowed, endpoints, job, cleanup }) {
  const f = fixture(),
    client = f.client('owner');
  cleanup(() => f.broker.clearTransientState());
  client.initialized = true;
  client.teamWorkRunV1 = true;
  f.broker.initializeResponse = { result: { capabilities: { experimental: { teamWorkRunV1: true } } } };
  f.broker.threadOwners.set(graph.threadId, client);
  client.nativeRemoteSourceOwner = captureNativeRemoteSourceClient({
    client,
    broker: f.broker,
    sourceTarget: source,
    sourceWorkspace,
    authorizationOwner: client.authorizationOwner,
    session: { allowedServerIds: allowed },
    verifySession: () => true,
    getTarget: (id) => endpoints.get(id),
    targetSignature: JSON.stringify,
    accountIdentity: () => null,
    accountGeneration: () => 1,
  });
  rememberTeamGraph(client, { method: 'team/read' }, { result: { graph } });
  return (action, item = job, options) => teamWorkerPeer(f.broker, client, action, item, options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.KCODER_TEST_TEAM_GUEST !== '1' || process.env.NODE_ENV !== 'test')
    throw Error('owned fixtures only');
  const target = JSON.parse(process.env.KCODER_TEST_TEAM_TARGET);
  if (
    target.host !== '127.0.0.1' ||
    target.user !== 'pilot' ||
    target.command !== '/usr/bin/kcoder' ||
    target.transport !== 'ssh' ||
    target.remotePlatform !== 'linux'
  )
    throw Error('owned guest only');
  const source = { id: 'local', runtime: 'kcoder', transport: 'local' };
  const endpoints = new Map([
    [source.id, source],
    [target.id, target],
  ]);
  const allowed = new Set(endpoints.keys());
  const ref = { threadId: 'original', workId: 'work', graphId: 'project', graphRevision: 1 };
  const graph = {
    ...ref,
    nodes: [
      { nodeId: 'one', dependsOn: [] },
      { nodeId: 'two', dependsOn: ['one'] },
    ],
    title: 'never transfer this private source',
  };
  const [action, slot, denied, path] = process.argv.slice(2);
  const job = {
    ...ref,
    assignmentId: 'assignment-' + slot,
    reservationId: 'reservation-' + slot,
    attemptId: 'attempt-' + slot,
    workerId: 'peer',
    generation: 1,
    units: 3,
  };
  let release, result;
  try {
    const run = teamWorkerConnection({
      source,
      sourceWorkspace: target.remoteCwd,
      graph,
      allowed,
      endpoints,
      job,
      cleanup: (fn) => {
        release = fn;
      },
    });
    if (denied === 'denied') allowed.delete(target.id);
    // Reproduce an authenticated client's pre-cut control, even after a
    // replacement has acquired the very same logical assignment.
    const expected = process.argv[6]
      ? JSON.parse(process.argv[6])
      : ['inspect', 'journal'].includes(action)
        ? undefined
        : await run('journal', job, { managed: true });
    const reply = await run(action, job, { managed: true, expected });
    const { state, starts, actual, available, order, paused, recovery, binding, registration } = reply;
    result = {
      state,
      starts,
      actual,
      available,
      order,
      paused,
      recovery,
      binding,
      registration,
      receipt: reply.billing?.receipt,
      artifact: reply.peer?.artifact,
    };
  } catch (error) {
    const why = error?.message;
    result = {
      refused: true,
      reason: typeof why === 'string' && /^[A-Z][A-Z_0-9]{1,80}$/.test(why) ? why : 'unavailable',
    };
  } finally {
    release?.();
  }
  await writeFile(path, JSON.stringify(result), { mode: 0o600, flag: 'wx' });
}
