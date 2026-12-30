import assert from 'node:assert/strict';
import test from 'node:test';
import { MediaBudget } from '../src/media-budget.mjs';

test('concurrent small media reserve actual bytes and release independently', () => {
  const budget = new MediaBudget(90);
  const a = budget.reserve(0), b = budget.reserve(0);
  a.grow(30);
  b.grow(30);
  b.grow(21);
  assert.throws(() => a.grow(10), /MEDIA_CAPACITY_EXCEEDED/);
  assert.equal(budget.reserved, 81);
  a.release();
  a.release();
  assert.equal(budget.reserved, 51);
  b.release();
  assert.equal(budget.reserved, 0);
});
