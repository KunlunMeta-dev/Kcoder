import assert from 'node:assert/strict';
import test from 'node:test';
import { removeOwnedTrainingPostgres } from './training-postgres.mjs';

test('PostgreSQL cleanup refuses a replaced container before issuing removal', async () => {
  const owner = '00000000-0000-4000-8000-000000000001';
  const calls = [];
  await assert.rejects(removeOwnedTrainingPostgres(`kcoder-training-pg-${owner}`, owner, async (_command, args) => {
    calls.push(args); return { stdout: 'another-owner\n' };
  }), /original fixture container/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'inspect');
});
