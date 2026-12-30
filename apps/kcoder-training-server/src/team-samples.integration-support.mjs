import { verifyEvaluation } from './team-evaluation.integration-support.mjs';
import { registerFixtureCopy } from './team-copies.integration-support.mjs';
import { normalizeTrainingRecord } from '../../kcoder-studio/shared/conversationTraining.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Called by the owned Gateway/PostgreSQL harness. No personal samples.
export async function verifyTeamSamples({ endpoint, teamToken, store, context }) {
  const grantId = randomUUID(),
    subjectId = randomUUID(),
    scopeId = randomUUID();
  const grant = {
    grantId,
    subjectId,
    scopeId,
    consentRef: randomUUID(),
    policyVersion: 'pilot.1',
    purpose: 'model_training',
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const post = async (action, body, expected, auth = teamToken) => {
    const r = await fetch(endpoint + '/v1/team/' + action, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + auth,
      },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, expected, action);
    return r.json();
  };
  const refusals = {};
  const refuse = async (name, response, code) => {
    const result = await response;
    assert.deepEqual(result, { code }, name);
    refusals[name] = code;
  };
  await refuse('noParticipation', post('status', { grantId }, 403), 'TEAM_GRANT_INACTIVE');
  await refuse(
    'missingConsent',
    post('grant', { ...grant, consentRef: undefined }, 400),
    'INVALID_TEAM_SAMPLE'
  );
  await refuse('wrongPurpose', post('grant', { ...grant, purpose: 'analytics' }, 400), 'INVALID_TEAM_SAMPLE');
  const issued = await post('grant', grant, 200);
  context.registerSecret(issued.uploadToken);
  assert.equal((await post('grant', grant, 200)).uploadToken, issued.uploadToken);
  await post('grant', { ...grant, scopeId: randomUUID() }, 409);
  const record = {
    schemaVersion: 1,
    purpose: 'model_training',
    id: randomUUID(),
    conversationId: randomUUID(),
    clientVersion: '1.0.0',
    capturedAt: new Date().toISOString(),
    status: 'completed',
    messages: [
      { role: 'user', content: 'Synthetic fixture' },
      { role: 'assistant', content: 'Checking two files' },
      ...['one', 'two'].map((toolCallId) => ({
        role: 'assistant',
        content: '',
        toolName: 'Read',
        toolCallId,
        toolArguments: '{}',
      })),
      ...['two', 'one'].map((toolCallId) => ({
        role: 'tool',
        content: 'Synthetic output',
        toolName: 'Read',
        toolCallId,
      })),
      { role: 'assistant', content: 'Synthetic response' },
      { role: 'user', content: 'Follow-up' },
      { role: 'assistant', content: 'Additional result' },
    ],
  };
  const body = { grantId, subjectId, scopeId, record, reviewRef: randomUUID() };
  const send = (body, status) => post('receive', body, status, issued.uploadToken);
  const reviewFor = ({ reviewRef, record }) => ({
    grantId,
    reviewRef,
    recordId: record.id,
    payloadSha256: createHash('sha256')
      .update(JSON.stringify(normalizeTrainingRecord(record)))
      .digest('hex'),
  });
  await refuse('unknownGrant', send({ ...body, grantId: randomUUID() }, 401), 'UNAUTHORIZED');
  await refuse('unreviewed', send(body, 403), 'TEAM_GRANT_INACTIVE');
  for (const [name, messages] of [
    ['noAnswer', record.messages.slice(0, 1)],
    ['unansweredFollowUp', record.messages.slice(0, -1)],
    ['missingToolResult', record.messages.filter((m) => m.role !== 'tool' || m.toolCallId !== 'one')],
    ['redactionFailure', [...record.messages, { role: 'assistant', content: 'Bearer synthetic-sensitive' }]],
  ])
    await refuse(name, send({ ...body, record: { ...record, messages } }, 400), 'INVALID_TEAM_SAMPLE');
  const history = {
    ...body,
    reviewRef: randomUUID(),
    record: { ...record, id: randomUUID(), capturedAt: '2020-01-01T00:00:00.000Z' },
  };
  await post('review', reviewFor(history), 200);
  await refuse('approvedPreGrantHistory', send(history, 403), 'TEAM_GRANT_INACTIVE');
  const review = reviewFor(body);
  assert.equal((await post('review', review, 200)).state, 'approved');
  await post('review', { ...review, payloadSha256: 'a'.repeat(64) }, 409);
  await refuse('foreignSubject', send({ ...body, subjectId: randomUUID() }, 403), 'TEAM_GRANT_INACTIVE');
  await refuse('foreignProject', send({ ...body, scopeId: randomUUID() }, 403), 'TEAM_GRANT_INACTIVE');
  const initial = await post('status', { grantId }, 200);
  assert.equal(initial.records, 0);
  assert.equal(initial.exportEnabled, false);
  assert.equal((await send(body, 200)).duplicate, false);
  assert.equal((await send(body, 200)).duplicate, true);
  await send({ ...body, record: { ...record, conversationId: randomUUID() } }, 409);
  const duplicate = { ...body, reviewRef: randomUUID(), record: { ...record, id: randomUUID() } };
  await post('review', reviewFor(duplicate), 200);
  await refuse('duplicateTrajectory', send(duplicate, 409), 'TEAM_SAMPLE_CONFLICT');
  const evaluation = await verifyEvaluation({ post, grant, record, context, store });
  const copy = await registerFixtureCopy({
    post,
    grantId,
    recordId: record.id,
    uploadToken: issued.uploadToken,
  });
  const ref = { grantId };
  const received = await post('status', ref, 200);
  assert.equal(received.records, 1);
  // An independent offline uploader queues its own reviewed record under the
  // same consent. Neither that uploader nor the connected one may commit later.
  const queued = {
    ...body,
    reviewRef: randomUUID(),
    record: {
      ...record,
      id: randomUUID(),
      messages: [
        { role: 'user', content: 'Queued synthetic input' },
        { role: 'assistant', content: 'Queued response' },
      ],
    },
  };
  await post('review', reviewFor(queued), 200);
  assert.equal((await post('revoke', ref, 200)).state, 'revoked');
  await copy.afterRevocation();
  await refuse('revokedOffline', send(queued, 403), 'TEAM_GRANT_INACTIVE');
  await refuse('revokedReplay', send(body, 403), 'TEAM_GRANT_INACTIVE');
  const revoked = await post('status', ref, 200);
  assert.equal(revoked.records, 1);
  assert.equal(revoked.exportEnabled, false);
  assert.equal((await post('delete', ref, 200)).state, 'deleted');
  assert.equal((await post('delete', ref, 200)).records, 0);
  await refuse('deletedReplay', send(body, 403), 'TEAM_GRANT_INACTIVE');
  await refuse('regrant', post('grant', grant, 403), 'TEAM_GRANT_INACTIVE');
  await refuse('deletedOffline', send(queued, 403), 'TEAM_GRANT_INACTIVE');
  const deleted = await post('status', ref, 200);
  assert.equal(deleted.state, 'deleted');
  assert.equal(deleted.records, 0);
  const afterDelete = (
    await store.pool.query(
      `SELECT count(*)::int AS receipts,
       count(*) FILTER (WHERE erased_at IS NOT NULL AND payload IS NULL)::int AS erased
       FROM team_training_samples WHERE grant_id=$1`,
      [grantId]
    )
  ).rows[0];
  assert.deepEqual(afterDelete, { receipts: 1, erased: 1 });
  await context.writeArtifactJson('team-receipts.json', {
    synthetic: true,
    refusals,
    recordsBeforeReviewedAdmission: initial.records,
    accepted: received.records,
    retainedAfterRevocation: revoked.records,
    retainedAfterDeletion: deleted.records,
    afterDelete,
    duplicateConfirmed: true,
    lateOfflineRefused: true,
    regrantRefused: true,
    erased: deleted.state,
  });
  assert.equal(
    (
      await store.pool.query(
        'SELECT 1 FROM team_training_samples WHERE grant_id=$1 AND payload IS NOT NULL',
        [grantId]
      )
    ).rowCount,
    0
  );
  assert.equal(
    (await store.pool.query('SELECT 1 FROM conversation_training_records WHERE id=$1', [record.id])).rowCount,
    0
  );
  return {
    grantId,
    uploadToken: issued.uploadToken,
    queued,
    evaluation,
    proofOfCopies: await copy.afterDeletion(context),
  };
}

