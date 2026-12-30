import { check, hash, openStore, transaction } from './storage.mjs';

// The only operation is topological sorting of anonymized node indices.
// The worker never receives titles, paths, commands, model keys or graph content.
function evaluate(edges) {
  check(
    Array.isArray(edges) &&
      edges.length > 0 &&
      edges.length <= 32 &&
      edges.every(
        (deps) =>
          Array.isArray(deps) &&
          deps.length <= 32 &&
          deps.every((n) => Number.isInteger(n) && n >= 0 && n < edges.length),
      ),
    'PILOT_GRAPH',
  );
  const seen = new Set();
  while (seen.size < edges.length) {
    const key = edges.findIndex((deps, i) => !seen.has(i) && deps.every((n) => seen.has(n)));
    check(key >= 0, 'PILOT_GRAPH');
    seen.add(key);
  }
  return { order: [...seen], actual: edges.reduce((total, deps) => total + 1 + deps.length, 0) };
}

const channel = process.env.KCODER_TEAM_WORKER_ID;
check(process.send && /^[0-9a-f]{64}$/.test(channel), 'PILOT_CHANNEL');
const db = openStore(process.env.KCODER_CONFIG_DIR, 'executor-' + channel);
transaction(db, () =>
  db.exec(`
  CREATE TABLE IF NOT EXISTS runs(
    binding TEXT PRIMARY KEY, registration INTEGER NOT NULL, permit TEXT,
    state TEXT NOT NULL, result TEXT, released INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS worker(slot INTEGER PRIMARY KEY, registration INTEGER NOT NULL, binding TEXT);
  CREATE TABLE IF NOT EXISTS permits(binding TEXT PRIMARY KEY REFERENCES runs(binding),
    permit TEXT UNIQUE NOT NULL, plan_hash TEXT NOT NULL);
  INSERT OR IGNORE INTO worker(slot,registration) VALUES(1,0);
`),
);
// Older pilot files tracked only the generation. Recover the active binding
// from its original run, never from a new heartbeat or claim.
transaction(db, () => {
  if (
    !db
      .prepare('PRAGMA table_info(worker)')
      .all()
      .some((column) => column.name === 'binding')
  ) {
    db.exec('ALTER TABLE worker ADD COLUMN binding TEXT');
    db.exec(`UPDATE worker SET binding=(SELECT binding FROM runs WHERE runs.registration=worker.registration
      GROUP BY registration HAVING count(*)=1) WHERE slot=1`);
  }
});
const atom = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
// Never restore a monotonic reading from another process. Expiry blocks
// admission only: it does not prove termination or free any reservation.
let lastHeartbeat;
const fresh = (binding, registration) =>
  lastHeartbeat?.binding === binding &&
  lastHeartbeat.registration === registration &&
  performance.now() - lastHeartbeat.at < 3 * 15000;
function handle({ action, binding, registration, permit, planHash, edges }) {
  check(atom(binding) && Number.isSafeInteger(registration) && registration > 0);
  const read = () => db.prepare('SELECT * FROM runs WHERE binding=?').get(binding);
  let row = read();
  if (row) check(row.registration === registration, 'PILOT_STALE');
  const current = db.prepare('SELECT registration,binding FROM worker WHERE slot=1').get();
  const same = registration === current.registration && binding === current.binding;
  if (action === 'register') {
    check(registration > current.registration || same, 'PILOT_STALE');
    db.prepare('UPDATE worker SET registration=?,binding=? WHERE slot=1').run(registration, binding);
  } else if (['heartbeat', 'claim', 'arm', 'execute'].includes(action)) {
    check(same, 'PILOT_STALE');
    if (action === 'heartbeat') lastHeartbeat = { binding, registration, at: performance.now() };
    else check(fresh(binding, registration), 'PILOT_HEARTBEAT');
    if (action === 'claim' && !row) {
      check(!db.prepare('SELECT 1 FROM runs WHERE released=0').get(), 'PILOT_CAPACITY');
      db.prepare("INSERT INTO runs(binding,registration,state) VALUES(?,?,'claimed')").run(
        binding,
        registration,
      );
    } else if (action === 'arm' || action === 'execute') {
      check(row?.registration === registration && atom(permit) && atom(planHash));
      check(!row.released && row.state !== 'stopped', 'PILOT_STOPPED');
      if (action === 'arm' && row.state === 'claimed') {
        db.prepare('INSERT INTO permits VALUES(?,?,?)').run(binding, permit, planHash);
        db.prepare("UPDATE runs SET state='armed' WHERE binding=?").run(binding);
      }
      const authority = db.prepare('SELECT * FROM permits WHERE binding=?').get(binding);
      check(authority?.permit === permit && authority.plan_hash === planHash, 'PILOT_STALE');
      if (action === 'execute' && row.state === 'armed') {
        check(hash(edges) === planHash);
        // No external effects: evaluation and completion are one transaction.
        // A disconnected initiator retrieves the receipt, never reruns the work.
        const result = evaluate(edges);
        db.prepare("UPDATE runs SET state='completed',permit=?,result=? WHERE binding=?").run(
          permit,
          JSON.stringify(result),
          binding,
        );
      }
    }
  } else if (action === 'report') {
    check(row && ['completed', 'reported'].includes(row.state));
    if (row.state === 'completed')
      db.prepare("UPDATE runs SET state='reported' WHERE binding=?").run(binding);
  } else if (action === 'stop') {
    // Even a stop delivered before a delayed claim leaves a durable tombstone.
    if (!row) check(same || registration > current.registration, 'PILOT_STALE');
    db.prepare(
      `INSERT INTO runs(binding,registration,state) VALUES(?,?,'stopped')
      ON CONFLICT(binding) DO UPDATE SET state='stopped' WHERE state IN ('claimed','armed')`,
    ).run(binding, registration);
  } else if (action === 'release') {
    check(row && ['reported', 'stopped'].includes(row.state));
    if (!row.released) db.prepare('UPDATE runs SET released=1 WHERE binding=?').run(binding);
  } else check(action === 'inspect', 'PILOT_METHOD');
  row = read();
  return {
    binding,
    registration,
    state: row?.state ?? 'absent',
    released: Boolean(row?.released),
    starts: row?.permit ? 1 : 0,
    permit: row?.permit ?? null,
    result: row?.result ? JSON.parse(row.result) : null,
  };
}
process.on('message', (message) => {
  try {
    process.send({ ok: transaction(db, () => handle(message)) });
  } catch (e) {
    process.send({ error: /^PILOT_[A-Z_]+$/.test(e.message) ? e.message : 'PILOT_UNAVAILABLE' });
  }
});
process.once('disconnect', () => {
  db.close();
});
