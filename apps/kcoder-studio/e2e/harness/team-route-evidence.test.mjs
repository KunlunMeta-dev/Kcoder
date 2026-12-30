import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectTeamRoutePair, readRouteEvidence } from './team-route-evidence.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const trusted = publicKey.export({ format: 'pem', type: 'spki' });
const bytes = (value) => Buffer.from(JSON.stringify(value));
const digest = (value) => createHash('sha256').update(value).digest('hex');

test('offline command returns incomplete without receipts, complete for a verified pair and fails closed otherwise', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-route-cli-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const args = ['report', 'statement', 'signature', 'public'].map((name) => join(root, name));
  const { report, invoice } = example();
  const files = [bytes(report), bytes(invoice), sign(null, bytes(invoice), privateKey), trusted];
  await Promise.all(files.map((data, i) => writeFile(args[i], data, { flag: 'wx', mode: 0o600 })));
  const program = fileURLToPath(new URL('./team-route-evidence.mjs', import.meta.url));
  const inspect = (count = 4) =>
    spawnSync(process.execPath, [program, ...args.slice(0, count)], {
      encoding: 'utf8',
      cwd: root,
      env: {},
      timeout: 10000,
      maxBuffer: 32768,
    });
  const incomplete = inspect(1);
  assert.equal(incomplete.status, 2);
  assert.equal(JSON.parse(incomplete.stdout).covered, 0);
  const complete = inspect();
  assert.equal(complete.status, 0);
  assert.equal(JSON.parse(complete.stdout).totalMicros, 90);
  await writeFile(args[1], 'invalid statement with synthetic-private-content');
  const invalid = inspect();
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.doesNotMatch(invalid.stderr, /synthetic-private-content/);
});

function example() {
  const report = {
    kind: 'kcoder-team-route-pair-v1',
    provider: 'private-deployment',
    taskDigest: '0'.repeat(64),
    tests: ['fixed', 'quality'].map((requested, i) => ({
      requested,
      actual: i ? 'automatic' : 'manual',
      model: i ? 'fast' : 'source',
      attemptId: 'try-' + i,
      attempts: 1,
      correct: true,
      elapsedMs: 1750 + i,
      startedAt: 1700000000000 + i * 10000,
      usage: { inputTokens: 100, outputTokens: 11 },
      priceVersion: 'price-v1',
      currency: 'USD',
      estimate: i ? 74 : 122,
      verifiedCharge: null,
      state: 'waiting_review',
      qualityReportId: 'quality-001',
    })),
  };
  const invoice = {
    kind: 'kcoder-team-route-charges-v1',
    reportDigest: digest(bytes(report)),
    provider: report.provider,
    issuedAt: 1700000020000,
    items: report.tests.map(({ attemptId, model, usage, currency, priceVersion }, i) => ({
      attemptId,
      model,
      usage,
      currency,
      priceVersion,
      chargeId: 'statement-' + i,
      chargedMicros: i ? 90 : 0,
    })),
  };
  return { report, invoice };
}
function verify(report, invoice, signer = privateKey) {
  return inspectTeamRoutePair(bytes(report), {
    statement: bytes(invoice),
    signature: sign(null, bytes(invoice), signer),
    publicKey: trusted,
  });
}

test('no statement cannot turn an estimate into a payment or a same-model decision into a switch', () => {
  const { report } = example();
  const summary = inspectTeamRoutePair(bytes(report));
  assert.equal(summary.changedModel, true);
  assert.equal(summary.complete, false);
  assert.deepEqual(
    summary.rows.map((r) => r.reviewedChargeMicros),
    [null, null]
  );
  assert.equal(summary.totalMicros, null);
  for (const row of report.tests)
    Object.assign(row, {
      priceVersion: null,
      currency: null,
      usage: null,
      estimate: null,
      qualityReportId: null,
      actual: 'manual',
      model: 'source',
    });
  const fallback = inspectTeamRoutePair(bytes(report));
  assert.equal(fallback.automatic, false);
  assert.equal(fallback.changedModel, false);
  assert.ok(fallback.rows.every((r) => r.correct && r.estimatedMicros === null));
});

