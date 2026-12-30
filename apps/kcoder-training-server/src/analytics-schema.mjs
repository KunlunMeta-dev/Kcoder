export const analyticsSchema = `
CREATE TABLE IF NOT EXISTS training_installation_writers (
  id uuid PRIMARY KEY, nonce_sha256 char(64) NOT NULL, token_sha256 char(64) NOT NULL UNIQUE,
  revoked boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE conversation_training_records ADD COLUMN IF NOT EXISTS writer_id uuid;
ALTER TABLE conversation_training_records ADD COLUMN IF NOT EXISTS installation_id uuid;
ALTER TABLE conversation_training_records ADD COLUMN IF NOT EXISTS task_id uuid;
ALTER TABLE conversation_training_records ADD COLUMN IF NOT EXISTS turn_id uuid;
ALTER TABLE conversation_training_records ADD COLUMN IF NOT EXISTS attempt_id uuid;
ALTER TABLE conversation_training_records ADD COLUMN IF NOT EXISTS task_category text;
ALTER TABLE conversation_training_records ADD COLUMN IF NOT EXISTS demand_candidate boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS training_installation_time ON conversation_training_records (installation_id, captured_at);
CREATE INDEX IF NOT EXISTS training_attempt ON conversation_training_records (installation_id,task_id,turn_id,attempt_id);
CREATE TABLE IF NOT EXISTS experience_events (
  id uuid PRIMARY KEY, installation_id uuid NOT NULL, session_id uuid NOT NULL,
  task_id uuid, turn_id uuid, attempt_id uuid, event_name text NOT NULL, sequence bigint NOT NULL,
  occurred_at timestamptz NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
  app_version text NOT NULL, platform text NOT NULL, payload_sha256 char(64) NOT NULL,
  payload jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS experience_batches (id uuid PRIMARY KEY,payload_sha256 char(64) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS training_sample_receipts (id uuid PRIMARY KEY,payload_sha256 char(64) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS experience_event_receipts (id uuid PRIMARY KEY,payload_sha256 char(64) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS experience_transfers (
  id uuid PRIMARY KEY, record_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('conversation','events')),
  payload_sha256 char(64) NOT NULL, total_bytes integer NOT NULL CHECK(total_bytes>0 AND total_bytes<=33554432),
  total_chunks integer NOT NULL CHECK(total_chunks>0 AND total_chunks<=64),
  state text NOT NULL DEFAULT 'receiving' CHECK(state IN ('receiving','committed')),
  receipt jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS experience_transfer_chunks (
  transfer_id uuid NOT NULL REFERENCES experience_transfers(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL, payload_sha256 char(64) NOT NULL, payload bytea NOT NULL,
  PRIMARY KEY(transfer_id,chunk_index)
);
ALTER TABLE experience_events ADD COLUMN IF NOT EXISTS attempt_id uuid;
ALTER TABLE experience_events ADD COLUMN IF NOT EXISTS writer_id uuid;
ALTER TABLE experience_batches ADD COLUMN IF NOT EXISTS writer_id uuid;
ALTER TABLE training_sample_receipts ADD COLUMN IF NOT EXISTS writer_id uuid;
ALTER TABLE experience_event_receipts ADD COLUMN IF NOT EXISTS writer_id uuid;
ALTER TABLE experience_transfers ADD COLUMN IF NOT EXISTS writer_id uuid;
CREATE INDEX IF NOT EXISTS experience_installation_time ON experience_events (installation_id, occurred_at);
CREATE INDEX IF NOT EXISTS experience_name_time ON experience_events (event_name, occurred_at);
CREATE INDEX IF NOT EXISTS experience_task_time ON experience_events (task_id, turn_id, occurred_at);
CREATE INDEX IF NOT EXISTS experience_time ON experience_events (occurred_at);
CREATE TABLE IF NOT EXISTS experience_installations (
  installation_id uuid PRIMARY KEY, first_seen timestamptz NOT NULL, last_seen timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS experience_daily_rollups (
  installation_id uuid NOT NULL, day date NOT NULL, facts jsonb NOT NULL,
  PRIMARY KEY (installation_id,day)
);
CREATE TABLE IF NOT EXISTS experience_profiles (
  installation_id uuid PRIMARY KEY, generated_at timestamptz NOT NULL DEFAULT now(),
  analysis_version text NOT NULL, facts jsonb NOT NULL, inferences jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS experience_issue_clusters (
  cluster_key text PRIMARY KEY, generated_at timestamptz NOT NULL DEFAULT now(), facts jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS experience_need_clusters (
  category text PRIMARY KEY, generated_at timestamptz NOT NULL DEFAULT now(), facts jsonb NOT NULL
);
CREATE OR REPLACE VIEW experience_task_runs AS
SELECT installation_id, task_id, turn_id,
  min(occurred_at) FILTER (WHERE event_name = 'task.started') AS observed_start,
  max(occurred_at) FILTER (WHERE event_name IN ('task.completed','task.failed','task.interrupted')) AS observed_end,
  CASE WHEN count(DISTINCT event_name) FILTER(WHERE event_name IN ('task.completed','task.failed','task.interrupted'))>1
    THEN 'conflicting_terminal' ELSE
    (array_agg(event_name ORDER BY (event_name IN ('task.completed','task.failed','task.interrupted')) DESC,occurred_at DESC, sequence DESC)
    FILTER (WHERE event_name IN ('task.started','task.completed','task.failed','task.interrupted','task.observation_lost')))[1] END AS observed_state,
  max((payload->'properties'->>'durationMs')::double precision)
    FILTER (WHERE event_name IN ('task.completed','task.failed','task.interrupted','task.observation_lost','task.progress')) AS observed_duration_ms,
  min((payload->'properties'->>'firstOutputMs')::double precision)
    FILTER (WHERE event_name = 'task.first_output') AS first_output_ms,
  bool_or(payload->'properties'->>'businessSuccess' = 'true') FILTER (WHERE event_name = 'task.evidence') AS observed_success,
  attempt_id, max(occurred_at) AS last_observed_at
FROM experience_events WHERE task_id IS NOT NULL AND turn_id IS NOT NULL AND occurred_at>=now()-interval '90 days'
GROUP BY installation_id, task_id, turn_id, attempt_id;
CREATE OR REPLACE VIEW experience_tool_runs AS
SELECT id, installation_id, task_id, turn_id, occurred_at, app_version, platform,
  payload->'properties'->>'feature' AS tool_name,
  (payload->'properties'->>'durationMs')::double precision AS observed_duration_ms,
  payload->'properties'->>'status' AS status,
  payload->'properties'->>'errorCode' AS error_code
FROM experience_events WHERE event_name = 'tool.completed';
`;
