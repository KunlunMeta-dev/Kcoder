import { strict as assert } from 'node:assert';
import { randomUUID, createHash } from 'node:crypto';
import { normalizeTrainingRecord } from '../../kcoder-studio/shared/conversationTraining.mjs';
import { verifyCopyWindows } from './team-copies.integration-support.mjs';

export async function verifyEvaluation({ post, grant, record, context, store }) {
  const additional = async (content, scopeId = randomUUID(), subjectId = grant.subjectId) => {
    const grantId = randomUUID(),
      reviewRef = randomUUID();
    const issued = await post(
      'grant',
      { ...grant, grantId, subjectId, scopeId, consentRef: randomUUID() },
      200
    );
    context.registerSecret(issued.uploadToken);
    const sample = normalizeTrainingRecord({
      ...record,
      id: randomUUID(),
      conversationId: randomUUID(),
      capturedAt: new Date().toISOString(),
      messages: [
        { role: 'user', content },
        { role: 'assistant', content: 'Test result' },
      ],
    });
    await post(
      'review',
      {
        grantId,
        reviewRef,
        recordId: sample.id,
        payloadSha256: createHash('sha256').update(JSON.stringify(sample)).digest('hex'),
      },
      200
    );
    await post(
      'receive',
      { grantId, reviewRef, scopeId, subjectId, record: sample },
      200,
      issued.uploadToken
    );
    return { recordId: sample.id, grantId, reviewRef, sample };
  };
  const validation = await additional('Validate an inventory report');
  const blind = await additional('Classify a battery failure in an offline device');
  const copy = await additional('Classify a battery failure in an offline device!!');
  const inventoryPages = await verifyCopyWindows(post, copy, blind.recordId);
  const foreign = await additional('Restricted other account', randomUUID(), randomUUID());
  const overlap = await additional('Extra row for a training project', grant.scopeId);
  const baseline = { model: 'm1', prompt: 'p1', tools: 't1', route: 'r1', skill: 's1' };
  const evaluationId = randomUUID();
  const manifest = {
    evaluationId,
    subjectId: grant.subjectId,
    policyVersion: grant.policyVersion,
    datasetVersion: 'fixture.1',
    testVersion: 'gate.1',
    baseline,
    candidate: { ...baseline, route: 'r2', skill: 's2' },
    checks: { permissions: true, duplicateSend: true, leak: true, regression: true },
    samples: [
      { recordId: record.id, split: 'train' },
      { recordId: validation.recordId, split: 'validation', baseline: 'fail', candidate: 'pass' },
      { recordId: blind.recordId, split: 'blind', baseline: 'pass', candidate: 'pass' },
    ],
  };
  await post('evaluate', manifest, 401, 'ordinary-writer');
  for (const [sample, code] of [
    [copy, 409],
    [overlap, 409],
    [foreign, 403],
  ]) {
    await post(
      'evaluate',
      {
        ...manifest,
        evaluationId: randomUUID(),
        samples: [
          ...manifest.samples,
          { recordId: sample.recordId, split: 'validation', baseline: 'fail', candidate: 'pass' },
        ],
      },
      code
    );
  }
  const result = await post('evaluate', manifest, 200);
  assert.equal(result.eligible, true);
  assert.deepEqual(result.counts, { train: 1, validation: 1, blind: 1 });
  assert.equal(result.exportEnabled, false);
  assert.deepEqual(await post('evaluate', manifest, 200), result);
  await post('evaluate', { ...manifest, datasetVersion: 'other' }, 409);
  const ref = { evaluationId, subjectId: grant.subjectId };
  const use = { ...ref, requestId: randomUUID(), revision: 1, approvalRef: randomUUID() };
  // A successful evaluation alone may write a report, never select a version.
  // Verify both the public read and the persisted manifest before any approval.
  const pending = await post('evaluation-status', ref, 200);
  assert.deepEqual(pending.current, baseline);
  assert.equal(pending.revision, 1);
  assert.equal(pending.exportEnabled, false);
  for (const action of ['train', 'export', 'publish', 'rollout']) await post(action, ref, 404);
  await post('select', { ...use, approvalRef: undefined }, 400);
  const persisted = (
    await store.pool.query(
      `SELECT manifest, report, selected,
      (SELECT count(*)::int FROM team_eval_actions WHERE evaluation_id=$1) AS actions
     FROM team_evaluations WHERE id=$1`,
      [evaluationId]
    )
  ).rows[0];
  assert.deepEqual(persisted, { manifest, report: result, selected: false, actions: 0 });
  const selected = await post('select', use, 200);
  assert.deepEqual(selected.current, manifest.candidate);
  assert.deepEqual(await post('select', use, 200), selected);
  await post('select', { ...use, requestId: randomUUID() }, 409);
  const restore = { ...use, revision: 2, requestId: randomUUID(), approvalRef: randomUUID() };
  await post('rollback', { ...restore, approvalRef: undefined }, 400);
  await post('rollback', { ...restore, revision: 1 }, 409);
  const rolledBack = await post('rollback', restore, 200);
  assert.deepEqual(rolledBack.current, baseline);
  assert.deepEqual(await post('rollback', restore, 200), rolledBack);
  // A replay returns its historical receipt. It cannot undo the rollback.
  assert.deepEqual(await post('select', use, 200), selected);
  assert.deepEqual(await post('evaluation-status', ref, 200), rolledBack);
  const regressed = {
    ...manifest,
    evaluationId: randomUUID(),
    samples: manifest.samples.map((s) => (s.split === 'blind' ? { ...s, candidate: 'not_run' } : s)),
  };
  const regressionReport = await post('evaluate', regressed, 200);
  assert.equal(regressionReport.eligible, false);
  assert.ok(regressionReport.vetoes.includes('incomplete'));
  assert.ok(regressionReport.vetoes.includes('lost_pass'));
  const rotated = {
    ...manifest,
    evaluationId: randomUUID(),
    samples: manifest.samples.map((s) =>
      s.split === 'train'
        ? { ...s, split: 'validation', baseline: 'pass', candidate: 'pass' }
        : s.split === 'validation'
          ? { recordId: s.recordId, split: 'train' }
          : s
    ),
  };
  await post('evaluate', rotated, 409);
  await post('select', { ...use, evaluationId: regressed.evaluationId, requestId: randomUUID() }, 409);
  const vetoes = {};
  for (const key of Object.keys(manifest.checks)) {
    const blockedId = randomUUID();
    const blocked = await post(
      'evaluate',
      { ...manifest, evaluationId: blockedId, checks: { ...manifest.checks, [key]: false } },
      200
    );
    assert.equal(blocked.eligible, false);
    assert.deepEqual(blocked.vetoes, [key]);
    assert.equal(blocked.exportEnabled, false);
    const attempted = { ...use, evaluationId: blockedId, requestId: randomUUID() };
    const response = await post('select', attempted, 409);
    assert.equal(response.code, 'TEAM_SAMPLE_CONFLICT');
    const current = await post('evaluation-status', { ...ref, evaluationId: blockedId }, 200);
    assert.deepEqual(current.current, baseline);
    assert.equal(current.revision, 1);
    vetoes[key] = { eligible: blocked.eligible, selection: response.code, revision: current.revision };
  }
  const active = { ...use, revision: 3, requestId: randomUUID(), approvalRef: randomUUID() };
  await post('select', active, 200);
  // Simulate previously admitted data in this fixture's own temporary DB.
  // Neither a legacy incomplete exchange nor a broken review link can be
  // grandfathered into a new evaluation or keep an old candidate selected.
  const sourceChecks = {};
  for (const scenario of ['legacyIncomplete', 'missingReview', 'alteredContent']) {
    const item = await additional('Check compatibility of an archived export format');
    const probe = {
      ...manifest,
      evaluationId: randomUUID(),
      samples: manifest.samples.map((s) =>
        s.split === 'validation' ? { ...s, recordId: item.recordId } : s
      ),
    };
    const reference = { ...ref, evaluationId: probe.evaluationId };
    const choose = { ...use, ...reference, requestId: randomUUID(), approvalRef: randomUUID() };
    await post('evaluate', probe, 200);
    await post('select', choose, 200);
    if (scenario === 'missingReview') {
      await store.pool.query('UPDATE team_training_samples SET review_ref=$2 WHERE id=$1', [
        item.recordId,
        randomUUID(),
      ]);
    } else {
      const role = scenario === 'legacyIncomplete' ? 'user' : 'assistant';
      const sample = { ...item.sample, messages: [...item.sample.messages, { role, content: 'Late text' }] };
      await store.pool.query('UPDATE team_training_samples SET payload=$2 WHERE id=$1', [
        item.recordId,
        sample,
      ]);
      if (scenario === 'legacyIncomplete') {
        const hash = createHash('sha256').update(JSON.stringify(sample)).digest('hex');
        await store.pool.query('UPDATE team_training_reviews SET payload_sha256=$2 WHERE id=$1', [
          item.reviewRef,
          hash,
        ]);
        await store.pool.query('UPDATE team_training_samples SET payload_sha256=$2 WHERE id=$1', [
          item.recordId,
          hash,
        ]);
      }
    }
    const status = await post('evaluation-status', reference, 200);
    assert.equal(status.state, 'withdrawn', scenario);
    assert.deepEqual(status.current, baseline);
    await post('evaluate', { ...probe, evaluationId: randomUUID() }, 403);
    await post('select', choose, 403);
    sourceChecks[scenario] = status.state;
  }
  await post('revoke', { grantId: validation.grantId }, 200);
  const disabled = await post('evaluation-status', ref, 200);
  assert.equal(disabled.state, 'withdrawn');
  assert.deepEqual(disabled.current, baseline);
  await post('select', active, 403);
  await post('evaluate', manifest, 403);
  await post('delete', { grantId: validation.grantId }, 200);
  const stale = await post('evaluation-status', ref, 200);
  assert.equal(stale.state, 'withdrawn');
  assert.equal(stale.erased, 1);
  await store.pool.query("UPDATE team_training_samples SET expires_at=now()-interval '1 day' WHERE id=$1", [
    blind.recordId,
  ]);
  const expiredRef = { grantId: blind.grantId };
  const awaitingCleanup = await post('retention', expiredRef, 200);
  assert.equal(awaitingCleanup.records[0].state, 'pending_erasure');
  assert.equal(awaitingCleanup.records[0].erasedAt, null);
  await store.retention(0);
  const expiredRecord = await post('retention', expiredRef, 200);
  assert.equal(expiredRecord.records[0].state, 'erased');
  assert.equal(expiredRecord.records[0].reason, 'expired');
  assert.ok(expiredRecord.records[0].erasedAt);
  await post('delete', expiredRef, 200);
  assert.deepEqual((await post('retention', expiredRef, 200)).records, expiredRecord.records);
  const retained = await post('evaluation-status', ref, 200);
  assert.equal(retained.erased, 2);
  await context.writeArtifactJson('team-evaluation.json', {
    synthetic: true,
    modelInvocations: 0,
    exports: 0,
    copies: { serviceExportEnabled: pending.exportEnabled, outsideFixture: 'not_assessed' },
    automaticSelection: persisted.selected,
    actionsBeforeApproval: persisted.actions,
    versions: { dataset: manifest.datasetVersion, tests: manifest.testVersion, baseline },
    criticalVetoes: vetoes,
    sourceChecks,
    rollbackRevision: rolledBack.revision,
    report: result,
    selected: selected.current,
    rolledBack: rolledBack.current,
    simulatedRegression: regressionReport,
    afterRevocation: disabled.state,
    afterDeletion: stale.erased,
    afterRetention: retained.erased,
    expiry: [awaitingCleanup.records[0].state, expiredRecord.records[0].state],
    expiryReason: expiredRecord.records[0].reason,
    inventoryPages,
    refused: {
      projectOverlap: true,
      foreignSubject: true,
      nearDuplicate: true,
      splitReassignment: true,
      staleSelection: true,
    },
  });
  await post('evaluation-status', { ...ref, subjectId: randomUUID() }, 403);
  return { ref, baseline };
}
