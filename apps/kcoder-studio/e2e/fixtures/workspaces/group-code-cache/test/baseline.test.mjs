import assert from 'node:assert/strict';
import test from 'node:test';
import { TtlCache } from '../src/cache.mjs';
import { createCatalog } from '../src/catalog.mjs';

test('sequential hit does not call the loader twice', async () => {
  let calls = 0;
  const cache = new TtlCache();
  assert.equal(await cache.get('x', async () => ++calls), 1);
  assert.equal(await cache.get('x', async () => ++calls), 1);
});

test('expiry and explicit invalidation refresh values', async () => {
  let now = 0, calls = 0;
  const cache = new TtlCache({ ttlMs: 10, now: () => now });
  assert.equal(await cache.get('x', async () => ++calls), 1);
  now = 10;
  assert.equal(await cache.get('x', async () => ++calls), 2);
  cache.invalidate('x');
  assert.equal(await cache.get('x', async () => ++calls), 3);
});

test('catalog preserves product API shape', async () => {
  const catalog = createCatalog(async (tenant, sku) => ({ tenant, sku }));
  assert.deepEqual(await catalog.getProduct('shop', 'item'), { tenant: 'shop', sku: 'item' });
  catalog.productChanged('shop', 'item');
});
