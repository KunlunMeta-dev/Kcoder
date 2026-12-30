import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from './run-context.mjs';
import { worktreeReviewCheck } from './team-worktree-review.mjs';

// Independent tasks share the root directory. Hold each member at its first
// model request until the UI and host agree that it is the only active turn.
export function workspaceProtectionCheck(scenario) {
  if (scenario === 'workspace-worktree') return worktreeReviewCheck();
  if (scenario !== 'workspace-protected') return;
  const tasks = ['准备说明', '整理清单', '记录结果'];
  const started = [];
  const finished = [];
  const released = new Set();
  const timeout = 25000;
  let layout;
  return {
    titles: ['目录保护下的独立任务', ...tasks],
    async connect(form) {
      assert.equal(await form.locator('[data-edge]').count(), 0);
    },
    observeLayout(value) {
      layout = value;
    },
    async configure(preview, plan) {
      assert.ok(plan.nodes.every(node => node.dependsOn.length === 0));
      const policy = preview.getByTestId('team-workspace-policy');
      const queue = preview.getByText(/下一批可执行任务|Next eligible tasks/).locator('..').getByRole('listitem');
      const confirm = preview.getByRole('button', { name: /^确认执行$|^Confirm execution$/ });
      await policy.waitFor({ timeout });
      assert.equal(await policy.getByTestId('team-mode-shared').getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await queue.allTextContents(), tasks);
      await policy.getByTestId('team-mode-worktree').click({ timeout });
      await policy.getByRole('alert').waitFor({ timeout });
      assert.ok(await confirm.isDisabled(), 'this workspace has no Git base commit');
      await policy.getByTestId('team-mode-protected').click({ timeout });
      await queue.nth(1).waitFor({ state: 'detached', timeout });
      assert.deepEqual(await queue.allTextContents(), tasks.slice(0, 1));
      const inputs = policy.getByRole('textbox');
      const readOnly = policy.getByRole('checkbox');
      assert.equal(await inputs.count(), tasks.length);
      await inputs.first().fill('../outside');
      assert.ok(await confirm.isDisabled());
      await inputs.first().fill('');
      await readOnly.nth(0).check();
      await readOnly.nth(1).check();
      assert.deepEqual(await queue.allTextContents(), tasks.slice(0, 2));
      await readOnly.nth(0).uncheck();
      await readOnly.nth(1).uncheck();
      assert.deepEqual(await queue.allTextContents(), tasks.slice(0, 1));
      assert.ok(await confirm.isEnabled());
    },
    respond({ assigned, tool, results, text }) {
      const index = tasks.findIndex(assigned);
      const marker = 'protected-' + index;
      assert.ok(index >= 0, 'unknown member in the workspace protection check');
      if (results.some(row => row.tool_call_id === marker)) {
        assert.ok(released.has(index));
        finished.push(index);
        return text('本项已完成。');
      }
      assert.deepEqual(started, finished, 'a second writer entered before the previous one finished');
      assert.equal(index, started.length, 'the next writer follows the approved task order');
      started.push(index);
      const steps = tool(marker, 'write', { file_path: marker + '.txt', content: marker });
      steps[0].ready = () => released.has(index);
      return steps;
    },
    async verify({ workspace, page, execution, context, counts, plan, observedRun, errors }) {
      assert.ok(observedRun.hosted, 'directory protection requires host-side dispatch');
      const running = execution.locator('[data-member-state="running"]');
      const completed = execution.locator('[data-member-state="completed"]');
      const samples = [];
      for (const [index, title] of tasks.entries()) {
        await waitFor(() => started.length > index, timeout, 'single writer ' + index, 100, context.abortSignal);
        await waitFor(async () => (await running.count()) === 1 && (await completed.count()) === index,
          timeout, 'confirmed member progress ' + index, 100, context.abortSignal);
        assert.ok((await running.innerText()).includes(title));
        observedRun.assertStarted(counts, index + 1);
        assert.equal(finished.length, index);
        samples.push({ index, active: await running.count(), completed: await completed.count() });
        if (index === 0) await execution.screenshot({ path: context.pathInArtifacts('one-writer.png') });
        released.add(index);
      }
      await execution.getByText(/所有成员的本轮执行已结束|All member turns ended/).waitFor({ timeout });
      observedRun.assertCompleted(counts, plan);
      assert.equal(layout?.mode, 'protected');
      assert.deepEqual(layout.members.map(row => row.nodeId), plan.nodes.map(row => row.nodeId));
      assert.ok(layout.members.every(row => !row.directory && row.readOnly === false));
      assert.deepEqual(started, finished);
      assert.deepEqual(errors, []);
      for (const index of finished) {
        const marker = 'protected-' + index;
        assert.equal(await readFile(join(workspace, marker + '.txt'), 'utf8'), marker);
      }
      await page.screenshot({ path: context.pathInArtifacts('directory-protected.png') });
      await context.writeArtifactJson('workspace-protection.json', {
        synthetic: true, mode: layout.mode, independent: tasks.length, samples,
        started, finished, run: observedRun.evidence(), errors,
      });
    },
  };
}
