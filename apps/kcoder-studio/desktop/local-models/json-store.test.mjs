import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs/promises';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFileLock } from './file-lock.mjs';
import { createJsonStore } from './json-store.mjs';

function validate(doc) {
  if (!Number.isSafeInteger(doc.counter) || doc.counter < 0) throw new Error('counter must be a non-negative integer');
  for (const key of Object.keys(doc)) if (!['version', 'revision', 'counter'].includes(key)) throw new Error(`unknown key ${key}`);
  return { version: doc.version, revision: doc.revision, counter: doc.counter };
}

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'kcoder-json-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'doc.json');
  const lockFile = join(dir, 'doc.lock');
  const make = (extra = {}) => createJsonStore({ file, lockFile, defaults: () => ({ counter: 0 }), validate, lockTimeoutMs: 10_000, ...options, ...extra });
  return { dir, file, lockFile, store: make(), make };
}

test('absent documents read as defaults and updates bump the revision', async t => {
  const { store, file } = await fixture(t);
  assert.deepEqual(await store.read(), { state: 'absent', reason: null, doc: { version: 1, revision: 0, counter: 0 } });
  const next = await store.update(doc => ({ ...doc, counter: doc.counter + 1 }));
  assert.deepEqual(next, { version: 1, revision: 1, counter: 1 });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), next);
  assert.equal((await store.read()).state, 'ok');
  // Returning undefined leaves the file untouched.
  assert.deepEqual(await store.update(() => undefined), next);
  assert.equal((await store.read()).doc.revision, 1);
});

