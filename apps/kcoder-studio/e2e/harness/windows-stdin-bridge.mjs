import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const stdinEnvironmentKey = 'KCODER_E2E_OWNED_STDIN_V1';
const bridge = fileURLToPath(import.meta.url);
const pipeKey = 'KCODER_E2E_OWNED_STDIN_PIPE';
const tokenKey = 'KCODER_E2E_OWNED_STDIN_TOKEN';
const pipePrefix = '\\\\.\\pipe\\kcoder-e2e-stdin-';
const inputFrameBytes = 64 * 1024;

const brokenPipe = () => Object.assign(new Error('Owned target stdin is closed'), { code: 'EPIPE' });
const proof = (token, role) => createHmac('sha256', Buffer.from(token, 'hex')).update(role).digest();

function authenticate(socket, expected, accepted) {
  const received = Buffer.alloc(expected.length);
  let offset = 0;
  socket.on('data', function read(chunk) {
    const count = chunk.copy(received, offset);
    offset += count;
    if (offset !== received.length) return;
    socket.off('data', read);
    socket.pause();
    if (!timingSafeEqual(received, expected)) { socket.destroy(); return; }
    if (count < chunk.length) socket.unshift(chunk.subarray(count));
    socket.setTimeout(0);
    accepted();
  });
}

function writeInputFrame(socket, bytes, callback) {
  if (socket.destroyed) { callback(brokenPipe()); return; }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  let settled = false;
  const finish = error => {
    if (settled) return;
    settled = true;
    socket.off('data', acknowledge);
    socket.off('close', disconnected);
    callback(error);
  };
  const acknowledge = reply => finish(reply.length === 1 && reply[0] === 0 ? undefined : brokenPipe());
  const disconnected = () => finish(brokenPipe());
  socket.once('data', acknowledge);
  socket.once('close', disconnected);
  socket.write(Buffer.concat([header, bytes]), error => { if (error) finish(brokenPipe()); });
}

function receiveTargetInput(socket, target) {
  let buffer = Buffer.alloc(0);
  const resume = () => { if (!socket.destroyed) socket.resume(); };
  const closeInput = () => { if (!target.writableEnded) target.end(); };
  target.on('error', () => {});
  socket.once('end', closeInput);
  socket.once('close', closeInput);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length < 4) return;
    const size = buffer.readUInt32BE(0);
    if (size > inputFrameBytes || buffer.length > 4 + size) { socket.destroy(); return; }
    if (buffer.length < 4 + size) return;
    socket.pause();
    const bytes = buffer.subarray(4);
    buffer = Buffer.alloc(0);
    const done = error => {
      if (socket.destroyed) return;
      socket.write(Buffer.from([error ? 1 : 0]), () => {
        if (error || size === 0) socket.end();
        else resume();
      });
    };
    if (size === 0) target.end(done);
    else target.write(bytes, done);
  });
  resume();
}

/** The Job-owned bridge exposes target stdin without sharing the supervisor control stream. */
export function openWindowsTargetInput(command, args, env) {
  const path = pipePrefix + randomBytes(24).toString('hex');
  const token = randomBytes(32).toString('hex');
  const candidates = new Set();
  let acceptedSocket;
  let ownerClosed = false;
  let connectedResolve;
  let connectedReject;
  const connected = new Promise((accept, reject) => {
    connectedResolve = accept;
    connectedReject = reject;
  });
  connected.catch(() => {});

  const server = createServer({ allowHalfOpen: true }, socket => {
    candidates.add(socket);
    socket.once('error', () => socket.destroy());
    socket.once('close', () => candidates.delete(socket));
    socket.setTimeout(2000, () => socket.destroy());
    authenticate(socket, proof(token, 'target'), () => {
      if (acceptedSocket || ownerClosed) { socket.destroy(); return; }
      acceptedSocket = socket;
      server.close();
      for (const candidate of candidates) if (candidate !== socket) candidate.destroy();
      socket.once('close', () => { if (!stream.writableEnded) stream.destroy(); });
      socket.once('end', () => socket.destroy());
      socket.write(proof(token, 'owner'));
      socket.resume();
      connectedResolve(socket);
    });
  });

  const stream = new Writable({
    write(chunk, _encoding, callback) {
      connected.then(socket => {
        let offset = 0;
        const send = error => {
          if (error || offset === chunk.length) { callback(error); return; }
          const bytes = chunk.subarray(offset, offset + inputFrameBytes);
          offset += bytes.length;
          writeInputFrame(socket, bytes, send);
        };
        send();
      }, callback);
    },
    final(callback) {
      connected.then(socket => {
        writeInputFrame(socket, Buffer.alloc(0), callback);
      }, callback);
    },
    destroy(error, callback) {
      // Disposing target stdin before READY still delivers EOF to the eventual child.
      connected.then(socket => socket.end(), () => {});
      callback(error);
    },
  });
  const close = error => {
    ownerClosed = true;
    server.close();
    for (const socket of candidates) socket.destroy();
    connectedReject(error ?? brokenPipe());
    stream.destroy(error);
  };
  // ChildProcess stdin callers may opt into handling write failures themselves.
  stream.on('error', () => {});
  server.maxConnections = 4;
  server.once('error', close);
  server.listen(path);
  const targetEnvironment = { ...env, [pipeKey]: path, [tokenKey]: token };
  for (const name of ['SystemRoot', 'WINDIR']) {
    if (process.env[name] && !Object.keys(env).some(key => key.toLowerCase() === name.toLowerCase())) {
      targetEnvironment[name] = process.env[name];
    }
  }
  return { stdin: stream, close, command: process.execPath, args: [bridge, command, ...args],
    env: targetEnvironment };
}

