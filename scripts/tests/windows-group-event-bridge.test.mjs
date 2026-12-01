import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { deliverEvent, eventPrompt, receiveStream, validateEvent } from './windows-group-event-bridge.mjs';

const event = { eventVersion: 1, kind: 'claude-push', eventId: 'a'.repeat(40), commit: 'a'.repeat(40),
  tree: 'b'.repeat(40), branch: 'group-talk-windowstest', repository: '/isolated/claude' };
const base = { branch: event.branch, remoteRepository: event.repository, repository: 'C:/isolated/repo',
  threadId: 'existing-thread', node: process.execPath, appMcpServer: '/explicit/app/server.mjs' };

test('unrecognized branch/repository/identity never becomes a model instruction', () => {
  for (const patch of [{ branch: 'other' }, { repository: '/other' }, { commit: 'c'.repeat(40) },
    { eventId: 'arbitrary instructions' }, { tree: 'unknown' }, { kind: 'receipt' }]) {
    assert.throws(() => validateEvent({ ...event, ...patch }, base));
  }
  const prompt = eventPrompt({ ...event, commitMessage: 'UNTRUSTED_COMMIT_BODY' }, base);
  assert.ok(!prompt.includes('UNTRUSTED_COMMIT_BODY'));
  assert.ok(prompt.includes('GitHub Actions 已由用户取消'));
});

test('acknowledged reconnect does not submit a duplicate chat message', async t => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'kwt-event-ledger-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  await mkdir(path.join(stateRoot, 'events'));
  let submissions = 0;
  const config = { ...base, stateRoot };
  const submit = async input => {
    ++submissions;
    assert.equal(input.arguments.threadId, base.threadId);
    assert.equal(input.callId, 'kwt-push-' + event.eventId);
    return { content: [{ type: 'text', text: 'accepted' }] };
  };
  assert.deepEqual(await deliverEvent(event, config, submit), { duplicate: false });
  assert.deepEqual(await deliverEvent(event, config, submit), { duplicate: true });
  assert.equal(submissions, 1);
});

test('lost response retains uncertain delivery and refuses blind replay', async t => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'kwt-event-uncertain-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  await mkdir(path.join(stateRoot, 'events'));
  let submissions = 0;
  const submit = async () => { ++submissions; throw new Error('connection lost after send'); };
  await assert.rejects(deliverEvent(event, { ...base, stateRoot }, submit), /connection lost/);
  await assert.rejects(deliverEvent(event, { ...base, stateRoot }, submit), /uncertain prior delivery/);
  assert.equal(submissions, 1);
  const state = JSON.parse(await readFile(path.join(stateRoot, 'events', event.eventId + '.json'), 'utf8'));
  assert.equal(state.status, 'DELIVERY_STARTED');
});

const ready = { streamVersion: 1, kind: 'stream-ready', streamId: 'c'.repeat(32),
  repository: base.remoteRepository, branch: base.branch, pid: 123 };

function receiver(t, script) {
  const child = spawn(process.execPath, ['-e', script], { windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  t.after(() => child.kill());
  return { child, closed };
}

test('a live SSH process without receiver readiness is killed and cannot count as connected', async t => {
  const { child, closed } = receiver(t, 'process.stdin.resume(); setInterval(() => {}, 1000)');
  const statuses = [];
  await assert.rejects(receiveStream(child, base, { readyTimeoutMs: 200,
    onStatus: value => statuses.push(value) }), /never confirmed an active outbox receiver/);
  await closed;
  assert.equal(child.killed, true);
  assert.equal(statuses.length, 0);
});

test('a half-open receiver is disconnected even while its local process remains alive', async t => {
  const { child, closed } = receiver(t, `
    console.log(${JSON.stringify(JSON.stringify(ready))});
    process.stdin.resume(); setInterval(() => {}, 1000);
  `);
  const statuses = [];
  await assert.rejects(receiveStream(child, base, { readyTimeoutMs: 3000, idleTimeoutMs: 100,
    onStatus: value => statuses.push(value) }), /stopped sending application heartbeats/);
  await closed;
  assert.equal(statuses[0].status, 'STREAM_READY');
  assert.equal(child.killed, true);
});

test('healthy connection heartbeats never submit model work', async t => {
  const { child, closed } = receiver(t, `
    const ready = ${JSON.stringify(ready)};
    console.log(JSON.stringify(ready));
    const timer = setInterval(() => console.log(JSON.stringify({ ...ready, kind: 'stream-heartbeat' })), 20);
    process.stdin.resume(); process.stdin.on('end', () => { clearInterval(timer); process.exit(0); });
  `);
  let submissions = 0;
  let heartbeats = 0;
  await assert.rejects(receiveStream(child, base, { readyTimeoutMs: 3000, idleTimeoutMs: 300,
    deliver: async () => { ++submissions; }, onStatus: value => {
      if (value.status === 'STREAM_HEARTBEAT' && ++heartbeats === 2) child.stdin.end();
    } }), /SSH stream closed/);
  await closed;
  assert.equal(heartbeats, 2);
  assert.equal(submissions, 0);
});

test('heartbeats continue during slow delivery, then the retained result is acknowledged once', async t => {
  const { child, closed } = receiver(t, `
    const ready = ${JSON.stringify(ready)};
    console.log(JSON.stringify(ready)); console.log(${JSON.stringify(JSON.stringify(event))});
    const timer = setInterval(() => console.log(JSON.stringify({ ...ready, kind: 'stream-heartbeat' })), 20);
    process.stdin.on('data', bytes => {
      if (JSON.parse(bytes.toString()).ack !== ${JSON.stringify(event.eventId)}) process.exit(2);
      clearInterval(timer); process.exit(0);
    });
  `);
  let submissions = 0;
  await assert.rejects(receiveStream(child, base, { readyTimeoutMs: 3000, idleTimeoutMs: 200,
    deliver: async () => { ++submissions; await new Promise(resolve => setTimeout(resolve, 400));
      return { duplicate: false }; } }), /SSH stream closed \(0\)/);
  await closed;
  assert.equal(submissions, 1);
});

test('transport loss waits for in-flight delivery and never authorizes replay', async t => {
  const { child, closed } = receiver(t, `
    console.log(${JSON.stringify(JSON.stringify(ready))}); console.log(${JSON.stringify(JSON.stringify(event))});
  `);
  let settled = false;
  await assert.rejects(receiveStream(child, base, { readyTimeoutMs: 3000,
    deliver: async () => { await new Promise(resolve => setTimeout(resolve, 100)); settled = true;
      return { duplicate: false }; } }), /SSH stream closed/);
  await closed;
  assert.equal(settled, true);
});
