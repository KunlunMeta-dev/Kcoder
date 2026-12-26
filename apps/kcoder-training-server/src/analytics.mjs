import { createHash } from 'node:crypto';
import { normalizeExperienceBatch } from '../../kcoder-studio/shared/experienceTelemetry.mjs';

export async function putExperienceBatch(pool, input, transaction, writerId = null) {
  const batch = normalizeExperienceBatch(input);
  const client = transaction ?? await pool.connect();
  let duplicates = 0;
  try {
    if (!transaction) await client.query('BEGIN');
    const batchDigest = createHash('sha256').update(JSON.stringify(batch)).digest('hex');
    const claimed = await client.query('INSERT INTO experience_batches(id,payload_sha256,writer_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING RETURNING id', [batch.id,batchDigest,writerId]);
    if (!claimed.rowCount) {
      const old = await client.query('SELECT payload_sha256,writer_id FROM experience_batches WHERE id=$1', [batch.id]);
      if (old.rows[0]?.payload_sha256 !== batchDigest || (writerId && old.rows[0]?.writer_id !== writerId)) throw new Error('TRAINING_RECORD_CONFLICT');
      if (!transaction) await client.query('COMMIT');
      return { id: batch.id, accepted: batch.events.length, duplicates: batch.events.length };
    }
    // PostgreSQL UUID identity is case-insensitive; lock order must not depend on ICU locale.
    const orderedEvents = [...batch.events].sort((a, b) => {
      const left = a.id.toLowerCase(), right = b.id.toLowerCase();
      return left < right ? -1 : left > right ? 1 : 0;
    });
    for (const event of orderedEvents) {
      const payload = JSON.stringify(event), digest = createHash('sha256').update(payload).digest('hex');
      const receipt = await client.query('INSERT INTO experience_event_receipts(id,payload_sha256,writer_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING RETURNING id', [event.id,digest,writerId]);
      if (!receipt.rowCount) {
        const old = await client.query('SELECT payload_sha256,writer_id FROM experience_event_receipts WHERE id=$1', [event.id]);
        if (old.rows[0]?.payload_sha256 !== digest || (writerId && old.rows[0]?.writer_id !== writerId)) throw new Error('TRAINING_RECORD_CONFLICT');
        duplicates++; continue;
      }
      const inserted = await client.query(`INSERT INTO experience_events
        (id,installation_id,session_id,task_id,turn_id,event_name,sequence,occurred_at,app_version,platform,payload_sha256,payload,attempt_id,writer_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [event.id,event.installationId,event.sessionId,event.taskId ?? null,event.turnId ?? null,event.name,event.sequence,
        event.occurredAt,event.appVersion,event.platform,digest,payload,event.attemptId ?? null,writerId]);
      if (!inserted.rowCount) {
        const old = await client.query('SELECT payload_sha256,writer_id FROM experience_events WHERE id=$1', [event.id]);
        if (old.rows[0]?.payload_sha256 !== digest || (writerId && old.rows[0]?.writer_id !== writerId)) throw new Error('TRAINING_RECORD_CONFLICT');
        duplicates++;
      }
    }
    await client.query(`INSERT INTO experience_installations(installation_id,first_seen,last_seen)
      SELECT installation_id,min(occurred_at),max(occurred_at) FROM experience_events WHERE id=ANY($1::uuid[])
      GROUP BY installation_id ON CONFLICT(installation_id) DO UPDATE SET
      first_seen=least(experience_installations.first_seen,excluded.first_seen),
      last_seen=greatest(experience_installations.last_seen,excluded.last_seen)`, [batch.events.map(event => event.id)]);
    if (!transaction) await client.query('COMMIT');
    return { id: batch.id, accepted: batch.events.length, duplicates };
  } catch (error) { if (!transaction) await client.query('ROLLBACK'); throw error; }
  finally { if (!transaction) client.release(); }
}

export async function refreshExperienceAnalysis(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const lock = await client.query("SELECT pg_try_advisory_xact_lock(827431901) AS held");
    if (!lock.rows[0].held) { await client.query('ROLLBACK'); return { refreshed: false }; }
    await client.query('DELETE FROM experience_profiles');
    await client.query(`INSERT INTO experience_profiles (installation_id,analysis_version,facts,inferences)
      SELECT e.installation_id,'rules-v1',jsonb_build_object(
        'windowDays',30,'activeDays',count(DISTINCT e.occurred_at::date),
        'sessions',count(DISTINCT e.session_id),'events',count(*),
        'turnsStarted',count(DISTINCT coalesce(attempt_id,turn_id)) FILTER (WHERE event_name='task.started'),
        'turnsCompleted',count(DISTINCT coalesce(attempt_id,turn_id)) FILTER (WHERE event_name='task.completed'),
        'turnsFailed',count(DISTINCT coalesce(attempt_id,turn_id)) FILTER (WHERE event_name='task.failed'),
        'turnsInterrupted',count(DISTINCT coalesce(attempt_id,turn_id)) FILTER (WHERE event_name='task.interrupted'),
        'rpcFailures',count(*) FILTER (WHERE event_name='rpc.failed'),
        'maximumObservedTurnMs',max((payload->'properties'->>'durationMs')::double precision)
          FILTER (WHERE event_name IN ('task.completed','task.failed','task.interrupted')),
        'medianObservedTurnMs',percentile_cont(0.5) WITHIN GROUP (ORDER BY (payload->'properties'->>'durationMs')::double precision)
          FILTER (WHERE event_name IN ('task.completed','task.failed','task.interrupted')),
        'p95ObservedTurnMs',percentile_cont(0.95) WITHIN GROUP (ORDER BY (payload->'properties'->>'durationMs')::double precision)
          FILTER (WHERE event_name IN ('task.completed','task.failed','task.interrupted')),
        'interactiveDays',count(DISTINCT occurred_at::date) FILTER(WHERE event_name='client.active'),
        'activeInteractionMs',coalesce(sum((payload->'properties'->>'activeMs')::numeric) FILTER(WHERE event_name='client.active'),0),
        'lastObservedAt',max(occurred_at)),
        jsonb_build_object('identityScope','installation','preferenceEvidence','explicit-selection-only')
      FROM experience_events e WHERE occurred_at >= now()-interval '30 days' GROUP BY installation_id
      ON CONFLICT (installation_id) DO UPDATE SET generated_at=now(),analysis_version=excluded.analysis_version,
        facts=excluded.facts,inferences=excluded.inferences`);
    await client.query(`UPDATE experience_profiles p SET facts=p.facts||jsonb_build_object('modelChoices',s.choices)
      FROM (SELECT installation_id,jsonb_agg(jsonb_build_object('model',model,'source',source,'count',selections)) AS choices FROM
      (SELECT installation_id,payload->'properties'->>'model' AS model,payload->'properties'->>'selectionSource' AS source,count(*) AS selections
       FROM experience_events WHERE event_name='model.selected' AND occurred_at>=now()-interval '30 days'
       GROUP BY installation_id,model,source) t GROUP BY installation_id) s WHERE p.installation_id=s.installation_id`);
    await client.query(`UPDATE experience_profiles p SET facts=p.facts||jsonb_build_object('features',s.features)
      FROM (SELECT installation_id,jsonb_object_agg(feature,uses) AS features FROM
      (SELECT installation_id,payload->'properties'->>'feature' AS feature,count(*) AS uses FROM experience_events
       WHERE event_name='navigation.opened' AND payload->'properties' ? 'feature' AND occurred_at>=now()-interval '30 days'
       GROUP BY installation_id,feature) t GROUP BY installation_id) s WHERE p.installation_id=s.installation_id`);
    await client.query(`UPDATE experience_profiles p SET facts=p.facts||jsonb_build_object('taskCategories',s.categories),
      inferences=p.inferences||jsonb_build_object('taskCategoryMethod','rules-v1','confidence',0.65)
      FROM (SELECT installation_id,jsonb_object_agg(category,samples) AS categories FROM
      (SELECT installation_id,coalesce(payload->'properties'->>'taskCategory','other') AS category,count(*) AS samples FROM experience_events
       WHERE event_name IN ('task.completed','task.failed','task.interrupted') AND occurred_at>=now()-interval '30 days'
       GROUP BY installation_id,category) t GROUP BY installation_id) s WHERE p.installation_id=s.installation_id`);
    await client.query(`UPDATE experience_profiles p SET facts=p.facts||jsonb_build_object('observedLanguages',s.languages)
      FROM (SELECT installation_id,jsonb_object_agg(language,uses) AS languages FROM
      (SELECT installation_id,payload->'properties'->>'language' AS language,count(*) AS uses FROM experience_events
       WHERE event_name='tool.completed' AND payload->'properties' ? 'language' AND occurred_at>=now()-interval '30 days'
       GROUP BY installation_id,language) t GROUP BY installation_id) s WHERE p.installation_id=s.installation_id`);
    await client.query(`UPDATE experience_profiles p SET inferences=p.inferences||jsonb_build_object('modelPreference',
      CASE WHEN s.selections>=3 AND s.share>=0.6 THEN jsonb_build_object('candidate',s.model,'evidenceCount',s.selections,
        'observedShare',s.share,'method','explicit-frequency-v1','confidence',least(s.share,0.95)) ELSE NULL END)
      FROM (SELECT *,row_number() OVER(PARTITION BY installation_id ORDER BY selections DESC,model) AS rank,
        selections::numeric/sum(selections) OVER(PARTITION BY installation_id) AS share FROM
        (SELECT installation_id,payload->'properties'->>'model' AS model,count(*) AS selections FROM experience_events
        WHERE event_name='model.selected' AND payload->'properties'->>'selectionSource'='explicit'
        AND payload->'properties' ? 'model' AND occurred_at>=now()-interval '30 days' GROUP BY installation_id,model) t) s
      WHERE p.installation_id=s.installation_id AND s.rank=1`);
    await client.query('DELETE FROM experience_daily_rollups');
    await client.query(`INSERT INTO experience_daily_rollups(installation_id,day,facts)
      SELECT installation_id,occurred_at::date,jsonb_build_object('events',count(*),
        'sessions',count(DISTINCT session_id),'turnStarts',count(*) FILTER(WHERE event_name='task.started'),
        'interactive',bool_or(event_name='client.active'),'failed',count(*) FILTER(WHERE event_name='task.failed'))
      FROM experience_events WHERE occurred_at>=now()-interval '90 days' GROUP BY installation_id,occurred_at::date`);
    await client.query(`DELETE FROM experience_issue_clusters`);
    await client.query(`INSERT INTO experience_issue_clusters(cluster_key,facts)
      SELECT md5(jsonb_build_array(event_name,app_version,platform,payload->'properties'->>'phase',
        payload->'properties'->>'errorCode',payload->'properties'->>'reason',payload->'properties'->>'requestedModel',
        payload->'properties'->>'workMode',payload->'properties'->>'feature',payload->'properties'->>'stackFingerprint')::text),
        jsonb_build_object('kind',event_name,'appVersion',app_version,'platform',platform,
          'phase',payload->'properties'->>'phase','errorCode',payload->'properties'->>'errorCode',
          'reason',payload->'properties'->>'reason','requestedModel',payload->'properties'->>'requestedModel','workMode',payload->'properties'->>'workMode',
          'feature',payload->'properties'->>'feature',
          'stackFingerprint',payload->'properties'->>'stackFingerprint','occurrences',count(*),
          'affectedInstallations',count(DISTINCT installation_id),'firstSeen',min(occurred_at),'lastSeen',max(occurred_at))
      FROM experience_events WHERE occurred_at>=now()-interval '30 days'
        AND (event_name IN ('rpc.failed','connection.failed','client.error','task.failed','task.observation_lost')
          OR (event_name='tool.completed' AND payload->'properties'->>'status'='failed'))
      GROUP BY event_name,app_version,platform,payload->'properties'->>'phase',
        payload->'properties'->>'errorCode',payload->'properties'->>'reason',payload->'properties'->>'requestedModel',
        payload->'properties'->>'workMode',payload->'properties'->>'feature',payload->'properties'->>'stackFingerprint'`);
    await client.query('DELETE FROM experience_need_clusters');
    await client.query(`INSERT INTO experience_need_clusters(category,facts)
      SELECT coalesce(payload->'properties'->>'taskCategory','other'),jsonb_build_object('analysisVersion','rules-v1','confidence',0.65,
        'candidateSignals',count(*),'affectedInstallations',count(DISTINCT installation_id),
        'evidenceIds',(array_agg(id ORDER BY occurred_at DESC))[1:5],
        'interpretation','keyword candidates; not confirmed requirements')
      FROM experience_events WHERE event_name='need.candidate' AND occurred_at>=now()-interval '30 days'
      GROUP BY coalesce(payload->'properties'->>'taskCategory','other')`);
    await client.query(`UPDATE experience_need_clusters c SET facts=c.facts||jsonb_build_object('features',s.features)
      FROM (SELECT category,jsonb_object_agg(feature,signals) AS features FROM
      (SELECT coalesce(payload->'properties'->>'taskCategory','other') AS category,
        coalesce(payload->'properties'->>'feature','unknown') AS feature,count(*) AS signals FROM experience_events
       WHERE event_name='need.candidate' AND occurred_at>=now()-interval '30 days' GROUP BY category,feature) t GROUP BY category) s
      WHERE c.category=s.category`);
    await client.query('COMMIT');
    return { refreshed: true };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

export async function readExperienceReport(pool, days = 30) {
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('INVALID_REPORT_WINDOW');
  const queries = [
    ['activity', `SELECT occurred_at::date AS day,count(DISTINCT installation_id)::int AS active_installations,
      count(DISTINCT session_id)::int AS sessions,count(*) FILTER(WHERE event_name='task.started')::int AS turns
      FROM experience_events WHERE occurred_at>=now()-$1*interval '1 day' GROUP BY day ORDER BY day`, [days]],
    ['models', `SELECT payload->'properties'->>'model' AS model,payload->'properties'->>'selectionSource' AS source,
      count(*)::int AS selections,count(DISTINCT installation_id)::int AS installations
      FROM experience_events WHERE event_name='model.selected' AND occurred_at>=now()-$1*interval '1 day'
      GROUP BY model,source ORDER BY selections DESC`, [days]],
    ['modelSwitches', `SELECT payload->'properties'->>'previousModel' AS previous_model,
      payload->'properties'->>'model' AS next_model,count(*)::int AS switches
      FROM experience_events WHERE event_name='model.selected' AND payload->'properties' ? 'previousModel'
      AND occurred_at>=now()-$1*interval '1 day' GROUP BY previous_model,next_model ORDER BY switches DESC`, [days]],
    ['modelRuns', `SELECT payload->'properties'->>'requestedModel' AS requested_model,
      payload->'properties'->>'actualModel' AS actual_model,payload->'properties'->>'workMode' AS work_mode,
      event_name,count(DISTINCT(installation_id,task_id,turn_id,attempt_id))::int AS observed_attempts,
      percentile_cont(0.95) WITHIN GROUP(ORDER BY (payload->'properties'->>'durationMs')::double precision) AS p95_observed_ms
      FROM experience_events WHERE event_name IN ('task.completed','task.failed','task.interrupted')
      AND occurred_at>=now()-$1*interval '1 day' GROUP BY requested_model,actual_model,work_mode,event_name`, [days]],
    ['features', `SELECT payload->'properties'->>'feature' AS feature,event_name,payload->'properties'->>'phase' AS phase,count(*)::int AS events,
      count(DISTINCT installation_id)::int AS installations FROM experience_events
      WHERE event_name IN ('navigation.opened','feature.action') AND occurred_at>=now()-$1*interval '1 day'
      GROUP BY feature,event_name,phase ORDER BY events DESC`, [days]],
    ['feedback', `SELECT payload->'properties'->>'action' AS action,count(*)::int AS observations,
      count(DISTINCT installation_id)::int AS installations FROM experience_events
      WHERE event_name='user.feedback' AND occurred_at>=now()-$1*interval '1 day' GROUP BY action`, [days]],
    ['barriers', `SELECT payload->'properties'->>'feature' AS feature,payload->'properties'->>'reason' AS reason,
      count(*)::int AS observations,count(DISTINCT installation_id)::int AS affected_installations FROM experience_events
      WHERE event_name='feature.blocked' AND occurred_at>=now()-$1*interval '1 day' GROUP BY feature,reason`, [days]],
    ['evidence', `SELECT payload->'properties'->>'evidenceKind' AS kind,payload->'properties'->>'evidenceOutcome' AS outcome,
      count(*)::int AS observations FROM experience_events WHERE event_name='task.evidence'
      AND occurred_at>=now()-$1*interval '1 day' GROUP BY kind,outcome`, [days]],
    ['retention', `SELECT i.first_seen::date AS cohort_day,count(*)::int AS installations,
      count(*) FILTER(WHERE EXISTS(SELECT 1 FROM experience_daily_rollups d WHERE d.installation_id=i.installation_id AND d.day=i.first_seen::date+1))::int AS returned_day_1,
      count(*) FILTER(WHERE EXISTS(SELECT 1 FROM experience_daily_rollups d WHERE d.installation_id=i.installation_id AND d.day=i.first_seen::date+7))::int AS returned_day_7,
      count(*) FILTER(WHERE i.first_seen::date+1<=current_date)::int AS eligible_day_1,
      count(*) FILTER(WHERE i.first_seen::date+7<=current_date)::int AS eligible_day_7
      FROM experience_installations i WHERE i.first_seen>=now()-$1*interval '1 day' GROUP BY cohort_day ORDER BY cohort_day`, [days]],
    ['longestTasks', `SELECT installation_id,task_id,min(observed_start) AS first_observed_start,max(last_observed_at) AS last_observed_at,
      max(observed_end) AS latest_observed_end,sum(observed_duration_ms) AS observed_attempt_duration_ms,
      extract(epoch FROM max(last_observed_at)-min(observed_start))*1000 AS observed_wall_ms,
      bool_or(observed_state IS NULL OR observed_state NOT IN ('task.completed','task.failed','task.interrupted')) AS has_unsettled_observation
      FROM experience_task_runs WHERE last_observed_at>=now()-$1*interval '1 day' GROUP BY installation_id,task_id
      ORDER BY observed_attempt_duration_ms DESC NULLS LAST LIMIT 100`, [days]],
    ['observationConflicts', `SELECT installation_id,task_id,turn_id,attempt_id,last_observed_at FROM experience_task_runs
      WHERE observed_state='conflicting_terminal' AND last_observed_at>=now()-$1*interval '1 day' LIMIT 100`, [days]],
    ['timings', `SELECT event_name,app_version,platform,payload->'properties'->>'phase' AS phase,
      count(*)::int AS observations,avg((payload->'properties'->>'durationMs')::double precision) AS average_ms,
      percentile_cont(0.95) WITHIN GROUP(ORDER BY (payload->'properties'->>'durationMs')::double precision) AS p95_ms,
      max((payload->'properties'->>'durationMs')::double precision) AS maximum_ms
      FROM experience_events WHERE occurred_at>=now()-$1*interval '1 day' AND payload->'properties' ? 'durationMs'
      GROUP BY event_name,app_version,platform,phase ORDER BY maximum_ms DESC NULLS LAST`, [days]],
    ['funnel', `SELECT event_name,count(*)::int AS observations,count(DISTINCT installation_id)::int AS installations
      FROM experience_events WHERE event_name IN ('client.started','startup.ready','task.requested','task.started',
      'task.first_output','task.completed','task.evidence') AND occurred_at>=now()-$1*interval '1 day' GROUP BY event_name`, [days]],
    ['tools', `SELECT tool_name,status,count(*)::int AS executions,avg(observed_duration_ms) AS average_ms,
      max(observed_duration_ms) AS maximum_ms FROM experience_tool_runs
      WHERE occurred_at>=now()-$1*interval '1 day' GROUP BY tool_name,status ORDER BY executions DESC`, [days]],
    ['search', `SELECT payload->'properties'->>'provider' AS provider,payload->'properties'->>'action' AS operation,
      payload->'properties'->>'status' AS status,payload->'properties'->>'reason' AS reason,
      count(*)::int AS observations,avg((payload->'properties'->>'durationMs')::double precision) AS average_ms
      FROM experience_events WHERE event_name='search.outcome' AND occurred_at>=now()-$1*interval '1 day'
      GROUP BY provider,operation,status,reason`, [days]],
    ['usage', `SELECT sum((payload->'properties'->>'inputTokens')::numeric) AS input_tokens,
      sum((payload->'properties'->>'outputTokens')::numeric) AS output_tokens,
      count(*)::int AS reported_observations FROM experience_events
      WHERE event_name='context.usage' AND payload->'properties'->>'phase'='turn_usage' AND occurred_at>=now()-$1*interval '1 day'`, [days]],
    ['context', `SELECT event_name,payload->'properties'->>'phase' AS phase,count(*)::int AS observations,
      max((payload->'properties'->>'contextTokens')::numeric) AS maximum_context_tokens
      FROM experience_events WHERE event_name IN ('context.usage','context.compacted') AND occurred_at>=now()-$1*interval '1 day'
      GROUP BY event_name,phase`, [days]],
    ['coverage', `SELECT event_name,payload->'properties'->>'reason' AS reason,count(*)::int AS occurrences
      FROM experience_events WHERE event_name IN ('training.dropped','collection.health','task.observation_lost')
      AND occurred_at>=now()-$1*interval '1 day' GROUP BY event_name,reason`, [days]],
    ['trainingCoverage', `SELECT count(*)::int AS observed_terminal_attempts,
      count(*) FILTER(WHERE EXISTS(SELECT 1 FROM conversation_training_records r WHERE r.installation_id=t.installation_id
        AND r.task_id=t.task_id AND r.turn_id=t.turn_id AND r.attempt_id IS NOT DISTINCT FROM t.attempt_id))::int AS attempts_with_samples
      FROM experience_task_runs t WHERE observed_end>=now()-$1*interval '1 day'`, [days]],
    ['trainingCategories', `SELECT task_category,count(*)::int AS samples,count(DISTINCT installation_id)::int AS installations
      FROM conversation_training_records WHERE captured_at>=now()-$1*interval '1 day' GROUP BY task_category`, [days]],
    ['categories', `SELECT payload->'properties'->>'taskCategory' AS category,count(*)::int AS observed_attempts,
      count(DISTINCT installation_id)::int AS installations FROM experience_events
      WHERE event_name IN ('task.completed','task.failed','task.interrupted') AND occurred_at>=now()-$1*interval '1 day' GROUP BY category`, [days]],
    ['profiles', 'SELECT installation_id,generated_at,analysis_version,facts,inferences FROM experience_profiles ORDER BY generated_at DESC LIMIT 200', []],
    ['issues', "SELECT facts FROM experience_issue_clusters ORDER BY (facts->>'affectedInstallations')::int DESC LIMIT 100", []],
    ['needs', "SELECT category,facts FROM experience_need_clusters ORDER BY (facts->>'affectedInstallations')::int DESC LIMIT 100", []],
  ];
  const report = { windowDays: days, analysisWindowDays: 30, identityScope: 'anonymous-installation', timeZone: 'UTC',
    outcomeSemantics: 'turn completion is not business success; missing evidence remains unknown' };
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const [name, sql, values] of queries) report[name] = (await client.query(sql, values)).rows;
    await client.query('COMMIT');
    return report;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
