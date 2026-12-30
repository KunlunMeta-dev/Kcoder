import assert from 'node:assert/strict';
import { waitFor } from './run-context.mjs';

// Corrupt only two completed observations. Execution and the original receipt
// remain untouched on the host, including when the overview is not mounted.
export function lostObservation(hosted, method, message, first, index) {
  const { result, id } = message;
  if (index >= 2 || !(hosted
    ? method === 'team/run/read' && result?.state === 'completed'
    : method === 'turn/receipt/read' && result?.receipt?.status === 'completed' && result.receipt.threadId === first)) return;
  if (index === 0) return { jsonrpc: '2.0', id, error: { code: -32000, message: 'temporary read failure' } };
  return { ...message, result: hosted
    ? { ...result, state: 'unknown', canStart: false, members: result.members.map(member =>
      member.threadId === first ? { ...member, state: 'unknown' } : member) }
    : { ...result, receipt: { ...result.receipt, status: 'unknown' } } };
}

export async function recheckHostedRun(execution) {
  for (const message of [/请核对工作区连接|Check the connection/, /有任务回执待核对|A submission is unconfirmed/]) {
    await execution.getByText(message).waitFor({ timeout: 12000 });
    assert.equal(await execution.getByRole('button', { name: /^在工作区执行$|^Run in workspace$/ }).count(), 0);
    await execution.getByRole('button', { name: /刷新执行状态|Refresh execution/ }).click({ timeout: 8000 });
  }
}

// A hosted member is invisible to the browser's outbound turn/start monitor.
// Correlate real provider assignments with the target's run and turn receipts.
export function workspaceObservation({ titles, createdMembers, memberTiming, memberBriefs, dispatched }) {
  let hosted = false;
  const runs = new Set();
  const initialRequests = new Set();
  let completed;
  let stopped;
  return {
    get hosted() { return hosted; },
    observe(method, value) {
      if (method === 'initialize' && value?.capabilities?.experimental?.teamRunV2) hosted = true;
      if (!method?.startsWith('team/run/') || !value?.runId) return;
      runs.add(value.runId);
      if (value.state === 'completed') completed = value;
      if (value.state === 'stopped') stopped = value;
    },
    observeModel(data, system, body, messages) {
      const own = /(?:本会话 ID|Your thread ID) · ([A-Za-z0-9_-]+)/.exec(data)?.[1];
      assert.ok(own, 'member brief includes its actual thread identity');
      if (hosted) {
        const ordinal = Number(/(?:成员|Member) · (\d+) \/ \d+/.exec(data)?.[1]);
        assert.ok(ordinal > 0 && ordinal < titles.length);
        const title = titles[ordinal];
        assert.ok(data.includes('本会话任务 · ' + title) || data.includes('Your assignment · ' + title));
        if (!messages.some(row => row.role === 'tool')) {
          assert.ok(!initialRequests.has(own), 'only one initial model request per member');
          initialRequests.add(own);
        }
        if (!createdMembers[ordinal - 1]) {
          createdMembers[ordinal - 1] = own;
          memberTiming[ordinal - 1] = { title };
        }
        assert.equal(createdMembers[ordinal - 1], own);
      }
      assert.ok(createdMembers.includes(own));
      if (!memberBriefs.has(own)) {
        const peers = Array.from(data.matchAll(/– (\d+) · [^()]*?\(([A-Za-z0-9_-]+)\)/g))
          .sort((a, b) => Number(a[1]) - Number(b[1])).map(match => match[2]);
        memberBriefs.set(own, {
          own, system: system.includes('## Team workspace assignment'),
          tool: body.tools.some(t => t.function?.name === 'SendSessionMessage'),
          skill: system.includes('session-coordination'),
          peers: hosted ? peers : createdMembers.filter(id => id !== own && data.includes('(' + id + ')')),
          parallel: /并行协作 · |Parallel peers · /.test(data),
          privateDataInSystem: [...peers, ...createdMembers].some(id => id && system.includes(id) && id !== own),
        });
      }
      return own;
    },
    assertStarted(counts, number) {
      if (hosted) {
        assert.equal(counts['team/run/start'], 1);
        assert.equal(counts['thread/start'], 1, 'only the project registration comes from the browser');
        assert.equal(counts['turn/start'] ?? 0, 0);
        assert.equal(dispatched.length, 0);
        assert.equal(initialRequests.size, number);
      } else {
        assert.equal(counts['team/run/start'] ?? 0, 0);
        assert.equal(counts['thread/start'], number + 1);
        assert.equal(dispatched.length, number);
      }
    },
    assertCompleted(counts, plan) {
      this.assertStarted(counts, titles.length - 1);
      assert.equal(new Set(createdMembers).size, titles.length - 1);
      assert.ok(createdMembers.every(id => id && id !== plan.threadId));
      if (hosted) {
        assert.equal(runs.size, 1);
        assert.ok(completed && !completed.scheduled && counts['team/run/read'] > 0);
        assert.equal(completed.members.length, plan.nodes.length);
        const turns = new Set();
        for (const [index, member] of completed.members.entries()) {
          assert.equal(member.nodeId, plan.nodes[index].nodeId);
          assert.equal(member.threadId, createdMembers[index]);
          assert.equal(member.state, 'completed');
          assert.ok(member.turnId);
          turns.add(JSON.stringify([member.threadId, member.turnId]));
        }
        assert.equal(turns.size, createdMembers.length);
      } else {
        assert.deepEqual(dispatched.map(row => row.threadId).sort(), [...createdMembers].sort());
        assert.ok(memberTiming.at(-1).developmentEnded);
        assert.ok(dispatched.at(-1).developmentEnded);
        assert.equal(new Set(dispatched.map(row => row.clientMessageId)).size, titles.length - 1);
      }
    },
    evidence() {
      return { hosted, runIds: [...runs], completed: completed?.members, stopped: stopped?.members,
        firstRequests: [...initialRequests] };
    },
  };
}

