import assert from 'node:assert/strict';
import test from 'node:test';
import { safeReturnTo } from './gateway-login-presentation.js';

test('accepted login destinations stay on the same origin after URL normalization', () => {
  const origin = 'https://studio.example';
  const ordinary = safeReturnTo('/projects/../tasks?view=recent');
  assert.equal(ordinary, '/tasks?view=recent');
  assert.equal(new URL(ordinary, origin).origin, origin);
  for (const directory of ['.', 'work/..', 'work/%2e%2e']) {
    assert.equal(safeReturnTo('/' + directory + '//settings'), null);
  }
});
import { createLoginFailureBudget, createLoginTickets } from './gateway-login-policy.mjs';

test('login failure budgets expire precisely and remain bounded across shared peers', () => {
  let time = 0;
  const budget = createLoginFailureBudget({ now: () => time, maximumPeers: 2 });
  const peer = address => ({ socket: { remoteAddress: address } });
  const request = peer('shared');
  for (let i = 0; i < 5; i++) budget.record(request);
  assert.equal(budget.retryAfter(request), 60);
  time = 59_001; assert.equal(budget.retryAfter(request), 1);
  time = 60_000; assert.equal(budget.retryAfter(request), 0);
  budget.record(peer('one')); budget.record(peer('two')); budget.record(peer('three'));
  assert.equal(budget.retryAfter(peer('one')), 0);
});

test('single-use tickets expire, cannot cross instances and admit only one concurrent exchange', async () => {
  let time = 0;
  const tickets = createLoginTickets({ now: () => time, maximumTickets: 2 });
  const first = tickets.issue();
  assert.equal(first.expiresAt, 300_000);
  assert.equal(createLoginTickets().consume(first.token), false);
  assert.deepEqual(await Promise.all([Promise.resolve().then(() => tickets.consume(first.token)),
    Promise.resolve().then(() => tickets.consume(first.token))]), [true, false]);
  const expired = tickets.issue(); time = 300_000; assert.equal(tickets.consume(expired.token), false);
  const evicted = tickets.issue(); tickets.issue(); tickets.issue();
  assert.equal(tickets.consume(evicted.token), false);
  for (const value of [null, 'master-password', 'x'.repeat(65536)]) assert.equal(tickets.consume(value), false);
});

test('rejected authorization has a separate budget and anonymous loads do not consume it', () => {
  let time = 0;
  const budget = createLoginFailureBudget({ now: () => time });
  const socket = { remoteAddress: 'loopback' };
  const rejected = { socket, headers: { authorization: 'synthetic' } };
  for (let n = 0; n < 8; n++) assert.equal(budget.rejectedAuthorization({ socket, headers: {} }), 0);
  for (let n = 0; n < 5; n++) assert.equal(budget.rejectedAuthorization(rejected), 0);
  assert.equal(budget.rejectedAuthorization(rejected), 60);
  assert.equal(budget.rejectedAuthorization({ socket, headers: {} }), 0);
  time = 60_000;
  assert.equal(budget.rejectedAuthorization(rejected), 0);
});
