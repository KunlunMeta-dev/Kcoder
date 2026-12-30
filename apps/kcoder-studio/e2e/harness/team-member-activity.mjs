import assert from 'node:assert/strict';
import { waitFor } from './run-context.mjs';

// Hold the member between tool calls. The board owns dispatch, so opening
// the member can deliver both a persisted history prefix and a live replay.
export function createMemberActivityCheck(context) {
  let completed = 0;
  let permitted = 2;
  return {
    next(results, tool, done) {
      completed = results.length;
      const steps = completed < 5
        ? [
            { delta: { role: 'assistant', reasoning_content: 'Inspect member output ' + completed } },
            ...tool('verify-' + completed, 'read', { file_path: 'snake.html', limit: 10 + completed }),
          ]
        : done;
      steps[0].ready = () => permitted > results.length;
      return steps;
    },
    async verify(page, execution, projects, title) {
      const headings = page.getByTestId('process-activity-toggle');
      const board = async () => {
        await page.getByTestId('task-workspace-button').click();
        await page.getByTestId('team-projects-tab').click();
        await projects.getByText(title, { exact: true }).first().click({ timeout: 12000 });
      };
      const open = async () => {
        await execution.getByRole('button', { name: /贪吃蛇的web开发/ }).click({ timeout: 12000 });
        await page.getByTestId('chat-message-input').waitFor({ timeout: 12000 });
      };
      const advance = async count => {
        permitted = count;
        await waitFor(() => completed === count, 30000, 'member call ' + count, 100, context.abortSignal);
      };
      const check = async (count, name) => {
        const pattern = new RegExp('工具调用 ' + count + '(?![0-9])|' + count + ' tool calls');
        await headings.filter({ hasText: pattern }).last().waitFor({ timeout: 12000 });
        if (name) await page.screenshot({ path: context.pathInArtifacts(name + '.png') });
        const rows = await headings.allTextContents();
        assert.equal(rows.length, 1, 'Overlapping member activity: ' + rows.join(' / '));
        assert.match(rows[0], pattern);
      };
      try {
        await advance(2);
        await open();
        await check(2);
        await advance(3);
        await check(3);
        await board();
        await advance(4);
        await open();
        await check(4);
        await advance(5);
        await check(5, 'member-active');
      } finally {
        permitted = 6;
      }
      await page.getByText('开发会话已写入 snake.html。', { exact: true }).last().waitFor({ timeout: 20000 });
      const summary = page.getByTestId('final-processing-toggle').last();
      await page.getByTestId('turn-process-status').last().filter({ hasText: /已完成|Completed/ }).waitFor();
      if (await summary.getAttribute('aria-expanded') === 'false') await summary.click();
      await check(5, 'member-complete');
      await board();
    },
  };
}
