import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ENDPOINT_PORT_MAX, ENDPOINT_PORT_MIN, resolveEndpointPort } from './endpoint-port.mjs';

test('persists one random port and reuses it while bindable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-endpoint-port-'));
  try {
    const portFile = join(root, 'local-models', 'endpoint-port');
    const first = await resolveEndpointPort({ portFile, canBind: async () => true });
    assert.equal(first.changed, false);
    assert.equal(first.previous, null);
    assert.ok(first.port >= ENDPOINT_PORT_MIN && first.port < ENDPOINT_PORT_MAX);
    assert.equal((await readFile(portFile, 'utf8')).trim(), String(first.port));
    const second = await resolveEndpointPort({ portFile, canBind: async () => true });
    assert.deepEqual(second, { port: first.port, changed: false, previous: first.port });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reallocates and reports a change when the persisted port cannot be bound', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-endpoint-port-'));
  try {
    const portFile = join(root, 'endpoint-port');
    await writeFile(portFile, '43000\n');
    const result = await resolveEndpointPort({ portFile, canBind: async port => port !== 43000 });
    assert.equal(result.changed, true);
    assert.equal(result.previous, 43000);
    assert.notEqual(result.port, 43000);
    assert.equal((await readFile(portFile, 'utf8')).trim(), String(result.port));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('never selects the Gateway port and ignores corrupt port files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-endpoint-port-'));
  try {
    const portFile = join(root, 'endpoint-port');
    const gatewayFile = join(root, 'gateway-port');
    await writeFile(gatewayFile, '44444\n');
    await writeFile(portFile, 'not-a-port');
    const picks = [44444, 44444, 45555];
    const result = await resolveEndpointPort({ portFile, excludePortFiles: [gatewayFile], canBind: async () => true, randomInt: () => picks.shift() });
    assert.equal(result.port, 45555);
    assert.equal(result.changed, false);
    await writeFile(portFile, '44444\n');
    const again = await resolveEndpointPort({ portFile, excludePortFiles: [gatewayFile], canBind: async () => true, randomInt: () => 46666 });
    assert.deepEqual(again, { port: 46666, changed: true, previous: 44444 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fails with LOCAL_MODEL_ENDPOINT_UNAVAILABLE when no port can be bound', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-endpoint-port-'));
  try {
    await assert.rejects(resolveEndpointPort({ portFile: join(root, 'endpoint-port'), canBind: async () => false, attempts: 3 }), /LOCAL_MODEL_ENDPOINT_UNAVAILABLE/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
