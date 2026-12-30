// Only an operator-enrolled target can participate. Source clients never
// supply host configuration, image paths, grants or remote command strings.
import { isDeepStrictEqual } from 'node:util';
import { withPinnedTeamWorker } from '../remotes/native-ssh-endpoint.mjs';
import { envelope } from './channel.mjs';
import { check, hash } from './storage.mjs';

const hex = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const exact = (o, keys) =>
  o &&
  typeof o === 'object' &&
  !Array.isArray(o) &&
  Object.keys(o).length === keys.length &&
  keys.every((k) => Object.hasOwn(o, k));

import { peerReference } from './peer-reference.mjs';
export { peerReference } from './peer-reference.mjs';
export function validatePeerHello(ref, value, now = Date.now()) {
  check(
    exact(value, [
      'version',
      'platform',
      'workerId',
      'epoch',
      'artifact',
      'expiresAt',
      'slots',
      'available',
      'heartbeatMs',
      'capabilities',
      'status',
    ]) &&
      value.version === 1 &&
      value.platform === ref.targetPlatform &&
      value.workerId === ref.workerId &&
      value.epoch === ref.epoch &&
      value.artifact === ref.artifact &&
      Number.isSafeInteger(value.expiresAt) &&
      value.expiresAt > Math.floor(now / 1000) &&
      value.expiresAt <= 253402300799 &&
      value.slots === 1 &&
      [0, 1].includes(value.available) &&
      value.heartbeatMs === 15000 &&
      isDeepStrictEqual(value.capabilities, ['anonymous-dag', 'committed-artifact']) &&
      ['ready', 'changed'].includes(value.status),
    'PILOT_REGISTRATION',
  );
  return Object.freeze({ ...value });
}

export function validatePeerReceipt(peer, message, r) {
  check(
    exact(r, ['binding', 'registration', 'state', 'released', 'starts', 'permit', 'result']) &&
      r.binding === message.binding &&
      r.registration === message.registration &&
      typeof r.released === 'boolean' &&
      ['absent', 'claimed', 'armed', 'completed', 'reported', 'stopped'].includes(r.state) &&
      (!r.released || ['reported', 'stopped'].includes(r.state)),
    'PILOT_RECEIPT',
  );
  if (['reported', 'completed'].includes(r.state)) {
    const v = r.result;
    check(
      r.starts === 1 &&
        hex(r.permit) &&
        exact(v, ['order', 'actual', 'artifact']) &&
        v.artifact === peer.artifact &&
        Number.isSafeInteger(v.actual) &&
        v.actual >= 1 &&
        v.actual <= 160 &&
        Array.isArray(v.order) &&
        v.order.length > 0 &&
        v.order.length <= 32 &&
        new Set(v.order).size === v.order.length &&
        v.order.every((i) => Number.isSafeInteger(i) && i >= 0 && i < v.order.length),
      'PILOT_RECEIPT',
    );
  } else check(r.starts === 0 && r.permit === null && r.result === null, 'PILOT_RECEIPT');
  return r;
}

async function* lines(stream) {
  const decode = new TextDecoder('utf-8', { fatal: true });
  let partial = Buffer.alloc(0);
  for await (const chunk of stream) {
    const input = Buffer.concat([partial, chunk]);
    const end = input.indexOf(10);
    check(input.length <= 16384 && (end < 0 || end === input.length - 1), 'PILOT_ENVELOPE');
    if (end < 0) {
      partial = input;
      continue;
    }
    partial = Buffer.alloc(0);
    try {
      yield JSON.parse(decode.decode(input.subarray(0, end)));
    } catch {
      throw Error('PILOT_ENVELOPE');
    }
  }
  throw Error('PILOT_DISCONNECTED');
}

function identity(reference) {
  return hash([
    'team-worker-v1',
    reference.targetId,
    reference.targetRevision,
    reference.workerId,
    reference.artifact,
  ]);
}

// Authorization still comes from the live source and current target
// inventory. A disconnected destination cannot prevent a local control
// transaction. Only after that transaction may we contact the remote host.
export async function withPeerControl(owner, reference, verify, action, use) {
  return owner.withAuthorizedTarget(reference, async ({ verify: checkTarget }) => {
    const current = async () => {
      await verify();
      checkTarget();
      check(isDeepStrictEqual(peerReference(), reference), 'PILOT_REVOKED');
    };
    const channel = (...args) =>
      withPeer(owner, reference, current, action, (remote) => remote.channel(...args));
    const peer = {
      workerId: reference.workerId,
      platform: reference.targetPlatform,
      epoch: reference.epoch,
      version: 1,
      artifact: reference.artifact,
    };
    await current();
    const result = await use({ channel, connection: identity(reference), peer, current });
    await current();
    return result;
  });
}

export async function withPeer(owner, reference, verify, action, use) {
  await verify();
  return withPinnedTeamWorker(owner, reference, async (child, guard) => {
    const next = workerReceiver(child);
    const current = async () => {
      await guard();
      await verify();
      check(isDeepStrictEqual(peerReference(), reference), 'PILOT_REVOKED');
    };
    const peer = validatePeerHello(reference, await next());
    await current();
    if (!['inspect', 'stop', 'reconcile'].includes(action))
      check(peer.status === 'ready', 'PILOT_ARTIFACT');
    const channel = async (_root, _worker, admit, perform) => {
      let busy = false;
      return perform(async (input) => {
        const message = envelope(input);
        check(!busy, 'PILOT_DISCONNECTED');
        busy = true;
        try {
          await current();
          await admit(message.action);
          check(peer.expiresAt > Math.floor(Date.now() / 1000), 'PILOT_REVOKED');
          const frame = JSON.stringify(message) + '\n';
          check(Buffer.byteLength(frame) <= 16384, 'PILOT_ENVELOPE');
          child.stdin.write(frame);
          const row = await next();
          await current();
          await admit();
          if (exact(row, ['error']) && /^PILOT_[A-Z_]{1,32}$/.test(row.error)) throw Error(row.error);
          check(exact(row, ['ok']), 'PILOT_RECEIPT');
          return validatePeerReceipt(peer, message, row.ok);
        } finally {
          busy = false;
        }
      });
    };
    const connection = identity(reference);
    const result = await use({ channel, connection, peer, current });
    await current();
    return { ...result, peer };
  });
}

export function workerReceiver(child) {
  const received = lines(child.stdout);
  const next = async () => {
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('PILOT_DISCONNECTED')), 15000);
        timer.unref();
      });
      const row = await Promise.race([received.next(), timeout]);
      check(!row.done, 'PILOT_DISCONNECTED');
      return row.value;
    } finally {
      clearTimeout(timer);
    }
  };
  return next;
}
