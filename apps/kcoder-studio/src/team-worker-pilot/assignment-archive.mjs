import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { requireCapturedNativeRemoteSourceClient } from '../remotes/source-client-owner.mjs';
import { assignmentPolicy, canAssign } from './assignment-policy.mjs';
import { check, hash, openStore, transaction } from './storage.mjs';

const localLeases = new Set();
export const workerKey = (w) =>
  hash([
    w.workerId,
    w.targetId,
    w.targetRevision,
    w.expectedNativeSha256,
    w.artifact,
    w.epoch,
    w.uid,
  ]);

// The project spans all graph revisions and tasks. Never key a lease by the
// login, Worker, client-supplied locator alone, or a mutable target label.
export function assignmentProject({ principal, target, workspace }, { threadId, workId }) {
  const account = hash([principal, process.geteuid()]);
  return { account, project: hash([account, target, workspace, threadId, workId]) };
}

// This empty database owns only an OS-backed project lease. Do not hold the
// account journal across an RPC, SSH handshake or UI confirmation. Another
// process must fail fast, including on a shared Node event loop.
export function assignmentLease(root, project) {
  // Closing a second descriptor can release POSIX locks held by this process.
  // Reject a local contender before openStore's independent identity check.
  const key = join(root, project);
  check(!localLeases.has(key), 'PILOT_ARCHIVE');
  const lock = openStore(root, 'assignment-guard-' + project);
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
  } catch {
    lock.close();
    throw Error('PILOT_ARCHIVE');
  }
  localLeases.add(key);
  return () => {
    lock.close();
    localLeases.delete(key);
  };
}

// Legacy assignments cannot be mapped back to a removed node. Only an
// expired queue entry with a complete, entirely local history can be closed.
// The existing history trigger records the withdrawal and retires old tickets.
function withdrawExpired(db, row, policy, account, project, now) {
  const issuer = policy.issuer ?? account;
  const actor = policy.actor ?? account;
  const assigned = policy.workers.some(
    (w) => workerKey(w) === row.target && w.workerId === row.worker && w.tasks.includes(row.task),
  );
  check(
    row.graph_key === null &&
      ['waiting', 'queued'].includes(row.state) &&
      Number.isSafeInteger(row.created) &&
      row.created > 0 &&
      row.expires <= now &&
      [600, 601].includes(row.expires - row.created) &&
      row.launched === 0 &&
      row.starts === 0 &&
      row.lease === null &&
      row.actual === null &&
      row.receipt === null &&
      row.issuer === issuer &&
      row.work_key === (policy.workKey ?? project) &&
      row.binding === hash([row.id, issuer, row.creator, row.target, row.witness, row.permit]) &&
      assigned &&
      (policy.roles.includes('manage') ||
        (policy.roles.includes('execute') && row.creator === actor)),
    'PILOT_PENDING',
  );
  const history = db
    .prepare(
      `
    SELECT count(*) AS n, min(rev) AS first, max(rev) AS last,
      count(*) FILTER (WHERE event NOT IN ('waiting','queued','withdrawn')) AS unsafe
    FROM history WHERE id=?`,
    )
    .get(row.id);
  check(
    history.n === row.rev &&
      history.first === 1 &&
      history.last === row.rev &&
      !history.unsafe &&
      db.prepare('SELECT event FROM history WHERE id=? AND rev=?').get(row.id, row.rev)?.event ===
        row.state &&
      !db.prepare('SELECT 1 FROM bills WHERE id=?').get(row.id),
    'PILOT_PENDING',
  );
  const changed = db
    .prepare("UPDATE jobs SET state='withdrawn',rev=rev+1 WHERE id=? AND rev=?")
    .run(row.id, row.rev);
  check(
    changed.changes === 1 &&
      db
        .prepare("SELECT 1 FROM history WHERE id=? AND rev=? AND event='withdrawn'")
        .get(row.id, row.rev + 1),
    'PILOT_PENDING',
  );
}

function checkProject(db, broker, client, owner, params, account, project) {
  const table = (name) =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  if (!table('jobs')) {
    // An unopened optional journal has no queue. A partial schema cannot
    // establish that an existing project's outstanding work is gone.
    check(!db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get(), 'PILOT_STALE');
    return;
  }
  const indexed = table('job_graphs');
  const graphKey = params.graphId ? hash([project, params.graphId]) : null;
  const pending = db.prepare(`
    SELECT j.*, ${indexed ? 'g.graph_key' : 'NULL'} AS graph_key FROM jobs j
      ${indexed ? 'LEFT JOIN job_graphs g ON g.id=j.id' : ''}
    WHERE j.project=? AND (? IS NULL OR graph_key IS NULL OR graph_key=?) AND
      NOT (state='withdrawn' AND launched=0 AND starts=0 AND receipt IS NULL AND lease IS NULL) AND
      (state NOT IN ('completed','interrupted','failed','cancelled') OR
       NOT EXISTS (SELECT 1 FROM bills b WHERE b.id=j.id AND b.receipt=j.receipt
         AND b.actual=j.actual AND b.micros IS (j.price*j.actual)))
    ORDER BY j.rowid LIMIT 128`);
  const args = [project, graphKey, graphKey];
  if (!pending.get(...args)) return;

  // Unrelated local projects never depend on an optional Worker grant.
  const caps = broker.initializeResponse?.result?.capabilities?.experimental;
  const authorized = (policy) =>
    broker.threadOwners.get(params.threadId) === client &&
    !broker.ephemeralThreadOwners.has(params.threadId) &&
    canAssign(broker, client, caps, policy, params.workId);
  check(authorized(), 'PILOT_PENDING');
  const policy = assignmentPolicy(owner, params.workId);
  transaction(db, () => {
    const now = Math.floor(Date.now() / 1000);
    // Each batch leaves the query's eligible set before reading another.
    for (;;) {
      const rows = pending.all(...args);
      for (const row of rows) withdrawExpired(db, row, policy, account, project, now);
      if (rows.length < 128) break;
    }
    check(authorized(policy) && !pending.get(...args), 'PILOT_PENDING');
  });
}

// Called after ordinary project admission, independent of whether a client
// opted in to assignments. Disabling the pool cannot discard unresolved work.
export function guardProjectMutation(broker, client, params) {
  const root = process.env.KCODER_CONFIG_DIR;
  if (process.platform !== 'linux' || !root) return;
  const exists = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  const directory = join(root, 'team-worker-pilot-v1');
  const configured = exists(join(root, 'team-assignment-pool-v1.json'));
  if (!configured && !exists(directory)) return;
  const owner = requireCapturedNativeRemoteSourceClient(client.nativeRemoteSourceOwner);
  const { project, account } = assignmentProject(owner.localPilotBinding(), params);
  const journal = join(directory, 'assignments-' + account + '.sqlite');
  if (!configured && !exists(journal)) return;
  const release = assignmentLease(root, project);
  try {
    // Check again under the lease. A first enrollment can race this request.
    if (params.archived !== false && exists(journal)) {
      const db = openStore(root, 'assignments-' + account);
      try {
        checkProject(db, broker, client, owner, params, account, project);
      } finally {
        db.close();
      }
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
