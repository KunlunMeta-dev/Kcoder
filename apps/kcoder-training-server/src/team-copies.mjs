// Operator-only inventory of pre-existing downstream material. These records
// neither produce exports nor assert that a third party destroyed its copy.
import { isDeepStrictEqual } from 'node:util';

export const copyReads = ['retention', 'copy-history'];
export const copyOps = [...copyReads, 'copy-register', 'copy-disposition'];
export const copySchema = `
ALTER TABLE team_training_samples ADD COLUMN IF NOT EXISTS erasure_reason text CHECK (erasure_reason IN ('requested','expired'));
CREATE UNIQUE INDEX IF NOT EXISTS team_sample_in_grant ON team_training_samples(grant_id,id);
CREATE TABLE IF NOT EXISTS team_training_copies (
  grant_id uuid NOT NULL, id uuid NOT NULL, record_id uuid NOT NULL,
  recipient_ref uuid NOT NULL, dataset_ref uuid NOT NULL, dataset_version text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('dataset','export','backup')),
  PRIMARY KEY(grant_id,id),
  FOREIGN KEY (grant_id,record_id) REFERENCES team_training_samples(grant_id,id),
  UNIQUE(grant_id,record_id,recipient_ref,dataset_ref,dataset_version,kind)
);
CREATE TABLE IF NOT EXISTS team_training_copy_events (
  grant_id uuid NOT NULL, copy_id uuid NOT NULL, revision integer NOT NULL CHECK(revision>0),
  request_id uuid NOT NULL, evidence_ref uuid NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL CHECK(state IN ('unverified','deletion_requested','deleted_reported','retained')),
  basis text CHECK(basis IN ('legal','contract')), retain_until timestamptz, request jsonb NOT NULL,
  CHECK ((state='retained' AND basis IS NOT NULL AND retain_until IS NOT NULL)
      OR (state<>'retained' AND basis IS NULL AND retain_until IS NULL)),
  PRIMARY KEY(grant_id,copy_id,revision), UNIQUE(grant_id,request_id), UNIQUE(grant_id,copy_id,evidence_ref),
  FOREIGN KEY(grant_id,copy_id) REFERENCES team_training_copies(grant_id,id)
);
`;

const ensure = (ok, code = 'INVALID_TEAM_SAMPLE') => {
  if (!ok) throw new Error(code);
};
const authorized = (ok) => ensure(ok, 'TEAM_GRANT_INACTIVE');
const consistent = (ok) => ensure(ok, 'TEAM_SAMPLE_CONFLICT');
const uuid = (value) =>
  typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const revision = (value) => Number.isSafeInteger(value) && value >= 0 && value < 2147483647;
const utc = (time) =>
  typeof time === 'string' &&
  time.length === 24 &&
  Number.isFinite(Date.parse(time)) &&
  new Date(time).toISOString() === time;
const pageSize = 50;

export function validateCopyRequest(op, input) {
  ensure(uuid(input?.grantId));
  const fields = (required, optional = []) => {
    ensure(
      required.every((key) => Object.hasOwn(input, key)) &&
        Object.keys(input).every(
          (key) => key === 'grantId' || required.includes(key) || optional.includes(key)
        )
    );
  };
  if (op === 'retention') {
    const cursors = ['afterRecordId', 'afterCopyId'];
    fields([], cursors);
    for (const key of cursors) if (Object.hasOwn(input, key)) ensure(uuid(input[key]));
    return;
  }
  ensure(uuid(input.copyId));
  if (op === 'copy-history') {
    fields(['copyId'], ['afterRevision']);
    if (Object.hasOwn(input, 'afterRevision')) ensure(revision(input.afterRevision));
    return;
  }
  const keys = ['copyId', 'requestId', 'evidenceRef'];
  ensure(uuid(input.requestId) && uuid(input.evidenceRef));
  if (op === 'copy-register') {
    fields([...keys, 'recordId', 'datasetRef', 'datasetVersion', 'recipientRef', 'kind']);
    ensure([input.recordId, input.datasetRef, input.recipientRef].every(uuid));
    ensure(
      ['dataset', 'export', 'backup'].includes(input.kind) &&
        typeof input.datasetVersion === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(input.datasetVersion) &&
        !/^(?:kct|kcu)_v1_/.test(input.datasetVersion)
    );
    return;
  }
  ensure(op === 'copy-disposition' && revision(input.revision) && input.revision > 0);
  const retained = input.state === 'retained';
  fields([...keys, 'revision', 'state', ...(retained ? ['basis', 'retainUntil'] : [])]);
  ensure(
    retained
      ? ['legal', 'contract'].includes(input.basis) && utc(input.retainUntil)
      : ['unverified', 'deletion_requested', 'deleted_reported'].includes(input.state)
  );
}

const event = (row) => ({
  grantId: row.grant_id,
  copyId: row.copy_id,
  revision: row.revision,
  requestId: row.request_id,
  evidenceRef: row.evidence_ref,
  recordedAt: row.recorded_at.toISOString(),
  state: row.state,
  ...(row.state === 'retained' ? { basis: row.basis, retainUntil: row.retain_until.toISOString() } : {}),
  exportEnabled: false,
});

async function history(client, input) {
  const { grantId, copyId, afterRevision = 0 } = input;
  authorized(
    (await client.query('SELECT 1 FROM team_training_copies WHERE grant_id=$1 AND id=$2', [grantId, copyId]))
      .rowCount
  );
  const { rows } = await client.query(
    `SELECT * FROM team_training_copy_events
      WHERE grant_id=$1 AND copy_id=$2 AND revision>$3 ORDER BY revision LIMIT $4`,
    [grantId, copyId, afterRevision, pageSize + 1]
  );
  return {
    grantId,
    copyId,
    events: rows.slice(0, pageSize).map(event),
    more: rows.length > pageSize,
    exportEnabled: false,
  };
}

