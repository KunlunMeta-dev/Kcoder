import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';

export const hostDirectory = root => join(root, '.desktop-host');
export const unavailable = () => new Error('DESKTOP_GATEWAY_OWNERSHIP_UNCONFIRMED');

// Use a held directory, even for long profile paths. The socket is never public
// or in the Linux abstract namespace. Neither endpoint writes a credential file.
export async function openHostEndpoint(root, portable = process.platform === 'darwin') {
  const path = hostDirectory(root);
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await directory.stat({ bigint: true });
    const socket = portable ? join(path, 'owner.sock') : '/proc/self/fd/' + directory.fd + '/owner.sock';
    const inspect = async () => {
      const named = await lstat(path, { bigint: true });
      const parent = await lstat(root);
      if (await realpath(path) !== path || parent.uid !== process.getuid() || (parent.mode & 0o022) ||
          named.dev !== info.dev || named.ino !== info.ino || named.uid !== BigInt(process.getuid()) ||
          (named.mode & 0o077n) || !named.isDirectory()) throw unavailable();
      const value = await lstat(socket, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!value) return null;
      if (!value.isSocket() || value.uid !== info.uid || value.nlink !== 1n || (value.mode & 0o077n)) throw unavailable();
      return value.dev + '-' + value.ino;
    };
    return { socket, inspect, path, identity: info.dev + '-' + info.ino, portable, close: () => directory.close() };
  } catch (error) { await directory.close(); throw error; }
}

// Dedicated local IPC uses small, single-flight JSON lines. Reject malformed or
// pipelined input before it can race a grant, an attach or a stop.
export function onHostFrame(socket, receive) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('error', () => socket.destroy());
  socket.on('data', chunk => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > 16_384) return socket.destroy();
    const end = buffer.indexOf('\n');
    if (end < 0) return;
    if (end !== buffer.length - 1) return socket.destroy();
    try {
      const frame = JSON.parse(buffer);
      buffer = '';
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return socket.destroy();
      receive(frame);
    } catch { socket.destroy(); }
  });
}
