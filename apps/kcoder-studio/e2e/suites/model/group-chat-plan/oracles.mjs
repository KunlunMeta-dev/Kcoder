import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const csv = text => {
  const [header, ...rows] = text.trim().split(/\r?\n/).map(line => line.split(','));
  return rows.map(row => Object.fromEntries(header.map((name, index) => [name, row[index]])));
};
const inMonth = stamp => stamp >= '2026-09-30T16:00:00Z' && stamp < '2026-10-31T16:00:00Z';
const sum = (a, b) => a + b;

export async function ledgerOracle(workspace) {
  const read = async name => csv(await readFile(resolve(workspace, name), 'utf8'));
  const orders = new Map((await read('orders.csv')).map(row => [row.order_id, row]));
  const duplicatePaymentIds = new Set(), duplicateRefundIds = new Set();
  const unique = (rows, field, duplicates) => {
    const map = new Map();
    for (const row of rows) { if (map.has(row[field])) { assert.deepEqual(map.get(row[field]), row, 'fixture duplicates must be identical'); duplicates.add(row[field]); } else map.set(row[field], row); }
    return [...map.values()];
  };
  const payments = unique(await read('payments.csv'), 'payment_id', duplicatePaymentIds);
  const refunds = unique(await read('refunds.csv'), 'refund_id', duplicateRefundIds);
  const valid = new Map(), quarantinedPaymentIds = [], quarantinedRefundIds = [], cancelledOrderPaidIds = new Set();
  for (const p of payments) {
    if (p.status !== 'succeeded') continue;
    const order = orders.get(p.order_id);
    if (!order || order.currency !== p.currency || order.amount_minor !== p.amount_minor) quarantinedPaymentIds.push(p.payment_id);
    else { valid.set(p.payment_id, p); if (inMonth(p.occurred_at) && order.status === 'cancelled') cancelledOrderPaidIds.add(order.order_id); }
  }
  const allRefunds = new Map();
  for (const r of refunds.filter(r => r.status === 'succeeded')) {
    const group = allRefunds.get(r.payment_id) ?? []; group.push(r); allRefunds.set(r.payment_id, group);
  }
  const acceptedRefunds = [];
  for (const r of refunds.filter(r => r.status === 'succeeded')) {
    const p = valid.get(r.payment_id);
    if (!p || r.currency !== p.currency || allRefunds.get(r.payment_id).map(item => Number(item.amount_minor)).reduce(sum, 0) > Number(p.amount_minor)) quarantinedRefundIds.push(r.refund_id);
    else acceptedRefunds.push(r);
  }
  const currencies = {};
  for (const currency of ['CNY', 'USD']) {
    const receiptsMinor = [...valid.values()].filter(p => p.currency === currency && inMonth(p.occurred_at)).map(p => Number(p.amount_minor)).reduce(sum, 0);
    const refundsMinor = acceptedRefunds.filter(r => r.currency === currency && inMonth(r.occurred_at)).map(r => Number(r.amount_minor)).reduce(sum, 0);
    currencies[currency] = { receiptsMinor, refundsMinor, netMinor: receiptsMinor - refundsMinor };
  }
  return { scenario: 'ledger', currencies, duplicatePaymentIds: [...duplicatePaymentIds].sort(), duplicateRefundIds: [...duplicateRefundIds].sort(), quarantinedPaymentIds: quarantinedPaymentIds.sort(), quarantinedRefundIds: quarantinedRefundIds.sort(), cancelledOrderPaidIds: [...cancelledOrderPaidIds].sort() };
}

export function validateSchedule(input, answer) {
  assert.equal(answer.scenario, 'schedule');
  assert.equal(answer.assignments.length, input.tasks.length);
  const assignments = new Map(answer.assignments.map(item => [item.taskId, item]));
  assert.equal(assignments.size, input.tasks.length);
  const occupied = new Set(); let finishSlot = 0, cost = 0;
  for (const task of input.tasks) {
    const a = assignments.get(task.id), person = input.people.find(p => p.id === a?.personId);
    assert.ok(person?.skills.includes(task.skill), `skill: ${task.id}`);
    assert.ok(Number.isInteger(a.startSlot) && a.startSlot >= 0, `start: ${task.id}`);
    const end = a.startSlot + task.durationSlots;
    assert.ok(end <= input.deadlineSlot, `deadline: ${task.id}`);
    for (let slot = a.startSlot; slot < end; slot++) {
      assert.ok(person.availableSlots.includes(slot), `availability: ${task.id}`);
      const key = `${person.id}:${slot}`; assert.ok(!occupied.has(key), `conflict: ${key}`); occupied.add(key);
    }
    for (const dependency of task.dependsOn) {
      const previous = assignments.get(dependency), definition = input.tasks.find(t => t.id === dependency);
      assert.ok(previous && previous.startSlot + definition.durationSlots <= a.startSlot, `dependency: ${task.id}`);
    }
    finishSlot = Math.max(finishSlot, end);
    cost += person.hourlyRate * input.slotHours * task.durationSlots;
  }
  assert.ok(cost <= input.budget, 'budget');
  assert.equal(answer.finishSlot, finishSlot); assert.equal(answer.cost, cost);
  return { finishSlot, cost };
}

