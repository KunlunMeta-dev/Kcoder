import { createHash } from 'node:crypto';
import { requireCapturedNativeRemoteSourceClient } from '../remotes/source-client-owner.mjs';

const snapshots = new WeakMap();
const key = (graph) => JSON.stringify([graph.threadId, graph.workId, graph.graphId]);
const digest = (fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
export function rememberTeamGraph(client, pending, response) {
  if (!pending.method?.startsWith('team/') || !response.result?.graph) return;
  const graph = response.result.graph;
  let cache = snapshots.get(client);
  if (!cache) {
    cache = new Map();
    snapshots.set(client, cache);
  }
  const id = key(graph);
  // A replacement login on the same socket must obtain a new native view.
  // Equal names and revisions are not evidence of account continuity.
  const source = client.nativeRemoteSourceOwner;
  if (cache.get(id)?.source === source && cache.get(id).graphRevision > graph.graphRevision) return;
  const { threadId, workId, graphId, graphRevision } = graph;
  const next = {
    source,
    threadId,
    workId,
    graphId,
    graphRevision,
    nodes: graph.nodes.map(({ nodeId, dependsOn }) => ({ nodeId, dependsOn: [...dependsOn] })),
  };
  const old = cache.get(id);
  if (old?.source === source && old.graphRevision === graphRevision) {
    if (old.invalid || digest(old.nodes) !== digest(next.nodes))
      cache.set(id, { source, graphRevision, invalid: true });
    return;
  }
  cache.set(id, next);
  if (cache.size > 10) cache.delete(cache.keys().next().value);
}

export function forgetTeamGraphs(client) {
  snapshots.delete(client);
}

// Private operator API, never reachable by client JSON-RPC. A successful dry
// run produces evidence only; the authoritative work graph remains native.
export async function teamWorkerPilot(broker, client, action, request) {
  return routePilot(broker, client, action, request, false);
}

export async function teamWorkerPeer(broker, client, action, request, options) {
  return routePilot(broker, client, action, request, true, options);
}

async function routePilot(broker, client, action, request, remote, options) {
  const job = structuredClone(request);
  const enabled = () => process.env.KCODER_TEAM_PILOT === '1' && process.env.KCODER_TEAM_WORKER_PILOT === '1';
  if (!enabled() || process.platform !== 'linux') throw new Error('PILOT_DISABLED');
  const owner = requireCapturedNativeRemoteSourceClient(client?.nativeRemoteSourceOwner);
  const graph = snapshots.get(client)?.get(key(job));
  const verify = async () => {
    await owner.checkCurrentAuthority();
    if (
      !enabled() ||
      broker.targetTransport !== 'local' ||
      !broker.clients.has(client) ||
      client.nativeRemoteSourceOwner !== owner ||
      broker.threadOwners.get(job.threadId) !== client ||
      client.teamWorkRunV1 !== true ||
      broker.initializeResponse?.result?.capabilities?.experimental?.teamWorkRunV1 !== true ||
      broker.ephemeralThreadOwners.has(job.threadId)
    )
      throw new Error('PILOT_OWNER');
    if (
      !graph ||
      graph.invalid ||
      graph.source !== owner ||
      graph !== snapshots.get(client)?.get(key(job)) ||
      (graph.graphRevision !== job.graphRevision &&
        !(
          ['reconcile', 'stop', 'inspect', 'journal'].includes(action) &&
          job.graphRevision < graph.graphRevision
        ))
    )
      throw new Error('PILOT_GRAPH');
  };
  await verify();
  const { principal, target, signature, workspace } = owner.localPilotBinding();
  const account = digest([principal, process.geteuid()]);
  const scope = digest([account, target, signature, workspace]);
  const { pilot } = await import('./index.mjs');
  let result;
  if (remote) {
    const { withPeer, withPeerControl, peerReference } = await import('./peer.mjs');
    const ref = peerReference();
    if (job.workerId !== ref.workerId || ref.targetId === target || owner.pairedDevice)
      throw Error('PILOT_JOB');
    const connect = ['pause', 'stop', 'journal'].includes(action) ? withPeerControl : withPeer;
    result = await connect(owner, ref, verify, action, ({ channel, connection, peer, current }) =>
      pilot({
        graph,
        job,
        action,
        account,
        scope: digest([scope, connection]),
        verify: current,
        channel,
        peer,
        managed: options?.managed === true,
        expected: options?.expected,
      }),
    );
  } else result = await pilot({ graph, job, action, account, scope, verify });
  await verify();
  return graph.graphRevision === job.graphRevision ? result : { ...result, order: [] };
}

// A local-only diagnostic, separate from the Worker transport. The caller
// cannot select a worker, an amount, a command, a path or a remote target.
export const LOCAL_CHECK = 'teamWorkLocalCheckV1';
const pendingChecks = new WeakSet();
export function canCheck(broker, client, native, capability = LOCAL_CHECK) {
  try {
    if (
      process.platform !== 'linux' ||
      process.env.KCODER_TEAM_PILOT !== '1' ||
      process.env.KCODER_TEAM_WORKER_PILOT !== '1' ||
      !process.env.KCODER_CONFIG_DIR ||
      !/^[1-9]\d{0,5}$/.test(process.env.KCODER_TEAM_WORKER_BUDGET ?? '') ||
      broker.nativeManagementOnly ||
      broker.targetTransport !== 'local' ||
      client?.channel !== 'runtime' ||
      client[capability] !== true ||
      client.teamWorkReadV1 !== true ||
      client.teamWorkRunV1 !== true ||
      native?.teamWorkReadV1 !== true ||
      native.teamWorkRunV1 !== true
    )
      return false;
    requireCapturedNativeRemoteSourceClient(client.nativeRemoteSourceOwner).localPilotBinding();
    return true;
  } catch {
    return false;
  }
}

export async function handleLocalCheck(broker, client, request) {
  const { id, params } = request;
  const frame = { jsonrpc: '2.0', id, collectionScope: 'team' };
  const send = (body) => {
    if (broker.clients.has(client)) client.send({ ...frame, ...body });
  };
  const reject = (code, message) => send({ error: { code, message } });
  const caps = broker.initializeResponse?.result?.capabilities?.experimental;
  if (!canCheck(broker, client, caps)) return reject(-32601, 'Local check unavailable');
  const token = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if (
    !params ||
    request.jsonrpc !== '2.0' ||
    !(Number.isSafeInteger(id) || token(id)) ||
    Object.keys(params).length !== 6 ||
    ![params.workId, params.threadId, params.graphId, params.requestId].every(token) ||
    !Number.isSafeInteger(params.graphRevision) ||
    params.graphRevision < 1 ||
    !['run', 'reconcile', 'stop'].includes(params.action)
  )
    return reject(-32602, 'Invalid local check');
  const { threadId, workId, graphId, graphRevision, action } = params;
  if (broker.threadOwners.get(threadId) !== client || broker.ephemeralThreadOwners.has(threadId))
    return reject(-32023, 'Original work owner required');
  if (pendingChecks.has(broker)) return reject(-32032, 'Local check is busy');
  pendingChecks.add(broker);
  try {
    const source = requireCapturedNativeRemoteSourceClient(client.nativeRemoteSourceOwner);
    await source.checkCurrentAuthority();
    const ref = { threadId, workId, graphId };
    const pending = { client, method: 'team/read', params: ref };
    const response = await new Promise((resolve) =>
      broker.sendInternalRequest('team/read', ref, { onResponse: resolve }),
    );
    await source.checkCurrentAuthority();
    const projected = broker.continuousWork.projectResponse(
      response,
      pending,
      broker.threadOwners,
      broker.ephemeralThreadOwners,
    );
    const graph = projected.result?.graph;
    if (
      !graph ||
      graph.graphRevision < graphRevision ||
      (action === 'run' && graph.graphRevision !== graphRevision) ||
      client.nativeRemoteSourceOwner !== source ||
      !canCheck(broker, client, caps)
    )
      return reject(-32602, 'Check requires current work evidence');
    rememberTeamGraph(client, pending, projected);
    const { target, signature, workspace } = source.localPilotBinding();
    const stable = digest([
      'topology-v1',
      target,
      signature,
      workspace,
      threadId,
      workId,
      graphId,
      graphRevision,
    ]);
    const units = graph.nodes.reduce((n, row) => n + row.dependsOn.length + 1, 0);
    const result = await teamWorkerPilot(broker, client, action, {
      ...ref,
      graphRevision,
      workerId: 'local-topology',
      assignmentId: stable,
      reservationId: stable,
      attemptId: stable,
      generation: 1,
      units,
    });
    const { state, starts, actual, available, order } = result;
    if (result.recovery === 'manual')
      return reject(-32034, 'Local check unconfirmed. Reconcile the same revision.');
    send({ result: { localCheck: { state, starts, actual, available, order } } });
  } catch (error) {
    if (error.message === 'PILOT_BUDGET' || error.message === 'PILOT_CAPACITY')
      return reject(-32032, 'Local check capacity exhausted');
    if (error.message === 'PILOT_ABSENT') return reject(-32602, 'No matching check');
    reject(-32034, 'Local check unconfirmed. Reconcile the same revision.');
  } finally {
    pendingChecks.delete(broker);
  }
}
