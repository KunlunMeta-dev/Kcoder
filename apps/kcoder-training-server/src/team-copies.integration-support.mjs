import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';

export async function verifyCopyWindows(post, { grantId, recordId }, otherRecord) {
  const registration = {
    grantId,
    recordId,
    copyId: randomUUID(),
    requestId: randomUUID(),
    evidenceRef: randomUUID(),
    kind: 'dataset',
    recipientRef: randomUUID(),
    datasetRef: randomUUID(),
    datasetVersion: 'v1',
  };
  await post('copy-register', { ...registration, recordId: otherRecord }, 403);
  const first = await post('copy-register', registration, 200);
  const query = { grantId, copyId: first.copyId };
  const action = (revision) => ({
    ...query,
    revision,
    state: revision % 2 ? 'deletion_requested' : 'unverified',
    requestId: randomUUID(),
    evidenceRef: randomUUID(),
  });
  await post('copy-disposition', { ...action(1), evidenceRef: registration.evidenceRef }, 409);
  for (let i = 1; i <= 50; i++) {
    const next = {
      ...registration,
      copyId: randomUUID(),
      requestId: randomUUID(),
      evidenceRef: randomUUID(),
      datasetVersion: 'v' + (i + 1),
    };
    await post('copy-register', next, 200);
    assert.equal((await post('copy-disposition', action(i), 200)).revision, i + 1);
  }
  const head = await post('retention', { grantId }, 200);
  assert.equal(head.copies.length, 50);
  assert.equal(head.moreCopies, true);
  const tail = await post('retention', { grantId, afterCopyId: head.copies.at(-1).copyId }, 200);
  assert.equal(tail.moreCopies, false);
  const ids = new Set([...head.copies, ...tail.copies].map((row) => row.copyId));
  assert.equal(ids.size, 51);
  const history = await post('copy-history', query, 200);
  assert.equal(history.more, true);
  assert.equal(history.events.length, 50);
  const rest = await post('copy-history', { ...query, afterRevision: history.events.at(-1).revision }, 200);
  assert.equal(rest.more, false);
  assert.deepEqual(
    rest.events.map((event) => event.revision),
    [51]
  );
  return { copies: ids.size, events: history.events.length + rest.events.length };
}

