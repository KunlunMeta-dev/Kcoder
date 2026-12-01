import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.KCODER_SCENARIO_CODE_DIR;
assert.ok(root, 'An owned validation directory is required');
const { TtlCache } = await import(pathToFileURL(resolve(root, 'src/cache.mjs')));
const { catalogKey, createCatalog } = await import(pathToFileURL(resolve(root, 'src/catalog.mjs')));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('concurrent identical keys share work but distinct keys do not block', async () => {
  const cache = new TtlCache(), work = deferred(); let calls = 0;
  const a = cache.get('a', () => { calls++; return work.promise; });
  const b = cache.get('a', () => { calls++; return work.promise; });
  await tick();
  assert.equal(calls, 1);
  assert.equal(await cache.get('b', async () => 'other'), 'other');
  work.resolve('value');
  assert.deepEqual(await Promise.all([a, b]), ['value', 'value']);
});

test('a rejected shared call is not cached and can be retried', async () => {
  const cache = new TtlCache(), work = deferred(); let calls = 0;
  const loader = () => { calls++; return work.promise; };
  const settled = Promise.allSettled([cache.get('a', loader), cache.get('a', loader)]);
  await tick(); work.reject(new Error('network'));
  assert.ok((await settled).every(x => x.status === 'rejected'));
  assert.equal(calls, 1);
  assert.equal(await cache.get('a', async () => 'recovered'), 'recovered');
});

test('TTL starts at completion and exact expiry is a miss', async () => {
  let now = 0, calls = 0; const work = deferred();
  const cache = new TtlCache({ ttlMs: 100, now: () => now });
  const first = cache.get('a', () => { calls++; return work.promise; });
  await tick(); now = 80; work.resolve('old'); await first;
  now = 179; assert.equal(await cache.get('a', async () => ++calls), 'old');
  now = 180; assert.equal(await cache.get('a', async () => ++calls), 2);
});

test('invalidation starts new work and fences a later completion from the old generation', async () => {
  const cache = new TtlCache(), old = deferred(), fresh = deferred(); let calls = 0;
  const a = cache.get('key', () => { calls++; return old.promise; });
  await tick(); cache.invalidate('key');
  const b = cache.get('key', () => { calls++; return fresh.promise; });
  await tick(); assert.equal(calls, 2);
  fresh.resolve('fresh'); assert.equal(await b, 'fresh');
  old.resolve('old'); assert.equal(await a, 'old');
  assert.equal(await cache.get('key', async () => 'unexpected'), 'fresh');
});

test('one caller can cancel without cancelling another caller or the shared loader', async () => {
  const cache = new TtlCache(), work = deferred(); let inner;
  const a = new AbortController(), b = new AbortController();
  const loader = signal => { inner = signal; return work.promise; };
  const first = cache.get('key', loader, { signal: a.signal });
  const second = cache.get('key', loader, { signal: b.signal });
  const rejected = assert.rejects(first, error => error.name === 'AbortError');
  await tick(); a.abort(); await rejected;
  assert.equal(inner?.aborted, false);
  work.resolve('kept'); assert.equal(await second, 'kept');
  assert.equal(await cache.get('key', async () => 'unexpected'), 'kept');
});

test('all cancelled callers abort shared work and its late result cannot populate the cache', async () => {
  const cache = new TtlCache(), work = deferred(); let inner;
  const a = new AbortController(), b = new AbortController();
  const loader = signal => { inner = signal; return work.promise; };
  const done = Promise.allSettled([cache.get('key', loader, { signal: a.signal }), cache.get('key', loader, { signal: b.signal })]);
  await tick(); a.abort(); b.abort();
  assert.ok((await done).every(x => x.status === 'rejected' && x.reason.name === 'AbortError'));
  assert.equal(inner?.aborted, true);
  assert.equal(await cache.get('key', async () => 'new'), 'new');
  work.resolve('late'); await tick();
  assert.equal(await cache.get('key', async () => 'unexpected'), 'new');
});

test('an already aborted caller never invokes a loader, even on a cached hit', async () => {
  const cache = new TtlCache(), abort = new AbortController(); let calls = 0;
  await cache.get('cached', async () => 'value'); abort.abort();
  await assert.rejects(cache.get('key', async () => ++calls, { signal: abort.signal }), e => e.name === 'AbortError');
  await assert.rejects(cache.get('cached', async () => ++calls, { signal: abort.signal }), e => e.name === 'AbortError');
  assert.equal(calls, 0);
});

test('composite keys isolate tenants with separator characters and preserve public API', async () => {
  assert.notEqual(catalogKey('a:b', 'c'), catalogKey('a', 'b:c'));
  assert.notEqual(catalogKey('', ':'), catalogKey(':', ''));
  // The charter allows arbitrary strings, including NUL and literal escape sequences.
  assert.notEqual(catalogKey('a\u0000b', 'c'), catalogKey('a\\0b', 'c'));
  const parts = ['', ':', '\u0000', '\\0', 'a:b', 'a\u0000b', 'a\\0b', '商品'];
  assert.equal(new Set(parts.flatMap(tenant => parts.map(sku => catalogKey(tenant, sku)))).size,
    parts.length ** 2, 'distinct arbitrary-string pairs must retain distinct keys');
  const catalog = createCatalog(async (tenant, sku) => `${tenant}|${sku}`);
  assert.equal(await catalog.getProduct('a:b', 'c'), 'a:b|c');
  assert.equal(await catalog.getProduct('a', 'b:c'), 'a|b:c');
});
