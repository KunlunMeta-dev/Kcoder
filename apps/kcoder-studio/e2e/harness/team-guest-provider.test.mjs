import assert from 'node:assert/strict';
import test from 'node:test';
import { admitGuestRequest } from './team-guest-provider.mjs';

test('guest foreground setup exposes only CreateGoal, reports expose no CLI metadata or tools', () => {
  const mark = 'CHECK-73';
  const payload = {
    model: 'chosen',
    stream: true,
    messages: [{ role: 'user', content: 'CreateGoal Verify synthetic release notes' }],
    tools: ['CreateGoal', 'Read'].map((name) => ({ type: 'function', function: { name } })),
    extra: 'ignored',
  };
  const check = (v, n) => admitGuestRequest(v, 'chosen', mark, n);
  const first = check(payload, 0);
  assert.deepEqual(
    first.tools.map((t) => t.function.name),
    ['CreateGoal']
  );
  assert.equal(first.extra, undefined);
  for (const n of [1, 2, 3, 4, 5]) assert.throws(() => check(payload, n));
  const report = {
    model: 'chosen',
    stream: true,
    messages: [
      { role: 'system', content: 'write a report' },
      { role: 'user', content: 'priorReports ' + mark },
    ],
  };
  assert.equal(check(report, 4).tools, undefined);
  for (const changed of [
    { model: 'wrong' },
    { tools: payload.tools },
    { stream: false },
    { max_tokens: 1025 },
    { messages: [] },
    { client_metadata: 'invalid' },
  ])
    assert.throws(() => check({ ...report, ...changed }, 4));
  assert.throws(() => check(report, 5));
});
