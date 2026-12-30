import { evaluationOps } from './team-evaluation.mjs';
import { copyOps, copyReads, copySchema, teamCopies, validateCopyRequest } from './team-copies.mjs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { digest, reviewedTrajectory } from './team-trajectory.mjs';
import { MAX_DIRECT_UPLOAD_BYTES } from '../../kcoder-studio/shared/experienceTransfer.mjs';

// Separate from ordinary installation writers, analytics, and automatic exports.
// Policy and consent evidence are supplied by the deployment's authorized operator.
export const teamSchema = `
CREATE TABLE IF NOT EXISTS team_training_grants (
  id uuid PRIMARY KEY, grant_data jsonb NOT NULL, granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL, revoked_at timestamptz, deleted_at timestamptz
);
CREATE TABLE IF NOT EXISTS team_training_reviews (
  id uuid PRIMARY KEY, grant_id uuid NOT NULL REFERENCES team_training_grants(id),
  record_id uuid NOT NULL, payload_sha256 char(64) NOT NULL, reviewed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS team_training_samples (
  id uuid PRIMARY KEY, grant_id uuid NOT NULL REFERENCES team_training_grants(id),
  review_ref uuid NOT NULL, payload_sha256 char(64) NOT NULL, messages_sha256 char(64) NOT NULL,
  expires_at timestamptz NOT NULL, payload jsonb, erased_at timestamptz,
  UNIQUE (grant_id, messages_sha256)
);
CREATE INDEX IF NOT EXISTS team_training_expiry ON team_training_samples(expires_at) WHERE payload IS NOT NULL;
${copySchema}
`;
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const label = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 128 && !/\p{Cc}/u.test(v);
const fail = (code = 'INVALID_TEAM_SAMPLE') => {
  throw new Error(code);
};
const deny = () => fail('TEAM_GRANT_INACTIVE');
const conflict = () => fail('TEAM_SAMPLE_CONFLICT');
const exact = (obj, names) =>
  obj && Object.keys(obj).length === names.length && names.every((k) => Object.hasOwn(obj, k));
const tokenFor = (secret, tenant, id) =>
  'kct_v1_' +
  createHmac('sha256', secret)
    .update('team-upload:' + tenant + ':' + id)
    .digest('base64url');
const matches = (provided, expected) => {
  const a = Buffer.from(provided ?? ''),
    b = Buffer.from('Bearer ' + expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function teamHandler({ store, teamToken, teamPolicy, token, reportToken }, json) {
  if (teamToken === undefined) return null;
  if (
    typeof teamToken !== 'string' ||
    /^(?:kcu|kct)_v1_/.test(teamToken) ||
    !/^[!-~]{32,256}$/.test(teamToken) ||
    teamToken === token ||
    teamToken === reportToken ||
    !exact(teamPolicy, ['tenantId', 'retentionDays', 'region', 'deletionOwner', 'contact']) ||
    !uuid(teamPolicy.tenantId) ||
    !Number.isSafeInteger(teamPolicy.retentionDays) ||
    teamPolicy.retentionDays < 1 ||
    teamPolicy.retentionDays > 3650 ||
    ![teamPolicy.region, teamPolicy.deletionOwner, teamPolicy.contact].every(label)
  )
    throw new Error('TEAM_POLICY_REQUIRED');
  let active = 0;
  return async (request, response, op) => {
    if (
      !['grant', 'review', 'receive', 'status', 'revoke', 'delete', ...evaluationOps, ...copyOps].includes(
        op
      ) ||
      request.method !== 'POST'
    )
      return json(response, 404, { code: 'NOT_FOUND' });
    const auth = request.headers.authorization;
    if (op === 'receive' ? !/^Bearer kct_v1_[\w-]{43}$/.test(auth ?? '') : !matches(auth, teamToken))
      return json(response, 401, { code: 'UNAUTHORIZED' });
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
      return json(response, 415, { code: 'JSON_REQUIRED' });
    if (active >= 4) return json(response, 429, { code: 'TEAM_BUSY' });
    active++;
    try {
      let size = 0;
      const rows = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > (op === 'receive' ? MAX_DIRECT_UPLOAD_BYTES : op === 'evaluate' ? 16384 : 4096))
          return json(response, 413, { code: 'RECORD_TOO_LARGE' });
        rows.push(chunk);
      }
      let input;
      try {
        input = JSON.parse(Buffer.concat(rows).toString('utf8'));
      } catch {
        fail();
      }
      if (evaluationOps.includes(op))
        return json(response, 200, await store.teamSamples(op, input, teamPolicy));
      if (!uuid(input?.grantId)) fail();
      const uploadToken = tokenFor(teamToken, teamPolicy.tenantId, input.grantId);
      if (op === 'receive' && !matches(auth, uploadToken))
        return json(response, 401, { code: 'UNAUTHORIZED' });
      const result = await store.teamSamples(op, input, teamPolicy);
      json(response, 200, op === 'grant' ? { ...result, uploadToken } : result);
    } catch (err) {
      const status =
        err.message === 'TEAM_SAMPLE_CONFLICT'
          ? 409
          : err.message === 'TEAM_GRANT_INACTIVE'
            ? 403
            : ['INVALID_TEAM_SAMPLE', 'INVALID_TRAINING_RECORD'].includes(err.message)
              ? 400
              : 503;
      json(response, status, { code: status === 503 ? 'TEAM_STORAGE_UNAVAILABLE' : err.message });
    } finally {
      active--;
    }
  };
}

