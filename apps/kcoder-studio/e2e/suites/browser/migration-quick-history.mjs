import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

export async function exerciseQuickHistory({ page, profile, model, context }) {
  const panel = page.getByTestId('migration-quick-history');
  await panel.waitFor();
  assert.equal(await page.getByTestId('migration-mode-plugins').count(), 0);
  await page.getByTestId('migration-quick-start').click();
  await panel.filter({ has: page.getByTestId('migration-quick-row') }).waitFor();
  await page.getByTestId('migration-quick-pause').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="migration-quick-history"]')?.dataset.phase === 'paused');
  await page.getByTestId('migration-quick-start').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="migration-quick-history"]')?.dataset.phase === 'complete', null, { timeout: 120000 });
  const progress = await page.getByTestId('migration-quick-progress').innerText();
  const failedRows = async () => panel.locator('[data-migration-status="failed"]').evaluateAll(rows =>
    rows.map(row => row.getAttribute('data-error-code')?.match(/^[a-z0-9_]{1,100}$/)?.[0] ?? 'unknown'));
  const errors = await failedRows();
  if (!progress.includes('需检查 0')) {
    const next = panel.getByRole('button', { name: '下一页', exact: true });
    if (await next.isEnabled()) {
      await next.click();
      errors.push(...await failedRows());
    }
  }
  await context.writeArtifactJson('quick-history-progress.json', { progress, errors });
  assert.deepEqual(errors, []);
  assert.ok(progress.includes('已导入 15') && progress.includes('需检查 0'), progress);
  assert.equal(await page.getByTestId('migration-quick-row').count(), 10);
  const native = async () => {
    const root = resolve(profile, 'projects'), result = [];
    for (const directory of await readdir(root, { withFileTypes: true })) if (directory.isDirectory())
      for (const name of await readdir(resolve(root, directory.name))) if (/^(?:[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|[a-zA-Z0-9]{5})\.jsonl$/.test(name)) result.push(`${directory.name}/${name}`);
    return result.sort();
  };
  const before = await native(); assert.equal(before.length, 15);
  await panel.getByRole('button', { name: '下一页', exact: true }).click();
  assert.equal(await page.getByTestId('migration-quick-row').count(), 5);
  await page.getByTestId('migration-quick-start').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="migration-quick-history"]')?.dataset.phase === 'complete', null, { timeout: 120000 });
  assert.deepEqual(await native(), before, 'Repeating the same import must reuse Native sessions');
  const repeated = await panel.getByTestId('migration-quick-progress').innerText();
  assert.ok(repeated.includes('已导入 15') && repeated.includes('需检查 0'), repeated);
  const row = panel.getByTestId('migration-quick-row').filter({ hasText: 'Owned conversation' }).first();
  await row.getByRole('button', { name: '打开会话', exact: true }).click();
  const history = page.getByTestId('imported-conversation-history');
  await history.getByTestId('historical-record').filter({ hasText: 'Owned response.' }).waitFor();
  const search = history.getByTestId('historical-search');
  const original = await search.getByRole('textbox').elementHandle();
  try {
    await search.getByRole('textbox').fill('Owned response');
    await search.getByRole('button', { name: '查找', exact: true }).click();
    await search.locator('mark').filter({ hasText: /^Owned response$/ }).click();
    await search.getByTestId('historical-search-body').getByText('Owned response.', { exact: true }).waitFor();
    assert.ok(await original.evaluate(field => field.isConnected && field.value === 'Owned response'));
  } finally {
    await original.dispose();
  }
  assert.deepEqual(await native(), before, 'Opening and searching an import must reuse the same session');
  assert.equal(model.requests.length, 0);
  return { quickHistory: true, sources: 2, imported: 15, pagedResults: [10, 5], pausedAndContinued: true,
    noDuplicateSessions: true, reopenedSearch: true, modelRequests: 0 };
}
