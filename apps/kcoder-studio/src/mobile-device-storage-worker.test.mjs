import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createThreadedWindowsStorageGuard, createWindowsStorageGuardClient } from './mobile-device-storage-worker.js';

function fixture(t, { ready = true, onReady } = {}) {
  const child = new EventEmitter(), writes = [];
  let killed = 0, referenced = false;
  child.stdin = new Writable({ write(chunk, _encoding, callback) { writes.push(JSON.parse(chunk.toString())); callback(); } });
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { killed++; queueMicrotask(() => child.emit('exit', 1)); };
  child.ref = () => { referenced = true; }; child.unref = () => { referenced = false; };
  const client = createWindowsStorageGuardClient(child, onReady);
  t.after(() => client.close());
  if (ready) child.stdout.write(Buffer.from('{"ready":1}\r\n'));
  return { child, client, writes, killed: () => killed, referenced: () => referenced,
    reply: value => child.stdout.write(Buffer.from(JSON.stringify(value) + '\n')) };
}
const identity = 'A'.repeat(8) + ':' + 'B'.repeat(16);
const reason = expected => error => error.code === 'MOBILE_DEVICE_STORAGE_UNAVAILABLE' && error.reason === expected;

const threadFixture = {
  executable: process.execPath,
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(SystemRoot|WINDIR|TMP|TEMP)$/i.test(name))),
  args: ['-e', `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    console.log(JSON.stringify({ ready: 1 }));
    setTimeout(() => process.exit(1), 12_000).unref();
    lines.on('line', line => {
      const { id, path } = JSON.parse(line);
      if (path === 'exit') process.exit(1);
      if (path === 'busy') console.log(JSON.stringify({ id, error: 'store_busy' }));
      else console.log(JSON.stringify({ id, identity: 'AAAAAAAA:BBBBBBBBBBBBBBBB' }));
    });
  `],
};

test('the threaded guard closes pending requests on child exit without replay', { timeout: 10_000 }, async t => {
  const phases = [];
  const client = createThreadedWindowsStorageGuard(threadFixture, phase => phases.push(phase));
  t.after(() => client.close());
  assert.equal(await client.check('first'), `windows-volume-file:${identity}`);
  await assert.rejects(client.check('busy'), reason('store_busy'));
  assert.equal(await client.check('next'), `windows-volume-file:${identity}`);
  await assert.rejects(client.check('exit'), reason('execution_failed'));
  await assert.rejects(client.check('retired'), reason('execution_failed'));
  assert.deepEqual(phases, ['device_guard_spawn', 'device_guard_ready']);
});

test('threaded startup reports missing executables and owner cancellation', { timeout: 10_000 }, async t => {
  const missing = createThreadedWindowsStorageGuard({ ...threadFixture, executable: join(process.execPath, '..', 'missing-guard-fixture.exe') });
  t.after(() => missing.close());
  await assert.rejects(missing.check('owned-path'), reason('powershell_unavailable'));
  const cancelled = createThreadedWindowsStorageGuard(threadFixture);
  const rejected = assert.rejects(cancelled.check('owned-path'), reason('execution_failed'));
  cancelled.close();
  await rejected;
});