export async function editPausedPlan(board, context, counts) {
  const timeout = 15000;
  await board.getByTestId('team-adjust-plan').click({ timeout });
  assert.equal(await board.getByRole('textbox', { name: /^(任务|Task) 1$/ }).isDisabled(), true);
  assert.equal(await board.getByRole('textbox', { name: /^(任务|Task) 2$/ }).isEnabled(), true);
  await board.getByRole('button', { name: /^高$|^High$/ }).last().click({ timeout });
  const changes = board.getByTestId('team-draft-changes');
  await changes.getByText(/普通 → 高|Normal → High/).waitFor({ timeout });
  await changes.screenshot({ path: context.pathInArtifacts('paused-plan-edit.png') });
  await board.getByRole('button', { name: /^保存草稿$|^Save draft$/ }).click({ timeout });
  assert.equal(counts['team/plan/save'], 1);
  await board.getByRole('button', { name: /^应用变更$|^Apply changes$/ }).click({ timeout });
  await board.getByTestId('workspace-members').waitFor({ timeout });
  assert.equal(counts['team/plan/save'], 2);
  assert.equal(counts['team/run/control'], 1);
}

export async function previewExecution({
  execution, context, page, titles, workspace, counts, refill, observedRun, verification, plan,
}) {
  const start = execution.getByRole('button', { name: /^在工作区执行$|^Run in workspace$/ });
  await start.click({ timeout: 10000 });
  const preview = page.getByTestId('team-execution-confirm');
  await preview.waitFor({ timeout: 10000 });
  assert.ok((await preview.innerText()).includes(workspace));
  for (const title of titles) assert.ok((await preview.innerText()).includes(title));
  if (refill && observedRun.hosted) await refill.verifyPreview(preview);
  await preview.getByRole('button', { name: /^取消$|^Cancel$/ }).click();
  assert.equal(counts['turn/start'] ?? 0, 0);
  await start.click();
  await verification?.configure(preview, plan);
  await page.screenshot({ path: context.pathInArtifacts('workspace-confirm.png') });
  await preview.getByRole('button', { name: /^确认执行$|^Confirm execution$/ }).click();
  return { start, preview };
}

export async function verifyDisconnectedRun({ page, projects, projectTitle, release, finished, context, counts }) {
  const url = page.url();
  await page.goto('about:blank');
  const reads = counts['team/run/read'] ?? 0;
  release();
  await waitFor(finished, 65000, 'host dispatch without a connected page', 100, context.abortSignal);
  assert.equal(counts['team/run/read'] ?? 0, reads);
  assert.equal(counts['team/run/start'], 1);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('task-workspace-button').waitFor({ timeout: 30000 });
  if (!(await page.getByTestId('team-projects-tab').count())) await page.getByTestId('task-workspace-button').click();
  await page.getByTestId('team-projects-tab').click();
  await projects.getByRole('button', { name: projectTitle, exact: true }).click({ timeout: 12000 });
}