export async function verifyRestartAndIsolation({ context, connectionString, teamToken, teamPolicy, proof }) {
  const { randomBytes } = await import('node:crypto');
  const { createTrainingServer } = await import('./server.mjs');
  const { TrainingStore } = await import('./store.mjs');
  let tenantChecks = 0;
  let writerRouteDenials = 0;
  for (const otherTenant of [false, true]) {
    const store = new TrainingStore(connectionString);
    const operator = otherTenant ? randomBytes(32).toString('base64url') : teamToken;
    const token = randomBytes(32).toString('base64url');
    context.registerSecret(operator);
    context.registerSecret(token);
    const server = createTrainingServer({
      store,
      token,
      teamToken: operator,
      teamPolicy: otherTenant ? { ...teamPolicy, tenantId: randomUUID() } : teamPolicy,
    });
    try {
      await store.initialize();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      context.registerPort(otherTenant ? 'other-tenant' : 'reopened-receiver', port);
      const post = async (path, body, auth = operator) =>
        fetch('http://127.0.0.1:' + port + '/v1/' + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth },
          body: JSON.stringify(body),
        });
      const ref = { grantId: proof.grantId };
      const writer = (
        await (
          await post(
            'installations/register',
            { schemaVersion: 1, id: randomUUID(), nonce: randomBytes(32).toString('hex') },
            ''
          )
        ).json()
      ).token;
      assert.match(writer, /^kcu_v1_/);
      context.registerSecret(writer);
      for (const route of [
        'grant',
        'review',
        'receive',
        'revoke',
        'delete',
        'status',
        'evaluate',
        'select',
        'rollback',
        'evaluation-status',
        'retention',
        'copy-register',
        'copy-disposition',
        'copy-history',
      ]) {
        const denial = await post('team/' + route, ref, writer);
        assert.equal(denial.status, 401);
        writerRouteDenials++;
        await denial.body.cancel();
      }
      const { register, finish, history, final } = proof.proofOfCopies;
      const query = { ...ref, copyId: register.copyId };
      if (otherTenant) {
        for (const [op, body] of [
          ['retention', ref],
          ['copy-register', register],
          ['copy-disposition', finish],
          ['copy-history', query],
          ['evaluation-status', proof.evaluation.ref],
        ]) {
          const denied = await post('team/' + op, body);
          assert.equal(denied.status, 403);
          await denied.body.cancel();
          tenantChecks++;
        }
        for (const action of ['status', 'revoke', 'delete']) {
          const denied = await post('team/' + action, ref);
          assert.equal(denied.status, 403);
          await denied.body.cancel();
          tenantChecks++;
        }
      } else {
        const status = await (await post('team/status', ref)).json();
        assert.equal(status.state, 'deleted');
        assert.equal(status.records, 0);
        assert.deepEqual(await (await post('team/copy-history', query)).json(), history);
        assert.deepEqual(await (await post('team/retention', ref)).json(), final);
        const evaluation = await (await post('team/evaluation-status', proof.evaluation.ref)).json();
        assert.equal(evaluation.state, 'withdrawn');
        assert.equal(evaluation.erased, 3);
        assert.deepEqual(evaluation.current, proof.evaluation.baseline);
        const late = await post('team/receive', proof.queued, proof.uploadToken);
        assert.equal(late.status, 403);
        await late.body.cancel();
      }
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
      await store.close();
    }
  }
  await context.writeArtifactJson('team-isolation.json', {
    reopened: true,
    deletedRecords: 0,
    tenantChecks,
    writerRouteDenials,
    copyHistoryAfterRestart: true,
    versionAfterRestart: proof.evaluation.baseline,
  });
}
