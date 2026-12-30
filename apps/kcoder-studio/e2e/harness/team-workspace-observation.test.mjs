import assert from 'node:assert/strict';
import test from 'node:test';
import { workspaceObservation, lostObservation } from './team-workspace-observation.mjs';

const plan = { threadId: 'root', nodes: [{ nodeId: 'a' }, { nodeId: 'b' }] };
const hosted = { 'team/run/start': 1, 'team/run/read': 2, 'thread/start': 1 };
const done = {
  runId: 'run', state: 'completed', scheduled: false,
  members: plan.nodes.map(({ nodeId }) => ({ nodeId, threadId: 't-' + nodeId, turnId: 'turn-2', state: 'completed' })),
};

test('hosted observations use the exact thread and turn pair even for reversed model admission', () => {
  const memberBriefs = new Map();
  const probe = workspaceObservation({
    titles: ['Project', 'One', 'Two'], createdMembers: [], dispatched: [], memberTiming: [], memberBriefs,
  });
  probe.observe('initialize', { capabilities: { experimental: { teamRunV2: true } } });
  const accept = () => probe.observeModel('成员 · 02 / 2\n本会话 ID · t-b\n本会话任务 · Two\n– 01 · One (t-a)', '', { tools: [] }, []);
  accept();
  assert.deepEqual(memberBriefs.get('t-b').peers, ['t-a']);
  probe.observeModel('Member · 01 / 2\nYour thread ID · t-a\nYour assignment · One', '', { tools: [] }, []);
  probe.observe('team/run/read', done);
  probe.assertCompleted(hosted, plan);
  assert.throws(accept);
  assert.throws(() => probe.assertCompleted({ ...hosted, 'turn/start': 1 }, plan));
  probe.observe('team/run/read', { ...done, runId: 'other-run' });
  assert.throws(() => probe.assertCompleted(hosted, plan));
});

test('legacy observations still require an outbound request for each member', () => {
  const probe = workspaceObservation({
    titles: ['Project', 'One', 'Two'], createdMembers: ['t-a', 't-b'], memberTiming: [{}, { developmentEnded: true }],
    memberBriefs: new Map(), dispatched: [
      { threadId: 't-a', clientMessageId: 'one' },
      { threadId: 't-b', clientMessageId: 'two', developmentEnded: true },
    ],
  });
  const counts = { 'thread/start': 3, 'turn/start': 2 };
  probe.assertCompleted(counts, plan);
  assert.throws(() => probe.assertCompleted(hosted, plan));
});

test('a hosted receipt fault only affects the selected observation and leaves host outcomes intact', () => {
  const original = { jsonrpc: '2.0', id: 9, result: done };
  const fault = (method, index) => lostObservation(true, method, original, 't-a', index);
  assert.equal(fault('team/run/start', 0), undefined);
  assert.equal(fault('team/run/read', 0).error.code, -32000);
  assert.deepEqual(fault('team/run/read', 1).result.members.map(member => member.state), ['unknown', 'completed']);
  assert.equal(fault('team/run/read', 2), undefined);
  assert.deepEqual(done.members.map(member => member.state), ['completed', 'completed']);
});
