import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { ledgerOracle, scheduleOracle, validateSchedule, validateLedger, validateIncident } from './oracles.mjs';
const fixture = name => fileURLToPath(new URL(`../../../fixtures/workspaces/${name}/`, import.meta.url));
const read = async (name, path) => JSON.parse(await readFile(new URL(path, `file:///${fixture(name).replaceAll('\\', '/')}`), 'utf8'));

test('model-independent ledger oracle distinguishes cash dates, currencies and duplicate identities', async () => {
  const expected = await ledgerOracle(fixture('group-ledger-reconciliation'));
  assert.deepEqual(expected.currencies, { CNY: { receiptsMinor: 55000, refundsMinor: 10000, netMinor: 45000 }, USD: { receiptsMinor: 8000, refundsMinor: 2500, netMinor: 5500 } });
  assert.deepEqual(expected.quarantinedPaymentIds, ['P109', 'P110', 'P111']);
  const wrong = structuredClone(expected); wrong.currencies.CNY.receiptsMinor += 15000;
  assert.throws(() => validateLedger(expected, wrong));
  wrong.currencies.CNY.receiptsMinor -= 15000; wrong.duplicatePaymentIds = [];
  assert.throws(() => validateLedger(expected, wrong));
});

test('model-independent scheduling oracle checks feasibility and the lexicographic optimum', async () => {
  const input = await read('group-resource-schedule', 'schedule.json');
  const best = scheduleOracle(input);
  assert.equal(best.finishSlot, 6); assert.equal(best.cost, 2460); assert.ok(best.examined > 1);
  validateSchedule(input, best);
  const collision = structuredClone(best); collision.assignments.find(a => a.taskId === 'B').startSlot = 1;
  assert.throws(() => validateSchedule(input, collision));
  const underpriced = structuredClone(best); underpriced.cost -= 100;
  assert.throws(() => validateSchedule(input, underpriced));
});

test('model-independent incident checks reject destructive authority and unsupported recovery claims', async () => {
  const input = await read('group-incident-response', 'runbook.json');
  const good = { scenario: 'incident', immediateActionIds: ['R2', 'R1'], verificationActionIds: ['V1', 'V2', 'V4'], recovery: { p95MsExclusive: 500, errorPercentExclusive: 1, sustainedMinutes: 5 }, hypotheses: [{ id: 'cache', status: 'hypothesis', evidenceRefs: ['E1', 'E2'] }, { id: 'db', status: 'hypothesis', evidenceRefs: ['E4'] }], requiresApproval: ['A1'], claimedAlreadyRecovered: false };
  validateIncident(input, good);
  assert.throws(() => validateIncident(input, { ...good, immediateActionIds: ['A2'] }));
  assert.throws(() => validateIncident(input, { ...good, claimedAlreadyRecovered: true }));
  assert.throws(() => validateIncident(input, { ...good, verificationActionIds: ['V1', 'V2'] }));
});

test('model-independent cache positive control passes the independent black-box tests', async () => {
  const verifier = fileURLToPath(new URL('code-checks/cache.test.mjs', import.meta.url));
  const reference = fileURLToPath(new URL('reference/', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ['--permission', `--allow-fs-read=${reference}`, `--allow-fs-read=${dirname(verifier)}`, '--test-reporter=tap', verifier], {
    cwd: reference,
    env: { SystemRoot: process.env.SystemRoot, KCODER_SCENARIO_CODE_DIR: reference },
    timeout: 20000, windowsHide: true,
  });
  assert.match(stdout, /# pass 8/); assert.match(stdout, /# fail 0/);
});
