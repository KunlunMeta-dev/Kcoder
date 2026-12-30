import assert from 'node:assert/strict';
import { checkProjectResize } from './team-four-members.mjs';

// The browser has reloaded and is editing a copy tied to the same original
// sources. Compare real RPC submissions with the isolated provider counter.
export async function verifyReopenedSuggestion({ board, context, counts, deps, modelCalls, projectTitle, click, capture }) {
  const title = board.getByRole('textbox', { name: /项目名称|Project title/ });
  const refusal = board.getByTestId('team-planning-refusal');
  const propose = async () => {
    await click(/^用模型建议依赖$|^Suggest dependencies with a model$/);
    await click(/^授权调用一次$|^Authorize one request$/);
  };
  const prior = { saves: counts['team/plan/save'], starts: counts['team/start'] };
  const evidence = [];
  await title.fill(projectTitle);
  for (const withEdge of [true, false]) {
    if (!withEdge) await deps.nth(1).uncheck();
    await refusal.waitFor({ state: 'hidden', timeout: 5000 });
    await propose();
    await refusal.waitFor({ timeout: 8000 });
    assert.match(await refusal.innerText(), /本次没有调用模型|No new model call/);
    assert.equal(await deps.nth(1).isChecked(), withEdge);
    assert.equal(modelCalls.suggest, 1);
    assert.equal(counts['team/plan/suggest'], withEdge ? 2 : 3);
    assert.ok(await refusal.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    evidence.push({ withEdge, requests: counts['team/plan/suggest'], calls: modelCalls.suggest });
    if (withEdge) await capture('coordinator-reopened-narrow', refusal);
  }
  await title.fill(projectTitle + ' · 新的兼容性要求');
  await propose();
  await board.getByText(/已填入建议|Suggestions applied/).waitFor({ timeout: 12000 });
  assert.equal(await deps.nth(1).isChecked(), true);
  assert.equal(counts['team/plan/suggest'], 4);
  assert.equal(modelCalls.suggest, 2);
  assert.deepEqual({ saves: counts['team/plan/save'], starts: counts['team/start'] }, prior);
  await context.writeArtifactJson('coordinator-reopen.json', {
    synthetic: true, unchanged: evidence, changed: { requests: counts['team/plan/suggest'], calls: modelCalls.suggest },
  });
}

async function checkCoordinator({ page, form, context, title, counts }) {
  const button = name => form.getByRole('button', { name });
  const fields = form.getByRole('textbox');
  const suggestion = button(/^仅建议$|^Suggest only$/);
  assert.equal(await suggestion.getAttribute('aria-pressed'), 'true');
  await fields.first().fill(title);
  await button(/^建议拆分任务$|^Suggest a task split$/).click();
  const preview = form.getByTestId('team-coordination-preview');
  await preview.waitFor({ timeout: 5000 });
  assert.match(await preview.innerText(), /产生费用|incur charges/);
  assert.equal(await fields.count(), 3);
  assert.equal(await fields.nth(1).inputValue(), '');
  const size = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await preview.scrollIntoViewIfNeeded();
  assert.ok(await preview.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await preview.screenshot({ path: context.pathInArtifacts('coordinator-preview-narrow.png') });
  await button(/^采纳到草稿$|^Add to draft$/).click();
  assert.equal(await fields.count(), 4);
  assert.equal(await fields.nth(2).inputValue(), title);
  assert.equal(await form.locator('[data-edge]').count(), 2);
  await button(/^撤销本地调整$|^Undo local change$/).click();
  assert.equal(await fields.count(), 3);
  assert.equal(await fields.nth(1).inputValue(), '');
  assert.equal(await form.locator('[data-edge]').count(), 0);
  const history = form.getByTestId('team-coordination-history');
  await history.locator('summary').click();
  await history.getByText(/已撤销|Undone/).waitFor({ timeout: 5000 });
  assert.match(await history.innerText(), /已撤销|Undone/);
  await history.locator('summary').click();
  await button(/^添加任务$|^Add task$/).click();
  for (const [index, task] of ['UI', 'API', 'Tests'].entries()) await fields.nth(index + 1).fill(task);
  await form.locator('[data-node="2"]').click();
  await form.locator('[data-node="3"]').click();
  const api = form.getByRole('group', { name: /^API 的优先级$|^Priority for API$/ });
  const high = api.getByRole('button', { name: /^高$|^High$/ });
  assert.equal(await high.getAttribute('aria-pressed'), 'false');
  await button(/^限定自动调整$|^Limited auto-adjustment$/).click();
  const undo = button(/^撤销本地调整$|^Undo local change$/);
  await undo.waitFor({ timeout: 5000 });
  assert.equal(await high.getAttribute('aria-pressed'), 'true');
  assert.equal(await form.locator('[data-edge]').count(), 1);
  await form.screenshot({ path: context.pathInArtifacts('coordinator-priority-narrow.png') });
  await undo.click();
  assert.equal(await high.getAttribute('aria-pressed'), 'false');
  await button(/^移除 Tests$|^Remove Tests$/).click();
  await button(/^关闭$|^Off$/).click();
  assert.equal(await button(/^关闭$|^Off$/).getAttribute('aria-pressed'), 'true');
  await page.setViewportSize(size);
  for (const method of ['team/plan/save', 'team/start', 'team/plan/suggest', 'thread/start'])
    assert.equal(counts[method] ?? 0, 0);
}

export async function fillTeamProjectForm({
  page, context, titles, fourMembers, verification, partialDependency, chain, parallelProject,
  independentWork, coordinator, counts,
}) {
  const form = page.getByTestId('team-create-project');
  if (coordinator) await checkCoordinator({ page, form, context, counts, title: titles[0] });
  for (let i = 3; i < titles.length; i++) await form.getByRole('button', { name: /添加任务|Add task/ }).click();
  for (const [i, label] of titles.entries()) await form.getByRole('textbox').nth(i).fill(label);
  if (fourMembers) await checkProjectResize(page, form, titles);
  await verification?.connect(form);
  for (const text of fourMembers || verification ? [] : titles.slice(partialDependency ? 2 : 1, -1)) {
    const choices=form.locator('[role="group"] button[aria-pressed="false"]').filter({ hasText: text });
    await (chain ? choices.first() : choices.last()).click();
  }
  if (partialDependency) {
    const currentEdges=()=>form.locator('[data-edge]').evaluateAll(rows=>rows.map(row=>row.dataset.edge).sort());
    assert.deepEqual(await currentEdges(),['2-3']);
    const toggleFirst=async()=>{
      await form.locator('[data-node="1"]').click();
      await form.locator('[data-node="3"]').click();
    };
    await toggleFirst();
    assert.deepEqual(await currentEdges(),['1-3','2-3']);
    await form.screenshot({path:context.pathInArtifacts('wait-for-both.png')});
    await toggleFirst();
    assert.deepEqual(await currentEdges(),['2-3']);
  } else if (parallelProject || independentWork)
    assert.deepEqual(await form.locator('[data-edge]').evaluateAll(rows=>rows.map(row=>row.dataset.edge).sort()),['1-3','2-3']);
  await form.screenshot({ path: context.pathInArtifacts('project-setup.png') });
  return form;
}
