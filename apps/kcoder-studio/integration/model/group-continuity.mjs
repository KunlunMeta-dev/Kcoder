import assert from 'node:assert/strict';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const capabilities = {
  integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
  groupChatEventsV1: true, groupChatListV1: true, groupChatFollowUpV1: true,
  groupChatConsultV1: true, groupChatCallProcessV1: true, groupChatCloseV1: true,
  groupChatArbitrationV1: true, groupChatDecisionPolicyV2: true,
};
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hasNumber = (text, n) => new RegExp('(?:^|[^0-9])' + n + '(?:$|[^0-9])').test(text);

// The fixture sets a cost ceiling and asks for a numerical balance. Reviewers
// previously accepted a draft that also prohibited use of the balance.
export function checkDecisionScope(plan) {
  const content = [plan.conclusion, plan.markdown].join('\n').replace(/[*_]/g, '');
  const rest = '(?:剩余预算|预算余额|余款|结余|余额|110\\s*元)';
  const restriction = '(?:禁止|不得|不可|严禁|不允许|不能)(?:被|再|另行|擅自)?(?:动用|挪用|使用|支配|花费|占用)';
  const clause = '[^，。；！？\\n]{0,16}';
  const unsupported = new RegExp(rest + clause + restriction + '|' + restriction + clause + rest);
  // Native omits empty action lists when serializing a plan.
  return { noInventedSpendingBan: !unsupported.test(content),
    noExecutionSteps: plan.actions === undefined || (Array.isArray(plan.actions) && plan.actions.length === 0) };
}

// This charter asks for a decision only and explicitly forbids booking.
// Executable-plan tests keep their separate, stricter action-list contract.
export function verifyRoomSelection(room, coverage) {
  assert.equal(room.phase, 'finalized');
  assert.equal(coverage.active, 0);
  assert.ok(coverage.sources > 0 && coverage.missing === 0);
  const { plan } = room;
  assert.ok(plan?.markdown?.trim() && plan.conclusion?.trim());
  assert.equal(createHash('sha256').update(plan.markdown).digest('hex'), plan.sha256);
  const audits = plan.audits.filter(({ report }) =>
    report.planVersion === plan.version && report.planSha256 === plan.sha256);
  assert.ok(new Set(audits.map(item => item.memberId)).size >= 2 && audits.every(item => item.report.faithful),
    'the exact version and digest need approval from two distinct reviewers');
  const rooms = [['甲室', 32, 600], ['乙室', 40, 740], ['丙室', 60, 910]];
  const eligible = rooms.filter(([, seats, price]) => seats >= 37 && price <= 850);
  assert.equal(eligible.length, 1);
  const [[name, seats, price]] = eligible;
  const checks = {
    ...checkDecisionScope(plan),
    selected: plan.conclusion.includes(name),
    capacity: hasNumber(plan.markdown, seats),
    rent: hasNumber(plan.markdown, price),
    spare: hasNumber(plan.markdown, seats - 37),
    balance: hasNumber(plan.markdown, 850 - price),
    alternatives: rooms.every(([label]) => plan.markdown.includes(label)),
  };
  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
  assert.deepEqual(failed, [], 'review the decision, arithmetic and scope against the original charter');
  return { ...checks, version: plan.version, verifiedAudits: audits.length };
}

// The Linux integration runner and the ordinary Windows QA actor own their
// processes separately. Both verify the same public room events and receipts.
export function participants(model) {
  return ['Chair', 'Cost', 'Packing'].map(displayName => ({
    displayName, workMode: 'kcoder', model: model.model, provider: model.provider,
  }));
}

export async function readHistory(call, roomId, events) {
  let cursor = events.size ? Math.max(...events.keys()) : 0;
  for (let page = 0; page < 32; page++) {
    const result = await call('group/read', { roomId, afterSequence: cursor, limit: 16 });
    assert.equal(result.room.roomId, roomId);
    for (const event of result.events) events.set(event.sequence, event);
    if (result.nextAfterSequence >= result.observedThrough) return result.room;
    assert.ok(result.nextAfterSequence > cursor, 'history cursor must advance');
    cursor = result.nextAfterSequence;
  }
  assert.fail('unbounded room pagination');
}

