import { check, hash } from './storage.mjs';

export function initializeRecovery(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dispatches(
      binding TEXT PRIMARY KEY REFERENCES reservations(binding), assignment TEXT NOT NULL,
      attempt TEXT NOT NULL, release_proof TEXT, UNIQUE(assignment, attempt));
    CREATE TABLE IF NOT EXISTS transitions(
      binding TEXT NOT NULL REFERENCES reservations(binding), event TEXT NOT NULL,
      observed_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY(binding,event));
    CREATE TABLE IF NOT EXISTS control_epochs(
      binding TEXT PRIMARY KEY REFERENCES reservations(binding), epoch INTEGER NOT NULL,
      paused INTEGER NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE IF NOT EXISTS destinations(
      binding TEXT PRIMARY KEY REFERENCES reservations(binding), worker_id TEXT NOT NULL,
      platform TEXT NOT NULL, protocol INTEGER NOT NULL, grant_epoch INTEGER NOT NULL,
      artifact TEXT NOT NULL, expires_at INTEGER NOT NULL, slots INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS reservation_created AFTER INSERT ON reservations
      BEGIN INSERT INTO transitions(binding,event) VALUES(NEW.binding,NEW.state); END;
    CREATE TRIGGER IF NOT EXISTS reservation_changed AFTER UPDATE OF state ON reservations
      WHEN OLD.state != NEW.state
      BEGIN INSERT INTO transitions(binding,event) VALUES(NEW.binding,NEW.state); END;`);
}

export function currentControl(db, binding) {
  const state = db.prepare('SELECT epoch,paused FROM control_epochs WHERE binding=?').get(binding);
  return { controlEpoch: state?.epoch ?? 0, paused: Boolean(state?.paused) };
}

// Pause is an admission hold, never proof of a stopped process. Once a
// permit exists the only safe paths are inspection, settlement and stop.
export function control(db, row, action) {
  const old = currentControl(db, row.binding);
  if (!['pause', 'resume', 'stop'].includes(action)) return old;
  if (action !== 'stop')
    check(!row.permit && ['reserved', 'claimed'].includes(row.state), 'PILOT_NEEDS_RECONCILIATION');
  const paused = action === 'pause';
  if (action === 'stop' ? ['reported', 'stopping', 'released'].includes(row.state) : old.paused === paused)
    return old;
  check(old.controlEpoch < 1000000, 'PILOT_CONTROL_CHANGED');
  db.prepare(
    `INSERT INTO control_epochs(binding,epoch,paused) VALUES(?,?,?)
    ON CONFLICT(binding) DO UPDATE SET epoch=excluded.epoch,paused=excluded.paused,updated_at=unixepoch()`,
  ).run(row.binding, old.controlEpoch + 1, Number(paused));
  return currentControl(db, row.binding);
}

function matchesRemote(db, row, remote) {
  if (!['completed', 'reported'].includes(remote.state))
    return remote.starts === 0 && !remote.permit && !remote.result;
  if (
    !row.permit ||
    remote.permit !== row.permit ||
    remote.starts !== 1 ||
    (remote.released && (remote.state !== 'reported' || !row.result))
  )
    return false;
  const saved = db.prepare('SELECT edges FROM plans WHERE reservation=?').get(row.reservation);
  const target = db.prepare('SELECT artifact FROM destinations WHERE binding=?').get(row.binding);
  const edges = saved && JSON.parse(saved.edges),
    order = remote.result?.order;
  if (
    !Array.isArray(edges) ||
    !Array.isArray(order) ||
    order.length !== edges.length ||
    new Set(order).size !== edges.length ||
    remote.result.artifact !== target?.artifact ||
    remote.result.actual !== edges.reduce((sum, deps) => sum + 1 + deps.length, 0)
  )
    return false;
  return order.every(
    (i, pos) =>
      Number.isInteger(i) &&
      Array.isArray(edges[i]) &&
      edges[i].every((j) => order.indexOf(j) >= 0 && order.indexOf(j) < pos),
  );
}

// Resource release and accounting are separate facts. Only a matching durable
// stop, zero starts AND matching final bill allow a replacement generation.
export function reconcileAttempt(db, row, remote) {
  if (remote) check(remote.binding === row.binding && remote.registration === row.registration);
  if (remote && !matchesRemote(db, row, remote)) return 'manual';
  if (row.state === 'released') {
    const latest = db
      .prepare('SELECT max(generation) AS generation FROM reservations WHERE assignment=?')
      .get(row.assignment);
    if (latest.generation !== row.generation) return 'historical';
    const bill = db
      .prepare(
        `SELECT d.release_proof,b.receipt,b.proof_digest,b.amount,b.meter
      FROM dispatches d JOIN bills b USING(binding) WHERE d.binding=?`,
      )
      .get(row.binding);
    if (
      !row.result ||
      !bill ||
      bill.meter !== 'topology-v1' ||
      bill.amount !== row.actual ||
      bill.proof_digest !== hash(row.result) ||
      bill.release_proof !== hash([row.binding, row.result]) ||
      bill.release_proof !== bill.receipt
    )
      return 'manual';
    const receipt = JSON.parse(row.result);
    if (
      row.actual > 0 &&
      receipt.starts === 1 &&
      receipt.result?.actual === row.actual &&
      receipt.permit === row.permit &&
      row.permit
    )
      return 'settled';
    if (row.actual === 0 && receipt.starts === 0 && receipt.result === null && receipt.permit === null)
      return 'retry_allowed';
    return 'manual';
  }
  // A permit can outlive a lost or replaced target database. A newly
  // created empty store cannot certify that the original run never started.
  if (remote?.state === 'absent' && (row.permit || row.result)) return 'manual';
  if (row.state === 'stopping') return 'stop_pending';
  if (currentControl(db, row.binding).paused) return 'paused';
  if (remote?.state === 'stopped' && row.state !== 'reported') return 'manual';
  if (row.state === 'reported' || ['completed', 'reported'].includes(remote?.state)) return 'check_result';
  return 'observe';
}

export function checkGeneration(db, job, identity, edges) {
  const last = db
    .prepare(
      `SELECT r.*,p.identity,p.revision,p.edges FROM reservations r
    JOIN plans p USING(reservation) WHERE assignment=? ORDER BY generation DESC LIMIT 1`,
    )
    .get(job.assignmentId);
  if (!last) {
    check(job.generation === 1);
    return;
  }
  check(
    last.generation + 1 === job.generation &&
      last.identity === identity &&
      last.revision === job.graphRevision &&
      last.edges === JSON.stringify(edges) &&
      reconcileAttempt(db, last) === 'retry_allowed',
  );
  check(
    !db
      .prepare('SELECT 1 FROM dispatches WHERE assignment=? AND attempt=?')
      .get(job.assignmentId, hash(job.attemptId)),
  );
}

export function readBilling(db, row) {
  const bill = db.prepare('SELECT receipt,meter,received_at FROM bills WHERE binding=?').get(row.binding);
  return {
    meter: bill?.meter ?? 'topology-v1',
    reserved: row.units,
    returned: row.actual === null ? null : Math.max(row.units - row.actual, 0),
    receipt: bill?.receipt ?? null,
    chargedAt: bill?.received_at ?? null,
  };
}
