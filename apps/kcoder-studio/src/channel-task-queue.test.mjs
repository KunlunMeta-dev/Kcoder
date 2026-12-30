import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelTaskClient } from './channel-task-client.mjs';
import { ChannelTaskMirrors } from './channel-task-mirrors.mjs';

test('a failed target does not prevent subscriptions to a second target', async () => {
  const watching = [];
  const mirrors = new ChannelTaskMirrors({
    runtime: { store: {
      settings: () => ({ mirrorClientTurns: true }),
      connections: () => [{ id: 'test', enabled: true }],
      chats: () => ['offline', 'ok'].map(threadId => ({ binding: { target: { threadId, serverId: 't' } } })),
    } },
    retain: async target => {
      if (target.threadId === 'offline') throw new Error('fixture');
      return { watch: async id => { watching.push(id); } };
    },
  });
  mirrors.kick = () => {};
  await mirrors.reconcile();
  assert.deepEqual(watching, ['ok']);
  assert.equal(mirrors.watches.size, 1);
});

test('cancelling one same-thread waiter does not strand its peers', { timeout: 2000 }, async t => {
  const activeTurns = new Set(['t']);
  const client = new ChannelTaskClient({ activeTurns, attach() {}, detach() {} });
  t.after(() => client.close());
  const cancel = new AbortController();
  const signal = new AbortController().signal;
  const one = client.waitUntilIdle('t', signal);
  const other = client.waitUntilIdle('t', cancel.signal);
  const two = client.waitUntilIdle('t', signal);
  cancel.abort();
  await assert.rejects(other, { code: 'CHANNEL_TASK_NOT_SUBMITTED' });
  activeTurns.clear();
  client.receive({ method: 'turn/completed', params: { threadId: 't' } });
  await Promise.all([one, two]);
  assert.equal(client.waiting.size, 0);
});
