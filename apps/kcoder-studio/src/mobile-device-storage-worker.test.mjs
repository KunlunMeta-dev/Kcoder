import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createWindowsStorageGuardClient } from './mobile-device-storage-worker.js';

function fixture(t, { ready = true } = {}) {
  const child = new EventEmitter(), writes = [];
  let killed = 0, referenced = false;
  child.stdin = new Writable({ write(chunk, _encoding, callback) { writes.push(JSON.parse(chunk.toString())); callback(); } });
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { killed++; queueMicrotask(() => child.emit('exit', 1)); };
  child.ref = () => { referenced = true; }; child.unref = () => { referenced = false; };
  const client = createWindowsStorageGuardClient(child);
  t.after(() => client.close());
  if (ready) child.stdout.write(Buffer.from('{"ready":1}\r\n'));
  return { child, client, writes, killed: () => killed, referenced: () => referenced,
    reply: value => child.stdout.write(Buffer.from(JSON.stringify(value) + '\n')) };
}
const identity = 'A'.repeat(8) + ':' + 'B'.repeat(16);
const reason = expected => error => error.code === 'MOBILE_DEVICE_STORAGE_UNAVAILABLE' && error.reason === expected;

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