function serveWindowsTargetInput(command, args, path, token) {
  if (!path.startsWith(pipePrefix) || !/^[a-f0-9]{48}$/.test(path.slice(pipePrefix.length))
      || !/^[a-f0-9]{64}$/.test(token ?? '')) throw new Error('Invalid owned stream request');
  const socket = createConnection({ path, allowHalfOpen: true });
  socket.setTimeout(10000, () => socket.destroy());
  socket.once('error', () => socket.destroy());
  process.exitCode = 1;
  socket.once('connect', () => socket.write(proof(token, 'target')));
  authenticate(socket, proof(token, 'owner'), () => {
    if (process.env.KCODER_E2E_BROKER_OWNERSHIP_OBSERVER === '1'
        && process.env.KCODER_E2E_BROKER_OWNERSHIP_OBSERVER_OWNER_PID === String(process.ppid)) {
      process.env.KCODER_E2E_BROKER_OWNERSHIP_OBSERVER_OWNER_PID = String(process.pid);
    }
    const child = spawn(command, args, { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
    child.once('error', () => socket.destroy());
    receiveTargetInput(socket, child.stdin);
    child.once('close', code => { socket.end(); process.exitCode = code ?? 1; });
  });
}

/** The Windows supervisor's stdin is a control channel, never target input. */
export function ownedStdinInvocation(context, spec, input, platform = process.platform) {
  if (platform !== 'win32' || input === undefined) return { ...spec, input };
  if (!isAbsolute(spec.command)) throw new Error('Owned input target must be absolute');
  const bytes = Buffer.from(input);
  if (bytes.length > 512 * 1024) throw new Error('Owned input exceeds its transport bound');
  const encoded = bytes.toString('base64');
  context.registerSecret(encoded);
  return { command: process.execPath, args: [bridge, spec.command, ...spec.args],
    options: { ...spec.options, env: context.isolatedEnvironment({ ...spec.options?.env, [stdinEnvironmentKey]: encoded }) },
    input: undefined };
}

if (process.argv[1] && resolve(process.argv[1]) === bridge) {
  const encoded = process.env[stdinEnvironmentKey];
  const path = process.env[pipeKey];
  const token = process.env[tokenKey];
  delete process.env[stdinEnvironmentKey];
  delete process.env[pipeKey];
  delete process.env[tokenKey];
  const [command, ...args] = process.argv.slice(2);
  if (!command || !isAbsolute(command)) throw new Error('Owned input target must be absolute');
  if (path) {
    serveWindowsTargetInput(command, args, path, token);
  } else {
    sendOwnedStdin(command, args, encoded);
  }
}

function sendOwnedStdin(command, args, encoded) {
  if (typeof encoded !== 'string' || encoded.length > 700000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error('Invalid owned input bridge request');
  }
  const input = Buffer.from(encoded, 'base64');
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  let failed = false;
  child.once('error', () => { failed = true; process.exitCode = 1; });
  child.stdin.on('error', () => { failed = true; });
  child.once('close', code => { input.fill(0); process.exitCode = failed || code === null ? 1 : code; });
  child.stdin.end(input);
}
