import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export const groupContinuityModel = 'group-continuity-fixture';
export const groupContinuityCapabilities = {
  integrationScopeV1: true,
  groupChatSetupV1: true,
  groupChatRuntimeV1: true,
  groupChatEventsV1: true,
  groupChatListV1: true,
  groupChatCallProcessV1: true,
  groupChatCloseV1: true,
};

const acceptedTitle = 'First durable synthetic proposal';
const resumedTitle = 'Second durable synthetic proposal';
const pendingText = 'Owned pending proposal progress';
const messageText = 'Preserve this owned message once across reconnect';

function assignmentIn(body) {
  for (const message of body.messages ?? []) {
    const blocks = Array.isArray(message.content)
      ? message.content.map(block => block.text)
      : [message.content];
    for (const text of blocks) {
      if (typeof text !== 'string' || !text.includes('"assignment"')) continue;
      try {
        const assignment = JSON.parse(text);
        if (assignment?.kind === 'assignment') return assignment;
      } catch {
        // Only the typed group assignment is relevant here.
      }
    }
  }
  return null;
}

export function groupContinuityResponseScript() {
  const requests = [];
  const failures = [];
  const counts = new Map();
  let firstMember;
  return {
    requests,
    failures,
    steps({ body, requestNumber }) {
      const assignment = assignmentIn(body);
      const tools = new Set((body.tools ?? []).map(item => item.function?.name));
      if (requestNumber > 8) {
        failures.push('provider request budget exceeded');
        return [{ finishReason: 'stop' }];
      }
      if (!tools.size && !assignment) {
        requests.push({ requestNumber, phase: 'setup', held: false });
        return [
          { delta: { role: 'assistant', content: 'Owned meeting material is ready.' } },
          { finishReason: 'stop' },
        ];
      }
      if (!assignment?.yourAlias) {
        failures.push('unexpected assignment');
        return [{ finishReason: 'stop' }];
      }
      if (!tools.has('SubmitProposal')) {
        requests.push({ requestNumber, phase: assignment.purpose?.type, held: true });
        return [{ ready: () => false }];
      }
      const member = assignment.yourAlias;
      firstMember ??= member;
      const attempt = (counts.get(member) ?? 0) + 1;
      counts.set(member, attempt);
      const first = member === firstMember;
      const held = !first && attempt === 1;
      requests.push({ requestNumber, phase: 'draft-proposal', first, attempt, held });
      if (held) {
        return [
          { delta: { role: 'assistant', content: pendingText + '\n' } },
          { ready: () => false },
        ];
      }
      assert.ok(first ? attempt === 1 : attempt === 2, 'A completed proposal must never run again');
      return [
        { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-proposal-${requestNumber}`,
          type: 'function', function: { name: 'SubmitProposal', arguments: JSON.stringify({
            title: first ? acceptedTitle : resumedTitle,
            summary: 'Keep the original workspace identity.',
            markdown: 'Use the same workspace and preserve prior results.',
            assumptions: [], risks: [],
          }) } }] } },
        { finishReason: 'tool_calls' },
      ];
    },
  };
}

export async function exerciseGroupPauseContinuity({
  connect, replaceConnection, waitFor, checkpoint = async () => {}, leaveRunning = false, resumeFromPage,
}) {
  const result = {};
  let first = await connect('initial group client');
  let second;
  let roomId;
  const history = async rpc => {
    const events = [];
    let cursor = 0;
    for (let index = 0; index < 10; index++) {
      const page = await rpc.request('group/read', { roomId, afterSequence: cursor, limit: 16 });
      assert.equal(page.room.roomId, roomId);
      events.push(...page.events);
      if (page.nextAfterSequence >= page.observedThrough) return { room: page.room, events };
      assert.ok(page.nextAfterSequence > cursor);
      cursor = page.nextAfterSequence;
    }
    throw new Error('Owned group history exceeded its evidence page budget');
  };
  const settledCalls = events => events.filter(event => event.kind === 'CallSettled');
  const proposalCalls = events => events.filter(event => event.kind === 'CallStarted' && event.payload.purpose.type === 'proposal');
  const accepted = events => settledCalls(events).filter(event => event.payload.submission?.type === 'proposal');
  const progress = (rpc, callId) => rpc.request('group/call/process.read', { roomId, callId });
  const observations = ({ room, events }) => ({
    roomId: room.roomId,
    phase: room.phase,
    phaseGeneration: room.phaseGeneration,
    paused: room.paused ?? null,
    lastSequence: room.lastSequence,
    calls: events.filter(event => ['CallStarted', 'CallSettled', 'Paused', 'Resumed', 'RoomEnded'].includes(event.kind))
      .map(({ sequence, kind, payload }) => ({ sequence, kind, purpose: payload.purpose?.type,
        callId: payload.callId, retryOf: payload.retryOf, outcome: payload.outcome, cancelReason: payload.cancelReason })),
  });
  try {
    const draft = {
      charter: { topic: 'Owned reconnect fixture', goal: 'Compare two ways to preserve one workspace during an interruption.' },
      members: ['Owned planner', 'Owned reviewer'].map(displayName => ({
        displayName, provider: groupContinuityModel, model: groupContinuityModel, workMode: 'kcoder',
      })),
      author: 0, language: 'en', budget: { totalTokens: 180_000, discussionMessages: 4 },
    };
    assert.deepEqual((await first.rpc.request('group/validate', draft)).errors, []);
    const created = await first.rpc.request('group/create', { clientRequestId: randomUUID(), draft });
    roomId = created.room.roomId;
    await first.rpc.request('group/start', { roomId, expectedSequence: created.room.lastSequence });
    const initial = await waitFor(async () => {
      const page = await history(first.rpc);
      return proposalCalls(page.events).length === 2 && accepted(page.events).length === 1 && page;
    }, 25000, 'one durable proposal and one outstanding proposal');
    const [finished] = accepted(initial.events);
    const pending = proposalCalls(initial.events).find(event => event.payload.callId !== finished.payload.callId);
    assert.ok(pending);
    const beforePause = await waitFor(async () => {
      const value = await progress(first.rpc, pending.payload.callId);
      return JSON.stringify(value).includes(pendingText) && value;
    }, 10000, 'pending member emitted observable process content');
    result.initial = observations(initial);
    const send = { roomId, expectedSequence: initial.room.lastSequence,
      clientMessageId: randomUUID(), content: messageText };
    const sent = await first.rpc.request('group/message/send', send);
    let persisted;
    const cancelled = page => settledCalls(page.events)
      .some(event => event.payload.callId === pending.payload.callId && event.payload.outcome === 'cancelled');
    if (leaveRunning) {
      persisted = await history(first.rpc);
      assert.equal(persisted.room.paused ?? null, null);
      assert.equal(cancelled(persisted), false);
      assert.equal(accepted(persisted.events).length, 1);
      result.running = observations(persisted);
      await checkpoint('running', result);
    } else {
      const paused = await first.rpc.request('group/pause', { roomId, expectedSequence: sent.room.lastSequence });
      assert.equal(paused.room.paused, 'user');
      persisted = await waitFor(async () => {
        const page = await history(first.rpc);
        return cancelled(page) && page;
      }, 20000, 'the original outstanding call is cancelled by the confirmed user pause');
      result.paused = observations(persisted);
      await checkpoint('paused', result);
    }
    await first.close();
    first = null;
    await replaceConnection();
    second = await connect('reconnected group client');
    const reopened = leaveRunning ? await waitFor(async () => {
      const page = await history(second.rpc);
      return page.room.paused && cancelled(page) && page;
    }, 15000, 'the last owner exited and interrupted the outstanding proposal') : await history(second.rpc);
    if (leaveRunning) {
      assert.ok(['client_detached', 'host_restarted'].includes(reopened.room.paused));
      assert.ok(reopened.room.lastSequence > persisted.room.lastSequence);
      assert.deepEqual(reopened.events.slice(0, persisted.events.length), persisted.events);
      assert.equal(accepted(reopened.events).length, 1);
      assert.equal(proposalCalls(reopened.events).length, 2);
    } else {
      assert.equal(reopened.room.paused, 'user');
      assert.deepEqual(observations(reopened), observations(persisted));
    }
    assert.equal(reopened.room.phaseGeneration, persisted.room.phaseGeneration);
    const process = await progress(second.rpc, pending.payload.callId);
    assert.ok(JSON.stringify(process).includes(pendingText));
    assert.ok(JSON.stringify(beforePause).includes(pendingText));
    const duplicate = await second.rpc.request('group/message/send', send);
    assert.equal(duplicate.messageSequence, sent.messageSequence);
    assert.equal(duplicate.room.paused, reopened.room.paused);
    result.reconnected = observations(reopened);
    await checkpoint('reconnected', result, {
      memberId: pending.payload.memberId, callId: pending.payload.callId, pendingText,
    });
    let resumeReceiptSequence;
    if (resumeFromPage) {
      await resumeFromPage();
    } else {
      const resumed = await second.rpc.request('group/resume', { roomId, expectedSequence: reopened.room.lastSequence });
      assert.equal(resumed.room.roomId, roomId);
      assert.equal(resumed.room.paused ?? null, null);
      assert.ok(resumed.room.lastSequence > reopened.room.lastSequence);
      resumeReceiptSequence = resumed.room.lastSequence;
    }
    const ready = await waitFor(async () => {
      const page = await history(second.rpc);
      return accepted(page.events).length >= 2 && page;
    }, 25000, 'the outstanding member alone resumes and submits its proposal');
    const after = accepted(ready.events);
    assert.equal(after.length, 2);
    assert.equal(after[0].payload.callId, finished.payload.callId);
    const resumedSequence = ready.events.find(event => event.kind === 'Resumed')?.sequence;
    assert.ok(resumedSequence > reopened.room.lastSequence && after[1].sequence > resumedSequence);
    if (resumeReceiptSequence !== undefined) assert.ok(after[1].sequence > resumeReceiptSequence);
    const retried = proposalCalls(ready.events).find(event => event.payload.callId === after[1].payload.callId);
    assert.equal(retried?.payload.memberId, pending.payload.memberId);
    assert.equal(retried?.payload.retryOf, pending.payload.callId);
    assert.equal(ready.events.filter(event => event.kind === 'UserMessage' && JSON.stringify(event.payload).includes(messageText)).length, 1);
    assert.equal(ready.events.filter(event => event.kind === 'Paused').length, 1);
    assert.equal(ready.events.filter(event => event.kind === 'Resumed').length, 1);
    assert.ok(JSON.stringify(after[0].payload).includes(acceptedTitle));
    assert.ok(JSON.stringify(after[1].payload).includes(resumedTitle));
    result.resumed = observations(ready);
    await checkpoint('resumed', result);
    return { ...result, sameRoom: true, preservedCancelledMemberProcess: true,
      originalAcceptedCallStayedUnique: true, retryLinkedToOriginal: true, duplicateMessageSequence: sent.messageSequence };
  } finally {
    if (second) await second.close();
    if (first) await first.close();
  }
}
