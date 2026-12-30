import { initializeBudget, readBudget, applyBill } from './budget.mjs';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { admissionWatch, withWorker } from './channel.mjs';
import { check, hash, openStore, transaction } from './storage.mjs';
import {
  checkGeneration,
  initializeRecovery,
  readBilling,
  reconcileAttempt,
  control,
  currentControl,
} from './recovery.mjs';

const id = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const positive = (n) => Number.isSafeInteger(n) && n > 0 && n <= 1000000;
const names = [
  'graphId',
  'workId',
  'threadId',
  'graphRevision',
  'assignmentId',
  'attemptId',
  'generation',
  'reservationId',
  'workerId',
  'units',
];

function init(db, limit) {
  db.exec(`CREATE TABLE IF NOT EXISTS account(singleton INTEGER PRIMARY KEY, ceiling INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY, registration INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reservations(
      reservation TEXT PRIMARY KEY, binding TEXT UNIQUE NOT NULL, assignment TEXT NOT NULL, generation INTEGER NOT NULL,
      worker TEXT NOT NULL, registration INTEGER NOT NULL, units INTEGER NOT NULL,
      state TEXT NOT NULL, permit TEXT, actual INTEGER, result TEXT, UNIQUE(assignment,generation));
    CREATE TABLE IF NOT EXISTS plans(
      reservation TEXT PRIMARY KEY REFERENCES reservations(reservation), identity TEXT NOT NULL,
      revision INTEGER NOT NULL, edges TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS busy_worker ON reservations(worker) WHERE state!='released';`);
  db.prepare('INSERT OR IGNORE INTO account VALUES(1,?)').run(limit);
  check(
    db.prepare('SELECT ceiling FROM account WHERE singleton=1').get().ceiling === limit,
    'PILOT_BUDGET_CONFIG',
  );
}

