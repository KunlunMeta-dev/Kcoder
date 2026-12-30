// Offline audit of one paired run. This does not query a provider, mutate a
// budget, sign a statement, or turn fixture charges into live evidence.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const maxBytes = 64 * 1024;
function requireEvidence(value) {
  if (!value) throw Error('Invalid team route evidence');
}
const integer = (x, min = 0) => Number.isSafeInteger(x) && x >= min;
const id = (x) =>
  typeof x === 'string' && /^[A-Za-z0-9][a-zA-Z0-9_.:/-]{0,255}$/.test(x) && !x.includes('://');
const plain = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);
function shape(value, fields) {
  requireEvidence(
    plain(value) &&
      Object.keys(value).length === fields.length &&
      fields.every((k) => Object.hasOwn(value, k))
  );
}

export async function readRouteEvidence(path) {
  requireEvidence(typeof path === 'string' && isAbsolute(path));
  const info = await lstat(path);
  requireEvidence(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= maxBytes);
  const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await input.stat();
    requireEvidence(
      opened.isFile() &&
        opened.nlink === 1 &&
        info.ino === opened.ino &&
        info.dev === opened.dev &&
        info.size === opened.size
    );
    const buffer = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await input.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    requireEvidence(offset === opened.size);
    return buffer.subarray(0, offset);
  } finally {
    await input.close();
  }
}

function parse(bytes) {
  requireEvidence(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxBytes);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw Error('Invalid team route evidence');
  }
}

function validateUsage(usage) {
  shape(usage, ['inputTokens', 'outputTokens']);
  requireEvidence(Object.values(usage).every((n) => integer(n, 1) && n <= 4294967295));
}

function validateSample(row, index) {
  shape(row, [
    'attemptId',
    'attempts',
    'requested',
    'actual',
    'model',
    'startedAt',
    'elapsedMs',
    'correct',
    'state',
    'usage',
    'priceVersion',
    'currency',
    'estimate',
    'verifiedCharge',
    'qualityReportId',
  ]);
  requireEvidence(
    id(row.attemptId) &&
      id(row.model) &&
      row.attempts === 1 &&
      row.state === 'waiting_review' &&
      row.correct === true
  );
  requireEvidence(
    row.requested === ['fixed', 'quality'][index] &&
      (row.actual === 'manual' || (index === 1 && row.actual === 'automatic'))
  );
  requireEvidence(
    integer(row.startedAt, 1) &&
      integer(row.elapsedMs) &&
      integer(row.startedAt + row.elapsedMs) &&
      row.startedAt <= Date.now() &&
      row.verifiedCharge === null
  );
  requireEvidence(row.qualityReportId === null || id(row.qualityReportId));
  requireEvidence(
    (row.priceVersion === null && row.currency === null) ||
      (id(row.priceVersion) && typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency))
  );
  if (row.actual === 'automatic') requireEvidence(row.priceVersion !== null && row.qualityReportId !== null);
  if (row.usage !== null) validateUsage(row.usage);
  requireEvidence(
    row.estimate === null || (row.usage !== null && row.priceVersion !== null && integer(row.estimate))
  );
}

