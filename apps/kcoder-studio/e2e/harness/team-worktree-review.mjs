import assert from 'node:assert/strict';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { withWorkspaceObserver } from './team-workspace-observation.mjs';

const timeout = 25000;
const projectTitle = '独立工作树核对';
const tasks = ['准备方案甲', '准备方案乙'];
const file = 'handoff.txt';
const contents = ['candidate-A\n', 'candidate-B\n'];

async function openChanges(execution, index) {
  const review = execution.getByRole('button', { name: new RegExp('(查看变更|Review) · ' + tasks[index]) });
  await review.click({ timeout });
  const dialog = execution.page().getByTestId('workspace-changes');
  await dialog.waitFor({ timeout });
  const patch = await dialog.locator('pre').innerText();
  assert.ok(patch.includes('b/' + file) && patch.includes('+' + contents[index].trim()));
  assert.ok(!patch.includes(contents[1 - index].trim()));
  return dialog;
}

async function askToApply(dialog, workspace) {
  await dialog.getByRole('button', { name: /^应用到原目录$|^Apply to workspace$/ }).click({ timeout });
  const confirm = dialog.getByRole('button', { name: /^确认应用$|^Confirm application$/ });
  await confirm.waitFor({ timeout });
  assert.ok((await dialog.innerText()).includes(workspace));
  return confirm;
}

