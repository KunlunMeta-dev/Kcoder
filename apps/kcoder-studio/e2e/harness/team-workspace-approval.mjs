import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openPermissionCard } from './composer-input.mjs';
import { waitFor } from './run-context.mjs';
import { openProject } from './team-workspace-observation.mjs';

const timeout = 20000;
const project = '成员交互与会话归属';
const writer = '准备一份校对记录';
const reader = '选择归档格式';
const file = 'owned-approval-record.txt';
const content = 'WORKSPACE_APPROVAL_CONFIRMED';
const prompt = '这份归档需要保留哪种格式？';
const choice = '保留短版';
const privateValues = [file, content, prompt, choice];

function containsBody(text) {
  return privateValues.some(value => text.includes(value));
}

function identity(kind, id, params) {
  return {
    kind, id, item: params[kind + 'Id'], epoch: params.appServerEpoch,
    threadId: params.threadId, turnId: params.turnId,
  };
}

// Only the resumed member receives the original request. Compare its wire
// identity with the response and the host's terminal receipt, without retaining
// the prompt, file body or answer in the browser evidence.
export function workspaceApprovalCheck() {
  const members = new Map();
  const requests = [], replies = [], receipts = [];
  const hints = new Map();
  const completed = [];
  let exposed = false;
  return {
    titles: [project, writer, reader],
    // Allow asking the synthetic question itself, so it needs one answer
    // while the separate write still requires an explicit permission decision.
    permissions: { permission_mode: 'ask', allowed_tools: ['AskUserQuestion'] },
    async connect(form) {
      assert.equal(await form.locator('[data-edge]').count(), 0);
    },
    async configure(_preview, plan) {
      assert.ok(plan.nodes.every(node => !node.dependsOn.length));
    },
    respond({ own, assigned, results, tool, text }) {
      const writing = assigned(writer);
      const kind = writing ? 'approval' : 'question';
      assert.ok(writing || assigned(reader));
      if (!results.length) {
        assert.ok(!members.has(kind));
        members.set(kind, own);
        if (writing) return tool('member-write', 'write', { file_path: file, content });
        return tool('member-question', 'AskUserQuestion', {
          questions: [{
            header: '归档', question: prompt, multi_select: false,
            options: [
              { label: choice, description: '只留校对结论' },
              { label: '保留长版', description: '包含处理过程' },
            ],
          }],
        });
      }
      assert.equal(results.length, 1);
      assert.equal(results[0].tool_call_id, writing ? 'member-write' : 'member-question');
      if (!writing) assert.ok(JSON.stringify(results[0].content).includes(choice));
      completed.push(kind);
      return text('本项已完成。');
    },
    observeClient({ id, result }) {
      if (!result?.approvalId && !result?.questionId) return;
      const kind = result.approvalId ? 'approval' : 'question';
      const expected = kind === 'approval' ? result.decision === 'accept'
        : Object.values(result.answers ?? {}).some(item => item.answers?.includes(choice));
      replies.push({ identity: identity(kind, id, result), expected });
    },
    observeServer({ id, params, result, method }, responseTo) {
      if (responseTo === 'team/run/read' && result?.members) {
        exposed ||= containsBody(JSON.stringify(result));
        for (const member of result.members) {
          if (member.interaction) hints.set(member.interaction, member);
        }
      }
      const [kind, event] = method?.split('/') ?? [];
      if (kind !== 'approval' && kind !== 'question') return;
      if (event === 'request') requests.push(identity(kind, id, params));
      if (event === 'resolved') receipts.push({
        identity: identity(kind, params.requestId, params), reason: params.reason,
      });
    },
    async verify({ page, context, workspace, execution, counts, observedRun, successfulResumes, plan, errors }) {
      const marker = join(workspace, file);
      const row = title => execution.locator('[data-member-state="running"]').filter({ hasText: title });
      const button = title => row(title).getByRole('button').filter({ hasText: /去处理|Respond/ });
      const wait = (predicate, label) => waitFor(predicate, timeout, label, 50, context.abortSignal);
      const pending = async (kind, title, status) => {
        await row(title).getByText(status).waitFor({ timeout });
        await button(title).waitFor({ timeout });
        assert.equal(containsBody(await execution.innerText()), false);
        assert.equal(exposed, false);
        assert.equal(hints.get(kind)?.threadId, members.get(kind));
        assert.ok(hints.get(kind).turnId);
        assert.equal(requests.some(item => item.kind === kind), false);
      };
      const visit = async (kind, title) => {
        await button(title).click({ timeout });
        await wait(() => requests.some(item => item.kind === kind), 'original ' + kind + ' delivered');
        const request = requests.find(item => item.kind === kind);
        assert.ok(request.item && request.epoch && request.id != null);
        assert.equal(request.threadId, members.get(kind));
        assert.equal(request.turnId, hints.get(kind).turnId);
        assert.ok(successfulResumes.has(request.threadId));
      };
      try {
        await pending('approval', writer, /^(等待审批|Approval needed)$/);
        await pending('question', reader, /^(等待回答|Answer needed)$/);
        observedRun.assertStarted(counts, 2);
        assert.notEqual(members.get('approval'), members.get('question'));
        await assert.rejects(readFile(marker), { code: 'ENOENT' });
        await execution.screenshot({ path: context.pathInArtifacts('member-interactions.png') });
        await visit('approval', writer);
        const approval = await openPermissionCard(page);
        assert.ok((await approval.innerText()).includes(file));
        await approval.locator('[data-testid^="request-user-input-option-"]')
          .filter({ hasText: /Allow once|仅允许这一次/ }).click({ timeout });
        await wait(() => completed.includes('approval'), 'approved tool result returned');
        assert.equal(await readFile(marker, 'utf8'), content);
        await openProject(page, project, undefined, async projects => {
          const running = projects.getByTestId('team-show-running');
          await running.click({ timeout });
          assert.equal(await running.getAttribute('aria-pressed'), 'true');
          await projects.getByRole('button', { name: project, exact: true }).waitFor({ timeout });
          assert.equal(containsBody(await projects.innerText()), false);
          await projects.screenshot({ path: context.pathInArtifacts('running-project-filter.png') });
          await projects.getByTestId('team-show-attention').click({ timeout });
          await projects.getByRole('button', { name: project, exact: true }).waitFor({ timeout });
          assert.equal(containsBody(await projects.innerText()), false);
          await projects.screenshot({ path: context.pathInArtifacts('pending-project-filter.png') });
          await running.click({ timeout });
        });
        await pending('question', reader, /^(等待回答|Answer needed)$/);
        await visit('question', reader);
        const question = page.getByTestId('request-user-input-card').filter({ hasText: prompt });
        const trigger = page.locator('[data-testid^="composer-status-trigger-interaction:"]');
        await trigger.waitFor({ timeout });
        if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click({ timeout });
        await question.getByText(choice, { exact: true }).click({ timeout });
        await wait(() => completed.includes('question'), 'answer reached the original member');
        await openProject(page, project, undefined, async projects => {
          const running = projects.getByTestId('team-show-running');
          await running.waitFor({ timeout });
          assert.equal(await running.getAttribute('aria-pressed'), 'true');
          await projects.getByText(/当前没有运行中的项目|No projects are running/).waitFor({ timeout });
          assert.equal(await projects.getByRole('button', { name: project, exact: true }).count(), 0);
          await projects.getByTestId('team-show-current').click({ timeout });
        });
        await execution.getByText(/所有成员的本轮执行已结束|All member turns ended/).waitFor({ timeout });
        observedRun.assertCompleted(counts, plan);
        assert.equal(exposed, false);
        assert.deepEqual(completed, ['approval', 'question']);
        assert.deepEqual(requests.map(item => item.kind), completed);
        assert.deepEqual(replies, requests.map(identity => ({ identity, expected: true })));
        assert.deepEqual(receipts, requests.map(identity => ({ identity, reason: 'client_response' })));
        assert.deepEqual(errors, []);
      } finally {
        await context.writeArtifactJson('workspace-approval.json', {
          synthetic: true, exposed, requests, replies, receipts, completed, run: observedRun.evidence(),
        });
      }
    },
  };
}