test('an idle threaded guard lets its Gateway exit after the last check', async () => {
  const program = new URL('./mobile-device-storage-worker.js', import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { createThreadedWindowsStorageGuard } from ${JSON.stringify(program)};
    const guard = createThreadedWindowsStorageGuard(${JSON.stringify({ ...threadFixture, env: {} })});
    process.once('exit', () => guard.close());
    console.log(await guard.check('fixture'));
  `], { env: threadFixture.env, windowsHide: true, timeout: 5_000 });
  assert.equal(stdout.trim(), `windows-volume-file:${identity}`);
});

test('prewarming never sends a path or retains the gateway and observes readiness only once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ready = 0;
  const f = fixture(t, { ready: false, onReady: () => { ready++; throw Error('observer failure'); } });
  assert.equal(f.referenced(), false);
  f.reply({ ready: 1 });
  assert.equal(ready, 1);
  t.mock.timers.tick(31_000);
  assert.deepEqual(f.writes, []);
  assert.equal(f.killed(), 0);
  const initial = f.client.check('owned-path');
  f.reply({ id: 1, identity });
  assert.equal(await initial, `windows-volume-file:${identity}`);
  assert.equal(ready, 1);
});

test('a failed or silent prewarm retires the guard without waiting for the first transaction', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { ready: false });
  t.mock.timers.tick(30_000);
  assert.equal(f.killed(), 1);
  await assert.rejects(f.client.check('owned-path'), reason('timeout'));
  assert.deepEqual(f.writes, []);
  const missing = fixture(t, { ready: false });
  missing.child.emit('error', Object.assign(Error('fixture'), { code: 'ENOENT' }));
  await assert.rejects(missing.client.check('owned-path'), reason('powershell_unavailable'));
  assert.deepEqual(missing.writes, []);
  assert.equal(missing.killed(), 1);
});

test('one guard reruns every request and unrefs only while idle', async t => {
  const f = fixture(t); assert.equal(f.referenced(), false);
  const first = f.client.check('owned-path', true); assert.equal(f.referenced(), true);
  f.reply({id:f.writes[0].id, identity}); assert.equal(await first, `windows-volume-file:${identity}`);
  assert.equal(f.referenced(), false);
  const second = f.client.check('owned-path', false);
  f.reply({id:f.writes[1].id, error:'unsafe_file'});
  await assert.rejects(second, reason('unsafe_file'));
  assert.equal(f.writes.length, 2); assert.equal(f.killed(), 0);
});
test('unknown or lost guard receipts retire the owner without replaying initialize', async t => {
  const f = fixture(t), first = f.client.check('owned-path', true);
  const rejected = assert.rejects(first, reason('invalid_identity'));
  f.reply({id:f.writes[0].id + 1, identity}); await rejected;
  await assert.rejects(f.client.check('owned-path', true), reason('execution_failed'));
  assert.equal(f.writes.length, 1); assert.equal(f.killed(), 1);
});
test('a busy store has a definite rejection and does not replay the request', async t => {
  const f = fixture(t);
  const request = f.client.check('owned-path', false);
  f.reply({ id: f.writes[0].id, error: 'store_busy' });
  await assert.rejects(request, reason('store_busy'));
  assert.equal(f.writes.length, 1);
  assert.equal(f.killed(), 0);
  const next = f.client.check('owned-path', false);
  f.reply({ id: f.writes[1].id, identity });
  assert.equal(await next, `windows-volume-file:${identity}`);
});
test('guard request timeout is bounded and never retries a possibly executed initialization', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = fixture(t), request = f.client.check('owned-path', true);
  const rejected = assert.rejects(request, reason('timeout'));
  t.mock.timers.tick(10_000); await rejected;
  assert.equal(f.writes.length, 1); assert.equal(f.killed(), 1);
});
test('a cold guard gets its own startup deadline before any paths or operations are sent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { ready: false });
  const first = f.client.check('first-owned-path');
  const second = f.client.check('second-owned-path');
  assert.equal(f.referenced(), true);
  t.mock.timers.tick(11_000);
  assert.deepEqual(f.writes, []);
  assert.equal(f.killed(), 0);
  f.child.stdout.write(Buffer.from('{"rea'));
  assert.deepEqual(f.writes, []);
  f.child.stdout.write(Buffer.from('dy":1}\r\n'));
  assert.deepEqual(f.writes.map(request => request.path), ['first-owned-path', 'second-owned-path']);
  f.reply({ id: f.writes[0].id, identity });
  assert.equal(await first, `windows-volume-file:${identity}`);
  const rejected = assert.rejects(second, reason('timeout'));
  t.mock.timers.tick(9_999);
  assert.equal(f.killed(), 0);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(f.killed(), 1);
  assert.equal(f.writes.length, 2);
});
test('a silent or invalid cold guard is retired without leaking any queued path', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const silent = fixture(t, { ready: false });
  const timeout = assert.rejects(silent.client.check('owned-path'), reason('timeout'));
  t.mock.timers.tick(29_999);
  assert.equal(silent.killed(), 0);
  t.mock.timers.tick(1);
  await timeout;
  assert.equal(silent.killed(), 1);
  assert.deepEqual(silent.writes, []);
  const invalid = fixture(t, { ready: false });
  const rejected = assert.rejects(invalid.client.check('owned-path'), reason('invalid_identity'));
  invalid.reply({ id: 1, identity });
  await rejected;
  assert.equal(invalid.killed(), 1);
  assert.deepEqual(invalid.writes, []);
});
test('strict JSONL guards reject extra fields, malformed JSON, and output overflow', async t => {
  for (const invalid of [JSON.stringify({id:1,identity,trusted:true})+'\n', '{broken}\n', '{"id":1,"id":1,"identity":"'+identity+'"}\n', 'x'.repeat(8193)]) {
    const f = fixture(t), request = f.client.check('owned-path', false);
    const rejected = assert.rejects(request, error => ['invalid_identity','output_limit'].includes(error.reason));
    f.child.stdout.write(Buffer.from(invalid)); await rejected; assert.equal(f.killed(), 1);
  }
});
test('guard EOF or explicit owner close rejects pending work and cannot leave a restartable client', async t => {
  for (const close of [f=>f.child.stdout.end(), f=>f.client.close()]) {
    const f = fixture(t), request = f.client.check('owned-path', true);
    const rejected = assert.rejects(request, reason('execution_failed')); close(f); await rejected;
    await assert.rejects(f.client.check('owned-path', false), reason('execution_failed'));
    assert.equal(f.killed(), 1); assert.equal(f.writes.length, 1);
  }
});
