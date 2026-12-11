import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

export async function allocateLinuxGatewayStore(root) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const directory = await mkdtemp(join(root, 'gateway-data-'));
    const devices = join(directory, 'mobile-device-auth');
    await mkdir(devices, { mode: 0o700 });
    const { dev, ino } = await lstat(devices);
    // This observes a fresh fixture's legacy mutex, which the Gateway will acquire itself.
    const port = 49152 + (parseInt(createHash('sha256').update(`local-file:${dev}:${ino}`).digest('hex').slice(0, 8), 16) % 16384);
    const probe = createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
      });
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      continue;
    }
    await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    return directory;
  }
  throw new Error('No fresh Gateway fixture store has an available legacy device mutex');
}
