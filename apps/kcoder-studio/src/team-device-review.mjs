// Device-only approvals. Keep the current bearer on its original transport.
// A new, non-rotating proof at the existing credential endpoint authorizes
// exactly one native review. Never send renewal material over app-server RPC.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requireCapturedNativeRemoteSourceClient } from './remotes/source-client-owner.mjs';

export const DEVICE_REVIEW = 'teamDeviceReviewV1';
const offered = new WeakSet();
const observed = new WeakMap();
const pending = new Map();
const proofs = new WeakMap();
const verified = new WeakSet();
const active = () =>
  process.env.KCODER_TEAM_PILOT === '1' && process.env.KCODER_TEAM_DEVICE_REVIEW_PILOT === '1';
const clock = () => performance.now();
const denied = () => {
  throw new Error('TEAM_DEVICE_REVIEW_UNAVAILABLE');
};
const token = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function source(client) {
  const owner = requireCapturedNativeRemoteSourceClient(client?.nativeRemoteSourceOwner);
  if (
    !active() ||
    client.channel !== 'runtime' ||
    !client[DEVICE_REVIEW] ||
    !client.teamWorkReadV1 ||
    !client.teamWorkReviewV1 ||
    !owner.canReviewOnDevice()
  )
    denied();
  return owner;
}

export function projectDeviceReview(client, projected, authorized) {
  delete projected[DEVICE_REVIEW];
  offered.delete(client);
  if (!authorized || !projected.teamWorkReadV1 || !projected.teamWorkReviewV1) return;
  try {
    source(client);
    projected[DEVICE_REVIEW] = true;
    offered.add(client);
  } catch {
    /* A read-only client remains read-only. */
  }
}

function forget(client) {
  const previous = observed.get(client);
  if (previous?.challenge) pending.delete(previous.challenge);
  observed.delete(client);
  proofs.delete(client);
}

export function detachDeviceReview(client) {
  forget(client);
  offered.delete(client);
}

export function rememberDeviceReview(client, method, reply) {
  if (!offered.has(client)) return;
  const { graph, outputs } = reply;
  if (method !== 'team/result/read') {
    const prior = observed.get(client);
    if (
      prior &&
      graph?.graphId === prior.address.graphId &&
      graph.graphRevision !== prior.address.graphRevision
    )
      forget(client);
    return;
  }
  forget(client);
  if (
    graph?.state !== 'waiting_review' ||
    !token(graph.resultId) ||
    !Array.isArray(outputs) ||
    !outputs.length ||
    graph.nodes.length !== outputs.length ||
    !outputs.every(
      (row) =>
        row.text.trim().length > 0 &&
        graph.attempts.some(
          (a) => a.state === 'verified' && a.nodeId === row.nodeId && a.attemptId === row.attemptId,
        ),
    ) ||
    reply.operation?.method?.startsWith('team/integration/')
  )
    return;
  const { threadId, workId, graphId, graphRevision, resultId } = graph;
  observed.set(client, {
    owner: client.nativeRemoteSourceOwner,
    address: { threadId, workId, graphId, graphRevision, resultId },
  });
}

function valid(entry, client) {
  return (
    entry &&
    client &&
    offered.has(client) &&
    observed.get(client) === entry.seen &&
    entry.seen.owner === source(client) &&
    entry.expires > clock() &&
    entry.broker.deref()?.threadOwners.get(entry.seen.address.threadId) === client
  );
}

export function beginDeviceReview(broker, client, message) {
  const base = { jsonrpc: '2.0', id: message.id, collectionScope: 'team' };
  try {
    const seen = observed.get(client);
    const p = message.params;
    if (
      !seen ||
      !offered.has(client) ||
      source(client) !== seen.owner ||
      broker.threadOwners.get(seen.address.threadId) !== client ||
      broker.ephemeralThreadOwners.has(seen.address.threadId) ||
      message.jsonrpc !== '2.0' ||
      !(token(message.id) || Number.isSafeInteger(message.id)) ||
      !['approve', 'reject'].includes(p?.action) ||
      !isDeepStrictEqual(p, { ...seen.address, action: p.action })
    )
      denied();
    if (seen.challenge) pending.delete(seen.challenge);
    proofs.delete(client);
    for (const [id, entry] of pending)
      if (entry.expires <= clock() || !entry.client.deref()) pending.delete(id);
    if (pending.size >= 256) denied();
    const reviewChallenge = randomUUID();
    seen.challenge = reviewChallenge;
    pending.set(reviewChallenge, {
      client: new WeakRef(client),
      broker: new WeakRef(broker),
      seen,
      action: p.action,
      expires: clock() + 60000,
    });
    client.send({ ...base, result: { reviewChallenge } });
  } catch {
    client.send({ ...base, error: { code: -32602, message: 'Inspect the current project result again' } });
  }
}

export async function confirmTeamReview(payload, allowsSurface = () => true) {
  const { deviceId, refreshToken, reviewChallenge } = payload ?? {};
  if (
    !token(reviewChallenge) ||
    Object.keys(payload).length !== 3 ||
    !token(deviceId) ||
    typeof refreshToken !== 'string'
  )
    denied();
  const entry = pending.get(reviewChallenge);
  pending.delete(reviewChallenge);
  const client = entry?.client.deref();
  if (!valid(entry, client)) denied();
  const generation = await entry.seen.owner.verifyReviewDevice(deviceId, refreshToken, allowsSurface);
  if (!valid(entry, client) || entry.seen.challenge !== reviewChallenge) denied();
  const requestId = randomUUID();
  proofs.set(client, {
    ...entry,
    generation,
    request: { ...entry.seen.address, action: entry.action, requestId },
  });
  return { requestId };
}

// This is called at the same forwarding boundary as every other team
// operation. After refreshing authority, run all ordinary admission checks.
export function deferDeviceReview(broker, client, message) {
  if (
    message.method !== 'team/review/record' ||
    !client?.nativeRemoteSourceOwner?.pairedDevice ||
    verified.has(message)
  )
    return false;
  const proof = proofs.get(client);
  proofs.delete(client);
  let attempted = false;
  const reject = () =>
    client.send({
      jsonrpc: '2.0',
      id: message.id ?? null,
      collectionScope: 'team',
      error: attempted
        ? { code: -32034, message: 'Unknown outcome. Check the original device review receipt.' }
        : { code: -32602, message: 'Fresh confirmation required for the original result' },
    });
  const verify = async () => {
    if (!valid(proof, client) || !isDeepStrictEqual(proof.request, message.params)) denied();
    const challenge = proof.seen.challenge;
    await proof.seen.owner.verifyReviewGeneration(proof.generation);
    if (
      !valid(proof, client) ||
      challenge !== proof.seen.challenge ||
      !isDeepStrictEqual(proof.request, message.params)
    )
      denied();
    forget(client);
    verified.add(message);
    try {
      attempted = true;
      broker.forwardClientRequest(client, message);
    } finally {
      verified.delete(message);
    }
  };
  void verify().catch(() => {
    if (broker.clients.has(client)) reject();
  });
  return true;
}

export function deviceWriteAllowed(client, message) {
  const authority = requireCapturedNativeRemoteSourceClient(client.nativeRemoteSourceOwner);
  if (!authority.pairedDevice) return true;
  return (
    message.method === 'team/review/record' &&
    verified.has(message) &&
    offered.has(client) &&
    source(client) === authority
  );
}
