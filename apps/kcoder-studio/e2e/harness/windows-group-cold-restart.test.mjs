import assert from 'node:assert/strict';
import test from 'node:test';
import { groupContinuityResponseScript } from './group-pause-continuity.mjs';
import { createColdGroupFixture } from './windows-group-cold-restart.mjs';

const workspace = 'C:\\owned\\测试';
const reportForTest = () => ({ desktop: [], posts: 0, checks: {}, unexpectedRequests: 0 });

test('a failed desktop launch rejects before a room can be created', async () => {
  const report = reportForTest();
  const group = createColdGroupFixture(report);
  const failed = new Error('owned startup failure');
  await assert.rejects(group.exercise(workspace, async () => { throw failed; }), error => error === failed);
  assert.equal(report.phase, 'launch-1');
  assert.deepEqual(report.checkpoints, []);
  assert.deepEqual(report.checks, {});
});

test('a clean exit before the page attaches cannot leave the room client waiting', async () => {
  const report = reportForTest();
  const group = createColdGroupFixture(report, { leaveRunning: true });
  await assert.rejects(group.exercise(workspace, async () => {}), /desktop exited before attach/i);
  assert.equal(report.posts, 0);
  assert.deepEqual(report.checks, {});
});

test('an unconfirmed initialization records only the failure category and never retries', async () => {
  const report = reportForTest();
  const group = createColdGroupFixture(report);
  let attempts = 0;
  const page = {
    evaluate: async (_fn, action) => {
      if (action === workspace) return true;
      assert.equal(action, 'initialize');
      attempts++;
      return { error: { code: -32000, message: 'private detail' }, disconnected: true };
    },
  };
  await assert.rejects(group.exercise(workspace, async body => body(page)), /not confirmed/);
  assert.equal(attempts, 1);
  assert.deepEqual(report.rpcFailure, { method: 'initialize', code: -32000, timedOut: false, closed: true });
  assert.ok(!JSON.stringify(report).includes('private detail'));
  assert.deepEqual(report.checkpoints, []);
});

test('the model script holds one proposal and rejects replays of either completed proposal', () => {
  const script = groupContinuityResponseScript();
  let requestNumber = 0;
  const proposal = yourAlias => script.steps({ requestNumber: ++requestNumber, body: {
    messages: [{ content: [{ text: JSON.stringify({ kind: 'assignment', assignment: {}, yourAlias }) }] }],
    tools: [{ function: { name: 'SubmitProposal' } }],
  } });
  assert.equal(proposal('first')[1].finishReason, 'tool_calls');
  const held = proposal('second');
  assert.match(held[0].delta.content, /pending proposal progress/);
  assert.equal(held[1].ready(), false);
  assert.equal(proposal('second')[1].finishReason, 'tool_calls');
  assert.throws(() => proposal('first'), /never run again/);
  assert.throws(() => proposal('second'), /never run again/);
});
