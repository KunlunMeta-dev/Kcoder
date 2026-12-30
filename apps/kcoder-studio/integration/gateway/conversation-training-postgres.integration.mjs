import { verifyTeamSamples,verifyRestartAndIsolation } from '../../../kcoder-training-server/src/team-samples.integration-support.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createTrainingServer } from '../../../kcoder-training-server/src/server.mjs';
import { TrainingStore } from '../../../kcoder-training-server/src/store.mjs';
import { ConversationTrainingCollector } from '../../renderer/src/features/experience-improvement/ConversationTrainingCollector.ts';
import { ExperienceMetricsCollector } from '../../renderer/src/features/experience-improvement/ExperienceMetricsCollector.ts';
import { createExperienceIdentity } from '../../renderer/src/features/experience-improvement/experienceIdentity.ts';
import { prepareUploadInline } from '../../renderer/src/features/experience-improvement/prepareUploadCore.ts';
import { transmitExperienceUpload } from '../../renderer/src/features/experience-improvement/uploadTransport.ts';
import { MAX_TRAINING_RECORD_BYTES } from '../../shared/conversationTraining.mjs';
import { runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { startTrainingPostgres } from '../../e2e/harness/training-postgres.mjs';
import { startGateway } from '../../e2e/harness/gateway.mjs';
import { login } from '../../e2e/harness/http.mjs';

if (process.env.KCODER_TRAINING_POSTGRES_TEST !== '1') throw new Error('Set KCODER_TRAINING_POSTGRES_TEST=1 for the owned Docker/PostgreSQL integration test');

await runIntegration(import.meta.url, { testId: 'conversation-training-postgres', tier: 'manual-live',
  modelPolicy: 'Synthetic new conversation events; actual HTTP, Gateway and PostgreSQL; no personal history or model requests.',
  retainSuccessEvidence: true,
}, async context => {
  const postgres = await startTrainingPostgres(context);
  const store = new TrainingStore(postgres.connectionString);
  context.addCleanup('close owned training database pool', () => store.close());
  await waitFor(async () => { try { await store.pool.query('SELECT 1'); return true; } catch { return false; } },
    30000, 'actual PostgreSQL readiness', 100, context.abortSignal);
  await store.initialize();
  const token = randomBytes(32).toString('base64url'); context.registerSecret(token);
  const reportToken = randomBytes(32).toString('base64url'); context.registerSecret(reportToken);
  const teamToken = randomBytes(32).toString('base64url'); context.registerSecret(teamToken);
  const teamPolicy = { tenantId:randomUUID(),region: 'fixture', deletionOwner: 'fixture', contact: 'fixture@example.invalid', retentionDays: 1 };
  const receiver = createTrainingServer({ store, token, reportToken, teamToken, teamPolicy });
  context.addCleanup('close owned training receiver', () => new Promise(resolve => {
    receiver.close(resolve); receiver.closeAllConnections();
  }));
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const port = receiver.address().port; context.registerPort('training-receiver', port);
  const proof=await verifyTeamSamples({ endpoint: 'http://127.0.0.1:' + port, teamToken, store, context });
  const receiverUrl = `http://127.0.0.1:${port}/v1/conversations`;
  const gateway = await startGateway(context, { auth: true,
    env: { KCODER_STUDIO_MOCK: '1', KCODER_TRAINING_UPLOAD_URL: receiverUrl },
  });
  const cookie = await login(gateway.baseUrl, gateway.authToken); context.registerSecret(cookie);
  const endpoint = `${gateway.baseUrl}/api/experience/conversations`;
  const headers = { cookie, origin: gateway.baseUrl, 'content-type': 'application/json' };
  const capability = await fetch(endpoint, { headers: { cookie } });
  assert.deepEqual(await capability.json(), { configured: true, transfersV1: true, maxDirectBytes: 2097152 });
  assert.equal((await store.pool.query('SELECT count(*)::int AS count FROM training_installation_writers')).rows[0].count, 0,
    'Capability reads must not enroll an installation');
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(receiverUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);

  let firstRecord, attempts = 0, duplicate = false;
  const version = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')).version;
  const saved = new Map(); const storage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
  const identity = createExperienceIdentity(storage), restoredIdentity = createExperienceIdentity(storage);
  assert.equal(identity.installationId, restoredIdentity.installationId);
  assert.equal(identity.identify('task-fixture'), restoredIdentity.identify('task-fixture'));
  assert.notEqual(identity.sessionId, restoredIdentity.sessionId);
  let metricAttempts = 0, metricDuplicate = false, firstBatch;
  const metrics = new ExperienceMetricsCollector(identity, { appVersion: version, platform: 'linux', buildCommit: 'unknown',
    send: async (batch, signal) => {
      firstBatch ??= batch; metricAttempts++;
      const response = await fetch(`${gateway.baseUrl}/api/experience/events`, { method: 'POST', headers, body: JSON.stringify(batch), signal });
      assert.ok(response.ok);
      const receipt = await response.json(); assert.equal(receipt.id, batch.id);
      if (metricAttempts === 1) throw new Error('Synthetic lost metrics receipt');
      metricDuplicate ||= receipt.duplicates > 0;
    } });
  context.addCleanup('discard owned metrics collector', () => metrics.setEnabled(false));
  const collector = new ConversationTrainingCollector(version, async (record, signal) => {
    firstRecord ??= record; attempts++;
    const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(record), signal });
    assert.ok(response.ok);
    const receipt = await response.json(); assert.equal(receipt.id, record.id);
    if (attempts === 1) throw new Error('Synthetic lost acknowledgement after committed PostgreSQL insert');
    duplicate = receipt.duplicate;
  }, { identity, onDrop: reason => metrics.signal({ name: 'training.dropped', properties: { reason, count: 1 } }) });
  context.addCleanup('discard owned training collector', () => collector.setEnabled(false));
  const fixtureSecret = 'fixture-training-secret-value'; context.registerSecret(fixtureSecret);
  const sendConversation = (turnId, beforeCompletion) => {
    const payload = { deviceId: 'owned-target', taskId: 'owned-task', turnId, attemptId: turnId };
    const emit = (event, data) => { metrics.observe({ event, payload: { ...payload, data } }); collector.observe({ event, payload: { ...payload, data } }); };
    emit('response.created', { experience: { requestedModel: 'MiniMax-M3.1-Flash', selectionSource: 'explicit', workMode: 'kcoder' } });
    emit('runtime.user_message', { message: { id: randomUUID(), content: `Read the test file. 希望增加工作流模板。 API_KEY=${fixtureSecret}` } });
    emit('response.output_text.delta', { delta: 'Checking the file. ' });
    emit('response.output_item.added', { item: { type: 'function_call', call_id: 'call-fixture', name: 'Read',
      arguments: JSON.stringify({ path: 'fixture.md', api_key: fixtureSecret }) } });
    emit('response.output_item.done', { item: { type: 'function_call', call_id: 'call-fixture', name: 'Read', output: 'A synthetic fixture document.',
      webSources: { provider: 'bing-html', operation: 'search', status: 'completed', sources: [{url: `https://fixture.invalid/?token=${fixtureSecret}`}], attempts: [] } } });
    emit('response.output_text.delta', { delta: 'The fixture is a short test document.' });
    beforeCompletion?.();
    emit('response.completed', { value: 'Checking the file. The fixture is a short test document.', review_evidence: {
      state: 'settled', observations: [{ outcome: 'recorded', toolName: 'Read', process: { exitCode: 0 },
        executionObservedAtMs: 1000, resultObservedAtMs: 1100, validation: { entries: [{ status: 'passed' }] } }],
    } });
  };
  metrics.setEnabled(true); collector.setEnabled(true);
  metrics.signal({ name: 'client.started', properties: { phase: 'renderer' } });
  metrics.signal({ name: 'startup.ready', properties: { durationMs: 1200, phase: 'workbench_observed_ready' } });
  metrics.signal({ name: 'model.selected', properties: { model: 'MiniMax-M3.1-Flash', selectionSource: 'explicit' } });
  metrics.signal({ name: 'model.selected', properties: { model: 'target_default', selectionSource: 'target_default' } });
  metrics.signal({ name: 'navigation.opened', properties: { feature: 'workflow', message: fixtureSecret } });
  metrics.signal({ name: 'rpc.failed', properties: { errorCode: '-1', phase: 'runtime-session', reason: 'connection', credential: fixtureSecret } });
  metrics.signal({ name: 'context.usage', properties: { phase: 'turn_usage', inputTokens: 100, outputTokens: 40 } });
  metrics.signal({ name: 'context.usage', properties: { phase: 'runtime_snapshot', inputTokens: 1000, outputTokens: 500 } });
  metrics.signal({ name: 'context.compacted', properties: { phase: 'explicit_rpc', beforeTokens: 409600, afterTokens: 65536, durationMs: 3000 } });
  metrics.signal({ name: 'client.performance', properties: { phase: 'renderer', longTaskCount: 1, maxMs: 250 } });
  sendConversation(randomUUID());
  await waitFor(() => duplicate && attempts === 2, 10000, 'idempotent upload after a lost receipt', 50, context.abortSignal);
  assert.equal((await store.pool.query('SELECT count(*)::int AS count FROM training_installation_writers')).rows[0].count, 1,
    'A Gateway without operator credentials must enroll exactly one private installation writer');
  const stored = await store.pool.query('SELECT payload, payload_sha256 FROM conversation_training_records');
  assert.equal(stored.rowCount, 1);
  assert.deepEqual(stored.rows[0].payload.messages.map(x => x.role), ['user', 'assistant', 'assistant', 'tool', 'assistant']);
  assert.equal(JSON.stringify(stored.rows[0].payload).includes(fixtureSecret), false);
  assert.match(stored.rows[0].payload.messages[0].content, /REDACTED/);
  assert.equal(JSON.parse(stored.rows[0].payload.messages[2].toolArguments).api_key, '[REDACTED]');
  assert.equal(stored.rows[0].payload.installationId, identity.installationId);
  await metrics.flush();
  await waitFor(() => metricDuplicate, 10000, 'metrics retry receipt', 50, context.abortSignal);
  const eventRows = await store.pool.query('SELECT payload FROM experience_events');
  assert.ok(eventRows.rowCount >= 14);
  assert.equal(JSON.stringify(eventRows.rows).includes(fixtureSecret), false);
  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/reports`, { headers: { authorization: `Bearer ${token}` } })).status, 401);
  await store.refreshAnalysis();
  const reportResponse = await fetch(`http://127.0.0.1:${port}/v1/reports?days=30`, { headers: { authorization: `Bearer ${reportToken}` } });
  assert.equal(reportResponse.status, 200);
  const report = await reportResponse.json();
  assert.ok(report.models.some(row => row.model === 'MiniMax-M3.1-Flash' && row.source === 'explicit'));
  assert.ok(report.models.some(row => row.source === 'target_default'));
  assert.equal(report.profiles.length, 1);
  assert.equal(report.profiles[0].facts.turnsCompleted, 1);
  assert.ok(report.issues.length > 0 && report.needs.some(row => row.category === 'automation'));
  assert.equal(Number(report.usage[0].input_tokens), 100, 'Lifetime snapshots cannot be summed as new usage');
  assert.ok(report.longestTasks.length > 0 && report.retention.length > 0 && report.tools.length > 0);
  assert.ok(report.search.some(row => row.provider === 'bing-html'));
  assert.ok(report.evidence.some(row => row.kind === 'native_process'));
  assert.equal((await store.pool.query('SELECT observed_success FROM experience_task_runs')).rows[0].observed_success, null);
  assert.equal(report.profiles[0].inferences.modelPreference, null, 'One choice cannot establish a model preference');
  const oversizedTurn = randomUUID();
  const oversizedAddress = { deviceId: 'owned-target', taskId: 'owned-task', turnId: oversizedTurn, attemptId: oversizedTurn };
  for (const [event, data] of [
    ['response.created', {}],
    ['runtime.user_message', { message: { id: randomUUID(), content: '代码分析 ' + 'x'.repeat(MAX_TRAINING_RECORD_BYTES) } }],
    ['response.completed', { value: 'The oversized fixture was observed.' }],
  ]) {
    metrics.observe({ event, payload: { ...oversizedAddress, data } });
    collector.observe({ event, payload: { ...oversizedAddress, data } });
  }
  await metrics.flush();
  await store.refreshAnalysis();
  const updatedReport = await store.report(30);
  await context.writeArtifactJson('experience-report.json', updatedReport);
  assert.equal(updatedReport.trainingCoverage[0].observed_terminal_attempts, 2);
  assert.equal(updatedReport.trainingCoverage[0].attempts_with_samples, 1);
  assert.ok(updatedReport.coverage.some(row => row.reason === 'sample_too_large'));
  assert.ok(updatedReport.categories.some(row => row.category === 'coding'));
  // Valid older or partial clients may omit the category that newer clients report as other.
  const needBatch = { schemaVersion: 1, id: randomUUID(), events: [
    ['need.candidate', {}], ['need.candidate', { taskCategory: 'other' }],
    ['rpc.failed', { phase: 'same-value' }], ['rpc.failed', { errorCode: 'same-value' }],
  ].map(([name, properties], sequence) => ({
    id: randomUUID(), installationId: identity.installationId, sessionId: identity.sessionId,
    name, sequence, occurredAt: new Date().toISOString(), appVersion: version, properties,
  })) };
  assert.equal((await fetch(`${gateway.baseUrl}/api/experience/events`, { method: 'POST', headers, body: JSON.stringify(needBatch) })).status, 201);
  await store.refreshAnalysis();
  const needsWithUnknown = (await store.report(30)).needs;
  assert.equal(needsWithUnknown.find(row => row.category === 'other')?.facts.candidateSignals, 2);
  const issuesWithDistinctFields = (await store.report(30)).issues.filter(row =>
    row.facts.phase === 'same-value' || row.facts.errorCode === 'same-value');
  assert.equal(issuesWithDistinctFields.length, 2);
  const changedBatch = { ...firstBatch, events: firstBatch.events.map((event, index) => index ? event : { ...event, properties: { phase: 'conflicting' } }) };
  assert.equal((await fetch(`${gateway.baseUrl}/api/experience/events`, { method: 'POST', headers, body: JSON.stringify(changedBatch) })).status, 409);
  const conflict = { ...firstRecord, messages: [{ role: 'user', content: 'Changed under the same sample identity.' }] };
  assert.equal((await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(conflict) })).status, 409);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers, origin: 'https://unrelated.invalid' }, body: JSON.stringify(firstRecord) })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'POST', headers, body: '{"schemaVersion":0}' })).status, 400);
  const beforeOptOutEvents = (await store.pool.query('SELECT count(*)::int AS count FROM experience_events')).rows[0].count;
  sendConversation(randomUUID(), () => { collector.setEnabled(false); metrics.setEnabled(false); });
  sendConversation(randomUUID());
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(attempts, 2);
  assert.equal((await store.pool.query('SELECT count(*)::int AS count FROM experience_events')).rows[0].count, beforeOptOutEvents);
  assert.equal((await store.pool.query('SELECT count(*)::int AS count FROM conversation_training_records')).rows[0].count, 1);
  assert.deepEqual((await store.pool.query('SELECT payload FROM conversation_training_records')).rows[0].payload, stored.rows[0].payload);
  // A separate authorized fixture sender exercises recovery; the opted-out collectors stay stopped.
  const largeRecord = { ...firstRecord, id: randomUUID(), conversationId: randomUUID(), installationId: randomUUID(),
    messages: [{ role: 'user', content: 'A new large fixture.' }, { role: 'assistant', content: 'x'.repeat(3 * 1024 * 1024) }] };
  const prepared = prepareUploadInline('conversation', largeRecord);
  const job = { ...prepared, collectionScope: 'ordinary', key: 'conversation:' + prepared.id, epoch: randomUUID(), size: prepared.bytes.byteLength,
    createdAt: Date.now(), attempts: 0, dueAt: 0, status: 'pending' };
  let loseChunkReceipt = true, loseCommitReceipt = true;
  const posted = [];
  const network = async (url, init) => {
    const response = await fetch(url, { ...init, headers: { ...init.headers, ...headers } });
    if (String(url).endsWith('/chunks')) {
      const index = JSON.parse(init.body).index; posted.push(index);
      if (loseChunkReceipt && index === 0) { loseChunkReceipt = false; await response.body.cancel(); throw new Error('Synthetic lost chunk receipt'); }
    }
    if (String(url).endsWith('/commit') && response.ok && loseCommitReceipt) {
      loseCommitReceipt = false; await response.body.cancel(); throw new Error('Synthetic lost commit receipt');
    }
    return response;
  };
  await assert.rejects(transmitExperienceUpload(job, `${gateway.baseUrl}/api/experience`, network, new AbortController().signal, async () => true), /lost chunk receipt/);
  const partial = await (await fetch(`${gateway.baseUrl}/api/experience/transfers/${job.id}`, { headers })).json();
  assert.deepEqual(partial.received, [0]); assert.equal(partial.committed, false);
  posted.length = 0;
  await assert.rejects(transmitExperienceUpload(job, `${gateway.baseUrl}/api/experience`, network, new AbortController().signal, async () => true), /lost commit receipt/);
  assert.equal(posted.includes(0), false, 'Confirmed chunks must not be resent');
  const committed = await (await fetch(`${gateway.baseUrl}/api/experience/transfers/${job.id}`, { headers })).json();
  assert.equal(committed.committed, true);
  posted.length = 0;
  await transmitExperienceUpload(job, `${gateway.baseUrl}/api/experience`, network, new AbortController().signal, async () => true);
  assert.equal(posted.length, 0);
  assert.equal((await store.pool.query('SELECT count(*)::int AS count FROM conversation_training_records WHERE id=$1', [job.id])).rows[0].count, 1);
  assert.equal((await store.pool.query('SELECT count(*)::int AS count FROM experience_transfer_chunks WHERE transfer_id=$1', [job.id])).rows[0].count, 0);
  const expiring = { ...firstRecord, id: randomUUID() };
  await store.put(expiring);
  await store.pool.query("UPDATE conversation_training_records SET received_at=now()-interval '2 days' WHERE id=$1", [expiring.id]);
  assert.equal((await store.retention(0)).deletedSamples, 0);
  assert.equal((await store.retention(1)).deletedSamples, 1);
  assert.equal((await store.put(expiring)).duplicate, true);
  assert.equal((await store.pool.query('SELECT count(*)::int AS count FROM conversation_training_records WHERE id=$1', [expiring.id])).rows[0].count, 0);
  const beforeLegacy = await store.report(30);
  const legacyTask = randomUUID(), legacyTurn = randomUUID(), progressTask = randomUUID();
  const legacyRecord = { ...firstRecord, id: randomUUID(), taskId: legacyTask, turnId: legacyTurn };
  delete legacyRecord.attemptId;
  assert.equal((await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(legacyRecord) })).status, 201);
  const legacyBatch = { schemaVersion: 1, id: randomUUID(), events: [
    { name: 'task.completed', taskId: legacyTask, turnId: legacyTurn },
    { name: 'task.progress', taskId: progressTask, turnId: randomUUID() },
  ].map((address, sequence) => ({ ...address, id: randomUUID(), installationId: identity.installationId,
    sessionId: identity.sessionId, sequence, occurredAt: new Date().toISOString(), appVersion: version,
    properties: { durationMs: 10 } })) };
  assert.equal((await fetch(`${gateway.baseUrl}/api/experience/events`, { method: 'POST', headers, body: JSON.stringify(legacyBatch) })).status, 201);
  const afterLegacy = await store.report(30);
  assert.deepEqual({
    sampleDelta: afterLegacy.trainingCoverage[0].attempts_with_samples - beforeLegacy.trainingCoverage[0].attempts_with_samples,
    unsettled: afterLegacy.longestTasks.find(row => row.task_id === progressTask)?.has_unsettled_observation,
  }, { sampleDelta: 1, unsettled: true });
  const overlapping = { schemaVersion: 1, id: randomUUID(), events: [0, 1].map(sequence => ({
    id: randomUUID(), installationId: identity.installationId, sessionId: identity.sessionId,
    name: 'context.usage', sequence, occurredAt: new Date().toISOString(), appVersion: version,
    platform: 'linux', properties: { phase: 'turn_usage', inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 1, contextTokens: Number.MAX_SAFE_INTEGER },
  })) };
  const postEvents = batch => fetch(`${gateway.baseUrl}/api/experience/events`, {
    method: 'POST', headers, body: JSON.stringify(batch),
  });
  const overlapResponses = await Promise.all([
    postEvents(overlapping),
    postEvents({ ...overlapping, id: randomUUID(), events: [...overlapping.events].reverse() }),
  ]);
  assert.ok(overlapResponses.every(response => response.ok));
  const overlapReceipts = await Promise.all(overlapResponses.map(response => response.json()));
  assert.equal(overlapReceipts.reduce((sum, receipt) => sum + receipt.duplicates, 0), 2);
  assert.equal((await store.pool.query('SELECT count(*)::int AS count FROM experience_events WHERE id=ANY($1::uuid[])',
    [overlapping.events.map(event => event.id)])).rows[0].count, 2);
  const replayEvents = events => postEvents({ ...overlapping, events });
  assert.equal((await replayEvents([...overlapping.events].reverse())).status, 409,
    'An existing batch identity binds the original normalized array, including its order');
  assert.equal((await replayEvents(overlapping.events)).status, 200,
    'A conflicting request must not poison the original committed batch receipt');
  const exactReport = await (await fetch(`http://127.0.0.1:${port}/v1/reports?days=30`, {
    headers: { authorization: `Bearer ${reportToken}` },
  })).json();
  assert.equal(exactReport.usage[0].input_tokens,
    (BigInt(afterLegacy.usage[0].input_tokens) + 2n * BigInt(Number.MAX_SAFE_INTEGER)).toString());
  assert.ok(exactReport.context.some(row => row.maximum_context_tokens === String(Number.MAX_SAFE_INTEGER)));
  assert.equal(typeof exactReport.longestTasks.find(row => row.task_id === firstRecord.taskId)?.observed_wall_ms, 'string');
  const analysisLock = await store.pool.connect();
  const refreshUrl = `http://127.0.0.1:${port}/v1/analysis/refresh`;
  try {
    await analysisLock.query('SELECT pg_advisory_lock(827431901)');
    const busy = await fetch(refreshUrl, { method: 'POST', headers: { authorization: `Bearer ${reportToken}` } });
    assert.equal(busy.status, 200);
    assert.deepEqual(await busy.json(), { refreshed: false });
  } finally {
    await analysisLock.query('SELECT pg_advisory_unlock(827431901)');
    analysisLock.release();
  }
  const refreshed = await fetch(refreshUrl, { method: 'POST', headers: { authorization: `Bearer ${reportToken}` } });
  assert.deepEqual(await refreshed.json(), { refreshed: true });
  const result = { passed: true, postgresVersion: (await store.pool.query('SHOW server_version')).rows[0].server_version,
    samples: (await store.pool.query('SELECT count(*)::int AS count FROM conversation_training_records')).rows[0].count,
    messageRoles: stored.rows[0].payload.messages.map(x => x.role), uploadAttempts: attempts,
    duplicateReceipt: duplicate, redactionPassed: true, optOutStoppedNewUploads: true,
    conflictingIdentityRejected: true, unauthenticatedRejected: true, crossOriginRejected: true,
    analyticsEvents: eventRows.rowCount, stableAnonymousIdentity: true, analyticsDuplicateReceipt: metricDuplicate,
    profilesVerified: true, issueAndNeedClustersVerified: true, reportAccessSeparated: true,
    lifetimeUsageSnapshotsExcluded: true,
    oversizedSamplesStillReported: true, modelPreferenceRequiresEvidence: true,
    chunkRecoveryVerified: true, lostCommitReceiptReconciled: true, retentionDisabledByDefault: true,
    expiredDataCannotResurrect: true,
    automaticInstallationWriter: true, capabilityDoesNotRegister: true,
    legacyAttemptCoverageVerified: true, incompleteProgressRemainsUnsettled: true, busyAnalysisDoesNotClaimRefresh: true,
    overlappingEventReceiptsVerified: true, immutableBatchOrderAndReceiptRecovery: true,
    exactDecimalReportValuesPreserved: true,
    personalSessionsRead: 0, realModelRequests: 0 };
  await verifyRestartAndIsolation({ context, connectionString:postgres.connectionString, teamToken, teamPolicy, proof });
  await context.writeArtifactJson('conversation-training-postgres.json', result);
  return result;
});
