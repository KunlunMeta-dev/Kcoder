import { evaluationSchema, teamEvaluation, evaluationOps } from './team-evaluation.mjs';
import { teamSchema, teamSamples } from './team-samples.mjs';
import pg from 'pg';
import { createHash } from 'node:crypto';
import { normalizeTrainingRecord } from '../../kcoder-studio/shared/conversationTraining.mjs';
import { classifyTrainingTask } from '../../kcoder-studio/shared/experienceTelemetry.mjs';
import { analyticsSchema } from './analytics-schema.mjs';
import { putExperienceBatch, readExperienceReport, refreshExperienceAnalysis } from './analytics.mjs';
import { putTransferChunk, transferStatus, commitTransfer } from './transfers.mjs';
import { applyRetention } from './retention.mjs';

export class TrainingStore {
  constructor(connectionString) {
    this.pool = new pg.Pool({ connectionString, max: 4, connectionTimeoutMillis: 5000,
      statement_timeout: 10000, idleTimeoutMillis: 10000, options: '-c timezone=UTC' });
    this.pool.on('error', () => console.warn('KCoder training PostgreSQL connection unavailable'));
  }

  async initialize() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS conversation_training_records (
      id uuid PRIMARY KEY,
      conversation_id uuid NOT NULL,
      client_version text NOT NULL,
      terminal_status text NOT NULL CHECK (terminal_status IN ('completed', 'failed', 'interrupted')),
      captured_at timestamptz NOT NULL,
      received_at timestamptz NOT NULL DEFAULT now(),
      schema_version smallint NOT NULL CHECK (schema_version = 1),
      payload_sha256 char(64) NOT NULL,
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload->'messages') = 'array')
    )`);
    await this.pool.query(`CREATE INDEX IF NOT EXISTS conversation_training_conversation_time
      ON conversation_training_records (conversation_id, captured_at)`);
    await this.pool.query(analyticsSchema);
    await this.pool.query(teamSchema);
    await this.pool.query(evaluationSchema);
  }

  async put(input, transaction, writerId = null) {
    const record = normalizeTrainingRecord(input);
    const payload = JSON.stringify(record);
    const digest = createHash('sha256').update(payload).digest('hex');
    const classification = classifyTrainingTask(record);
    const client = transaction ?? await this.pool.connect();
    try {
    if (!transaction) await client.query('BEGIN');
    const claim = await client.query('INSERT INTO training_sample_receipts(id,payload_sha256,writer_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING RETURNING id', [record.id,digest,writerId]);
    if (!claim.rowCount) {
      const existing = await client.query('SELECT payload_sha256,writer_id FROM training_sample_receipts WHERE id=$1', [record.id]);
      if (existing.rows[0]?.payload_sha256 !== digest || (writerId && existing.rows[0]?.writer_id !== writerId)) throw new Error('TRAINING_RECORD_CONFLICT');
      if (!transaction) await client.query('COMMIT');
      return { id: record.id, duplicate: true };
    }
    const inserted = await client.query(`INSERT INTO conversation_training_records
      (id, conversation_id, client_version, terminal_status, captured_at, schema_version, payload_sha256, payload,
        installation_id,task_category,demand_candidate,task_id,turn_id,attempt_id,writer_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [record.id, record.conversationId, record.clientVersion, record.status, record.capturedAt, 1, digest, payload,
      record.installationId ?? null,classification.category,classification.demand,
      record.taskId ?? null,record.turnId ?? null,record.attemptId ?? null,writerId]);
    if (inserted.rowCount === 1) {
      if (!transaction) await client.query('COMMIT');
      return { id: record.id, duplicate: false };
    }
    // A new statement observes the winning committed row after ON CONFLICT waits.
    const existing = await client.query('SELECT payload_sha256,writer_id FROM conversation_training_records WHERE id = $1', [record.id]);
    if (existing.rows[0]?.payload_sha256 !== digest || (writerId && existing.rows[0]?.writer_id !== writerId)) throw new Error('TRAINING_RECORD_CONFLICT');
    if (!transaction) await client.query('COMMIT');
    return { id: record.id, duplicate: true };
    } catch (error) { if (!transaction) await client.query('ROLLBACK'); throw error; }
    finally { if (!transaction) client.release(); }
  }

  teamSamples(op, input, policy) {
    const process = evaluationOps.includes(op) ? teamEvaluation : teamSamples;
    return process(this.pool, op, input, policy);
  }
  close() { return this.pool.end(); }
  putEvents(input, transaction, writerId = null) { return putExperienceBatch(this.pool, input, transaction, writerId); }
  refreshAnalysis() { return refreshExperienceAnalysis(this.pool); }
  report(days) { return readExperienceReport(this.pool, days); }
  putChunk(input, writerId = null) { return putTransferChunk(this.pool, input, writerId); }
  transferStatus(id, writerId = null) { return transferStatus(this.pool, id, writerId); }
  commitTransfer(id, sha, writerId = null) { return commitTransfer(this, id, sha, writerId); }
  retention(days = 0) { return applyRetention(this.pool, days); }
}
