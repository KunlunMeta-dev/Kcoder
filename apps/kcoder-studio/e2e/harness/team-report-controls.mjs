import assert from 'node:assert/strict';
import { waitFor } from './run-context.mjs';
import { openProject } from './team-workspace-observation.mjs';

// Two dependent reports are gated independently. Verify the first settles
// during pause, and stop the resumed request before returning its response.
export function reportControlCheck(scenario) {
  const early = scenario === 'report-controls-early';
  if (!early && scenario !== 'report-controls') return;
  const submitted = [], accepted = [], snapshots = [];
  const released = new Set();
  return {
    ready(index) { return released.has(index); },
    observeClient({ method, params }) {
      if (method !== 'team/start' && method !== 'team/control') return;
      const { graphId, graphRevision, requestId, strict } = params;
      submitted.push({ graphId, graphRevision, requestId, strict, action: params.action ?? 'start' });
    },
    observeServer({ result }, method) {
      if (!['team/start', 'team/control', 'team/read'].includes(method)) return;
      const { graph, operation } = result ?? {};
      if (method !== 'team/read' && operation?.state === 'accepted')
        accepted.push({ graphId: operation.graphId, requestId: operation.requestId });
      if (graph) snapshots.push({
        graphId: graph.graphId, revision: graph.graphRevision, strict: graph.strict,
        state: graph.state, stopRequested: graph.stopRequested, operationId: operation?.requestId,
        attempts: graph.attempts.map(({ nodeId, attemptId, state }) => ({ nodeId, attemptId, state })),
      });
    },
    async verify({ context, page, board, projectTitle, counts, modelCalls, errors }) {
      const timeout = 20000;
      const wait = (test, label) => waitFor(test, timeout, label, 60, context.abortSignal);
      const click = name => board.getByRole('button', { name, exact: true }).click({ timeout });
      const modal = board.getByRole('group', { name: '确认', exact: true });
      const capture = name => modal.screenshot({ path: context.pathInArtifacts(name + '.png') });
      const last = () => snapshots.at(-1);
      // The launch receipt precedes member admission. Wait for both the
      // actual dispatch revision and its visible activity before acting.
      const active = async count => {
        await wait(() => modelCalls.report === count && last()?.state === 'running' &&
          last().attempts.length === count, 'dispatched report ' + count);
        await board.locator('dl > div').filter({ hasText: '活动中' })
          .locator('dd').filter({ hasText: /^1$/ }).waitFor({ timeout });
      };
      try {
        await click('仅生成报告');
        const strict = modal.getByRole('checkbox', { name: /若某项报告失败，暂停派发后续任务/ });
        assert.equal(await strict.isChecked({ timeout }), false);
        await strict.check({ timeout });
        assert.ok(await strict.isChecked());
        await capture('report-strict');
        assert.equal(submitted.length, 0);
        await click('确认');
        if (early) {
          // The provider can receive the first request before the next
          // team/read publishes its attempt. Act on the actual launch receipt.
          await wait(() => modelCalls.report === 1 && accepted.length === 1, 'first request admitted');
          assert.equal(accepted[0].requestId, submitted[0].requestId);
          assert.equal(accepted[0].graphId, last().graphId);
          assert.ok(snapshots.filter(row => row.state === 'running' && row.operationId)
            .every(row => row.operationId === accepted[0].requestId));
        } else await active(1);
        assert.equal(submitted[0].strict, true);
        assert.equal(last().strict, true);
        await click('暂停');
        await modal.getByText(/派发新的报告任务/).waitFor({ timeout });
        await capture('report-pause');
        await click('确认');
        await wait(() => last()?.state === 'paused', 'pause accepted');
        released.add(0);
        await wait(() => last().state === 'paused' && last().attempts.some(a => a.state === 'verified'),
          'in-flight report settled while paused');
        assert.equal(last().attempts.length, 1);
        assert.equal(modelCalls.report, 1);
        await click('继续');
        await modal.getByText(/已启用严格模式/).waitFor({ timeout });
        await capture('report-resume');
        assert.equal(submitted.length, 2);
        await click('确认');
        await active(2);
        assert.equal(submitted[2].strict, true);
        await click('停止');
        await modal.getByText(/派发报告任务。已发送的请求/).waitFor({ timeout });
        await click('取消');
        assert.equal(counts['team/control'], 2);
        await click('停止');
        await capture('report-stop');
        await click('确认');
        await board.getByText(/目标已接纳报告停止请求/).waitFor({ timeout });
        assert.equal(accepted.length, 4);
        released.add(1);
        await page.reload({ waitUntil: 'domcontentloaded' });
        const previous = snapshots.length;
        await openProject(page, projectTitle);
        await wait(() => snapshots.length > previous && (last().stopRequested || last().state === 'stopped'),
          'stop persisted after reload');
        await board.getByText(/已停止/).first().waitFor({ timeout });
        await board.screenshot({ path: context.pathInArtifacts('report-stop-reopened.png') });
        assert.deepEqual(submitted.map(row => row.action), ['start', 'pause', 'resume', 'stop']);
        assert.equal(new Set(submitted.map(row => row.requestId)).size, 4);
        assert.ok(submitted.every(row => row.graphId === last().graphId));
        assert.deepEqual(accepted, submitted.map(({ graphId, requestId }) => ({ graphId, requestId })));
        assert.equal(modelCalls.report, 2);
        assert.equal(counts['team/run/start'] ?? 0, 0);
        assert.equal(counts['turn/start'] ?? 0, 0);
        assert.deepEqual(errors, []);
      } finally {
        await context.writeArtifactJson('report-controls.json', {
          synthetic: true, early, submitted, accepted, snapshots, modelCalls, errors,
        });
      }
    },
  };
}
