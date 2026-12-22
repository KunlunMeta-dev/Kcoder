import assert from 'node:assert/strict';
import test from 'node:test';
import { readRoomPage } from './read-room.mjs';

test('model-independent read recovery keeps the original cursor and records every timeout', async () => {
  const params = { roomId: 'owned-room', afterSequence: 19, limit: 16 }, timeouts = [];
  let calls = 0;
  const rpc = { request: async (method, received, timeout) => {
    assert.equal(method, 'group/read'); assert.equal(received, params); assert.equal(timeout, 45_000);
    if (++calls < 3) throw new Error('RPC group/read timed out after 45000ms');
    return { events: [{ sequence: 20 }] };
  } };
  assert.deepEqual(await readRoomPage(rpc, params, value => timeouts.push(value)), { events: [{ sequence: 20 }] });
  assert.equal(calls, 3); assert.equal(timeouts.length, 2);
});

test('model-independent read recovery does not retry a closed connection or hide a permanent timeout', async () => {
  let calls = 0;
  await assert.rejects(readRoomPage({ request: async () => { calls++; throw Error('RPC connection closed'); } }, {}, () => {}), /closed/);
  assert.equal(calls, 1);
  const timeouts = [];
  await assert.rejects(readRoomPage({ request: async () => { throw Error('RPC group/read timed out after 45000ms'); } }, {}, v => timeouts.push(v)), /timed out/);
  assert.equal(timeouts.length, 3);
});
