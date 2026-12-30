// This queue coordinates approved read-only operations, never Native project
// completion. A row is bound to one project version and one target for life.
import { randomBytes } from 'node:crypto';
import { check, hash, openStore, transaction } from './storage.mjs';
import { finalState } from './assignment-transport.mjs';
import { assignmentLease, workerKey } from './assignment-archive.mjs';

const second = () => Math.floor(Date.now() / 1000);
const queued = (state) => state === 'queued' || state === 'waiting';
const prelaunch = (state) => !state || queued(state);
const allocationLimit = 256;
const maxPreviews = 3;

export function createAssignmentPool({
  root,
  account,
  project,
  graphId,
  id,
  task,
  priority,
  policy,
  clock = second,
}) {
  const issuer = policy.issuer ?? account,
    actor = policy.actor ?? account;
  const workKey = policy.workKey ?? project;
  const db = openStore(root, 'assignments-' + account);
  try {
    transaction(db, () =>
      db.exec(`
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, project TEXT NOT NULL, worker TEXT NOT NULL, target TEXT NOT NULL,
        issuer TEXT NOT NULL, creator TEXT NOT NULL, work_key TEXT NOT NULL, reviewer TEXT,
        task TEXT NOT NULL, priority INTEGER NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        price INTEGER, state TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1,
        witness TEXT NOT NULL, binding TEXT UNIQUE NOT NULL, permit TEXT UNIQUE NOT NULL,
        lease INTEGER, launched INTEGER NOT NULL DEFAULT 0, starts INTEGER, actual INTEGER, receipt TEXT UNIQUE,
        CHECK(actual IS NULL OR (actual IN (0,1) AND actual=starts AND receipt IS NOT NULL)));
      CREATE UNIQUE INDEX IF NOT EXISTS in_flight ON jobs(worker)
        WHERE actual IS NULL AND state NOT IN ('queued','waiting','withdrawn');
      CREATE INDEX IF NOT EXISTS waiting ON jobs(worker,state,expires);
      CREATE INDEX IF NOT EXISTS by_project ON jobs(project);
      CREATE TABLE IF NOT EXISTS job_graphs(
        id TEXT PRIMARY KEY REFERENCES jobs(id), graph_key TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS history(
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL REFERENCES jobs(id), rev INTEGER NOT NULL,
        event TEXT NOT NULL, observed INTEGER NOT NULL DEFAULT(unixepoch()), UNIQUE(id,rev));
      CREATE TRIGGER IF NOT EXISTS first_event AFTER INSERT ON jobs
        BEGIN INSERT INTO history(id,rev,event) VALUES(NEW.id,NEW.rev,NEW.state); END;
      CREATE TRIGGER IF NOT EXISTS changed_event AFTER UPDATE ON jobs
        BEGIN INSERT INTO history(id,rev,event) VALUES(NEW.id,NEW.rev,NEW.state); END;
      CREATE TABLE IF NOT EXISTS bills(
        id TEXT PRIMARY KEY REFERENCES jobs(id), receipt TEXT UNIQUE NOT NULL,
        actual INTEGER NOT NULL, micros INTEGER, charged INTEGER NOT NULL DEFAULT(unixepoch()));`),
    );
  } catch (e) {
    db.close();
    throw e;
  }

  function read() {
    const row = db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
    if (row) {
      check(
        row.project === project &&
          row.task === task &&
          row.issuer === issuer &&
          row.work_key === workKey &&
          row.binding === hash([id, issuer, row.creator, row.target, row.witness, row.permit]),
        'PILOT_STALE',
      );
      if (row.receipt) {
        const bill = db.prepare('SELECT * FROM bills WHERE id=?').get(id);
        check(
          bill?.receipt === row.receipt &&
            bill.actual === row.actual &&
            bill.micros === (row.price === null ? null : row.actual * row.price),
          'PILOT_BILL',
        );
      }
    }
    return row;
  }

  function bindGraph() {
    if (!graphId) return;
    const key = hash([project, graphId]);
    db.prepare('INSERT OR IGNORE INTO job_graphs(id,graph_key) VALUES(?,?)').run(id, key);
    check(db.prepare('SELECT graph_key FROM job_graphs WHERE id=?').get(id)?.graph_key === key, 'PILOT_STALE');
  }

  function rankedWorkers() {
    const row = read();
    check(!policy.recoveryOnly || row, 'PILOT_DISABLED');
    const candidates = policy.workers.filter((w) => w.tasks.includes(task));
    if (row) {
      const worker = candidates.find((w) => workerKey(w) === row.target);
      check(worker, 'PILOT_STALE');
      return [worker];
    }
    const load = db.prepare(`SELECT count(*) AS n FROM jobs WHERE worker=?
      AND state!='withdrawn' AND actual IS NULL AND (state NOT IN ('queued','waiting') OR expires>?)`);
    const rank = candidates.map((w) => ({ worker: w, load: load.get(w.workerId, clock()).n }));
    rank.sort(
      (a, b) =>
        Number(a.worker.mode !== 'open') - Number(b.worker.mode !== 'open') ||
        a.load - b.load ||
        (a.worker.priceMicros ?? Infinity) - (b.worker.priceMicros ?? Infinity) ||
        a.worker.workerId.localeCompare(b.worker.workerId),
    );
    check(rank.length, 'PILOT_CAPACITY');
    return rank.map(({ worker }) => worker);
  }

  // Skipped hosts are kept on the Gateway's one-use ticket, never supplied
  // by a client. A different ordering or any new claim retires the preview.
  function placement(skipped = []) {
    const ranked = rankedWorkers();
    check(
      skipped.length < maxPreviews &&
        ranked.length > skipped.length &&
        skipped.every((key, index) => workerKey(ranked[index]) === key),
      'PILOT_STALE',
    );
    return ranked[skipped.length];
  }

  async function preview(probe) {
    const ranked = rankedWorkers();
    const skipped = [];
    for (const worker of ranked) {
      const reply = await probe(worker);
      const row = read();
      check(!row || row.target === workerKey(worker), 'PILOT_STALE');
      const { connection, reason, state } = reply.view;
      const unavailable =
        (connection === 'draining' && reason === 'draining') ||
        (connection === 'ready' && reason === 'occupied');
      const next = ranked[skipped.length + 1];
      if (
        !unavailable ||
        state !== 'new' ||
        row ||
        policy.mode !== 'open' ||
        worker.mode !== 'open' ||
        next?.mode !== 'open' ||
        skipped.length + 1 >= maxPreviews
      )
        return { ...reply, skipped };
      skipped.push(workerKey(worker));
      check(workerKey(placement(skipped)) === workerKey(next), 'PILOT_STALE');
    }
    throw Error('PILOT_CAPACITY');
  }

  function totals(worker) {
    const state = db
      .prepare(
        `SELECT
      count(*) FILTER (WHERE state IN ('queued','waiting') AND expires>?) AS queued,
      count(*) FILTER (WHERE state='failed') AS failed,
      count(*) FILTER (WHERE actual IS NULL AND state NOT IN ('queued','waiting','withdrawn')) AS held,
      coalesce(sum(actual),0) AS spent,
      count(*) FILTER (WHERE project=? AND (actual=1 OR
        (actual IS NULL AND state NOT IN ('queued','waiting','withdrawn')))) AS used,
      count(*) FILTER (WHERE worker=? AND actual IS NULL AND state NOT IN ('queued','waiting','withdrawn')) AS busy
      FROM jobs`,
      )
      .get(clock(), project, worker.workerId);
    const openWorkers = policy.mode === 'open' ? policy.workers.filter((w) => w.mode === 'open') : [];
    const slots = openWorkers.length;
    // The account holds can include retired hosts, while available slots
    // describe only enrolled hosts that can still admit new assignments.
    const active =
      slots &&
      db
        .prepare(
          `SELECT count(*) AS n FROM jobs
      WHERE worker IN (${openWorkers.map(() => '?').join(',')}) AND actual IS NULL
      AND state NOT IN ('queued','waiting','withdrawn')`,
        )
        .get(...openWorkers.map((w) => w.workerId)).n;
    return {
      ...state,
      slots,
      idle: slots - active,
      available: Math.max(0, policy.budget - state.spent - state.held),
    };
  }

  function member(row, subject, role) {
    if (!policy.members) return true;
    return policy.members.some(
      (m) => m.actor === subject && m.roles.includes(role) && m.projects.includes(row.work_key),
    );
  }
  function approved(row) {
    return (
      !policy.approval ||
      (row.reviewer &&
        (!policy.members || row.reviewer !== row.creator) &&
        member(row, row.reviewer, 'approve'))
    );
  }

  function first(worker) {
    // Least recently served project first. Within a project, a lower priority
    // advances one class every minute. Absent approvers never block the head.
    return db
      .prepare(
        `WITH last_turn AS (
        SELECT j.project,max(h.seq) AS last FROM jobs j JOIN history h ON j.id=h.id
        WHERE h.event='reserved' GROUP BY j.project
      ), usage AS (
        SELECT project,count(*) AS n FROM jobs WHERE actual=1 OR
          (actual IS NULL AND state NOT IN ('queued','waiting','withdrawn')) GROUP BY project
      )
      SELECT j.id,j.creator,j.reviewer,j.work_key FROM jobs j LEFT JOIN last_turn l USING(project) LEFT JOIN usage u USING(project)
      WHERE j.state='queued' AND j.target=? AND j.expires>? AND coalesce(u.n,0)<?
        AND j.issuer=? AND j.price IS ?
      ORDER BY coalesce(l.last,0),j.created-60*j.priority,j.rowid LIMIT 256`,
      )
      .all(workerKey(worker), clock(), policy.projectBudget, issuer, worker.priceMicros)
      .find((job) => member(job, job.creator, 'execute') && approved(job))?.id;
  }

  function decision(worker, authorized) {
    const row = read();
    const stats = totals(worker);
    const state = row?.state ?? 'new';
    let reason = 'ready';
    if (finalState(state)) reason = 'settled';
    else if (state === 'withdrawn') reason = 'withdrawn';
    else if (state === 'stopping') reason = 'stop_pending';
    else if (!prelaunch(row?.state))
      reason = row.lease && row.lease <= clock() ? 'expired' : 'check_result';
    else if (!authorized) reason = 'historical';
    else if (policy.mode !== 'open' || worker.mode !== 'open') reason = 'draining';
    else if (row && row.expires <= clock()) reason = 'expired';
    else if (row && row.price !== worker.priceMicros) reason = 'unavailable';
    else if (state === 'waiting' || (state === 'queued' && !approved(row))) reason = 'approval';
    else if (!stats.available) reason = 'budget';
    else if (stats.used >= policy.projectBudget) reason = 'quota';
    else if (!row && stats.queued >= allocationLimit) reason = 'backlog';
    else if (stats.busy) reason = 'occupied';
    else if (row && first(worker) !== id) reason = 'fairness';
    return { row, state, reason, stats };
  }

  function actions(worker, authorized, peer) {
    const { row, state, reason } = decision(worker, authorized);
    const choices = [];
    const can = (role) => policy.roles.includes(role);
    const ready = peer?.status === 'ready';
    const own = !row || row.creator === actor;
    if (state === 'new' && can('execute') && ready && ['ready', 'occupied'].includes(reason))
      choices.push('queue');
    if (
      row &&
      own &&
      (state === 'withdrawn' || (queued(state) && reason === 'expired')) &&
      can('execute') &&
      ready &&
      authorized &&
      policy.mode === 'open' &&
      worker.mode === 'open' &&
      totals(worker).queued < allocationLimit
    )
      choices.push('queue');
    if (
      queued(state) &&
      reason === 'approval' &&
      can('approve') &&
      ready &&
      (!policy.members || !own) &&
      member(row, row.creator, 'execute')
    )
      choices.push('approve');
    if (own && state === 'queued' && reason === 'ready' && can('execute') && ready && peer.available)
      choices.push('run');
    if (
      row &&
      !finalState(state) &&
      state !== 'withdrawn' &&
      state !== 'stopping' &&
      ((own && can('execute')) || can('manage'))
    )
      choices.push('stop');
    if (
      row &&
      !prelaunch(state) &&
      !finalState(state) &&
      state !== 'withdrawn' &&
      peer &&
      ((own && can('execute')) || can('manage'))
    )
      choices.push('reconcile');
    return choices;
  }

  function change(action, worker, authorized, peer, expected, skipped = []) {
    return transaction(db, () => {
      const old = read();
      check(
        (old?.rev ?? 0) === expected && actions(worker, authorized, peer).includes(action),
        'PILOT_CONTROL_CHANGED',
      );
      if (old)
        check(
          workerKey(worker) === old.target && (!peer || peer.witness === old.witness),
          'PILOT_STALE',
        );
      if (action === 'queue') {
        check(workerKey(placement(skipped)) === workerKey(worker), 'PILOT_STALE');
        if (old) {
          // No Worker claim was ever attempted for these states. A new
          // queue entry must still obtain a fresh approval and time slot.
          check(
            !old.launched &&
              !old.receipt &&
              old.starts === 0 &&
              (queued(old.state) || old.state === 'withdrawn'),
          );
          db.prepare(
            'UPDATE jobs SET rev=rev+1,state=?,reviewer=NULL,created=?,expires=?,price=? WHERE id=?',
          ).run(policy.approval ? 'waiting' : 'queued', clock(), clock() + 600, worker.priceMicros, id);
          bindGraph();
          return read();
        }
        const permit = randomBytes(32).toString('hex');
        const target = workerKey(worker);
        const binding = hash([id, issuer, actor, target, peer.witness, permit]);
        db.prepare(
          `INSERT INTO jobs(id,project,worker,target,issuer,creator,work_key,task,priority,created,expires,price,state,witness,binding,permit,starts)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
        ).run(
          id,
          project,
          worker.workerId,
          target,
          issuer,
          actor,
          workKey,
          task,
          priority === 'high' ? 2 : priority === 'low' ? 0 : 1,
          clock(),
          clock() + 600,
          worker.priceMicros,
          policy.approval ? 'waiting' : 'queued',
          peer.witness,
          binding,
          permit,
        );
        bindGraph();
      } else if (action !== 'reconcile') {
        const state =
          action === 'approve'
            ? 'queued'
            : action === 'run'
              ? 'reserved'
              : queued(old.state)
                ? 'withdrawn'
                : 'stopping';
        db.prepare('UPDATE jobs SET state=?,rev=rev+1,reviewer=? WHERE id=?').run(
          state,
          action === 'approve' ? actor : old.reviewer,
          id,
        );
      }
      return read();
    });
  }

  function settle(remote) {
    return transaction(db, () => {
      const row = read();
      check(
        row &&
          row.permit === remote.permit &&
          row.binding === remote.binding &&
          remote.task === task &&
          finalState(remote.state) &&
          remote.receipt &&
          remote.starts === remote.actual &&
          (remote.starts === 1
            ? row.launched === 1
            : row.state === 'stopping' || row.state === 'cancelled'),
        'PILOT_BILL',
      );
      if (row.receipt) {
        check(
          row.receipt === remote.receipt && row.actual === remote.actual && row.state === remote.state,
          'PILOT_BILL',
        );
        return row;
      }
      db.prepare('INSERT INTO bills(id,receipt,actual,micros) VALUES(?,?,?,?)').run(
        id,
        remote.receipt,
        remote.actual,
        row.price === null ? null : remote.actual * row.price,
      );
      db.prepare('UPDATE jobs SET rev=rev+1,state=?,starts=?,actual=?,receipt=? WHERE id=?').run(
        remote.state,
        remote.starts,
        remote.actual,
        remote.receipt,
        id,
      );
      return read();
    });
  }

  async function advance(action, peer, send) {
    const row = read();
    check(row.witness === peer.witness, 'PILOT_STALE');
    let remote = await send('inspect', row);
    if (remote.state === 'absent' && (row.launched || row.receipt)) throw Error('PILOT_STALE');
    if (action === 'run') {
      check(remote.state === 'absent' && read().state === 'reserved', 'PILOT_STALE');
      try {
        remote = await send('claim', row);
      } catch (error) {
        if (error.message !== 'PILOT_CAPACITY') throw error;
        // A full journal can race the preview. Only a durable Worker
        // cancellation receipt may return this reservation to the pool.
        transaction(db, () =>
          db
            .prepare(
              `UPDATE jobs SET state='stopping',rev=rev+1
          WHERE id=? AND state='reserved' AND launched=0 AND rev=?`,
            )
            .run(id, row.rev),
        );
        check(read().state === 'stopping', 'PILOT_STALE');
        remote = await send('stop', row);
        check(remote.state === 'cancelled' && remote.starts === 0, 'PILOT_BILL');
        const release = remote.receipt ? remote : await send('release', row);
        check(release.state === 'cancelled' && release.starts === 0, 'PILOT_BILL');
        settle(release);
        return;
      }
      check(remote.state === 'claimed' && remote.leaseUntil > clock(), 'PILOT_STALE');
      transaction(db, () => {
        const result = db
          .prepare(
            `UPDATE jobs SET state='permitted',rev=rev+1,lease=?,launched=1,starts=NULL
         WHERE id=? AND state='reserved' AND launched=0 AND rev=?`,
          )
          .run(remote.leaseUntil, id, row.rev);
        check(result.changes === 1, 'PILOT_STOPPED');
      });
      remote = await send('execute', row);
    }
    if (read().state === 'stopping' && !finalState(remote.state)) remote = await send('stop', row);
    if (finalState(remote.state)) {
      const proof = remote.receipt ? remote : await send('release', row);
      check(proof.state === remote.state && proof.starts === remote.starts, 'PILOT_BILL');
      settle(proof);
    } else if (['running', 'stopping'].includes(remote.state)) {
      transaction(db, () => {
        db.prepare(
          `UPDATE jobs SET rev=rev+1,starts=1,state=CASE WHEN state='stopping' THEN state ELSE 'running' END
          WHERE id=? AND launched=1 AND receipt IS NULL AND starts IS NULL`,
        ).run(id);
      });
    }
  }

  async function fetch(peer, send, recheck) {
    const row = read();
    if (
      row?.state !== 'completed' ||
      policy.recoveryOnly ||
      peer.status === 'revoked' ||
      !policy.roles.includes('results')
    )
      return null;
    check(row.witness === peer.witness, 'PILOT_STALE');
    const proof = await send('fetch', row);
    check(proof.receipt === row.receipt && proof.actual === row.actual, 'PILOT_BILL');
    await recheck?.();
    // The Worker reopens the private grant on every frame. A final read on
    // this same channel fences a revocation during summary delivery.
    const confirmed = await send('inspect', row);
    check(
      confirmed.state === 'completed' &&
        confirmed.receipt === proof.receipt &&
        confirmed.resultRef === proof.resultRef &&
        confirmed.actual === row.actual,
      'PILOT_BILL',
    );
    check(peer.expiresAt > clock(), 'PILOT_REVOKED');
    return proof.summary;
  }
  async function admit(commit) {
    const release = assignmentLease(root, project);
    try {
      return await commit();
    } finally {
      release();
    }
  }
  return {
    read,
    placement,
    preview,
    decision,
    actions,
    change,
    advance,
    fetch,
    admit,
    close: () => db.close(),
  };
}
