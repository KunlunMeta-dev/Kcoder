// This Gateway-only endpoint has no command, path, account, model or SSH
// address parameters. Each decision is based on a fresh original work read.
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requireCapturedNativeRemoteSourceClient } from '../remotes/source-client-owner.mjs';
import { validPeerRequest, validPeerView } from '../../shared/teamPeer.mjs';
import { peerReference } from './peer-reference.mjs';
import { canCheck, rememberTeamGraph, teamWorkerPeer } from './gateway.mjs';

export const PEER_CHECK = 'teamWorkPeerCheckV1';
const pending = new WeakSet(),
  tickets = new WeakMap();
const digest = (fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
export function canUsePeer(broker, client, native) {
  try {
    if (!canCheck(broker, client, native, PEER_CHECK)) return false;
    const source = requireCapturedNativeRemoteSourceClient(client.nativeRemoteSourceOwner);
    const ref = peerReference();
    return (
      !source.pairedDevice &&
      source.currentAllowedServerIds().has(ref.targetId) &&
      ref.targetId !== source.localPilotBinding().target
    );
  } catch {
    return false;
  }
}

function choices(status, connection, historical) {
  if (status.state === 'unreserved')
    return !historical && connection === 'ready' && status.available >= status.units && status.peer?.available
      ? ['prepare']
      : [];
  if (status.state === 'released')
    return !historical &&
      connection === 'ready' &&
      status.recovery === 'retry_allowed' &&
      status.generation < 3 &&
      status.available >= status.units &&
      status.peer?.available
      ? ['retry']
      : [];
  if (status.recovery === 'manual') return status.state === 'stopping' ? [] : ['stop'];
  if (status.state === 'stopping' || status.state === 'reported' || status.recovery === 'check_result')
    return connection === 'offline' ? [] : ['reconcile'];
  if (status.state === 'permitted') return ['stop'];
  if (historical) return ['stop'];
  if (status.paused) return connection === 'ready' ? ['resume', 'stop'] : ['stop'];
  return connection === 'ready' ? ['run', 'pause', 'stop'] : ['pause', 'stop'];
}

function present(client, params, assignmentId, ref, status, historical) {
  const peer = status.peer;
  const connection = peer?.status ?? 'offline';
  const actions = choices(status, connection, historical);
  const view = {
    graphId: params.graphId,
    graphRevision: params.graphRevision,
    requestId: params.requestId,
    targetId: ref.targetId,
    workerId: ref.workerId,
    platform: ref.targetPlatform,
    epoch: ref.epoch,
    artifact: ref.artifact,
    connection,
    availableSlots: peer?.available ?? null,
    expiresAt: peer?.expiresAt ?? null,
    registration: status.registration,
    assignmentId,
    generation: status.generation,
    controlEpoch: status.controlEpoch,
    paused: status.paused,
    state: status.state,
    targetState: status.targetState ?? null,
    recovery: status.recovery,
    starts: status.starts,
    units: status.units,
    available: status.available,
    actual: status.actual,
    order: status.order,
    receipt: status.billing?.receipt ?? null,
    actions,
    ticket: actions.length ? randomBytes(32).toString('hex') : null,
  };
  if (status.recovery === 'manual') {
    view.actual = null;
    view.receipt = null;
    view.order = [];
  }
  if (!validPeerView(params, view)) throw Error('PILOT_RECEIPT');
  tickets.delete(client);
  if (view.ticket)
    tickets.set(client, {
      view,
      ref,
      owner: client.nativeRemoteSourceOwner,
      expires: performance.now() + 45000,
    });
  return view;
}

export async function handlePeerCheck(broker, client, message) {
  const { id, params: p } = message;
  const frame = { jsonrpc: '2.0', id, collectionScope: 'team' };
  const send = (payload) => {
    if (broker.clients.has(client)) client.send({ ...frame, ...payload });
  };
  const reject = (code, message) => send({ error: { code, message } });
  const caps = broker.initializeResponse?.result?.capabilities?.experimental;
  if (!canUsePeer(broker, client, caps)) return reject(-32601, 'Peer check unavailable');
  if (
    message.jsonrpc !== '2.0' ||
    !validPeerRequest(p) ||
    !(Number.isSafeInteger(id) || (typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)))
  )
    return reject(-32602, 'Invalid peer check');
  if (pending.has(client)) return reject(-32032, 'Peer check busy');
  const { threadId, workId, graphId, graphRevision, action } = p;
  const ref = { threadId, workId, graphId };
  const preview = tickets.get(client);
  tickets.delete(client);
  pending.add(client);
  let attempted = false;
  try {
    const owner = requireCapturedNativeRemoteSourceClient(client.nativeRemoteSourceOwner);
    const peer = peerReference();
    const guard = async () => {
      await owner.checkCurrentAuthority();
      if (
        !isDeepStrictEqual(peer, peerReference()) ||
        !canUsePeer(broker, client, caps) ||
        broker.threadOwners.get(threadId) !== client ||
        broker.ephemeralThreadOwners.has(threadId) ||
        owner !== client.nativeRemoteSourceOwner
      )
        throw Error('PILOT_OWNER');
    };
    await guard();
    const source = await new Promise((resolve) =>
      broker.sendInternalRequest('team/read', ref, { onResponse: resolve }),
    );
    await guard();
    const request = { method: 'team/read', params: ref, client };
    const result = broker.continuousWork.projectResponse(
      source,
      request,
      broker.threadOwners,
      broker.ephemeralThreadOwners,
    );
    const graph = result?.result?.graph;
    const historical = graph?.graphRevision !== graphRevision;
    if (
      !graph ||
      (historical &&
        !(graphRevision < graph.graphRevision && ['inspect', 'reconcile', 'stop'].includes(action)))
    )
      return reject(-32602, 'Project changed');
    rememberTeamGraph(client, request, result);
    const { target, signature, workspace } = owner.localPilotBinding();
    const assignmentId = digest([
      'peer-v1',
      target,
      signature,
      workspace,
      ref,
      graphRevision,
      peer.workerId,
      peer.targetId,
      peer.targetRevision,
      peer.artifact,
    ]);
    const units = graph.nodes.reduce((n, row) => n + row.dependsOn.length + 1, 0);
    const job = {
      ...ref,
      graphRevision,
      assignmentId,
      attemptId: assignmentId,
      reservationId: assignmentId,
      generation: 1,
      units,
      workerId: peer.workerId,
    };
    const invoke = (operation, expected) =>
      teamWorkerPeer(broker, client, operation, job, { managed: true, expected });
    if (action !== 'inspect') {
      if (
        !preview ||
        preview.owner !== owner ||
        preview.expires <= performance.now() ||
        preview.view.ticket !== p.ticket ||
        preview.view.assignmentId !== assignmentId ||
        !isDeepStrictEqual(preview.ref, peer) ||
        !preview.view.actions.includes(action)
      )
        return reject(-32602, 'Refresh the original peer check');
      attempted = true;
      await invoke(action, preview.view);
      await guard();
    }
    let observed;
    try {
      observed = await invoke('inspect');
    } catch {
      await guard();
      observed = await invoke('journal');
    }
    await guard();
    const peerCheck = present(client, p, assignmentId, peer, observed, historical);
    send({ result: { peerCheck } });
  } catch {
    reject(
      attempted ? -32034 : -32602,
      attempted ? 'Inspect the original peer check' : 'Peer check unavailable',
    );
  } finally {
    pending.delete(client);
  }
}
