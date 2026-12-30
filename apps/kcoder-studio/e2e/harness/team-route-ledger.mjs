// Recompute an authorized, read-only export. Arithmetic and identity checks
// cannot authenticate a file's origin or grant approval to spend a budget.
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { inspectTeamRoutePair, readRouteEvidence } from './team-route-evidence.mjs';

const categories = ['input', 'output', 'cache_read', 'cache_write'];
const digest = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
function requireMatch(condition) {
  if (!condition) throw new Error('Invalid team gateway ledger');
}

function shape(value, fields) {
  requireMatch(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === fields.length &&
      fields.every((k) => Object.hasOwn(value, k))
  );
}

function decode(bytes) {
  try {
    requireMatch(Buffer.isBuffer(bytes) && bytes.length <= 65536);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid team gateway ledger');
  }
}

function reconcile(attempt, item) {
  shape(item, [
    'requestDigest',
    'attemptId',
    'model',
    'reservedAtMs',
    'settledAtMs',
    'status',
    'basis',
    'currency',
    'priceVersion',
    'cacheReported',
    'components',
    'chargedMicros',
    'debitCount',
    'ledgerChangeMicros',
  ]);
  requireMatch(
    item.model === attempt.model &&
      item.priceVersion === attempt.priceVersion &&
      item.currency === attempt.currency &&
      digest(item.requestDigest)
  );
  requireMatch(
    count(item.reservedAtMs) &&
      count(item.settledAtMs) &&
      item.reservedAtMs >= attempt.startedAt &&
      item.reservedAtMs <= item.settledAtMs &&
      item.settledAtMs <= attempt.startedAt + attempt.elapsedMs &&
      item.settledAtMs <= Date.now()
  );
  requireMatch(
    item.status === 'settled' &&
      item.basis === 'actual_usage' &&
      item.cacheReported === true &&
      item.debitCount === 1 &&
      count(item.chargedMicros) &&
      item.ledgerChangeMicros === -item.chargedMicros
  );

  shape(item.components, categories);
  let total = 0n;
  for (const part of categories) {
    const line = item.components[part];
    shape(line, ['tokens', 'microsPerMillion', 'charge']);
    requireMatch(count(line.tokens) && count(line.microsPerMillion) && count(line.charge));
    const cost = (BigInt(line.tokens) * BigInt(line.microsPerMillion) + 999999n) / 1000000n;
    requireMatch(cost === BigInt(line.charge));
    total += cost;
  }
  requireMatch(total === BigInt(item.chargedMicros));
  const { input, output } = item.components;
  requireMatch(input.tokens > 0 && output.tokens > 0);
  // KCoder omits usage when cache accounting is ambiguous. Keep it unknown.
  if (attempt.usage !== null) {
    requireMatch(input.tokens === attempt.usage.inputTokens && output.tokens === attempt.usage.outputTokens);
  }
  return {
    requested: attempt.requested,
    actual: attempt.actual,
    model: attempt.model,
    elapsedMs: attempt.elapsedMs,
    estimatedMicros: attempt.estimate,
    chargedMicros: item.chargedMicros,
  };
}

export function auditTeamRouteLedger(reportBytes, ledgerBytes) {
  const sample = inspectTeamRoutePair(reportBytes);
  const report = decode(reportBytes);
  const ledger = decode(ledgerBytes);
  shape(ledger, ['kind', 'provider', 'reportDigest', 'items']);
  requireMatch(
    sample.automatic &&
      sample.changedModel &&
      ledger.kind === 'kcoder-team-gateway-ledger-v1' &&
      ledger.provider === report.provider &&
      ledger.reportDigest === sample.reportDigest
  );
  requireMatch(
    Array.isArray(ledger.items) &&
      ledger.items.length === 2 &&
      new Set(ledger.items.map((row) => row?.requestDigest)).size === 2
  );
  const rows = report.tests.map((attempt) => {
    const items = ledger.items.filter((entry) => entry?.attemptId === attempt.attemptId);
    requireMatch(items.length === 1);
    return reconcile(attempt, items[0]);
  });
  const totalMicros = rows[0].chargedMicros + rows[1].chargedMicros;
  requireMatch(count(totalMicros));
  return {
    reportDigest: sample.reportDigest,
    currency: sample.currency,
    rows,
    totalMicros,
    matched: rows.length,
    signedReview: false,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    requireMatch(process.argv.length === 4);
    const [report, ledger] = await Promise.all(process.argv.slice(2).map(readRouteEvidence));
    process.stdout.write(JSON.stringify(auditTeamRouteLedger(report, ledger), null, 2) + '\n');
  } catch {
    process.stderr.write(
      'Cannot reconcile gateway ledger. Supply absolute paths to the report and ledger.\n'
    );
    process.exitCode = 1;
  }
}
