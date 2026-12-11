import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';

const execute = promisify(execFile);
const analyticsUrl = new URL('./analytics.mjs', import.meta.url).href;

async function receiptOrder(locale, ids) {
  // Exercise production admission in separate real ICU locales without a database fixture.
  const source = `
    import { putExperienceBatch } from ${JSON.stringify(analyticsUrl)};
    const ids = ${JSON.stringify(ids)};
    const order = [];
    const transaction = { async query(sql, values) {
      if (sql.startsWith('INSERT INTO experience_event_receipts')) order.push(values[0]);
      return { rowCount: 1, rows: [] };
    } };
    await putExperienceBatch(null, { schemaVersion: 1,
      id: '00000000-0000-4000-8000-000000000001',
      events: ids.map((id, sequence) => ({ id,
        installationId: '00000000-0000-4000-8000-000000000002',
        sessionId: '00000000-0000-4000-8000-000000000003',
        name: 'client.started', sequence, occurredAt: '2026-11-11T00:00:00Z',
        appVersion: '2.10.0', platform: 'linux', properties: {} })) }, transaction);
    console.log(JSON.stringify({ locale: Intl.DateTimeFormat().resolvedOptions().locale, order }));
  `;
  const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', source], {
    env: { ...process.env, LANG: locale, LC_ALL: locale }, timeout: 5_000, maxBuffer: 4096,
  });
  return JSON.parse(stdout);
}

test('overlapping UUID receipts use the same lock order across actual English and Danish runtimes', async () => {
  const ids = ['aa000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001'];
  const english = await receiptOrder('en_US.UTF-8', ids);
  const danish = await receiptOrder('da_DK.UTF-8', ids);
  assert.match(english.locale, /^en/);
  assert.match(danish.locale, /^da/);
  assert.deepEqual(english.order, danish.order);
});

test('lock ordering follows UUID identity while preserving the original event payload spelling', async () => {
  const first = 'aa000000-0000-4000-8000-000000000001';
  const second = 'b0000000-0000-4000-8000-000000000001';
  const lower = await receiptOrder('en_US.UTF-8', [second, first]);
  const mixed = await receiptOrder('da_DK.UTF-8', [second.toUpperCase(), first]);
  assert.deepEqual(mixed.order.map(id => id.toLowerCase()), lower.order);
  assert.ok(mixed.order.includes(second.toUpperCase()), 'Receipt digest inputs retain their original spelling');
});
