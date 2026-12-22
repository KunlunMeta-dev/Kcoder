import assert from 'node:assert/strict';
import test from 'node:test';
import { createMeetingProgressRecorder, meetingCoverage, refreshMeetingTranscript,
  registerOwnedMeetingStop, reviewedFinalPlan } from './room-session.mjs';

test('automatic completion requires the reviewed final version and settled calls', () => {
  const audit = { report: { faithful: true, planVersion: 2, planSha256: 'digest' } };
  const plan = { version: 2, sha256: 'digest', markdown: 'Run the checks.', conclusion: 'Verify', actions: ['Check'], audits: [audit] };
  const room = { phase: 'finalized', plan }, settled = { active: 0, missing: 0 };
  assert.equal(reviewedFinalPlan(room, settled), true);
  for (const phase of ['awaiting_final', 'auditing']) assert.equal(reviewedFinalPlan({ ...room, phase }, settled), false);
  for (const coverage of [{ active: 1, missing: 0 }, { active: 0, missing: 1 }])
    assert.equal(reviewedFinalPlan(room, coverage), false);
  for (const changed of [{ version: 3 }, { sha256: 'new-digest' }, { audits: [] },
    { audits: [{ report: { ...audit.report, faithful: false } }] }])
    assert.throws(() => reviewedFinalPlan({ ...room, plan: { ...plan, ...changed } }, settled), /pass review/);
});

test('unchanged polling never overwrites an immutable progress checkpoint', async () => {
  const files = new Map();
  const record = createMeetingProgressRecorder({ writeArtifactJson: async (name, snapshot) => {
    assert.equal(files.has(name), false, 'Artifact creation is exclusive'); files.set(name, snapshot);
  } });
  await record({ lastSequence: 4, phase: 'proposing' });
  await record({ lastSequence: 4, phase: 'proposing' });
  await record({ lastSequence: 6, phase: 'discussing' });
  assert.equal(files.size, 2);
  assert.equal(files.get('meeting-progress-000000000004.json').phase, 'proposing');
  await assert.rejects(record({ lastSequence: 5 }), /monotonic/);
  await assert.rejects(record({ lastSequence: NaN }), /monotonic/);
});

test('LIFO meeting cleanup pauses only its current room before closing the socket', async () => {
  class Socket extends EventTarget { static CLOSED = 3; readyState = 1; }
  for (const foreign of [false, true]) {
    const actions = [], cleanups = [], socket = new Socket();
    const rpc = { socket, close() { actions.push('close'); socket.readyState = 3; socket.dispatchEvent(new Event('close')); },
      async request(method, params) {
        actions.push(method); assert.equal(params.roomId, 'owned');
        if (method === 'group/read') return { room: { roomId: foreign ? 'foreign' : 'owned', lastSequence: 6 } };
        assert.equal(method, 'group/pause'); assert.equal(params.expectedSequence, 6);
      } };
    registerOwnedMeetingStop({ addCleanup: (_label, callback) => cleanups.push(callback) }, rpc,
      () => ({ roomId: 'owned', phase: 'proposing' }));
    if (foreign) await assert.rejects(cleanups[0](), /another room/);
    else await cleanups[0]();
    assert.deepEqual(actions, foreign ? ['group/read', 'close'] : ['group/read', 'group/pause', 'close']);
  }
});

test('final checkpoint replaces blinded source events before counting recorder coverage', async () => {
  const events = new Map([[1, { sequence: 1, kind: 'CallSettled', payload: { outcome: 'submitted' } }]]);
  const cursors = [];
  const room = await refreshMeetingTranscript({ request: async (method, params) => {
    assert.equal(method, 'group/read');
    assert.equal(params.roomId, 'owned');
    cursors.push(params.afterSequence);
    return { room: { roomId: 'owned', phase: 'awaiting_final' }, observedThrough: 4,
      nextAfterSequence: params.afterSequence === 0 ? 2 : 4,
      events: params.afterSequence === 0
        ? [{ sequence: 1, kind: 'CallSettled', payload: { outcome: 'submitted', submission: { type: 'proposal' } } }]
        : [{ sequence: 4, kind: 'CallSettled', payload: { outcome: 'submitted', submission: {
          type: 'message_summarized', sourceSequence: 1,
        } } }],
    };
  } }, 'owned', events);
  assert.deepEqual(cursors, [0, 2]);
  assert.equal(room.phase, 'awaiting_final');
  assert.equal(meetingCoverage([...events.values()]).sources, 1);
  assert.equal(meetingCoverage([...events.values()]).missing, 0);
});

test('a foreign room or stalled event cursor cannot become a final checkpoint', async () => {
  for (const roomId of ['foreign', 'owned']) {
    const events = new Map();
    await assert.rejects(refreshMeetingTranscript({ request: async () => ({ room: { roomId },
      nextAfterSequence: 0, observedThrough: 3, events: [],
    }) }, 'owned', events), roomId === 'foreign' ? /another room/ : /stopped advancing/);
    assert.equal(events.size, 0);
  }
});
