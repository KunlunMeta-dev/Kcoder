import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { closeRpcAndWait } from '../../../harness/rpc.mjs';
import { readRoomPage } from './read-room.mjs';
import { writeText } from './artifacts.mjs';
import { validatePlan } from './validate-plan.mjs';

const contentTypes = new Set(['proposal', 'review', 'member_message', 'decisions_proposed',
  'decisions_arbitrated', 'plan_submitted', 'plan_audited']);

export function meetingCoverage(rows) {
  const starts = rows.filter(row => row.kind === 'CallStarted');
  const ends = rows.filter(row => row.kind === 'CallSettled');
  const settled = new Set(ends.map(row => row.payload.callId));
  const summaries = new Set(ends.filter(row => row.payload.outcome === 'submitted' &&
    row.payload.submission?.type === 'message_summarized').map(row => row.payload.submission.sourceSequence));
  const sources = ends.filter(row => row.payload.outcome === 'submitted' && contentTypes.has(row.payload.submission?.type));
  return { calls: starts.length, active: starts.filter(row => !settled.has(row.payload.callId)).length,
    sources: sources.length, summaries: summaries.size, missing: sources.filter(row => !summaries.has(row.sequence)).length };
}

export function reviewedFinalPlan(room, coverage) {
  if (room.phase !== 'finalized' || coverage.active || coverage.missing) return false;
  const plan = room.plan;
  assert.ok(plan?.markdown?.trim() && plan.conclusion?.trim() && plan.actions?.length, 'Final plan must include executable steps');
  const audits = plan.audits.filter(({report}) => report.planVersion === plan.version && report.planSha256 === plan.sha256);
  assert.ok(audits.length && audits.every(({report}) => report.faithful), 'Final plan must pass review of its exact version and digest');
  return true;
}

/** Append one immutable checkpoint per authoritative room revision. */
export function createMeetingProgressRecorder(context) {
  let sequence = -1;
  return async snapshot => {
    assert.ok(Number.isSafeInteger(snapshot.lastSequence) && snapshot.lastSequence >= sequence,
      'Meeting progress sequence must be monotonic');
    if (snapshot.lastSequence === sequence) return;
    await context.writeArtifactJson(`meeting-progress-${String(snapshot.lastSequence).padStart(12, '0')}.json`, snapshot);
    sequence = snapshot.lastSequence;
  };
}

/** Register after the runtime socket, so LIFO pauses this room before transport closure. */
export function registerOwnedMeetingStop(context, rpc, roomSnapshot) {
  context.addCleanup('stop only the owned live meeting', async () => {
    const failures = [], room = roomSnapshot();
    try {
      if (room && !room.paused && !['closed', 'finalized'].includes(room.phase)) {
        const current = (await rpc.request('group/read', { roomId: room.roomId, limit: 1 })).room;
        assert.equal(current.roomId, room.roomId, 'Meeting cleanup belongs to another room');
        if (!current.paused && !['closed', 'finalized'].includes(current.phase)) {
          await rpc.request('group/pause', { roomId: current.roomId, expectedSequence: current.lastSequence });
        }
      }
    } catch (error) { failures.push(error); }
    try { await closeRpcAndWait(rpc); } catch (error) { failures.push(error); }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'Owned meeting stop was not confirmed');
  });
}

/** Replace earlier blinded projections with the currently published transcript. */
export async function refreshMeetingTranscript(rpc, roomId, events, recordTimeout = () => {}) {
  let cursor = 0;
  for (let index = 0; index < 100; index++) {
    const page = await readRoomPage(rpc, { roomId, afterSequence: cursor, limit: 16 }, recordTimeout);
    assert.equal(page.room.roomId, roomId, 'Meeting checkpoint belongs to another room');
    for (const event of page.events) events.set(event.sequence, event);
    if (page.nextAfterSequence >= page.observedThrough) return page.room;
    assert.ok(page.nextAfterSequence > cursor, 'Meeting event cursor stopped advancing');
    cursor = page.nextAfterSequence;
  }
  throw new Error('Meeting event pagination exceeded its observation bound');
}