export async function pilot({
  graph,
  job,
  action,
  account,
  scope,
  verify,
  channel = withWorker,
  peer,
  managed = false,
  expected,
}) {
  const replacing = managed && action === 'retry';
  const offline = managed && action === 'journal';
  if (replacing) action = 'prepare';
  if (offline) action = 'inspect';
  check(!managed || (peer && (action === 'inspect' || expected)), 'PILOT_CONTROL_CHANGED');
  check(
    job &&
      names.every((k) => Object.hasOwn(job, k)) &&
      Object.keys(job).length === names.length &&
      names.every((k) =>
        ['generation', 'units', 'graphRevision'].includes(k) ? positive(job[k]) : id(job[k]),
      ),
    'PILOT_JOB',
  );
  check(
    [
      'run',
      'prepare',
      'permit',
      'execute',
      'report',
      'inspect',
      'reconcile',
      'pause',
      'resume',
      'stop',
    ].includes(action),
    'PILOT_METHOD',
  );
  check(graph && ['graphId', 'threadId', 'workId'].every((k) => graph[k] === job[k]), 'PILOT_GRAPH');
  const historical = graph.graphRevision !== job.graphRevision;
  check(
    !historical ||
      (job.graphRevision < graph.graphRevision && ['reconcile', 'stop', 'inspect'].includes(action)),
    'PILOT_GRAPH',
  );
  const identity = hash([scope, job.threadId, job.workId, job.graphId]);
  const indices = new Map(graph.nodes.map((node, i) => [node.nodeId, i]));
  let edges = graph.nodes.map((node) => node.dependsOn.map((key) => indices.get(key)));
  const limit = Number(process.env.KCODER_TEAM_WORKER_BUDGET);
  check(positive(limit), 'PILOT_BUDGET_CONFIG');
  const root = process.env.KCODER_CONFIG_DIR;
  const worker = hash([account, job.workerId]);
  const db = openStore(root, 'ledger-' + account);
  try {
    transaction(db, () => {
      init(db, limit);
      initializeBudget(db);
      initializeRecovery(db);
    });
    const latest = () =>
      db
        .prepare('SELECT * FROM reservations WHERE assignment=? ORDER BY generation DESC LIMIT 1')
        .get(job.assignmentId);
    if (managed) {
      const generation = (latest()?.generation ?? 1) + Number(replacing);
      check(generation <= 3, 'PILOT_GENERATION');
      job = {
        ...job,
        generation,
        attemptId: hash(['attempt', job.assignmentId, generation]),
        reservationId: hash(['hold', job.assignmentId, generation]),
      };
    }
    if (historical) {
      // Only the exact original reservation can supply an old plan. An
      // intervening edit is never a reason to evaluate under a stale permit.
      const old = db
        .prepare(
          `SELECT p.edges,r.units FROM plans p JOIN reservations r USING(reservation)
        WHERE p.reservation=? AND p.identity=? AND p.revision=?`,
        )
        .get(job.reservationId, identity, job.graphRevision);
      check(old, 'PILOT_ABSENT');
      edges = JSON.parse(old.edges);
      job = { ...job, units: old.units };
    }
    const cost = edges.reduce((n, deps) => n + 1 + deps.length, 0);
    check(cost <= job.units, 'PILOT_BUDGET');
    const planHash = hash(edges);
    const binding = hash([scope, ...names.map((k) => job[k]), planHash]);
    const available = () => readBudget(db).available;
    const read = () => db.prepare('SELECT * FROM reservations WHERE reservation=?').get(job.reservationId);
    const reserve = () => {
      const existing = read();
      if (managed) {
        const current = latest();
        if (expected) {
          const actual = currentControl(db, current?.binding ?? binding);
          check(
            expected.generation === (current?.generation ?? 1) &&
              (expected.registration ?? null) === (current?.registration ?? null) &&
              expected.state === (current?.state ?? 'unreserved') &&
              expected.controlEpoch === actual.controlEpoch &&
              expected.paused === actual.paused,
            'PILOT_CONTROL_CHANGED',
          );
        }
        if (!existing && action === 'inspect') {
          check(!current, 'PILOT_CONTROL_CHANGED');
          return;
        }
        check(
          !replacing || (current?.generation === job.generation - 1 && !existing),
          'PILOT_CONTROL_CHANGED',
        );
        if (!replacing)
          check(
            current?.generation === job.generation || (!current && job.generation === 1),
            'PILOT_CONTROL_CHANGED',
          );
        if (!existing) check(action === 'prepare', 'PILOT_CONTROL_CHANGED');
      }
      if (existing) {
        check(existing.binding === binding);
        const destination = db.prepare('SELECT * FROM destinations WHERE binding=?').get(binding);
        if (peer)
          check(
            destination?.worker_id === peer.workerId &&
              destination.artifact === peer.artifact &&
              destination.platform === peer.platform &&
              destination.protocol === 1 &&
              (['inspect', 'stop', 'pause', 'reconcile'].includes(action) ||
                destination.grant_epoch === peer.epoch),
            'PILOT_STALE',
          );
        else check(!destination, 'PILOT_STALE');
        return existing;
      }
      check(['prepare', 'run', 'execute', 'report', 'permit'].includes(action), 'PILOT_ABSENT');
      if (peer) check(peer.status === 'ready' && peer.available > 0, 'PILOT_CAPACITY');
      checkGeneration(db, job, identity, edges);
      const budget = readBudget(db);
      check(!budget.closed && budget.available >= job.units, 'PILOT_BUDGET');
      check(
        !db.prepare("SELECT 1 FROM reservations WHERE worker=? AND state!='released'").get(worker),
        'PILOT_CAPACITY',
      );
      const { registration } = db
        .prepare(
          `INSERT INTO workers VALUES(?,1)
        ON CONFLICT(id) DO UPDATE SET registration=registration+1 RETURNING registration`,
        )
        .get(worker);
      db.prepare(
        `INSERT INTO reservations(reservation,binding,assignment,generation,worker,registration,units,state)
        VALUES(?,?,?,?,?,?,?,'reserved')`,
      ).run(job.reservationId, binding, job.assignmentId, job.generation, worker, registration, job.units);
      db.prepare('INSERT INTO plans VALUES(?,?,?,?)').run(
        job.reservationId,
        identity,
        job.graphRevision,
        JSON.stringify(edges),
      );
      if (peer)
        db.prepare('INSERT INTO destinations VALUES(?,?,?,?,?,?,?,?)').run(
          binding,
          peer.workerId,
          peer.platform,
          peer.version,
          peer.epoch,
          peer.artifact,
          peer.expiresAt,
          peer.slots,
        );
      return read();
    };
    await verify();
    let admission;
    const row = transaction(db, () => {
      const reserved = reserve();
      if (!reserved) return;
      if (reserved.state === 'released') return reserved;
      admission = control(db, reserved, action);
      if (!['resume', 'pause', 'stop', 'inspect', 'reconcile'].includes(action))
        check(!admission.paused, 'PILOT_PAUSED');
      if (action === 'inspect') return reserved;
      db.prepare(
        `INSERT INTO dispatches(binding,assignment,attempt) VALUES(?,?,?)
        ON CONFLICT(binding) DO NOTHING`,
      ).run(binding, job.assignmentId, hash(job.attemptId));
      // A disconnected IPC peer must never swallow the controller's stop.
      if (action === 'stop') {
        db.prepare(
          `UPDATE reservations SET state='stopping'
          WHERE binding=? AND state IN ('reserved','claimed','permitted')`,
        ).run(binding);
      }
      return read();
    });
    if (!row)
      return {
        state: 'unreserved',
        generation: 1,
        controlEpoch: 0,
        paused: false,
        starts: 0,
        actual: null,
        available: available(),
        order: [],
        registration: null,
        recovery: 'ready',
        units: job.units,
      };
    const status = (remote) =>
      transaction(db, () => {
        const r = read(),
          receipt = r.result ? JSON.parse(r.result) : {};
        return {
          state: r.state,
          units: r.units,
          generation: r.generation,
          ...currentControl(db, binding),
          starts: receipt.starts ?? 0,
          actual: r.actual,
          available: available(),
          order: receipt.result?.order ?? [],
          reservationId: r.reservation,
          registration: r.registration,
          budgetRef: account,
          worker: r.worker,
          binding: r.binding,
          recovery: reconcileAttempt(db, r, remote),
          billing: readBilling(db, r),
          timeline: db
            .prepare('SELECT event,observed_at FROM transitions WHERE binding=? ORDER BY rowid')
            .all(binding)
            .map(({ event, observed_at }) => ({ event, at: observed_at })),
        };
      });
    if (row.state === 'released') return status();
    if (offline) {
      const local = status();
      return {
        ...local,
        starts: row.result ? local.starts : row.permit ? null : 0,
        recovery:
          row.state === 'stopping'
            ? 'stop_pending'
            : local.paused
              ? 'paused'
              : row.permit
                ? 'manual'
                : 'observe',
      };
    }
    if (action === 'pause' || action === 'resume') return status();
    const checkControl = () => {
      const latest = currentControl(db, binding);
      check(latest.controlEpoch === admission.controlEpoch, 'PILOT_CONTROL_CHANGED');
      check(!latest.paused, 'PILOT_PAUSED');
    };
    const registration = row.registration;
    const verifyAdmission = async (phase) => {
      await verify();
      if (['register', 'claim', 'arm', 'execute', 'heartbeat'].includes(phase)) checkControl();
      if (['arm', 'execute'].includes(phase)) check(read().state === 'permitted', 'PILOT_STOPPED');
      if (['register', 'claim'].includes(phase))
        check(['claimed', 'reserved'].includes(read().state), 'PILOT_NEEDS_RECONCILIATION');
    };
    return await channel(root, worker, verifyAdmission, async (send) => {
      const ask = (action, args) => send({ binding, registration, action, ...args });
      const watch = admissionWatch(() => ask('heartbeat'));
      let remote = await ask('inspect');
      if (action === 'inspect' || reconcileAttempt(db, read(), remote) === 'manual')
        return { ...status(remote), starts: remote.starts, targetState: remote.state };
      if (read().state === 'stopping') remote = await ask('stop');
      if (!['completed', 'reported', 'stopped'].includes(remote.state) && action !== 'reconcile') {
        check(!read().permit, 'PILOT_NEEDS_RECONCILIATION');
        await ask('register');
        await watch.admit();
        remote = await ask('claim');
        check(remote.state === 'claimed');
        transaction(db, () =>
          db
            .prepare("UPDATE reservations SET state='claimed' WHERE binding=? AND state='reserved'")
            .run(binding),
        );
        if (action === 'prepare') return status();
        await verify();
        const permit = randomBytes(32).toString('hex');
        transaction(db, () => {
          checkControl();
          const change = db
            .prepare(
              "UPDATE reservations SET permit=?,state='permitted' WHERE binding=? AND state='claimed' AND permit IS NULL",
            )
            .run(permit, binding);
          check(change.changes === 1, 'PILOT_NEEDS_RECONCILIATION');
        });
        if (action === 'permit') return status();
        await watch.admit(true);
        check(read().state === 'permitted', 'PILOT_STOPPED');
        const armed = await ask('arm', { permit, planHash });
        check(armed.state === 'armed' && armed.starts === 0);
        await watch.admit();
        remote = await ask('execute', { permit, edges, planHash });
        // Intentionally separate receipt retrieval from execution for partition recovery.
        if (action === 'execute') return status();
      }
      if (remote.state === 'completed') remote = await ask('report');
      if (!['reported', 'stopped'].includes(remote.state)) return { ...status(), targetState: remote.state };
      const proof = JSON.stringify({ starts: remote.starts, result: remote.result, permit: remote.permit });
      const r = read();
      const actual = remote.result?.actual ?? 0;
      if (remote.state === 'reported') {
        const order = remote.result?.order;
        check(
          r.permit &&
            remote.permit === r.permit &&
            remote.starts === 1 &&
            actual === cost &&
            (!peer || remote.result?.artifact === peer.artifact) &&
            Array.isArray(order) &&
            order.length === edges.length &&
            new Set(order).size === edges.length &&
            order.every((key, i) =>
              edges[key]?.every((dep) => order.indexOf(dep) >= 0 && order.indexOf(dep) < i),
            ),
        );
      } else
        check(
          remote.starts === 0 &&
            !remote.permit &&
            remote.result === null &&
            (r.state === 'stopping' || (['reported', 'released'].includes(r.state) && r.result === proof)),
        );
      transaction(db, () => {
        const old = read();
        if (old.result) {
          check(old.result === proof);
          return;
        }
        db.prepare("UPDATE reservations SET result=?,state='reported' WHERE binding=?").run(proof, binding);
      });
      if (action === 'report') return status();
      const released = await ask('release');
      check(
        released.released &&
          released.starts === remote.starts &&
          released.permit === remote.permit &&
          isDeepStrictEqual(released.result, remote.result),
      );
      transaction(db, () => {
        const receipt = hash([binding, proof]);
        db.prepare('UPDATE dispatches SET release_proof=? WHERE binding=? AND release_proof IS NULL').run(
          receipt,
          binding,
        );
        check(
          db.prepare('SELECT release_proof FROM dispatches WHERE binding=?').get(binding)?.release_proof ===
            receipt,
        );
        applyBill(db, { binding, proof, actual, receipt, meter: 'topology-v1' });
      });
      return status();
    });
  } finally {
    db.close();
  }
}