// Keyset windows keep evidence bounded. Only metadata columns are projected.
// A previous receiver may have erased payloads before it recorded a reason.
async function report(client, input, grant, now) {
  const { grantId, afterRecordId, afterCopyId } = input;
  const { policy, policyVersion, purpose } = grant.grant_data;
  const state = grant.deleted_at
    ? 'deleted'
    : grant.revoked_at
      ? 'revoked'
      : grant.expires_at <= now
        ? 'expired'
        : 'active';
  const samples = await client.query(
    `SELECT id,expires_at,erased_at,erasure_reason,payload IS NOT NULL AS present
    FROM team_training_samples WHERE grant_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3`,
    [grantId, afterRecordId ?? null, pageSize + 1]
  );
  const copies = await client.query(
    `SELECT c.record_id,c.recipient_ref,c.dataset_ref,c.dataset_version,c.kind,
      e.grant_id,e.copy_id,e.revision,e.request_id,e.evidence_ref,e.recorded_at,e.state,e.basis,e.retain_until
    FROM team_training_copies c
    CROSS JOIN LATERAL (SELECT * FROM team_training_copy_events
      WHERE grant_id=c.grant_id AND copy_id=c.id ORDER BY revision DESC LIMIT 1) e
    WHERE c.grant_id=$1 AND ($2::uuid IS NULL OR c.id>$2) ORDER BY c.id LIMIT $3`,
    [grantId, afterCopyId ?? null, pageSize + 1]
  );
  return {
    grantId,
    state,
    policyVersion,
    purpose,
    policy: {
      retentionDays: policy.retentionDays,
      region: policy.region,
      deletionOwner: policy.deletionOwner,
    },
    grantedAt: grant.granted_at.toISOString(),
    expiresAt: grant.expires_at.toISOString(),
    revokedAt: grant.revoked_at?.toISOString() ?? null,
    deletedAt: grant.deleted_at?.toISOString() ?? null,
    exportEnabled: false,
    outsideInventory: 'unknown',
    records: samples.rows.slice(0, pageSize).map((r) => ({
      recordId: r.id,
      expiresAt: r.expires_at.toISOString(),
      erasedAt: r.erased_at?.toISOString() ?? null,
      state: r.present
        ? r.expires_at <= now || grant.deleted_at
          ? 'pending_erasure'
          : 'retained'
        : r.erased_at
          ? 'erased'
          : 'unknown',
      reason: r.present ? null : (r.erasure_reason ?? 'unknown'),
    })),
    moreRecords: samples.rowCount > pageSize,
    copies: copies.rows.slice(0, pageSize).map((c) => ({
      ...event(c),
      recordId: c.record_id,
      kind: c.kind,
      recipientRef: c.recipient_ref,
      datasetRef: c.dataset_ref,
      datasetVersion: c.dataset_version,
      reviewDue: c.state === 'retained' && c.retain_until <= now,
    })),
    moreCopies: copies.rowCount > pageSize,
  };
}

// Writers hold the grant lock, shared with admission, withdrawal and deletion.
// A discovered backup may still be registered after the original was erased.
export async function teamCopies(client, op, input, grant, now) {
  if (op === 'retention') return report(client, input, grant, now);
  if (op === 'copy-history') return history(client, input);
  const { grantId, copyId, requestId, evidenceRef } = input;
  const prior = (
    await client.query(
      `SELECT * FROM team_training_copy_events
    WHERE grant_id=$1 AND request_id=$2`,
      [grantId, requestId]
    )
  ).rows[0];
  if (prior) {
    consistent(isDeepStrictEqual(input, prior.request));
    return event(prior);
  }
  if (op === 'copy-register') {
    authorized(
      (
        await client.query('SELECT 1 FROM team_training_samples WHERE grant_id=$1 AND id=$2', [
          grantId,
          input.recordId,
        ])
      ).rowCount
    );
    const registration = await client.query(
      `INSERT INTO team_training_copies
        (grant_id,id,record_id,recipient_ref,dataset_ref,dataset_version,kind)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [
        grantId,
        copyId,
        input.recordId,
        input.recipientRef,
        input.datasetRef,
        input.datasetVersion,
        input.kind,
      ]
    );
    consistent(registration.rowCount);
  } else {
    const last = (
      await client.query(
        `SELECT revision,state FROM team_training_copy_events
      WHERE grant_id=$1 AND copy_id=$2 ORDER BY revision DESC LIMIT 1`,
        [grantId, copyId]
      )
    ).rows[0];
    authorized(last);
    consistent(input.revision === last.revision);
    // Re-open a disputed deletion as unverified with new evidence before attributing a new outcome.
    consistent(last.state !== 'deleted_reported' || input.state === 'unverified');
    if (input.state === 'retained') ensure(Date.parse(input.retainUntil) > now.getTime());
  }
  const row = (
    await client.query(
      `INSERT INTO team_training_copy_events
      (grant_id,copy_id,revision,request_id,evidence_ref,state,basis,retain_until,request)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING *`,
      [
        grantId,
        copyId,
        (input.revision ?? 0) + 1,
        requestId,
        evidenceRef,
        input.state ?? 'unverified',
        input.basis ?? null,
        input.retainUntil ?? null,
        input,
      ]
    )
  ).rows[0];
  consistent(row);
  return event(row);
}