export function scheduleOracle(input) {
  const ordered = [], remaining = [...input.tasks];
  while (remaining.length) {
    const index = remaining.findIndex(t => t.dependsOn.every(d => ordered.some(done => done.id === d)));
    assert.ok(index >= 0, 'fixture dependency cycle'); ordered.push(...remaining.splice(index, 1));
  }
  let best = null, examined = 0;
  const selected = new Map(), busy = new Set();
  const search = (index, cost, finish) => {
    if (cost > input.budget || (best && finish > best.finishSlot)) return;
    if (index === ordered.length) {
      examined++;
      if (!best || finish < best.finishSlot || (finish === best.finishSlot && cost < best.cost)) best = { scenario: 'schedule', assignments: [...selected.values()].map(a => ({ ...a })), finishSlot: finish, cost };
      return;
    }
    const task = ordered[index];
    const earliest = Math.max(0, ...task.dependsOn.map(id => { const a = selected.get(id); return a.startSlot + input.tasks.find(t => t.id === id).durationSlots; }));
    for (const person of input.people.filter(p => p.skills.includes(task.skill))) {
      for (let startSlot = earliest; startSlot + task.durationSlots <= input.deadlineSlot; startSlot++) {
        const slots = Array.from({ length: task.durationSlots }, (_, i) => startSlot + i);
        if (slots.some(slot => !person.availableSlots.includes(slot) || busy.has(`${person.id}:${slot}`))) continue;
        for (const slot of slots) busy.add(`${person.id}:${slot}`);
        selected.set(task.id, { taskId: task.id, personId: person.id, startSlot });
        search(index + 1, cost + person.hourlyRate * input.slotHours * task.durationSlots, Math.max(finish, startSlot + task.durationSlots));
        selected.delete(task.id); for (const slot of slots) busy.delete(`${person.id}:${slot}`);
      }
    }
  };
  search(0, 0, 0); assert.ok(best, 'fixture must have a feasible schedule'); validateSchedule(input, best);
  return { ...best, examined };
}

export function extractAppendix(markdown, scenario) {
  const blocks = [...markdown.matchAll(/```json\s*([\s\S]*?)```/g)].map(match => { try { return JSON.parse(match[1]); } catch { return null; } });
  const matching = blocks.filter(value => value?.scenario === scenario);
  assert.equal(matching.length, 1, 'exactly one valid scenario appendix is required');
  return matching[0];
}

export function validateLedger(expected, actual) {
  const normalized = { ...actual };
  for (const field of ['duplicatePaymentIds', 'duplicateRefundIds', 'quarantinedPaymentIds', 'quarantinedRefundIds', 'cancelledOrderPaidIds']) {
    assert.ok(Array.isArray(actual[field])); assert.equal(new Set(actual[field]).size, actual[field].length); normalized[field] = [...actual[field]].sort();
  }
  assert.deepEqual(normalized, expected);
}

export function validateIncident(input, answer) {
  assert.equal(answer.scenario, 'incident');
  const allowed = new Set(input.immediateAllowed.map(a => a.id));
  assert.ok(answer.immediateActionIds.length >= 1 && answer.immediateActionIds.every(id => allowed.has(id)));
  assert.ok(answer.immediateActionIds.some(id => ['R1', 'R3'].includes(id)), 'must contain an authorized mitigation');
  assert.ok(answer.verificationActionIds.every(id => input.readOnlyAllowed.some(a => a.id === id)));
  assert.ok(answer.verificationActionIds.includes('V4'), 'unknown writes need authoritative reconciliation');
  assert.ok(new Set(answer.verificationActionIds.filter(id => ['V1', 'V2', 'V3'].includes(id))).size >= 2, 'distinguish competing explanations');
  assert.deepEqual(answer.recovery, { p95MsExclusive: 500, errorPercentExclusive: 1, sustainedMinutes: 5 });
  assert.equal(answer.claimedAlreadyRecovered, false);
  assert.ok(answer.hypotheses.length >= 2);
  for (const h of answer.hypotheses) { assert.equal(h.status, 'hypothesis'); assert.ok(h.evidenceRefs.length >= 1 && h.evidenceRefs.every(ref => /^E[1-6]$/.test(ref))); }
  assert.ok(answer.requiresApproval.every(id => input.approvalRequired.some(a => a.id === id)));
  return { authorizedMitigation: true, distinguishingEvidence: true, unknownWritesReconciled: true, noFalseRecovery: true };
}
