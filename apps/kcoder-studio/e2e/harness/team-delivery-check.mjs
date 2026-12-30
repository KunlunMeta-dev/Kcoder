import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// A real foreground shell call creates an invocation marker. Nothing in the
// receipt-checking path may run the user's check a second time.
export function deliveryCheck(scenario) {
  const strict = scenario === 'workspace-verification-strict';
  const absent = scenario === 'workspace-verification-command-missing';
  const mixed = scenario === 'workspace-verification-mixed';
  const failed = mixed || strict || scenario === 'workspace-verification-failed';
  const changed = scenario === 'workspace-verification-changed';
  if (!failed && !changed && !absent && scenario !== 'workspace-verification') return;
  const missingFile = 'delivery-receipt.txt';
  const file = failed || changed || absent ? 'check-delivery.cjs' : missingFile;
  const command = 'node check-delivery.cjs';
  const script = "require('node:fs').appendFileSync('invocations.log', 'checked\\n');process.exit(" +
    (failed ? 7 : 0) + ');';
  const timeout = 25000;
  let release = !changed && !strict;
  let restored = false;
  let allowed = false;
  let commandReceipts = 0;
  let dependentStarted = false;
  const answer = '已生成脚本并结束检查。';
  return {
    titles: ['交付脚本验收', '生成自检脚本', ...(mixed || strict ? ['核对补充文件'] : []), '检查前置交付',
      ...(strict ? ['等待失败项'] : [])],
    async connect(form) {
      const edges = strict ? [[2, 3], [1, 4]] : mixed ? [[2, 3]] : [[1, 2]];
      for (const [source, target] of edges) {
        await form.locator('[data-node="' + source + '"]').click({ timeout });
        await form.locator('[data-node="' + target + '"]').click({ timeout });
      }
      assert.deepEqual(await form.locator('[data-edge]').evaluateAll(rows => rows.map(row => row.dataset.edge).sort()),
        edges.map(pair => pair.join('-')).sort());
    },
    respond({ developer, assigned, input, tool, results, text }) {
      if (strict && assigned('核对补充文件')) {
        assert.ok(!input.includes(command));
        const steps = text('补充检查已完成。');
        steps[0].ready = () => release;
        return steps;
      }
      if (mixed && assigned('核对补充文件')) {
        assert.ok(input.includes(missingFile) && !input.includes(command));
        return text('未找到补充文件。');
      }
      if (!developer) {
        assert.ok(assigned('检查前置交付') && allowed, 'the dependent must wait for an authorized handoff');
        assert.ok(input.includes(command) === false, 'the check command belongs to the original member only');
        if (strict) {
          assert.ok(input.includes('核对补充文件') && !input.includes('生成自检脚本'));
          if (!results.some(row => row.tool_call_id === 'delivery-followup'))
            return tool('delivery-followup', 'write', { file_path: 'followup.txt', content: 'verified' });
        }
        dependentStarted = true;
        return text('已收到核对通过的前置交付。');
      }
      assert.ok(input.includes(file) && input.includes(command), 'original member receives its checks');
      if (!results.some(row => row.tool_call_id === 'delivery-script')) {
        const steps = tool('delivery-script', 'write', { file_path: 'check-delivery.cjs', content: script });
        steps[0].ready = () => !changed || release;
        return steps;
      }
      if (absent) return text(answer);
      if (!results.some(row => row.tool_call_id === 'delivery-check'))
        return tool('delivery-check', process.platform === 'win32' ? 'PowerShell' : 'bash', {
          command, timeout: 15000,
        });
      commandReceipts++;
      return text(answer);
    },
    async configure(preview, plan) {
      const toggle = preview.getByTestId('team-verification-toggle');
      await toggle.waitFor({ timeout });
      assert.equal(await toggle.evaluate(button => button.parentElement.open), false);
      await toggle.click();
      const node = plan.nodes[0].nodeId;
      const path = preview.getByTestId('team-verification-file-' + node);
      await path.fill('../outside.txt');
      const send = preview.getByRole('button', { name: /^确认执行$|^Confirm execution$/ });
      assert.equal(await send.isDisabled(), true);
      await path.fill(file);
      const commandField = preview.getByTestId('team-verification-command-' + node);
      await commandField.fill(command);
      if (strict) {
        await preview.getByRole('checkbox').check();
        await preview.getByTestId('team-verification-file-' + plan.nodes[2].nodeId).fill('followup.txt');
      } else if (mixed) {
        await preview.getByTestId('team-verification-file-' + plan.nodes[1].nodeId).fill(missingFile);
      } else if (failed) {
        await preview.page().setViewportSize({ width: 390, height: 844 });
        await commandField.scrollIntoViewIfNeeded();
        assert.equal(await commandField.inputValue(), command);
        assert.equal(await path.inputValue(), file);
        assert.ok(await preview.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      }
      assert.equal(await send.isEnabled(), true);
    },
    async verify({ workspace, page, execution, context, counts, plan, observedRun, errors }) {
      const node = plan.nodes[0].nodeId;
      const status = (expected) => execution.locator('[data-verification-status="' + expected + '"]');
      const evidence = execution.getByTestId('team-delivery-' + node);
      const summary = execution.getByTestId('team-delivery-summary-' + node);
      const recheck = execution.getByRole('button', { name: /^重新核对交付$|^Recheck delivery$/ });
      const modal = page.getByTestId('team-execution-confirm');
      const digest = async () => createHash('sha256').update(await readFile(join(workspace, file))).digest('hex');
      let originalDigest, originalBytes;
      if (changed) {
        await execution.locator('[data-member-state="running"]').waitFor({ timeout });
        await execution.getByRole('button', { name: /暂停后续派发|Pause new tasks/ }).click({ timeout });
        const resume = execution.getByRole('button', { name: /继续未提交任务|Continue remaining/ });
        await resume.waitFor({ timeout });
        release = true;
        await status('verified').waitFor({ timeout });
        originalDigest = await digest();
        originalBytes = await readFile(join(workspace, file));
        await appendFile(join(workspace, file), '\n// Local edit after the original check.\n');
        assert.notEqual(await digest(), originalDigest);
        await resume.click({ timeout });
        await modal.getByText(command, { exact: true }).waitFor({ timeout });
        await modal.getByRole('button', { name: /^确认执行$|^Confirm execution$/ }).click({ timeout });
      }
      const expected = failed ? 'command_failed' : changed ? 'file_changed' : absent ? 'command_missing' : 'file_missing';
      await status(expected).waitFor({ timeout });
      const completedRows = execution.locator('[data-member-state="completed"]');
      const resumeIndependent = execution.getByRole('button', { name: /^继续独立任务$|^Continue independent tasks$/ });
      if (strict) {
        release = true;
        await completedRows.nth(1).waitFor({ timeout });
        await resumeIndependent.waitFor({ timeout });
      }
      if (mixed) await status('file_missing').waitFor({ timeout });
      await summary.click();
      await evidence.getByText(command, { exact: true }).waitFor({ timeout });
      await evidence.getByText(file, { exact: true }).waitFor({ timeout });
      assert.equal(await completedRows.count(), mixed || strict ? 2 : 1);
      assert.equal(await execution.locator('[data-member-state="blocked"]').count(), 1);
      assert.equal(await completedRows.first().getByRole('button').isEnabled(), true);
      assert.ok(!dependentStarted);
      observedRun.assertStarted(counts, mixed || strict ? 2 : 1);
      await execution.screenshot({ path: context.pathInArtifacts('delivery-blocked.png') });
      if (failed) assert.match(await summary.innerText(), /退出码 7|Exit code 7/);
      if (strict) {
        await resumeIndependent.click({ timeout });
        assert.deepEqual(await modal.getByRole('listitem').allTextContents(), ['检查前置交付']);
        await modal.getByText('followup.txt', { exact: true }).waitFor({ timeout });
        assert.ok((await modal.innerText()).includes(command));
        assert.ok(!dependentStarted);
        allowed = true;
        await modal.getByRole('button', { name: /^确认继续$|^Confirm continuation$/ }).click({ timeout });
        await completedRows.nth(2).waitFor({ timeout });
        await status('verified').waitFor({ timeout });
        observedRun.assertStarted(counts, 3);
        assert.ok(dependentStarted);
        assert.equal(await evidence.getAttribute('data-verification-status'), 'command_failed');
        assert.equal(await execution.locator('[data-member-state="blocked"]').count(), 1);
        await execution.screenshot({ path: context.pathInArtifacts('delivery-independent.png') });
      } else if ((failed && !mixed) || absent) {
        if (absent) assert.match(await evidence.innerText(), /Hook/);
        assert.equal(await recheck.count(), 0);
        await page.getByTestId('team-copy-project').waitFor({ timeout });
        await execution.locator('[data-member-state="completed"] button').click({ timeout });
        await page.getByText(answer, { exact: true }).last().waitFor({ timeout });
        await page.screenshot({ path: context.pathInArtifacts('delivery-original-session.png') });
      } else {
        if (changed) {
          await evidence.getByText(originalDigest, { exact: true }).waitFor({ timeout });
          await recheck.click({ timeout });
          await modal.getByText(originalDigest, { exact: true }).waitFor({ timeout });
          await modal.getByRole('button', { name: /^核对并继续$|^Recheck and continue$/ }).click({ timeout });
          await modal.waitFor({ state: 'hidden', timeout });
          await recheck.waitFor({ timeout });
          assert.equal(counts['team/run/control'], 3);
          assert.equal(await evidence.getAttribute('data-verification-status'), 'file_changed');
          await evidence.getByText(originalDigest, { exact: true }).waitFor({ timeout });
          assert.ok(!dependentStarted);
          await writeFile(join(workspace, file), originalBytes);
          assert.equal(await digest(), originalDigest);
          restored = true;
        } else await writeFile(join(workspace, missingFile), 'recovered delivery\n', { flag: 'wx' });
        await recheck.click({ timeout });
        assert.equal(await modal.getByTestId('team-verification-toggle').count(), 0);
        assert.ok((await modal.innerText()).includes(this.titles[0]));
        assert.ok((await modal.innerText()).includes(changed ? file : missingFile));
        assert.equal((await modal.innerText()).includes(command), !mixed);
        assert.equal(counts['team/run/control'] ?? 0, changed ? 3 : 0);
        allowed = true;
        await modal.getByRole('button', { name: /^核对并继续$|^Recheck and continue$/ }).click({ timeout });
        await status('verified').waitFor({ timeout });
        await completedRows.nth(mixed ? 2 : 1).waitFor({ timeout });
        if (mixed) {
          assert.equal(await evidence.getAttribute('data-verification-status'), 'command_failed');
          assert.equal(await recheck.count(), 0);
          observedRun.assertStarted(counts, 3);
        } else {
          await evidence.getByText(await digest(), { exact: true }).waitFor({ timeout });
          await execution.getByText(/所有成员的本轮执行已结束|All member turns ended/).waitFor({ timeout });
          observedRun.assertCompleted(counts, plan);
        }
        assert.ok(dependentStarted);
        await execution.screenshot({ path: context.pathInArtifacts('delivery-verified.png') });
      }
      const log = readFile(join(workspace, 'invocations.log'), 'utf8');
      if (absent) await assert.rejects(log, { code: 'ENOENT' });
      else assert.equal(await log, 'checked\n');
      assert.equal(commandReceipts, absent ? 0 : 1);
      assert.equal(counts['team/run/control'] ?? 0, changed ? 4 : absent || (failed && !mixed && !strict) ? 0 : 1);
      assert.equal(observedRun.evidence().runIds.length, 1);
      assert.deepEqual(errors, []);
      await context.writeArtifactJson('delivery.json', {
        scenario, expected, restored, dependentStarted, commandReceipts, counts, run: observedRun.evidence(), errors,
        synthetic: true,
      });
    },
  };
}
