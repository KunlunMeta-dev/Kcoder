import assert from 'node:assert/strict';
import test from 'node:test';
import { createServerConnectionProbe } from './server-connection-probe.mjs';

test('connection probes obey the handover slot before obtaining or attaching to a broker', async () => {
  const target = { id: 'alias', transport: 'local', runtime: 'kcoder' };
  const reservation = {};
  const observed = [];
  const broker = {
    child: {}, attach: () => observed.push('attach'), detach: () => observed.push('detach'),
    receive(client, raw) {
      assert.equal(JSON.parse(raw).method, 'initialize');
      client.send({ id: 1, result: { protocolVersion: '2026-07-27' } });
    },
  };
  const testConnection = createServerConnectionProbe({
    keyFor: () => 'key',
    brokersFor: () => [broker],
    createBroker: async (_target, _workspace, _key, options) => {
      assert.equal(options.reservation, reservation);
      observed.push('create');
      return broker;
    },
    admit: (_target, _key, allowed) => {
      if (allowed !== reservation) throw new Error('LOCAL_WORKSPACE_HANDOVER_IN_PROGRESS');
    },
    timeoutMs: 100, scheduleIdle: () => observed.push('idle'),
    removeBroker: () => assert.fail('Handover must use guarded idle shutdown'),
    terminateChild: () => assert.fail('Handover must not terminate a child'),
  });
  await assert.rejects(testConnection(target), /LOCAL_WORKSPACE_HANDOVER_IN_PROGRESS/);
  assert.deepEqual(observed, []);
  assert.equal((await testConnection(target, { reservation, fresh: true })).broker, broker);
  assert.deepEqual(observed, ['create', 'attach', 'detach', 'idle']);
});