export async function openProject(page, projectTitle, workspace, checkDirectory) {
  const timeout = 20000;
  await page.getByTestId('task-workspace-button').waitFor({ timeout });
  // A member conversation leaves the previous board mounted but hidden.
  if (!(await page.getByTestId('team-projects-tab').isVisible())) await page.getByTestId('task-workspace-button').click();
  await page.getByTestId('team-projects-tab').click({ timeout });
  const projects = page.getByTestId('team-projects');
  const back = projects.getByTestId('team-projects-back');
  if (await back.isVisible()) await back.click({ timeout });
  if (workspace) {
    // Even when recent tasks are in managed worktrees, open at the original project.
    const picker = page.getByRole('combobox', { name: /^项目工作区$|^Project workspace$/ });
    await picker.waitFor({ timeout });
    assert.equal(await picker.inputValue(), workspace);
  }
  await checkDirectory?.(projects);
  await projects.getByRole('button', { name: projectTitle, exact: true }).click({ timeout });
  return page.getByTestId('project-execution');
}

export async function withWorkspaceObserver({
  page, projectTitle, observedRun, context, errors, extra, workspace,
}, check) {
  const timeout = 20000;
  const refusals = [];
  const [observer] = await Promise.all([
    page.waitForEvent('popup', { timeout }),
    page.evaluate(() => { window.open('about:blank', '_blank'); }),
  ]);
  try {
    const url = page.url();
    observer.on('pageerror', () => errors.push('OBSERVER_ERROR'));
    await observer.route('**/*', route => new URL(route.request().url()).origin === new URL(url).origin
      ? route.continue() : route.abort());
    observer.on('websocket', socket => {
      const pending = new Map();
      socket.on('framesent', ({ payload }) => {
        if (!socket.url().includes('/rpc?')) return;
        const { method, id } = JSON.parse(String(payload));
        if (!method) return;
        pending.set(id, method);
        extra[method] = (extra[method] ?? 0) + 1;
      });
      socket.on('framereceived', ({ payload }) => {
        if (!socket.url().includes('/rpc?')) return;
        const { id, result, error } = JSON.parse(String(payload));
        if (!pending.has(id)) return;
        if (error) refusals.push({ method: pending.get(id), code: error.code });
        observedRun.observe(pending.get(id), result);
        pending.delete(id);
      });
    });
    await observer.goto(url, { waitUntil: 'domcontentloaded' });
    const second = await openProject(observer, projectTitle, workspace);
    await check({ observer, second, refusals });
  } catch (error) {
    await context.writeArtifactJson('second-window-requests.json', { counts: extra, refusals });
    await observer.screenshot({ path: context.pathInArtifacts('second-window-failure.png') });
    throw error;
  } finally { await observer.close(); }
}

// Match the directory row and its outgoing stop against the original launch.
// Store only the run address and the control receipt, never the task text.
export function directoryStopCheck() {
  const target = ({ threadId, workId, graphId, graphRevision }) => ({ threadId, workId, graphId, graphRevision });
  const controls = [];
  let launch, runId, locator, receipt;
  return {
    observeClient({ method, params }) {
      if (method === 'team/run/start') launch = target(params);
      if (method === 'team/run/control') controls.push({
        ...target(params), runId: params.runId, action: params.action, confirmed: params.confirmed,
      });
    },
    observeServer({ result }, method) {
      if (method === 'team/run/start') runId = result?.runId;
      if (method === 'team/run/control' && result)
        receipt = { runId: result.runId, state: result.state };
      if (method === 'team/project/overview' && launch) {
        const row = result?.items?.find(item => item.workId === launch.workId && item.threadId === launch.threadId);
        if (row?.run?.canStop) locator = row.run;
      }
    },
    async stop({ page, context, projectTitle, counts, plan }) {
      const timeout = 20000;
      assert.equal(launch.workId, plan.workId);
      assert.equal(launch.threadId, plan.threadId);
      assert.ok(runId && launch.graphId);
      await openProject(page, projectTitle, undefined, async projects => {
        const row = projects.getByRole('listitem').filter({ has: page.getByTestId('team-open-' + launch.workId) });
        const stop = row.getByTestId('team-list-stop-' + launch.workId);
        const modal = page.getByTestId('team-list-stop-confirm');
        await stop.waitFor({ timeout });
        assert.deepEqual(locator, {
          graphId: launch.graphId, graphRevision: launch.graphRevision, runId, state: 'running', canStop: true,
        });
        await row.screenshot({ path: context.pathInArtifacts('stop-directory-row.png') });
        await stop.click({ timeout });
        await modal.getByText(projectTitle, { exact: true }).waitFor({ timeout });
        await modal.getByTestId('team-list-stop-cancel').click({ timeout });
        await modal.waitFor({ state: 'hidden', timeout });
        assert.equal(counts['team/run/control'] ?? 0, 0);
        await stop.click({ timeout });
        await modal.getByText(projectTitle, { exact: true }).waitFor({ timeout });
        await page.screenshot({ path: context.pathInArtifacts('stop-directory-confirm.png') });
        await modal.getByTestId('team-list-stop-submit').click({ timeout });
        await waitFor(() => !!receipt, timeout, 'directory stop accepted', 50, context.abortSignal);
        assert.deepEqual(controls, [{ ...launch, runId, action: 'stop', confirmed: true }]);
        assert.equal(receipt.runId, runId);
        assert.ok(['stopping', 'stopped'].includes(receipt.state));
        await stop.waitFor({ state: 'hidden', timeout });
        await projects.screenshot({ path: context.pathInArtifacts('stop-directory-accepted.png') });
      });
      await context.writeArtifactJson('directory-stop.json', { synthetic: true, launch, locator, controls, receipt });
    },
  };
}