// Both members write the same filename. An attached viewer can inspect the
// same patch as the owner but cannot apply it, even before the first import.
export function worktreeReviewCheck() {
  let layout;
  let previewBase;
  const started = new Set();
  return {
    git: true,
    titles: [projectTitle, ...tasks],
    async connect(form) {
      assert.equal(await form.locator('[data-edge]').count(), 0);
    },
    observeLayout(value) {
      layout = value;
    },
    async configure(preview) {
      const policy = preview.getByTestId('team-workspace-policy');
      await policy.getByTestId('team-mode-worktree').click({ timeout });
      await policy.locator('code').waitFor({ timeout });
      previewBase = await policy.locator('code').innerText();
      assert.match(previewBase, /^[0-9a-f]{12}$/);
      assert.ok(await preview.getByRole('button', { name: /^确认执行$|^Confirm execution$/ }).isEnabled());
    },
    respond({ assigned, tool, results, text }) {
      const index = tasks.findIndex(assigned);
      assert.ok(index >= 0);
      const id = 'write-worktree-' + index;
      if (results.some(row => row.tool_call_id === id)) return text('本工作树已写入候选内容。');
      assert.ok(!started.has(index));
      started.add(index);
      return tool(id, 'write', { file_path: file, content: contents[index] });
    },
    async verify({ workspace, page, execution, context, counts, plan, observedRun, errors, git }) {
      assert.ok(observedRun.hosted);
      await execution.getByText(/所有成员的本轮执行已结束|All member turns ended/).waitFor({ timeout: 60000 });
      observedRun.assertCompleted(counts, plan);
      assert.equal(started.size, 2);
      const base = await git(workspace, 'rev-parse', 'HEAD');
      assert.equal(layout?.mode, 'worktree');
      assert.equal(layout.baseCommit, base);
      assert.equal(base.slice(0, 12), previewBase);
      const listing = await git(workspace, 'worktree', 'list', '--porcelain');
      const checkouts = listing.split('\n\n').filter(row => row.includes('branch refs/heads/kcoder/member-'));
      assert.equal(checkouts.length, 2);
      const paths = new Set();
      for (const item of checkouts) {
        const path = await realpath(/^worktree (.+)$/m.exec(item)[1]);
        assert.ok(path.startsWith((await realpath(context.runRoot)) + sep));
        assert.notEqual(path, await realpath(workspace));
        assert.equal(await git(path, 'rev-parse', 'HEAD'), base);
        paths.add(path);
      }
      assert.equal(paths.size, 2);
      const readCandidates = async () =>
        (await Promise.all([...paths].map(path => readFile(join(path, file), 'utf8')))).sort();
      assert.deepEqual(await readCandidates(), contents);
      assert.equal(await git(workspace, 'status', '--porcelain'), '');
      const original = join(workspace, file);
      await assert.rejects(stat(original), { code: 'ENOENT' });
      const first = await openChanges(execution, 0);
      await first.screenshot({ path: context.pathInArtifacts('worktree-review.png') });
      const apply = await askToApply(first, workspace);
      await first.screenshot({ path: context.pathInArtifacts('worktree-confirm.png') });
      assert.equal(counts['team/run/apply'] ?? 0, 0);
      const extra = {};
      const options = { page, projectTitle, observedRun, context, errors, extra, workspace };
      await withWorkspaceObserver(options, async ({ observer, second, refusals }) => {
        const shared = await openChanges(second, 0);
        await shared.getByText(/当前窗口只能查看|This window is read only/).waitFor({ timeout });
        const actions = /^应用到原目录$|^Apply to workspace$|^确认应用$|^Confirm application$/;
        assert.equal(await shared.getByRole('button', { name: actions }).count(), 0);
        assert.equal(await first.locator('pre').innerText(), await shared.locator('pre').innerText());
        await shared.screenshot({ path: context.pathInArtifacts('worktree-viewer.png') });
        await assert.rejects(stat(original), { code: 'ENOENT' });
        await page.bringToFront();
        await apply.click({ timeout });
        await first.getByText(/已应用，确认人|Applied by/).waitFor({ timeout });
        await first.screenshot({ path: context.pathInArtifacts('worktree-applied.png') });
        assert.equal(await readFile(original, 'utf8'), contents[0]);
        assert.equal(counts['team/run/apply'], 1);
        const applied = await stat(original, { bigint: true });
        await observer.bringToFront();
        await observer.keyboard.press('Escape');
        await shared.waitFor({ state: 'hidden', timeout });
        const reread = await openChanges(second, 0);
        await reread.getByText(/已应用，确认人|Applied by/).waitFor({ timeout });
        assert.equal(await reread.getByRole('button', { name: actions }).count(), 0);
        assert.equal(extra['team/run/apply'] ?? 0, 0);
        assert.equal(extra['team/run/diff'], 2);
        assert.deepEqual(refusals.filter(r => r.method.startsWith('team/run/')), []);
        await reread.screenshot({ path: context.pathInArtifacts('worktree-viewer-reread.png') });
        const after = await stat(original, { bigint: true });
        assert.equal(after.ino, applied.ino);
        assert.equal(after.mtimeNs, applied.mtimeNs);
        assert.equal(await readFile(original, 'utf8'), contents[0]);
      });
      await page.bringToFront();
      await page.keyboard.press('Escape');
      await first.waitFor({ state: 'hidden', timeout });
      const restored = await openChanges(execution, 0);
      await restored.getByText(/已应用，确认人|Applied by/).waitFor({ timeout });
      assert.equal(await restored.getByRole('button', { name: /^应用到原目录$|^Apply to workspace$/ }).count(), 0);
      await restored.screenshot({ path: context.pathInArtifacts('worktree-duplicate-blocked.png') });
      await page.keyboard.press('Escape');
      await restored.waitFor({ state: 'hidden', timeout });
      const conflict = await openChanges(execution, 1);
      await conflict.getByText(/原目录与此变更冲突|Changes overlap/).waitFor({ timeout });
      assert.equal(await conflict.getByRole('button', { name: /^应用到原目录$|^Apply to workspace$/ }).count(), 0);
      await conflict.screenshot({ path: context.pathInArtifacts('worktree-conflict.png') });
      assert.deepEqual(await readCandidates(), contents);
      assert.equal(await git(workspace, 'rev-parse', 'HEAD'), base);
      assert.equal(await git(workspace, 'status', '--porcelain'), '?? ' + file);
      assert.equal(await git(workspace, 'diff', '--cached', '--name-only'), '');
      assert.deepEqual(errors, []);
      await context.writeArtifactJson('worktree-review.json', {
        synthetic: true, base, memberWorktrees: paths.size, previewBase,
        applied: counts['team/run/apply'], viewerApplies: extra['team/run/apply'] ?? 0,
        viewerReads: extra['team/run/diff'], duplicateApplyBlocked: true, conflict: true,
        rootChangedOnlyAfterConfirmation: true, membersRetained: true, run: observedRun.evidence(),
      });
    },
  };
}