// Exercise only invented references. No endpoint exports a record or contacts a recipient.
export async function registerFixtureCopy({ post, grantId, recordId, uploadToken }) {
  const ref = { grantId };
  const first = await post('retention', ref, 200);
  assert.equal(first.state, 'active');
  assert.equal(first.exportEnabled, false);
  assert.equal(first.outsideInventory, 'unknown');
  assert.deepEqual(first.copies, []);
  assert.equal(first.records.length, 1);
  assert.equal(first.records[0].recordId, recordId);
  assert.equal(first.records[0].state, 'retained');
  assert.equal(first.policy.retentionDays, 1);
  assert.equal(first.policy.region, 'fixture');
  assert.ok(first.records[0].expiresAt <= first.expiresAt);
  const copyId = randomUUID();
  const register = {
    grantId,
    copyId,
    recordId,
    kind: 'export',
    requestId: randomUUID(),
    evidenceRef: randomUUID(),
    recipientRef: randomUUID(),
    datasetRef: randomUUID(),
    datasetVersion: 'fixture.1',
  };
  for (const op of ['retention', 'copy-register', 'copy-disposition', 'copy-history'])
    await post(op, register, 401, uploadToken);
  await post('copy-register', { ...register, recordId: randomUUID() }, 403);
  await post('copy-register', { ...register, body: 'Synthetic fixture' }, 400);
  const [created, replay] = await Promise.all([
    post('copy-register', register, 200),
    post('copy-register', register, 200),
  ]);
  assert.deepEqual(created, replay);
  assert.equal(created.state, 'unverified');
  assert.equal(created.revision, 1);
  assert.equal(created.exportEnabled, false);
  await post('copy-register', { ...register, datasetVersion: 'different' }, 409);
  await post('copy-register', { ...register, requestId: randomUUID(), copyId: randomUUID() }, 409);
  const report = await post('retention', ref, 200);
  assert.equal(report.copies.length, 1);
  assert.equal(report.copies[0].datasetVersion, register.datasetVersion);
  assert.equal(report.copies[0].state, 'unverified');
  assert.equal(report.copies[0].recordId, recordId);
  assert.equal(report.copies[0].recipientRef, register.recipientRef);
  assert.equal(report.copies[0].kind, 'export');
  const tail = await post('retention', { ...ref, afterRecordId: recordId, afterCopyId: copyId }, 200);
  assert.deepEqual(tail.records, []);
  assert.deepEqual(tail.copies, []);
  return {
    afterRevocation: async () => {
      const revoked = await post('retention', ref, 200);
      assert.equal(revoked.state, 'revoked');
      assert.equal(revoked.records[0].state, 'retained');
      assert.ok(revoked.revokedAt && !revoked.deletedAt);
      assert.equal(revoked.copies[0].state, 'unverified');
    },
    afterDeletion: async (context) => {
      const query = { grantId, copyId };
      const deleted = await post('retention', ref, 200);
      assert.equal(deleted.state, 'deleted');
      assert.equal(deleted.records[0].state, 'erased');
      assert.equal(deleted.records[0].reason, 'requested');
      assert.ok(deleted.revokedAt && deleted.deletedAt && deleted.records[0].erasedAt);
      assert.equal(deleted.copies[0].state, 'unverified');
      assert.deepEqual(await post('copy-register', register, 200), created);
      const request = {
        ...query,
        requestId: randomUUID(),
        revision: 1,
        state: 'deletion_requested',
        evidenceRef: randomUUID(),
      };
      await post('copy-disposition', { ...request, requestId: register.requestId }, 409);
      const pending = await post('copy-disposition', request, 200);
      assert.equal(pending.revision, 2);
      await post('copy-disposition', { ...request, requestId: randomUUID() }, 409);
      await post('copy-disposition', { ...request, state: 'deleted_reported' }, 409);
      const hold = {
        ...query,
        requestId: randomUUID(),
        revision: 2,
        state: 'retained',
        evidenceRef: randomUUID(),
        basis: 'legal',
        retainUntil: new Date(Date.now() + 86400000).toISOString(),
      };
      await post('copy-disposition', { ...hold, retainUntil: '2020-01-01T00:00:00.000Z' }, 400);
      const retained = await post('copy-disposition', hold, 200);
      assert.equal(retained.revision, 3);
      const interim = await post('retention', ref, 200);
      assert.equal(interim.copies[0].basis, 'legal');
      assert.equal(interim.copies[0].retainUntil, hold.retainUntil);
      const finish = {
        ...query,
        requestId: randomUUID(),
        revision: 3,
        state: 'deleted_reported',
        evidenceRef: randomUUID(),
      };
      const done = await post('copy-disposition', finish, 200);
      assert.equal(done.state, 'deleted_reported');
      assert.deepEqual(await post('copy-disposition', request, 200), pending);
      assert.deepEqual(await post('copy-disposition', finish, 200), done);
      const history = await post('copy-history', query, 200);
      assert.deepEqual(history.events, [created, pending, retained, done]);
      assert.deepEqual((await post('copy-history', { ...query, afterRevision: 2 }, 200)).events, [
        retained,
        done,
      ]);
      // An old backup may be discovered after the service erased its payload.
      const backup = {
        ...register,
        copyId: randomUUID(),
        requestId: randomUUID(),
        kind: 'backup',
        recipientRef: randomUUID(),
        evidenceRef: randomUUID(),
      };
      const late = await post('copy-register', backup, 200);
      assert.equal(late.state, 'unverified');
      const final = await post('retention', ref, 200);
      assert.equal(final.copies.length, 2);
      assert.equal(final.copies.find((row) => row.copyId === copyId).state, 'deleted_reported');
      assert.equal(final.copies.find((row) => row.copyId === backup.copyId).state, 'unverified');
      assert.equal(final.outsideInventory, 'unknown');
      assert.equal(final.exportEnabled, false);
      assert.equal(final.records[0].state, 'erased');
      for (const page of [first, deleted, history, final])
        assert.doesNotMatch(
          JSON.stringify(page),
          /Synthetic|payload|messages|uploadToken|consentRef|subjectId|contact|sha256|kct_v1_|kcu_v1_/i
        );
      await context.writeArtifactJson('team-retention.json', {
        synthetic: true,
        transmitted: 0,
        models: 0,
        exports: 0,
        outsideInventory: final.outsideInventory,
        states: [first.records[0].state, final.records[0].state],
        reason: final.records[0].reason,
        events: history.events.map(({ state, revision, basis }) => ({ state, revision, basis })),
        copies: final.copies.map(({ kind, state }) => ({ kind, state })),
        disabledExport: !final.exportEnabled,
        identicalConcurrentReceipts: true,
        staleRevisionRefused: true,
      });
      return { register, finish, history, final };
    },
  };
}
