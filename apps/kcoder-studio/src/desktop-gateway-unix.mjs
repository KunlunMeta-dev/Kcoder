import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { unavailable } from './desktop-gateway-transport.mjs';

// Darwin has no /proc/self/fd directory traversal. A private child holds its
// cwd at the verified directory, checks its inode before every operation and
// transfers only connected socket handles. Never change the Gateway's cwd.
const helper = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const [operation, directory, expected] = process.argv.slice(1);
const leaf = 'owner.sock';
const identify = info => info.dev + '-' + info.ino;
const verifyDirectory = () => {
  const info = fs.lstatSync('.', { bigint: true });
  if (!info.isDirectory() || identify(info) !== directory || info.uid !== BigInt(process.getuid()) ||
      (info.mode & 0o077n)) throw Error('directory');
};
const socketId = () => {
  verifyDirectory();
  const info = fs.lstatSync(leaf, { bigint: true });
  if (!info.isSocket() || info.uid !== BigInt(process.getuid()) || info.nlink !== 1n ||
      (info.mode & 0o077n)) throw Error('socket');
  return identify(info);
};
const send = (kind, socket) => process.send(kind, socket, error => {
  if (error) process.exit(1);
  if (operation !== 'listen') process.disconnect();
});
process.on('disconnect', () => process.exit(operation === 'listen' ? 1 : 0));
process.umask(0o177);
verifyDirectory();
if (operation === 'listen') {
  let bound;
  const listener = net.createServer({ pauseOnConnect: true }, stream => {
    if (socketId() !== bound) process.exit(1);
    send('accepted', stream);
  });
  listener.listen(leaf, () => { bound = socketId(); send('listening'); });
  process.on('message', message => {
    if (message !== 'close' || socketId() !== bound) process.exit(1);
    listener.close(() => process.exit(0));
  });
} else if (socketId() !== expected) process.exit(1);
else if (operation === 'clear') {
  fs.unlinkSync(leaf);
  send('cleared');
} else if (operation === 'connect') {
  const stream = net.createConnection(leaf, () => {
    if (socketId() !== expected) process.exit(1);
    send('connected', stream);
  });
  stream.once('error', error => {
    if (error.code === 'ECONNREFUSED') send('stale');
    else process.exit(1);
  });
} else process.exit(1);
`;

function launch(endpoint, operation, expected, accept, failed) {
  const child = spawn(process.execPath, ['-e', helper, operation, endpoint.identity, expected ?? ''], {
    cwd: endpoint.path, env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const closed = once(child, 'close').catch(() => {});
  let listening = false;
  const kill = () => { if (child.pid && child.exitCode === null && child.signalCode === null) child.kill(); };
  const ready = new Promise((resolve, reject) => {
    const fail = () => {
      if (listening) { listening = false; failed(); }
      reject(unavailable());
    };
    const timer = setTimeout(() => { kill(); fail(); }, 8000);
    child.once('error', fail);
    child.once('close', () => { clearTimeout(timer); fail(); });
    child.on('message', (kind, socket) => {
      clearTimeout(timer);
      if (operation === 'listen') {
        if (kind === 'listening' && !listening) { listening = true; resolve(); return; }
        if (kind === 'accepted' && socket && listening) { accept(socket); socket.resume(); return; }
      } else if (operation === 'connect') {
        if (kind === 'connected' && socket) { resolve(socket); return; }
        if (kind === 'stale') { resolve(null); return; }
      } else if (operation === 'clear' && kind === 'cleared') { resolve(); return; }
      kill();
      fail();
    });
  });
  return {
    ready,
    get listening() { return listening; },
    close() {
      listening = false;
      if (child.connected) child.send('close', error => { if (error) kill(); });
    },
    async drained() {
      const timer = setTimeout(kill, 1500);
      try { await closed; } finally { clearTimeout(timer); }
    },
  };
}

export async function listenUnixHost(endpoint, accept, failed) {
  const listener = launch(endpoint, 'listen', undefined, accept, failed);
  await listener.ready;
  return listener;
}

export async function unixEndpointOperation(endpoint, operation, expected) {
  const child = launch(endpoint, operation, expected);
  try { return await child.ready; }
  finally { await child.drained(); }
}