export async function verifyWorkspaceLifecycle({
  scenario, listStop, page, projectTitle, release, arrived, context, counts, execution, observedRun, errors, plan, experience,
}) {
  const timeout = 20000;
  await waitFor(() => arrived.size === 1, timeout, 'first member admitted', 100, context.abortSignal);
  assert.ok(observedRun.hosted);
  observedRun.assertStarted(counts, 1);
  await execution.locator('[data-member-state="running"]').waitFor({ timeout });
  const extra = {};
  if (scenario === 'workspace-stop' || listStop) {
    const stop = execution.getByRole('button', { name: /^停止项目$|^Stop project$/ });
    if (listStop) {
      await listStop.stop({ page, context, projectTitle, counts, plan });
    } else {
      const modal = page.getByTestId('team-stop-confirm');
      await stop.click({ timeout });
      await modal.getByRole('button', { name: /^取消$|^Cancel$/ }).click({ timeout });
      assert.equal(counts['team/run/control'] ?? 0, 0);
      await stop.click({ timeout });
      await page.screenshot({ path: context.pathInArtifacts('stop-confirm.png') });
      await modal.getByRole('button', { name: /^确认停止$|^Confirm stop$/ }).click({ timeout });
    }
    await waitFor(() => counts['team/run/control'] === 1, timeout, 'stop submitted', 50, context.abortSignal);
    const status = /项目已停止。|Project stopped|project has stopped/i;
    await execution.getByText(status).waitFor({ timeout });
    release();
    await page.reload({ waitUntil: 'domcontentloaded' });
    const reopened = await openProject(page, projectTitle);
    await reopened.getByText(status).waitFor({ timeout });
    assert.equal(await stop.count(), 0);
    assert.equal(counts['team/run/control'], 1);
    observedRun.assertStarted(counts, 1);
    const evidence = observedRun.evidence();
    assert.equal(evidence.runIds.length, 1);
    assert.equal(evidence.stopped[0].threadId, evidence.firstRequests[0]);
    assert.equal(evidence.stopped[0].state, 'interrupted');
    assert.equal(evidence.stopped[1].state, 'blocked');
    assert.equal(evidence.stopped[1].threadId ?? null, null);
    await page.screenshot({ path: context.pathInArtifacts('stop-confirmed.png') });
  } else {
    await withWorkspaceObserver({ page, projectTitle, observedRun, context, errors, extra }, async ({ observer, second }) => {
      await second.locator('[data-member-state="running"]').waitFor({ timeout });
      const stop = second.getByRole('button', { name: /^停止项目$|^Stop project$/ });
      await stop.waitFor({ timeout });
      assert.equal(await second.getByRole('button', { name: /^在工作区执行$|^Run in workspace$/ }).count(), 0);
      assert.equal(observedRun.evidence().runIds.length, 1);
      assert.ok(extra['team/run/read'] > 0);
      await page.goto('about:blank');
      release();
      await second.getByText(/所有成员的本轮执行已结束|All member turns ended/).waitFor({ timeout: 50000 });
      assert.equal(await stop.count(), 0);
      observedRun.assertCompleted(counts, plan);
      for (const method of ['team/run/start', 'team/run/control', 'thread/start', 'turn/start'])
        assert.equal(extra[method] ?? 0, 0, method);
      await observer.screenshot({ path: context.pathInArtifacts('second-window.png') });
    });
  }
  assert.deepEqual(errors, []);
  await context.writeArtifactJson('team-ui.json', {
    scenario, counts, observer: extra, run: observedRun.evidence(), errors, experience, synthetic: true,
  });
}