/** The real meeting runs itself; this observer never advances, arbitrates or finalizes it. */
export async function runRoom(context, { connect, scene, workspace, provider, model }) {
  const events = new Map(), readTimeouts = [], started = Date.now();
  let room, rpc, cursor = 0, flowPassed = false, quality, failure, lastProgress = '', connectionFailed = false;
  let finalReadySequence = null;
  async function readPages(from = cursor) {
    let next = from;
    for (let index = 0; index < 100; index++) {
      const page = await readRoomPage(rpc, { roomId: room.roomId, afterSequence: next, limit: 16 }, value => readTimeouts.push(value));
      room = page.room;
      for (const event of page.events) events.set(event.sequence, event);
      if (page.nextAfterSequence <= next || page.nextAfterSequence >= page.observedThrough) return page.nextAfterSequence;
      next = page.nextAfterSequence;
    }
    throw new Error('Meeting event pagination exceeded its observation bound');
  }
  try {
    rpc = await connect('meeting-setup');
    const materials = await Promise.all(scene.files.map(async file => `\n--- ${file} ---\n${await readFile(resolve(workspace, file), 'utf8')}`));
    const background = materials.join('\n');
    await writeText(context, `${scene.id}/background.md`, background);
    const members = [
      { displayName: '方案与裁决' },
      { displayName: '反方核验', role: 'devils_advocate' },
      { displayName: '实施与验证' },
      { displayName: '独立记录员', role: 'recorder' },
    ].map(member => ({ ...member, provider, model, workMode: 'kcoder' }));
    const draft = { charter: { topic: scene.title, background,
      goal: '根据完整场景材料独立提案、交叉评议、匿名讨论、密封投票和自动裁决，形成当前最佳可执行方案。必须在方案正文中完成材料要求的最终交付格式和可检验结果，提供实施步骤、验证标准、风险、回滚条件和未决异议。不得声称执行了未执行的测试或线上操作。没有新内容可以放弃发言。复核通过后定稿，停在可交付方案。' },
      members, author: 0, language: 'zh-CN', budget: {} };
    const clientRequestId = randomUUID();
    await context.writeArtifactJson(`${scene.id}/create-request.json`, { clientRequestId, decisionPolicyV2: true, draft });
    const validation = await rpc.request('group/validate', draft);
    assert.deepEqual(validation.errors, []);
    const created = await rpc.request('group/create', { clientRequestId, decisionPolicyV2: true, draft });
    room = created.room;
    assert.equal(room.policy.autoAdoptDecisions, true);
    assert.equal(room.budget.totalTokens ?? null, null);
    assert.equal(room.budget.discussionMessages ?? null, null);
    await context.writeArtifactJson(`${scene.id}/create-receipt.json`, created);
    // Reconnect after the confirmed first public write selects the persistent Native host.
    await closeRpcAndWait(rpc, 'meeting setup');
    rpc = await connect('meeting-runtime');
    room = (await rpc.request('group/read', { roomId: room.roomId, limit: 1 })).room;
    await rpc.request('group/start', { roomId: room.roomId, expectedSequence: room.lastSequence });
    const deadline = Date.now() + 90 * 60_000;
    while (Date.now() < deadline && !context.abortSignal.aborted) {
      cursor = await readPages();
      const coverage = meetingCoverage([...events.values()]);
      assert.ok(coverage.calls <= 240, 'A test observation bound must prevent an endless meeting');
      const progress = { phase: room.phase, paused: room.paused ?? null, sequence: room.lastSequence, ...coverage };
      if (JSON.stringify(progress) !== lastProgress) {
        console.log(JSON.stringify({ scene: scene.id, ...progress }));
        lastProgress = JSON.stringify(progress);
        await context.writeArtifactJson(`${scene.id}/progress/${room.lastSequence}.json`, room);
      }
      if (room.paused) throw new Error(`Native meeting paused: ${room.paused}`);
      if (room.phase === 'closed') {
        const objections = room.plan?.audits?.flatMap(audit => audit.report.issues.map(issue => issue.problem)) ?? [];
        throw new Error(`Meeting closed without an approved plan. ${objections.slice(0, 2).join(' ')}`);
      }
      if (room.phase === 'finalized' && !coverage.active) {
        // Replay published records so blinded placeholders cannot hide missing summaries.
        room = await refreshMeetingTranscript(rpc, room.roomId, events, value => readTimeouts.push(value));
        const confirmed = meetingCoverage([...events.values()]);
        // Replay can reveal a late minutes call. Require a stable, fully settled
        // final checkpoint on the next observation instead of cancelling it in cleanup.
        if (reviewedFinalPlan(room, confirmed)) {
          if (finalReadySequence === room.lastSequence) {
            flowPassed = true;
            break;
          }
          finalReadySequence = room.lastSequence;
        } else finalReadySequence = null;
      } else finalReadySequence = null;
      await delay(1000, undefined, { signal: context.abortSignal });
    }
    assert.ok(flowPassed, `Reviewed finalization required; last observed phase: ${room.phase}`);
    await writeText(context, `${scene.id}/final-plan.md`, room.plan.markdown);
    quality = await validatePlan(context, { id: scene.id, workspace, markdown: room.plan.markdown });
  } catch (error) {
    failure = context.redactText(error.message);
    connectionFailed = !rpc || /^RPC connection closed;/.test(error.message);
  }
  finally {
    if (room && rpc) {
      await context.writeArtifactJson(`${scene.id}/room.json`, room);
      // Pause this owned room once before teardown; a missing reply is never retried.
      if (!room.paused && !['configuring', 'closed', 'finalized'].includes(room.phase)) {
        await rpc.request('group/pause', { roomId: room.roomId, expectedSequence: room.lastSequence }).catch(() => undefined);
      }
    }
    await context.writeArtifactJson(`${scene.id}/events.json`, [...events.values()]);
    await context.writeArtifactJson(`${scene.id}/read-timeouts.json`, readTimeouts);
  }
  const result = { id: scene.id, flowPassed, quality: quality ?? null, failure: failure ?? null,
    transportHealthy: !connectionFailed && readTimeouts.length === 0, phase: room?.phase,
    finalized: flowPassed && room?.phase === 'finalized', elapsedMs: Date.now() - started,
    coverage: meetingCoverage([...events.values()]),
    members: room?.members.map(member => ({ name: member.profile.displayName, role: member.profile.role,
      model: member.profile.modelSelection.model, speakCount: member.speakCount, status: member.status })) };
  await context.writeArtifactJson(`${scene.id}/result.json`, result);
  return result;
}
