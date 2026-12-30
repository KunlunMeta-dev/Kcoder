import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hostDirectory, openHostEndpoint } from '../src/desktop-gateway-transport.mjs';
import { listenUnixHost, unixEndpointOperation } from '../src/desktop-gateway-unix.mjs';

test('portable Unix host transfers an authenticated-directory socket for long paths without changing parent cwd',
  { skip: process.platform === 'win32', timeout: 20_000 }, async t => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'kcoder-' + 'owner-'.repeat(23)));
    t.after(() => rm(root, { recursive: true }));
    await mkdir(hostDirectory(root), { mode: 0o700 });
    const endpoint = await openHostEndpoint(root, true);
    t.after(() => endpoint.close());
    const before = process.cwd();
    const errors = [];
    const listener = await listenUnixHost(endpoint, socket => {
      socket.on('error', error => errors.push(error));
      socket.on('data', data => socket.write(data));
    }, () => errors.push('lost listener'));
    let client;
    try {
      const inode = await endpoint.inspect();
      assert.ok(inode);
      await assert.rejects(unixEndpointOperation({ ...endpoint, identity: 'wrong' }, 'connect', inode));
      client = await unixEndpointOperation(endpoint, 'connect', inode);
      const received = once(client, 'data');
      client.write('owned hello');
      assert.equal((await received)[0].toString(), 'owned hello');
      assert.equal(process.cwd(), before);
      assert.deepEqual(errors, []);
    } finally {
      client?.destroy();
      listener.close();
      await listener.drained();
    }
    assert.equal(await endpoint.inspect(), null);
  });
