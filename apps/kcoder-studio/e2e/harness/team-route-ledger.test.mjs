import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { auditTeamRouteLedger } from './team-route-ledger.mjs';

function example() {
  const tests = ['fixed', 'quality'].map((requested, index) => ({
    requested,
    actual: index ? 'automatic' : 'manual',
    model: index ? 'second' : 'first',
    attemptId: 'attempt-' + index,
    attempts: 1,
    correct: true,
    startedAt: 1700000000000 + index * 10000,
    elapsedMs: 600,
    usage: index ? { inputTokens: 12, outputTokens: 10 } : null,
    priceVersion: 'test-' + index,
    currency: 'USD',
    estimate: index ? 0 : null,
    verifiedCharge: null,
    state: 'waiting_review',
    qualityReportId: 'quality-' + index,
  }));
  const pair = Buffer.from(
    JSON.stringify({
      kind: 'kcoder-team-route-pair-v1',
      provider: 'pilot',
      taskDigest: '1'.repeat(64),
      tests,
    })
  );
  const ledger = {
    kind: 'kcoder-team-gateway-ledger-v1',
    reportDigest: createHash('sha256').update(pair).digest('hex'),
    provider: 'pilot',
    items: tests.map((t, index) => {
      const cost = index ? 0 : 6;
      const part = (tokens, price, value) => ({
        tokens,
        microsPerMillion: index ? 0 : price,
        charge: index ? 0 : value,
      });
      return {
        attemptId: t.attemptId,
        requestDigest: String(index).repeat(64),
        model: t.model,
        reservedAtMs: t.startedAt + 1,
        settledAtMs: t.startedAt + 550,
        status: 'settled',
        basis: 'actual_usage',
        currency: 'USD',
        priceVersion: t.priceVersion,
        cacheReported: true,
        components: {
          input: part(12, 200000, 3),
          output: part(10, 200000, 2),
          cache_read: part(index ? 0 : 10, 20000, 1),
          cache_write: part(0, 20000, 0),
        },
        debitCount: 1,
        chargedMicros: cost,
        ledgerChangeMicros: -cost,
      };
    }),
  };
  return { pair, ledger };
}
const check = ({ pair, ledger }) => auditTeamRouteLedger(pair, Buffer.from(JSON.stringify(ledger)));

test('matches attempts independently of row order and rounds each token class separately', () => {
  const input = example();
  input.ledger.items.reverse();
  const outcome = check(input);
  assert.equal(outcome.totalMicros, 6);
  assert.deepEqual(
    outcome.rows.map((r) => r.chargedMicros),
    [6, 0]
  );
  assert.equal(outcome.rows[0].estimatedMicros, null);
  assert.equal(outcome.rows[1].estimatedMicros, 0);
  assert.equal(outcome.rows[1].model, 'second');
  assert.equal(outcome.signedReview, false);
});

test('missing, late, ambiguous, duplicate or unrelated charges cannot establish a match', () => {
  for (const change of [
    (x) => x.items.pop(),
    (x) => x.items.push(x.items[1]),
    (x) => (x.items[0].debitCount = 0),
    (x) => (x.items[0].debitCount = 2),
    (x) => (x.items[1].requestDigest = x.items[0].requestDigest),
    (x) => (x.items[1].attemptId = x.items[0].attemptId),
    (x) => (x.items[0].reservedAtMs -= 5),
    (x) => (x.items[0].settledAtMs += 51),
    (x) => (x.items[0].settledAtMs = x.items[0].reservedAtMs - 1),
    (x) => (x.items[1].priceVersion = 'stale'),
    (x) => (x.items[0].currency = 'EUR'),
    (x) => (x.items[0].model = 'other'),
    (x) => (x.reportDigest = 'f'.repeat(64)),
    (x) => (x.provider = 'different'),
  ]) {
    const input = example();
    change(input.ledger);
    assert.throws(() => check(input), /Invalid team gateway ledger/);
  }
});

test('a zero charge still requires usage, cache disclosure and a matching debit', () => {
  for (const change of [
    (x) => (x.status = 'pending'),
    (x) => (x.basis = 'estimated'),
    (x) => (x.cacheReported = false),
    (x) => (x.debitCount = 0),
    (x) => (x.ledgerChangeMicros = -1),
    (x) => (x.chargedMicros = null),
    (x) => (x.components.input.tokens = 11),
    (x) => (x.components.output.microsPerMillion = 100),
    (x) => (x.components.cache_read.tokens = -1),
    (x) => delete x.components.cache_write,
    (x) => (x.components.input.tokens = Number.MAX_SAFE_INTEGER + 1),
  ]) {
    const input = example();
    change(input.ledger.items[1]);
    assert.throws(() => check(input), /Invalid team gateway ledger/);
  }
});

test('a forged subtotal cannot reconcile even when the final debit is changed to match', () => {
  const input = example();
  const row = input.ledger.items[0];
  row.components.cache_read.charge = 0;
  row.chargedMicros -= 1;
  row.ledgerChangeMicros += 1;
  assert.throws(() => check(input), /Invalid team gateway ledger/);
});