test('a detached statement binds exact original evidence, records genuine zeroes and keeps overruns', () => {
  const { report, invoice } = example();
  const verified = verify(report, invoice);
  assert.equal(verified.complete, true);
  assert.equal(verified.totalMicros, 90);
  assert.deepEqual(
    verified.rows.map((r) => r.reviewedChargeMicros),
    [0, 90]
  );
  assert.deepEqual(
    verified.rows.map((r) => r.estimatedMicros),
    [122, 74]
  );
  assert.deepEqual(verify(report, invoice), verified);
  invoice.items.reverse();
  assert.deepEqual(verify(report, invoice), verified);
  invoice.items.pop();
  const partial = verify(report, invoice);
  assert.equal(partial.complete, false);
  assert.equal(partial.totalMicros, null);
  assert.deepEqual(
    partial.rows.map((r) => r.reviewedChargeMicros),
    [null, 90]
  );
});

test('an operator cannot silently substitute another run, trust key, or public pricing basis', () => {
  const { report, invoice } = example();
  assert.throws(() => verify(report, invoice, generateKeyPairSync('ed25519').privateKey));
  assert.throws(() =>
    inspectTeamRoutePair(bytes(report), { statement: bytes(invoice), signature: Buffer.alloc(64) })
  );
  report.taskDigest = '1'.repeat(64);
  assert.throws(() => verify(report, invoice));
  invoice.reportDigest = digest(bytes(report));
  for (const attributes of [
    { provider: 'another' },
    { issuedAt: 1500 },
    { issuedAt: Number.MAX_SAFE_INTEGER },
    { unknown: 'unsafe' },
  ])
    assert.throws(() => verify(report, { ...invoice, ...attributes }));
  for (const changes of [
    { attemptId: 'other' },
    { attemptId: 'try-0' },
    { model: 'other' },
    { priceVersion: 'wrong' },
    { currency: 'EUR' },
    { chargedMicros: null },
    { chargedMicros: -1 },
    { chargedMicros: 0.3 },
    { chargedMicros: Number.MAX_SAFE_INTEGER + 1 },
    { usage: { inputTokens: 101, outputTokens: 11 } },
    { chargeId: 'statement-0' },
    { chargeId: '' },
    { extra: 'secret' },
  ]) {
    const altered = structuredClone(invoice);
    Object.assign(altered.items[1], changes);
    assert.throws(() => verify(report, altered));
  }
});

test('unsettled, cross-currency and duplicate attempts can never produce a complete comparison', () => {
  const { report, invoice } = example();
  for (const changed of [
    { attemptId: 'try-0' },
    { verifiedCharge: 0 },
    { attempts: 2 },
    { correct: false },
    { state: 'running' },
    { currency: 'EUR' },
    { usage: null, estimate: 300 },
    { qualityReportId: null },
  ]) {
    const altered = structuredClone(report);
    Object.assign(altered.tests[1], changed);
    assert.throws(() => inspectTeamRoutePair(bytes(altered)));
  }
  report.tests[1].model = 'source';
  invoice.items[1].model = 'source';
  invoice.reportDigest = digest(bytes(report));
  const same = verify(report, invoice);
  assert.equal(same.automatic, true);
  assert.equal(same.changedModel, false);
  assert.equal(same.complete, false);
});

test('the read-only local verifier uses bounded ordinary files and never rewrites the source', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-pair-check-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const file = join(root, 'report.json');
  const { report } = example();
  await writeFile(file, bytes(report));
  assert.deepEqual(await readRouteEvidence(file), bytes(report));
  await writeFile(file, Buffer.alloc(65537));
  await assert.rejects(readRouteEvidence(file));
  await assert.rejects(readRouteEvidence(root));
  await assert.rejects(readRouteEvidence('./report.json'));
  if (process.platform !== 'win32') {
    const link = join(root, 'symlink');
    await writeFile(file, bytes(report));
    await symlink(file, link);
    await assert.rejects(readRouteEvidence(link));
  }
});
