import assert from 'node:assert/strict';

export function observeTeamNetwork(page, origin, network) {
  const experience = { probes: 0, uploads: 0, responses: {} };
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/experience/')) {
      if (request.method() === 'POST') {
        network.push('experience');
        experience.uploads++;
      } else if (request.method() === 'GET') experience.probes++;
    }
    if (['http:', 'https:'].includes(url.protocol) && url.origin !== origin) network.push('other-origin');
  });
  page.on('response', response => {
    if (!new URL(response.url()).pathname.startsWith('/api/experience/')) return;
    const code = response.status();
    experience.responses[code] = (experience.responses[code] ?? 0) + 1;
  });
  return experience;
}

// The second call ends at the model's output limit. The third call is permitted
// only after retrying that same task in the UI. The first report stays readable.
export async function verifyReportRecovery({
  context, page, board, projects, form, projectTitle, reports, counts, modelCalls, errors, network, experience, theme,
}) {
  const timeout = 20000;
  const click = name => board.getByRole('button', { name }).click({ timeout });
  const confirm = () => click(/^确认$|^Confirm$/);
  const review = /^核对成果$|^Review result$/;
  const retry = /^重试任务$|^Retry task$/;
  const preview = board.getByTestId(/^team-report-/).first();
  const delivered = board.getByText(reports[0], { exact: true });
  const original = projects.getByRole('button', { name: projectTitle, exact: true });
  const reopenDirectory = async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    const tasks = page.getByTestId('task-workspace-button');
    await tasks.waitFor({ timeout });
    if (!(await page.getByTestId('team-projects-tab').count())) await tasks.click({ timeout });
    await page.getByTestId('team-projects-tab').click({ timeout });
  };

  await board.getByRole('button', { name: retry }).waitFor({ timeout });
  assert.equal(modelCalls.report, 2);
  assert.equal(await board.getByRole('button', { name: review }).count(), 0);
  assert.equal(await board.getByTestId(/^team-report-/).count(), 1);
  await preview.focus();
  await preview.press('Enter', { timeout });
  await delivered.waitFor({ timeout });
  assert.equal(await preview.evaluate(element => document.activeElement === element), true);
  assert.equal(await board.getByText(reports[1], { exact: true }).count(), 0);
  const captureReport = async name => {
    await delivered.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.screenshot({ path: context.pathInArtifacts(name + '.png'), animations: 'disabled' });
  };
  await captureReport('partial-report');
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await theme('dark');
  await delivered.waitFor({ timeout });
  assert.ok(await board.evaluate(element => element.clientWidth <= 390 && element.scrollWidth <= element.clientWidth + 1));
  await captureReport('partial-report-narrow-dark');
  await page.setViewportSize(viewport);
  await theme('light');
  await click(retry);
  assert.equal(counts['team/retry'] ?? 0, 0);
  await confirm();
  await click(review);
  await board.getByText(reports[1], { exact: true }).waitFor({ timeout });
  assert.equal(modelCalls.report, 3);
  await click(/^拒绝并停止$|^Reject and stop$/);
  await confirm();
  await board.getByRole('heading', { name: /已停止|Stopped/ }).waitFor({ timeout });

  await reopenDirectory();
  await original.click({ timeout });
  await preview.click({ timeout });
  await delivered.waitFor({ timeout });
  await board.getByText(/已拒绝 · 历史报告只读|Rejected · read-only history/).waitFor({ timeout });
  assert.equal(await board.getByRole('button', { name: review }).count(), 0);
  await captureReport('rejected-report');
  await board.getByTestId('team-copy-project').click({ timeout });
  assert.deepEqual(await form.locator('[data-edge]').evaluateAll(rows => rows.map(row => row.dataset.edge)), ['1-2']);
  await form.getByRole('textbox').first().fill('独立副本');
  await form.getByRole('button', { name: /^保存项目$|^Save project$/ }).click({ timeout });
  await board.getByRole('button', { name: /^仅生成报告$|^Generate reports only$/ }).waitFor({ timeout });
  assert.equal(await board.getByTestId(/^team-report-/).count(), 0);
  await projects.getByTestId('team-projects-back').click({ timeout });
  await projects.getByRole('button', { name: '独立副本', exact: true }).waitFor({ timeout });
  await projects.getByRole('button', { name: new RegExp('^(归档「|Archive )' + projectTitle) }).click({ timeout });
  await projects.getByRole('button', { name: /^归档项目$|^Archive project$/ }).click({ timeout });
  await original.waitFor({ state: 'hidden', timeout });
  await reopenDirectory();
  await projects.getByRole('button', { name: '独立副本', exact: true }).waitFor({ timeout });
  assert.equal(await original.count(), 0);
  await projects.getByTestId('team-show-archived').click({ timeout });
  await original.waitFor({ timeout });
  await projects.screenshot({ path: context.pathInArtifacts('archived-project.png') });
  await projects.getByTestId(/^team-restore-team-project-/).click({ timeout });
  await projects.getByRole('button', { name: /^恢复项目$|^Restore project$/ }).click({ timeout });
  await original.waitFor({ state: 'hidden', timeout });
  await projects.getByTestId('team-show-current').click({ timeout });
  await original.click({ timeout });
  await board.getByRole('heading', { name: /已停止|Stopped/ }).waitFor({ timeout });
  assert.equal(counts['team/work/create'], 2);
  assert.equal(counts['team/plan/save'], 2);
  assert.equal(counts['thread/start'], 2);
  assert.equal(counts['team/project/archive'], 2);
  assert.equal(counts['team/start'], 1);
  assert.equal(counts['team/retry'], 1);
  assert.equal(counts['team/artifact/read'], 2);
  assert.equal(counts['team/review/record'], 1);
  assert.equal(counts['turn/start'] ?? 0, 0);
  assert.equal(modelCalls.report, 3);
  assert.equal(modelCalls.unknown, 0);
  assert.deepEqual(network, []);
  assert.deepEqual(errors, []);
  await context.writeArtifactJson('team-ui.json', {
    step: 'recovered rejected project', counts, modelCalls, errors, network, experience, synthetic: true,
  });
}