function reviewedRecord(input) {
  if (!exact(input, ['grantId', 'scopeId', 'subjectId', 'reviewRef', 'record']) || !uuid(input.reviewRef))
    fail();
  const r = reviewedTrajectory(input.record);
  if (!r) fail();
  return r;
}

export async function teamSamples(pool, op, input, policy) {
  if (!uuid(input?.grantId)) fail();
  const { grantId } = input;
  const inventory = copyOps.includes(op);
  const readOnly = copyReads.includes(op);
  if (inventory) validateCopyRequest(op, input);
  else if (op === 'grant') {
    if (
      !exact(input, [
        'grantId',
        'subjectId',
        'scopeId',
        'consentRef',
        'policyVersion',
        'purpose',
        'expiresAt',
      ]) ||
      ![input.subjectId, input.scopeId, input.consentRef].every(uuid) ||
      !label(input.policyVersion) ||
      input.purpose !== 'model_training' ||
      typeof input.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(input.expiresAt)) ||
      new Date(input.expiresAt).toISOString() !== input.expiresAt ||
      Date.parse(input.expiresAt) <= Date.now()
    )
      fail();
  } else if (op === 'review') {
    if (
      !exact(input, ['grantId', 'reviewRef', 'recordId', 'payloadSha256']) ||
      !uuid(input.reviewRef) ||
      !uuid(input.recordId) ||
      !/^[a-f0-9]{64}$/.test(input.payloadSha256)
    )
      fail();
  } else if (op !== 'receive' && (!['status', 'revoke', 'delete'].includes(op) || !exact(input, ['grantId'])))
    fail();
  const record = op === 'receive' ? reviewedRecord(input) : null;
  const client = await pool.connect();
  try {
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    const grant = { ...input, policy };
    if (op === 'grant')
      await client.query(
        `INSERT INTO team_training_grants(id,grant_data,expires_at)
      VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING`,
        [grantId, grant, input.expiresAt]
      );
    const row = (
      await client.query(
        readOnly
          ? 'SELECT * FROM team_training_grants WHERE id=$1'
          : 'SELECT * FROM team_training_grants WHERE id=$1 FOR UPDATE',
        [grantId]
      )
    ).rows[0];
    // Administrative credentials are scoped to the configured tenant even
    // when independent receivers share PostgreSQL. IDs never confer authority.
    if (!row || row.grant_data.policy?.tenantId !== policy.tenantId) deny();
    const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
    const expired = row.expires_at <= now;
    if (op === 'grant' || op === 'review' || record) {
      if (row.revoked_at || row.deleted_at || expired) deny();
      if (op === 'grant' && !isDeepStrictEqual(row.grant_data, grant)) conflict();
    }
    let result;
    if (inventory) {
      result = await teamCopies(client, op, input, row, now);
    } else if (op === 'review') {
      if (!isDeepStrictEqual(row.grant_data.policy, policy)) deny();
      const values = [input.reviewRef, grantId, input.recordId, input.payloadSha256];
      await client.query(
        `INSERT INTO team_training_reviews(id, grant_id, record_id, payload_sha256)
        VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING`,
        values
      );
      if (
        !(
          await client.query(
            `SELECT 1 FROM team_training_reviews
        WHERE id=$1 AND grant_id=$2 AND record_id=$3 AND payload_sha256=$4`,
            values
          )
        ).rowCount
      )
        conflict();
      result = { grantId, reviewRef: input.reviewRef, state: 'approved' };
    } else if (record) {
      if (
        row.grant_data.scopeId !== input.scopeId ||
        row.grant_data.subjectId !== input.subjectId ||
        !isDeepStrictEqual(row.grant_data.policy, policy) ||
        new Date(record.capturedAt) < row.granted_at ||
        new Date(record.capturedAt) > now
      )
        deny();
      const sha = digest(record);
      const review = (
        await client.query(
          `SELECT payload_sha256 FROM team_training_reviews
        WHERE id=$1 AND grant_id=$2 AND record_id=$3`,
          [input.reviewRef, grantId, record.id]
        )
      ).rows[0];
      if (!review) deny();
      if (review.payload_sha256 !== sha) conflict();
      const receipt = await client.query(
        `INSERT INTO team_training_samples
        (id,grant_id,review_ref,payload_sha256,messages_sha256,payload,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,least($7::timestamptz,clock_timestamp()+$8::int*interval '1 day'))
        ON CONFLICT DO NOTHING RETURNING id`,
        [
          record.id,
          grantId,
          input.reviewRef,
          sha,
          digest(record.messages),
          record,
          row.expires_at,
          policy.retentionDays,
        ]
      );
      if (!receipt.rowCount) {
        const same = await client.query(
          `SELECT 1 FROM team_training_samples
          WHERE id=$1 AND grant_id=$2 AND review_ref=$3 AND payload_sha256=$4 AND payload IS NOT NULL AND expires_at>clock_timestamp()`,
          [record.id, grantId, input.reviewRef, sha]
        );
        if (!same.rowCount) conflict();
      }
      result = { grantId, id: record.id, duplicate: !receipt.rowCount, state: 'received' };
    } else {
      if (op === 'delete' || op === 'revoke')
        await client.query(
          `UPDATE team_training_grants
        SET revoked_at=coalesce(revoked_at,clock_timestamp()), deleted_at=CASE WHEN $2 THEN coalesce(deleted_at,clock_timestamp()) ELSE deleted_at END
        WHERE id=$1`,
          [grantId, op === 'delete']
        );
      if (op === 'delete')
        await client.query(
          `UPDATE team_training_samples SET payload=NULL,erased_at=clock_timestamp(),erasure_reason='requested'
        WHERE grant_id=$1 AND payload IS NOT NULL`,
          [grantId]
        );
      const count = (
        await client.query(
          `SELECT count(*)::int AS n FROM team_training_samples
        WHERE grant_id=$1 AND payload IS NOT NULL`,
          [grantId]
        )
      ).rows[0].n;
      const state =
        op === 'delete' || row.deleted_at
          ? 'deleted'
          : op === 'revoke' || row.revoked_at
            ? 'revoked'
            : expired
              ? 'expired'
              : 'active';
      result = { grantId, state, records: count, exportEnabled: false };
    }
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