function readStatement(approval, report, reportDigest) {
  const { statement, signature, publicKey } = approval;
  requireEvidence(Buffer.isBuffer(statement) && statement.length > 0 && statement.length <= maxBytes);
  requireEvidence(Buffer.isBuffer(signature) && signature.length === 64);
  requireEvidence(
    (Buffer.isBuffer(publicKey) || typeof publicKey === 'string') &&
      publicKey.length <= 4096 &&
      /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\s*$/.test(
        publicKey.toString()
      )
  );
  const issuer = createPublicKey(publicKey);
  requireEvidence(issuer.asymmetricKeyType === 'ed25519' && verify(null, statement, issuer, signature));
  const invoice = parse(statement);
  shape(invoice, ['kind', 'reportDigest', 'provider', 'issuedAt', 'items']);
  requireEvidence(
    invoice.kind === 'kcoder-team-route-charges-v1' &&
      invoice.reportDigest === reportDigest &&
      invoice.provider === report.provider &&
      integer(invoice.issuedAt, 1) &&
      invoice.issuedAt <= Date.now() &&
      Array.isArray(invoice.items) &&
      invoice.items.length > 0 &&
      invoice.items.length <= 2
  );
  const seen = new Set(),
    charges = new Map();
  for (const line of invoice.items) {
    shape(line, ['chargeId', 'attemptId', 'model', 'usage', 'currency', 'priceVersion', 'chargedMicros']);
    const row = report.tests.find((r) => r.attemptId === line.attemptId);
    requireEvidence(row && id(line.chargeId) && !charges.has(row.attemptId) && !seen.has(line.chargeId));
    requireEvidence(
      invoice.issuedAt >= row.startedAt + row.elapsedMs &&
        row.priceVersion !== null &&
        line.priceVersion === row.priceVersion &&
        line.model === row.model &&
        line.currency === row.currency &&
        integer(line.chargedMicros)
    );
    validateUsage(line.usage);
    if (row.usage !== null)
      requireEvidence(
        row.usage.inputTokens === line.usage.inputTokens && row.usage.outputTokens === line.usage.outputTokens
      );
    seen.add(line.chargeId);
    charges.set(row.attemptId, line);
  }
  return charges;
}

export function inspectTeamRoutePair(bytes, approval) {
  const report = parse(bytes);
  shape(report, ['kind', 'provider', 'taskDigest', 'tests']);
  requireEvidence(
    report.kind === 'kcoder-team-route-pair-v1' &&
      id(report.provider) &&
      typeof report.taskDigest === 'string' &&
      /^[a-f0-9]{64}$/.test(report.taskDigest)
  );
  requireEvidence(Array.isArray(report.tests) && report.tests.length === 2);
  report.tests.forEach(validateSample);
  const [first, last] = report.tests;
  const automatic = last.actual === 'automatic';
  const changedModel = first.model !== last.model;
  requireEvidence(first.attemptId !== last.attemptId && first.startedAt + first.elapsedMs <= last.startedAt);
  requireEvidence(!changedModel || automatic);
  requireEvidence(!automatic || (first.qualityReportId !== null && first.priceVersion !== null));
  requireEvidence(!first.currency || !last.currency || first.currency === last.currency);
  const reportDigest = createHash('sha256').update(bytes).digest('hex');
  const charges = approval === undefined ? new Map() : readStatement(approval, report, reportDigest);
  const rows = report.tests.map((row) => {
    const charge = charges.get(row.attemptId);
    return {
      requested: row.requested,
      actual: row.actual,
      model: row.model,
      correct: row.correct,
      elapsedMs: row.elapsedMs,
      observedUsage: row.usage,
      statementUsage: charge?.usage ?? null,
      estimatedMicros: row.estimate,
      reviewedChargeMicros: charge?.chargedMicros ?? null,
    };
  });
  const totalMicros = charges.size === 2 ? rows[0].reviewedChargeMicros + rows[1].reviewedChargeMicros : null;
  requireEvidence(totalMicros === null || integer(totalMicros));
  return {
    reportDigest,
    automatic,
    changedModel,
    currency: first.currency ?? last.currency,
    rows,
    covered: charges.size,
    totalMicros,
    complete: automatic && changedModel && charges.size === 2,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    requireEvidence(args.length === 1 || args.length === 4);
    const [data, statement, signature, publicKey] = await Promise.all(args.map(readRouteEvidence));
    const result = inspectTeamRoutePair(data, statement ? { statement, signature, publicKey } : undefined);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (!result.complete) process.exitCode = 2;
  } catch {
    process.stderr.write(
      'Unable to verify team route evidence. Expected absolute paths: report [statement signature reviewer-public-key].\n'
    );
    process.exitCode = 1;
  }
}