test('revision CAS rejects stale writers without writing', async t => {
  const { store } = await fixture(t);
  await store.update(doc => ({ ...doc, counter: 5 }), { expectedRevision: 0 });
  await assert.rejects(store.update(doc => ({ ...doc, counter: 9 }), { expectedRevision: 0 }), { code: 'LOCAL_MODEL_REVISION_CONFLICT', currentRevision: 1 });
  assert.equal((await store.read()).doc.counter, 5);
  await assert.rejects(store.update(doc => doc, { expectedRevision: -1 }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
});

test('concurrent updates from independent store instances are serialized by the lock file', async t => {
  const { make, dir } = await fixture(t);
  const a = make();
  const b = make();
  const increments = [];
  for (let index = 0; index < 8; index += 1) {
    increments.push(a.update(doc => ({ ...doc, counter: doc.counter + 1 })));
    increments.push(b.update(doc => ({ ...doc, counter: doc.counter + 1 })));
  }
  await Promise.all(increments);
  const { doc } = await a.read();
  assert.equal(doc.counter, 16);
  assert.equal(doc.revision, 16);
  assert.deepEqual((await readdir(dir)).sort(), ['doc.json']);
});

test('concurrent CAS writers with the same expected revision: exactly one wins', async t => {
  const { make } = await fixture(t);
  const results = await Promise.allSettled([
    make().update(doc => ({ ...doc, counter: 1 }), { expectedRevision: 0 }),
    make().update(doc => ({ ...doc, counter: 2 }), { expectedRevision: 0 }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'LOCAL_MODEL_REVISION_CONFLICT');
});

for (const [name, content, reason] of [
  ['corrupt JSON', '{"version": 1, "revision": ', 'corrupt'],
  ['a future version', JSON.stringify({ version: 2, revision: 4, counter: 1, futureField: true }), 'future-version'],
  ['an invalid document', JSON.stringify({ version: 1, revision: 4, counter: -1 }), 'invalid'],
  ['a non-object document', '[1, 2]', 'corrupt'],
]) {
  test(`preserves and reports ${name} as unreadable and refuses updates`, async t => {
    const { store, file, dir } = await fixture(t);
    await writeFile(file, content);
    const read = await store.read();
    assert.equal(read.state, 'unreadable');
    assert.equal(read.reason, reason);
    assert.equal(read.doc, null);
    await assert.rejects(store.update(doc => ({ ...doc, counter: 1 })), error => error.code === 'LOCAL_MODEL_BUSY' && error.storeState === 'unreadable');
    assert.equal(await readFile(file, 'utf8'), content);
    assert.deepEqual((await readdir(dir)).sort(), ['doc.json']);
    assert.equal(store.status().state, 'unreadable');
    // Repairing the file out of band makes the store writable again.
    await writeFile(file, JSON.stringify({ version: 1, revision: 7, counter: 3 }));
    assert.equal((await store.update(doc => ({ ...doc, counter: 4 }))).revision, 8);
  });
}

test('oversized documents are not read into memory', async t => {
  const { make, file } = await fixture(t);
  await writeFile(file, JSON.stringify({ version: 1, revision: 0, counter: 1, pad: 'x'.repeat(200) }));
  const store = make({ maxBytes: 64 });
  assert.equal((await store.read()).reason, 'too-large');
});

test('invalid proposed documents are rejected before any write', async t => {
  const { store, file } = await fixture(t);
  await store.update(doc => ({ ...doc, counter: 1 }));
  const before = await readFile(file, 'utf8');
  await assert.rejects(store.update(doc => ({ ...doc, counter: -5 })), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  await assert.rejects(store.update(() => null), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  assert.equal(await readFile(file, 'utf8'), before);
});

test('a failed atomic replace removes its temporary file and keeps the old document', async t => {
  const { make, file, dir } = await fixture(t);
  await make().update(doc => ({ ...doc, counter: 1 }));
  const before = await readFile(file, 'utf8');
  const failingFs = { ...nodeFs, rename: async () => { throw Object.assign(new Error('rename failed'), { code: 'EIO' }); } };
  await assert.rejects(make({ fs: failingFs }).update(doc => ({ ...doc, counter: 2 })), { code: 'EIO' });
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual((await readdir(dir)).sort(), ['doc.json']);
});

function lockContent({ pid, ageMs, host = hostname(), nonce = 'other' }) {
  return JSON.stringify({ pid, host, nonce, createdAtMs: Date.now() - ageMs, label: 'other-instance' });
}

test('stale lock takeover requires a dead pid AND an old lock', async t => {
  const cases = [
    { name: 'dead and old', alive: false, ageMs: 60_000, takeover: true },
    { name: 'alive and old', alive: true, ageMs: 60_000, takeover: false },
    { name: 'dead but fresh', alive: false, ageMs: 1_000, takeover: false },
  ];
  for (const item of cases) {
    const { make, lockFile } = await fixture(t);
    await writeFile(lockFile, lockContent({ pid: 999_999, ageMs: item.ageMs }));
    const store = make({ isPidAlive: () => item.alive, lockTimeoutMs: 150 });
    if (item.takeover) {
      assert.equal((await store.update(doc => ({ ...doc, counter: 1 }))).revision, 1, item.name);
      await assert.rejects(readFile(lockFile), { code: 'ENOENT' });
    } else {
      await assert.rejects(store.update(doc => ({ ...doc, counter: 1 })), { code: 'LOCAL_MODEL_BUSY' }, item.name);
      assert.match(await readFile(lockFile, 'utf8'), /other-instance/);
    }
  }
});

test('locks recorded by another host are never taken over', async t => {
  const { make, lockFile } = await fixture(t);
  await writeFile(lockFile, lockContent({ pid: 1, ageMs: 3_600_000, host: 'another-host' }));
  await assert.rejects(make({ isPidAlive: () => false, lockTimeoutMs: 100 }).update(doc => doc), { code: 'LOCAL_MODEL_BUSY' });
});

test('release only removes the lock it owns', async t => {
  const { lockFile } = await fixture(t);
  const held = await createFileLock({ lockFile }).tryAcquire();
  assert.ok(held);
  assert.equal(await createFileLock({ lockFile }).tryAcquire(), null);
  await writeFile(lockFile, lockContent({ pid: process.pid, ageMs: 0, nonce: 'replaced' }));
  await held.release();
  assert.match(await readFile(lockFile, 'utf8'), /replaced/);
});