export async function exerciseDiscussion({ call, restart, model, ordered, facts, deadline, signal, progress }) {
  const events = new Map();
  const members = participants(model);
  let room;
  async function ask(question, targets = [], dependent = false) {
    const request = { roomId: room.roomId, expectedSequence: room.lastSequence,
      clientRequestId: randomUUID(), question, targets, meetingFollowUp: true };
    const receipt = await call('group/consult/ask', request);
    const seq = receipt.messageSequence;
    assert.ok(Number.isSafeInteger(seq));
    const expected = targets.length ? targets : [room.author];
    while (Date.now() < deadline && !signal?.aborted) {
      room = await readHistory(call, room.roomId, events);
      const rows = [...events.values()].filter(e => e.payload?.purpose?.questionSequence === seq);
      const settled = rows.filter(e => e.kind === 'CallSettled');
      if (settled.length >= expected.length || room.paused) {
        const starts = rows.filter(e => e.kind === 'CallStarted');
        facts.calls.push({ seq, started: starts.map(e => e.sequence), finished: settled.map(e => e.sequence),
          outcomes: settled.map(e => [e.payload.outcome, e.payload.providerFailure ?? null]), pause: room.paused ?? null });
        assert.equal(events.get(seq)?.payload?.clientRequestId, request.clientRequestId);
        assert.equal(room.paused ?? null, null);
        assert.deepEqual(settled.map(e => e.payload.memberId).sort(), [...expected].sort());
        assert.equal(starts.length, expected.length);
        for (const e of settled) {
          assert.equal(e.payload.outcome, 'submitted');
          assert.equal(e.payload.submission?.type, 'consult_answered');
          const processPage = await call('group/call/process.read', { roomId: room.roomId, callId: e.payload.callId, afterOffset: 0 });
          assert.ok(processPage.available && processPage.entries.length);
        }
        if (targets.length > 1) {
          assert.equal(starts.at(-1).sequence < settled[0].sequence, !dependent, 'unexpected scheduling of member calls');
        }
        const answers = expected.map(id => settled.find(e => e.payload.memberId === id).payload.submission.markdown);
        facts.outcomes.push({ lengths: answers.map(value => value.length), processVisible: true });
        await progress?.(facts);
        return { answers, request, seq };
      }
      await delay(240, undefined, { signal });
    }
    assert.fail('group reply did not settle by the observation deadline');
  }

  const draft = { charter: { topic: '培训物料核对', goal: '核对培训资料的采购和装箱数量，仅讨论，不执行采购。' },
    members, author: 0, language: 'zh-CN', budget: {}, webEnabled: false };
  const validation = await call('group/validate', draft);
  assert.deepEqual(validation.errors, []);
  ({ room } = await call('group/create', { clientRequestId: randomUUID(), draft }));
  const ids = members.slice(1).map(({ displayName }) => room.members.find(m => m.profile.displayName === displayName).profile.memberId);
  if (ordered) {
    const a = randomInt(50, 90), b = randomInt(17, 33);
    const pair = await ask(`@Cost 计算 ${a} 乘以 ${b}，只输出整数。\n@Packing 根据前一位算出的结果再加13，只输出最终整数。`, ids, true);
    assert.ok(hasNumber(pair.answers[0], a * b) && hasNumber(pair.answers[1], a * b + 13),
      'second participant must receive the actual earlier result');
    const closed = await call('group/close', { roomId: room.roomId, expectedSequence: room.lastSequence });
    assert.equal(closed.room.phase, 'closed');
    return { ...facts, dependencyRespected: true, resultMatches: true };
  }
  const first = await ask('每位学员一份培训材料，每份17元，每箱最多装8份。先问我本期有多少人，再算总价和所需箱数。');
  const clarification = first.answers[0];
  facts.clarification = { askedForSize: /人数|多少|几人|几位|多少位/.test(clarification), rawMarker: clarification.includes('[ASK_USER]') };
  assert.ok(facts.clarification.askedForSize && !facts.clarification.rawMarker);
  const count = randomInt(34, 48);
  const code = 'BX' + randomInt(10000, 99999);
  const supplemental = await ask('用户补充：本期共' + count + '名学员，批号' + code + '。请只回复人数和批号，不分派工作，稍后我会点名。');
  assert.ok(hasNumber(supplemental.answers[0], count) && supplemental.answers[0].includes(code));
  const pair = await ask('@Cost 根据前面确认的学员人数和单价计算总价，只写数字和单位。\n@Packing 根据前面确认的人数和箱容量，计算至少需要多少个箱子，只写数字和单位。', ids);
  const total = count * 17, cartons = Math.ceil(count / 8);
  facts.arithmetic = { cost: hasNumber(pair.answers[0], total), boxes: hasNumber(pair.answers[1], cartons) };
  assert.ok(facts.arithmetic.cost && facts.arithmetic.boxes, 'the member answers must use earlier user facts');
  const previous = digest([...events.values()]);
  await restart();
  events.clear();
  room = await readHistory(call, room.roomId, events);
  assert.equal(digest([...events.values()]), previous, 'persisted events changed across restart');
  assert.equal((await call('group/consult/ask', pair.request)).messageSequence, pair.seq);
  const summary = await ask('请直接汇总两位成员的答案，写出前面确认的批号、采购总价和最少箱数，不要再次分派任务。');
  assert.ok(summary.answers[0].includes(code) && hasNumber(summary.answers[0], total) && hasNumber(summary.answers[0], cartons));
  assert.equal([...events.values()].filter(e => e.kind === 'ConsultAsked').length, 4);
  assert.equal([...events.values()].filter(e => e.kind === 'CallStarted').length, 5);
  const closed = await call('group/close', { roomId: room.roomId, expectedSequence: room.lastSequence });
  assert.equal(closed.room.phase, 'closed');
  return { ...facts, persisted: true, uniqueInputs: 4, duplicateReplayed: false, summaryMatches: true, closed: true };
}
