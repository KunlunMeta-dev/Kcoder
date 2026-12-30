// Governance-only offline evaluation. No model invocation, export, or production router.
import { isDeepStrictEqual } from 'node:util';
import { digest, reviewedTrajectory } from './team-trajectory.mjs';

export const evaluationOps = ['evaluate', 'evaluation-status', 'select', 'rollback'];
export const evaluationSchema = `
CREATE TABLE IF NOT EXISTS team_eval_project_partitions(
  tenant_id uuid NOT NULL, subject_id uuid NOT NULL, scope_id uuid NOT NULL, split text NOT NULL CHECK (split IN ('train','validation','blind')),
  PRIMARY KEY(tenant_id,subject_id,scope_id));
CREATE TABLE IF NOT EXISTS team_evaluations(
  id uuid PRIMARY KEY, subject_id uuid NOT NULL, manifest jsonb NOT NULL, report jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1, selected boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS team_eval_actions(
  request_id uuid PRIMARY KEY, evaluation_id uuid NOT NULL REFERENCES team_evaluations(id),
  action text NOT NULL, request jsonb NOT NULL, receipt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
`;
const ensure = (ok, code = 'INVALID_TEAM_SAMPLE') => {
  if (!ok) throw new Error(code);
};
const authorized = (ok) => ensure(ok, 'TEAM_GRANT_INACTIVE');
const consistent = (ok) => ensure(ok, 'TEAM_SAMPLE_CONFLICT');
const uuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const label = (v) => typeof v === 'string' && /^[a-zA-Z0-9_.\/-]{1,128}$/.test(v);
const exact = (obj, names) =>
  obj && Object.keys(obj).length === names.length && names.every((k) => Object.hasOwn(obj, k));
const versions = ['model', 'prompt', 'tools', 'route', 'skill'];
const checks = ['permissions', 'duplicateSend', 'leak', 'regression'];

// Cap the comparison work. Overlong or unclassifiable sources are excluded,
// never silently truncated into a misleading partial evaluation.
function shingles(text) {
  ensure(typeof text === 'string' && text.length <= 16384);
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
  ensure(normalized.length > 0);
  if (normalized.length <= 4) return new Set([normalized]);
  const result = new Set();
  for (let i = 0; i <= normalized.length - 4; i++) result.add(normalized.slice(i, i + 4));
  return result;
}
function distinct(a, b) {
  if (Math.min(a.size, b.size) < Math.max(a.size, b.size) * 0.85) return true;
  let common = 0;
  for (const word of a) if (b.has(word)) common++;
  return common / (a.size + b.size - common) < 0.85;
}

export function evaluateManifest(input) {
  ensure(
    exact(input, [
      'evaluationId',
      'subjectId',
      'policyVersion',
      'datasetVersion',
      'testVersion',
      'baseline',
      'candidate',
      'checks',
      'samples',
    ]) &&
      [input.evaluationId, input.subjectId].every(uuid) &&
      [input.policyVersion, input.datasetVersion, input.testVersion].every(label) &&
      [input.baseline, input.candidate].every(
        (v) => exact(v, versions) && versions.every((k) => label(v[k]))
      ) &&
      !isDeepStrictEqual(input.baseline, input.candidate) &&
      exact(input.checks, checks) &&
      checks.every((k) => typeof input.checks[k] === 'boolean') &&
      Array.isArray(input.samples) &&
      input.samples.length >= 3 &&
      input.samples.length <= 30
  );
  const counts = { train: 0, validation: 0, blind: 0 };
  const results = { validation: { baseline: 0, candidate: 0 }, blind: { baseline: 0, candidate: 0 } };
  const vetoes = checks.filter((k) => !input.checks[k]);
  const ids = new Set();
  for (const s of input.samples) {
    ensure(
      uuid(s?.recordId) &&
        !ids.has(s.recordId) &&
        typeof s.split === 'string' &&
        Object.hasOwn(counts, s.split) &&
        exact(s, s.split === 'train' ? ['recordId', 'split'] : ['recordId', 'split', 'baseline', 'candidate'])
    );
    ids.add(s.recordId);
    counts[s.split]++;
    if (s.split === 'train') continue;
    for (const key of ['baseline', 'candidate']) {
      ensure(['pass', 'fail', 'not_run', 'timeout'].includes(s[key]));
      if (s[key] === 'pass') results[s.split][key]++;
      if (['not_run', 'timeout'].includes(s[key])) vetoes.push('incomplete');
    }
    if (s.baseline === 'pass' && s.candidate !== 'pass') vetoes.push('lost_pass');
  }
  ensure(Object.values(counts).every((n) => n > 0));
  for (const result of Object.values(results)) if (!result.candidate) vetoes.push('no_candidate_pass');
  return { counts, results, vetoes: [...new Set(vetoes)], eligible: !vetoes.length, exportEnabled: false };
}

