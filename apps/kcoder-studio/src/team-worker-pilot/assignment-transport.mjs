import { withPinnedTeamWorker } from '../remotes/native-ssh-endpoint.mjs';
import { check, hash } from './storage.mjs';
import { workerReceiver } from './peer.mjs';
import { digest, exact } from './assignment-policy.mjs';

const complete = new Set(['cancelled', 'interrupted', 'failed', 'completed']);
export const finalState = (state) => complete.has(state);
function safeSummary(s, task) {
  return (
    exact(s, ['files', 'bytes', 'words', 'lines', 'valid', 'invalid']) &&
    Object.values(s).every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 16 * 1024 * 1024) &&
    s.files > 0 &&
    s.files <= 64 &&
    s.lines <= s.bytes &&
    s.words <= s.bytes &&
    (task === 'text-metrics'
      ? s.valid === 0 && s.invalid === 0
      : s.lines === 0 && s.words === 0 && s.valid + s.invalid === s.files)
  );
}

export function validateAssignmentReceipt(req, r) {
  const terminal = finalState(r?.state);
  check(
    exact(r, [
      'state',
      'binding',
      'permit',
      'task',
      'leaseUntil',
      'starts',
      'actual',
      'receipt',
      'summary',
      'resultRef',
    ]) &&
      r.binding === req.binding &&
      r.permit === req.permit &&
      r.task === req.task &&
      (terminal || ['absent', 'claimed', 'running', 'stopping'].includes(r.state)) &&
      (r.state === 'completed' ? digest(r.resultRef) : r.resultRef === null) &&
      r.starts === Number(!['absent', 'claimed', 'cancelled'].includes(r.state)) &&
      (r.state === 'absent'
        ? r.leaseUntil === null
        : Number.isSafeInteger(r.leaseUntil) && r.leaseUntil > 0) &&
      (r.receipt === null
        ? r.actual === null
        : digest(r.receipt) && terminal && r.actual === r.starts) &&
      (req.action === 'fetch'
        ? r.state === 'completed' && r.receipt && safeSummary(r.summary, r.task)
        : r.summary === null) &&
      (req.action !== 'release' || r.receipt),
    'PILOT_RECEIPT',
  );
  // Rust serializes the summary in declaration order. Never trust the
  // insertion order of a decoded reply as an independent receipt identity.
  if (r.receipt) {
    const s = r.summary;
    const body = s && {
      files: s.files,
      bytes: s.bytes,
      lines: s.lines,
      words: s.words,
      valid: s.valid,
      invalid: s.invalid,
    };
    if (body) check(hash(body) === r.resultRef, 'PILOT_RECEIPT');
    check(
      r.receipt === hash([r.binding, r.permit, req.artifact, r.task, r.state, r.starts, r.resultRef]),
      'PILOT_RECEIPT',
    );
  }
  return r;
}

export function validateAssignmentHello(ref, p) {
  check(
    exact(p, [
      'version',
      'workerId',
      'epoch',
      'artifact',
      'tasks',
      'uid',
      'status',
      'workspace',
      'available',
      'expiresAt',
      'witness',
    ]) &&
      p.version === 2 &&
      p.workerId === ref.workerId &&
      p.epoch === ref.epoch &&
      p.artifact === ref.artifact &&
      p.uid === ref.uid &&
      p.workspace === ref.workspace &&
      digest(p.witness) &&
      Array.isArray(p.tasks) &&
      p.tasks.length <= 2 &&
      new Set(p.tasks).size === p.tasks.length &&
      p.tasks.every((task) => ['text-metrics', 'json-audit'].includes(task)) &&
      ref.tasks.every((task) => p.tasks.includes(task)) &&
      ['ready', 'draining', 'revoked'].includes(p.status) &&
      [0, 1].includes(p.available) &&
      Number.isSafeInteger(p.expiresAt) &&
      p.expiresAt > 0 &&
      p.expiresAt <= 253402300799 &&
      (p.status === 'revoked' || p.expiresAt > Math.floor(Date.now() / 1000)),
    'PILOT_REGISTRATION',
  );
  return p;
}

// Private transport used by the production pinned SSH launcher and by the
// isolated stdio integration test. There is no user-provided command path.
export async function assignmentChannel(child, ref, guard, use) {
  const next = workerReceiver(child);
  const peer = validateAssignmentHello(ref, await next());
  await guard();
  const send = async (action, job) => {
    check(
      ['inspect', 'claim', 'execute', 'release', 'stop', 'fetch'].includes(action) &&
        digest(job.binding) &&
        digest(job.permit) &&
        ref.tasks.includes(job.task),
      'PILOT_ENVELOPE',
    );
    const message = {
      action,
      binding: job.binding,
      permit: job.permit,
      task: job.task,
      artifact: ref.artifact,
      epoch: ref.epoch,
    };
    await guard(action);
    if (action === 'claim' || action === 'execute' || action === 'fetch')
      check(
        peer.status !== 'revoked' && peer.expiresAt > Math.floor(Date.now() / 1000),
        'PILOT_REVOKED',
      );
    child.stdin.write(JSON.stringify(message) + '\n');
    const row = await next();
    await guard();
    if (exact(row, ['error']) && row.error === 'PILOT_REVOKED') throw Error('PILOT_REVOKED');
    if (action === 'fetch') check(peer.expiresAt > Math.floor(Date.now() / 1000), 'PILOT_REVOKED');
    if (action === 'claim' && exact(row, ['error']) && row.error === 'PILOT_CAPACITY')
      throw Error('PILOT_CAPACITY');
    check(exact(row, ['ok']), 'PILOT_RECEIPT');
    return validateAssignmentReceipt(message, row.ok);
  };
  return use(peer, send);
}

export async function withAssignment(owner, ref, checkAuthority, use) {
  return withPinnedTeamWorker(owner, ref, (child, guard) =>
    assignmentChannel(
      child,
      ref,
      async (phase) => {
        await guard();
        await checkAuthority(phase);
      },
      use,
    ),
  );
}
