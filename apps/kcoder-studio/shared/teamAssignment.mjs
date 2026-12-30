import { isTeamAssignmentRequest, isTeamAssignmentView } from './generated/contractGuards.team-work.mjs';

const id = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const digest = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const actions = ['queue', 'approve', 'run', 'stop', 'reconcile'];
const count = (n) => Number.isSafeInteger(n) && n >= 0;

export function validAssignmentRequest(p) {
  return (
    isTeamAssignmentRequest(p) &&
    [p.threadId, p.workId, p.graphId, p.nodeId, p.requestId].every(id) &&
    p.workId.startsWith('team-project-') &&
    count(p.graphRevision) &&
    p.graphRevision > 0 &&
    ['text-metrics', 'json-audit'].includes(p.task) &&
    (p.action === 'inspect'
      ? !Object.hasOwn(p, 'ticket')
      : actions.includes(p.action) && digest(p.ticket))
  );
}
export function validAssignmentView(p, v) {
  if (
    !validAssignmentRequest(p) ||
    !isTeamAssignmentView(v) ||
    !['graphId', 'graphRevision', 'requestId', 'nodeId', 'task'].every((k) => v[k] === p[k]) ||
    ![v.targetId, v.workerId].every(id) ||
    ![v.assignmentId, v.artifact].every(digest) ||
    !/^[\w.-]{1,64}$/.test(v.account) ||
    !v.workspace.startsWith('/') ||
    v.workspace.length > 4096 ||
    /\p{Cc}/u.test(v.workspace) ||
    !['ready', 'draining', 'revoked', 'offline', 'changed'].includes(v.connection) ||
    ![
      'new',
      'waiting',
      'queued',
      'reserved',
      'permitted',
      'running',
      'stopping',
      'withdrawn',
      'completed',
      'failed',
      'interrupted',
      'cancelled',
    ].includes(v.state) ||
    ![
      'ready',
      'historical',
      'draining',
      'approval',
      'expired',
      'budget',
      'quota',
      'backlog',
      'occupied',
      'fairness',
      'withdrawn',
      'stop_pending',
      'check_result',
      'settled',
      'unavailable',
    ].includes(v.reason) ||
    ![v.available, v.queued, v.slots, v.idle, v.failed, v.held].every(count) ||
    v.slots > 8 ||
    v.idle > v.slots ||
    (v.leaseUntil != null && !count(v.leaseUntil)) ||
    (v.starts != null && ![0, 1].includes(v.starts)) ||
    (v.costMicros != null && !count(v.costMicros)) ||
    !v.actions.every((a) => actions.includes(a)) ||
    new Set(v.actions).size !== v.actions.length ||
    (v.actions.length ? !digest(v.ticket) : v.ticket != null) ||
    (v.connection !== 'ready' && v.actions.some((a) => !['stop', 'reconcile'].includes(a)))
  )
    return false;
  if (!['completed', 'failed', 'interrupted', 'cancelled'].includes(v.state))
    return (
      v.summary == null &&
      v.receipt == null &&
      v.actual == null &&
      v.costMicros == null &&
      v.reason !== 'settled'
    );
  if (
    !digest(v.receipt) ||
    v.reason !== 'settled' ||
    v.starts !== Number(v.state !== 'cancelled') ||
    v.actual !== v.starts ||
    v.actions.length
  )
    return false;
  const s = v.summary;
  if (s == null) return true;
  return (
    v.state === 'completed' &&
    ['ready', 'draining'].includes(v.connection) &&
    Object.values(s).every(count) &&
    s.files > 0 &&
    s.files <= 64 &&
    s.bytes <= 16777216 &&
    s.words <= s.bytes &&
    s.lines <= s.bytes &&
    (v.task === 'json-audit'
      ? s.valid + s.invalid === s.files && !s.words && !s.lines
      : !s.valid && !s.invalid)
  );
}
