import { check, hash } from './storage.mjs';

export function initializeBudget(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS bills(
    binding TEXT PRIMARY KEY REFERENCES reservations(binding), receipt TEXT UNIQUE NOT NULL,
    meter TEXT NOT NULL, amount INTEGER NOT NULL, proof_digest TEXT NOT NULL,
    received_at INTEGER NOT NULL DEFAULT (unixepoch()));`);
}

export function readBudget(db) {
  const { ceiling: limit } = db.prepare('SELECT ceiling FROM account WHERE singleton=1').get();
  const { held, spent, overrun } = db
    .prepare(
      `SELECT
    coalesce(sum(CASE WHEN actual IS NULL THEN units ELSE 0 END),0) held,
    coalesce(sum(actual),0) spent, coalesce(max(actual>units),0) overrun FROM reservations`,
    )
    .get();
  return {
    limit,
    held,
    spent,
    available: Math.max(0, limit - held - spent),
    closed: Boolean(overrun) || spent + held > limit,
  };
}

// Internal only, after target release has been verified. Monetary provider
// estimates never enter this ledger. An absent bill retains the entire hold.
export function applyBill(db, { binding, proof, actual, receipt, meter }) {
  const row = db.prepare('SELECT * FROM reservations WHERE binding=?').get(binding);
  check(row && ['reported', 'released'].includes(row.state) && row.result && row.result === proof);
  check(
    meter === 'topology-v1' && typeof receipt === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(receipt),
    'PILOT_BILL',
  );
  if (actual === null && row.actual === null) return { state: 'pending' };
  check(Number.isSafeInteger(actual) && actual >= 0 && actual <= 1000000, 'PILOT_BILL');
  const old = db.prepare('SELECT * FROM bills WHERE binding=? OR receipt=?').all(binding, receipt);
  if (old.length) {
    const bill = old[0];
    check(
      old.length === 1 &&
        bill.binding === binding &&
        bill.receipt === receipt &&
        bill.meter === meter &&
        bill.amount === actual &&
        bill.proof_digest === hash(proof) &&
        row.actual === actual &&
        row.state === 'released',
    );
    return { state: 'released', duplicate: true };
  }
  check(row.actual === null);
  db.prepare('INSERT INTO bills(binding,receipt,meter,amount,proof_digest) VALUES(?,?,?,?,?)').run(
    binding,
    receipt,
    meter,
    actual,
    hash(proof),
  );
  const result = db
    .prepare(
      "UPDATE reservations SET actual=?,state='released' WHERE binding=? AND state='reported' AND result=?",
    )
    .run(actual, binding, proof);
  check(result.changes === 1);
  return { state: 'released', duplicate: false };
}
