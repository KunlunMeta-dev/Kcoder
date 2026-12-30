import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { verifyRoomSelection } from './group-continuity.mjs';

const coverage = { sources: 14, active: 0, missing: 0 };

function selection(extra = '') {
  const conclusion = '选乙室，40 座，租金 740 元，余 3 座，剩余预算 110 元。';
  const markdown = conclusion + '甲室缺座，丙室超过预算。' + extra;
  const sha256 = createHash('sha256').update(markdown).digest('hex');
  const audits = ['first', 'second'].map(memberId => ({ memberId, report: {
    planVersion: 2, planSha256: sha256, faithful: true,
  } }));
  return { phase: 'finalized', plan: { version: 2, conclusion, markdown, sha256, audits } };
}

test('the selection fixture accepts the numerical decision and the requested stop condition', () => {
  const room = selection('若人数增加到 41 人，必须重新核对容量。未预订。');
  assert.equal(verifyRoomSelection(room, coverage).verifiedAudits, 2);
  room.plan.actions = [];
  assert.equal(verifyRoomSelection(room, coverage).noExecutionSteps, true);
});

test('two positive reviews cannot legitimize added spending rules or execution steps', () => {
  for (const extra of ['剩余 **110 元为不可动用余额**。', '不得挪用剩余预算。']) {
    assert.throws(() => verifyRoomSelection(selection(extra), coverage), /review the decision/);
  }
  const room = selection();
  room.plan.actions = [{ step: 'reserve a room' }];
  assert.throws(() => verifyRoomSelection(room, coverage), /review the decision/);
});

test('the selection needs complete sources and distinct reviewers for the exact version and bytes', () => {
  assert.throws(() => verifyRoomSelection(selection(), { ...coverage, missing: 1 }));
  for (const change of [
    room => { room.phase = 'drafting'; },
    room => { room.plan.markdown += ' changed'; },
    room => { room.plan.audits[1].memberId = 'first'; },
    room => { room.plan.audits[1].report.planVersion = 1; },
    room => { room.plan.audits[1].report.faithful = false; },
  ]) {
    const room = selection();
    change(room);
    assert.throws(() => verifyRoomSelection(room, coverage));
  }
});
