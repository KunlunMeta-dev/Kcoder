import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { attachAuthenticatedPeerEnrollment } from './agent-message-peer-enrollment.js';

function setup(failure) {
  const socket = new EventEmitter();
  const counts = { attached: 0, received: 0, detached: 0, idle: 0 };
  const broker = {
    serverId: 'owned',
    attach() {
      if (failure === 'attach') throw new Error('broker closed');
      counts.attached++;
    },
    receive(client) {
      counts.received++;
      if (failure === 'receive') throw new Error('initialization failed');
      if (failure === 'disconnect') client.send({ method: 'server/disconnected' });
    },
    detach() { counts.detached++; },
  };
  const run = () => attachAuthenticatedPeerEnrollment({
    socket, broker, target: { id: broker.serverId }, workspacePath: '/owned',
    session: { deviceId: 'device', authorizationGeneration: 1 }, families: new Map(),
    scheduleIdle() { counts.idle++; },
  });
  return { socket, counts, run };
}

for (const failure of ['attach', 'receive', 'disconnect', 'close']) {
  test('peer enrollment settles once on ' + failure + ' without a late unhandled rejection', async () => {
    const { socket, counts, run } = setup(failure);
    const result = run();
    if (failure === 'close') socket.emit('close');
    const expected = { attach: /broker closed/, receive: /initialization failed/,
      disconnect: /AGENT_MESSAGES_MANAGEMENT_UNAVAILABLE/, close: /AGENT_MESSAGES_DEVICE_CHANNEL_CLOSED/ };
    await assert.rejects(result, expected[failure]);
    const attached = failure === 'attach' ? 0 : 1;
    assert.deepEqual(counts, { attached, received: attached, detached: attached, idle: attached });
    socket.emit('close');
    await nextTurn();
    assert.equal(counts.detached, attached);
    assert.equal(counts.idle, attached);
  });
}