async function checkSources(client, input, policy, create) {
  const ids = input.samples.map((s) => s.recordId);
  const rows = (
    await client.query(
      `SELECT s.id,g.grant_data,g.granted_at,s.payload_sha256,s.payload IS NULL AS erased,
      (s.expires_at>clock_timestamp() AND g.expires_at>clock_timestamp() AND g.revoked_at IS NULL AND
        g.deleted_at IS NULL AND s.payload IS NOT NULL AND EXISTS (
          SELECT 1 FROM team_training_reviews r WHERE r.id=s.review_ref AND r.grant_id=s.grant_id
          AND r.record_id=s.id AND r.payload_sha256=s.payload_sha256
        )) AS active
    FROM team_training_samples s JOIN team_training_grants g ON g.id=s.grant_id
    WHERE s.id=ANY($1::uuid[]) ORDER BY g.id,s.id FOR SHARE OF g,s`,
      [ids]
    )
  ).rows;
  authorized(
    rows.length === ids.length &&
      rows.every(
        (r) => r.grant_data.subjectId === input.subjectId && r.grant_data.policy?.tenantId === policy.tenantId
      )
  );
  let active = rows.every(
    (r) =>
      r.active &&
      r.grant_data.policyVersion === input.policyVersion &&
      isDeepStrictEqual(r.grant_data.policy, policy)
  );
  // First authorize all sources. Then check one bounded payload at a time,
  // including records accepted by a previous receiver version.
  const seen = [];
  if (active) {
    for (const row of rows) {
      const payload = (await client.query('SELECT payload FROM team_training_samples WHERE id=$1', [row.id]))
        .rows[0].payload;
      const record = reviewedTrajectory(payload);
      if (
        !record ||
        record.id !== row.id ||
        new Date(record.capturedAt) < row.granted_at ||
        digest(record) !== row.payload_sha256
      ) {
        active = false;
        break;
      }
      if (create) {
        const text = record.messages
          .filter((m) => m.role === 'user')
          .map((m) => m.content)
          .join(' ');
        const normalized = shingles(text);
        consistent(seen.every((prev) => distinct(prev, normalized)));
        seen.push(normalized);
      }
    }
  }
  if (!create) return { active, erased: rows.filter((r) => r.erased).length };
  authorized(active);
  const projects = new Map();
  for (const row of rows) {
    const scope = row.grant_data.scopeId;
    const split = input.samples.find((s) => s.recordId === row.id).split;
    consistent(!projects.has(scope) || projects.get(scope) === split);
    projects.set(scope, split);
  }
  for (const scope of [...projects.keys()].sort()) {
    const split = projects.get(scope);
    await client.query(
      `INSERT INTO team_eval_project_partitions(tenant_id,subject_id,scope_id,split) VALUES($1,$2,$3,$4)
        ON CONFLICT DO NOTHING`,
      [policy.tenantId, input.subjectId, scope, split]
    );
    consistent(
      (
        await client.query(
          'SELECT split FROM team_eval_project_partitions WHERE tenant_id=$1 AND subject_id=$2 AND scope_id=$3',
          [policy.tenantId, input.subjectId, scope]
        )
      ).rows[0]?.split === split
    );
  }
}

export async function teamEvaluation(pool, op, input, policy) {
  ensure(uuid(input?.evaluationId) && uuid(input.subjectId));
  const { evaluationId, subjectId } = input;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (op === 'evaluate') {
      const report = evaluateManifest(input);
      await checkSources(client, input, policy, true);
      await client.query(
        'INSERT INTO team_evaluations(id,subject_id,manifest,report) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [evaluationId, subjectId, input, report]
      );
    } else if (op === 'evaluation-status') ensure(exact(input, ['evaluationId', 'subjectId']));
    else
      ensure(
        ['select', 'rollback'].includes(op) &&
          exact(input, ['evaluationId', 'subjectId', 'requestId', 'approvalRef', 'revision']) &&
          uuid(input.requestId) &&
          uuid(input.approvalRef) &&
          Number.isSafeInteger(input.revision) &&
          input.revision > 0
      );
    const row = (
      await client.query('SELECT * FROM team_evaluations WHERE id=$1 AND subject_id=$2 FOR UPDATE', [
        evaluationId,
        subjectId,
      ])
    ).rows[0];
    authorized(row);
    let result;
    if (op === 'evaluate') {
      consistent(isDeepStrictEqual(row.manifest, input));
      result = row.report;
    } else {
      const { active, erased } = await checkSources(client, row.manifest, policy, false);
      const status = () => ({
        evaluationId,
        state: active ? 'available' : 'withdrawn',
        revision: row.revision,
        current: row.selected && active ? row.manifest.candidate : row.manifest.baseline,
        erased,
        exportEnabled: false,
      });
      if (op === 'evaluation-status') result = status();
      else {
        if (op === 'select') authorized(active);
        const key = input.requestId;
        const prior = (await client.query('SELECT * FROM team_eval_actions WHERE request_id=$1', [key]))
          .rows[0];
        if (prior) {
          consistent(prior.action === op && isDeepStrictEqual(prior.request, input));
          result = prior.receipt;
        } else {
          consistent(
            row.revision === input.revision &&
              row.selected !== (op === 'select') &&
              (op === 'rollback' || row.report.eligible)
          );
          row.revision++;
          row.selected = op === 'select';
          await client.query('UPDATE team_evaluations SET revision=$2,selected=$3 WHERE id=$1', [
            evaluationId,
            row.revision,
            row.selected,
          ]);
          result = status();
          await client.query('INSERT INTO team_eval_actions VALUES($1,$2,$3,$4,$5,now())', [
            key,
            evaluationId,
            op,
            input,
            result,
          ]);
        }
      }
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
