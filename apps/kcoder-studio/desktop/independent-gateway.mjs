import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { openHostEndpoint, onHostFrame, unavailable } from '../src/desktop-gateway-transport.mjs';
import { connectWindowsHost, waitForWindowsOwnerExit } from '../src/desktop-gateway-windows.mjs';
import { sourceAppServerBinary } from '../src/source-app-server-binary.js';

async function image(path) {
  const record = await stat(path, { bigint: true });
  return [path, record.dev, record.ino, record.size, record.ctimeNs].map(String);
}

export function desktopOwner({ dataRoot, desktopRoot, gatewayRoot }) {
  return createHash('sha256').update(JSON.stringify([process.getuid?.() ?? process.platform, dataRoot, desktopRoot, gatewayRoot])).digest('hex');
}

// Only explicitly supported policy inputs enter the compatibility digest.
// Never serialize the ambient environment, secret values or a transient PID.
const policyKeys = [
  ...['PILOT', 'PREPARE', 'REVIEW_POLICY', 'ROUTE_POLICY', 'CAPACITY', 'ASSIGNMENT', 'ASSIGNMENT_POOL',
    'DEVICE_REVIEW_PILOT', 'FEEDBACK_REVIEWER', 'SITE_PILOT', 'SITE_PORT', 'LIBRARY_PILOT',
    'VERIFY_PILOT', 'VERIFY_NODE', 'VERIFY_TEST', 'RETAIN_PILOT', 'WORKER_PILOT', 'WORKER_PEER',
    'WORKER_BUDGET', 'EXECUTOR', 'EXECUTOR_MODEL', 'EXECUTOR_AUTHORIZED', 'EXECUTOR_NETWORK_AUTHORIZED',
    'EXECUTOR_PROGRAM', 'EXECUTOR_KEY_FILE', 'EXECUTOR_PROVIDER', 'EXECUTOR_VERSION', 'EXECUTOR_SHA256',
    'EXECUTOR_TIMEOUT_SECS'].map(name => 'KCODER_TEAM_' + name),
  ...['PUBLIC_ACCESS_URL', 'PUBLIC_ORIGINS', 'AUTH_SESSION_TTL_MS', 'RESOURCE_POLICY_FILE',
    'DESKTOP_RELAY_CONFIG_FILE', 'SERVERS_FILE', 'DESKTOP_PROFILE', 'WINDOWS_BACKGROUND_PILOT',
    'MACOS_BACKGROUND_PILOT'].map(name => 'KCODER_STUDIO_' + name),
];

// Bind reattachment to the selected profile and existing image identities.
// Package verification is performed at the normal startup boundary.
export async function desktopScope({ options, paths, env, cwd, nodeBinary, gatewayScript, studioRoot }) {
  const binary = env.KCODER_STUDIO_KCODER_BIN || sourceAppServerBinary(resolve(studioRoot, '../..'), env);
  const profile = desktopOwner(paths);
  if (options.independent.available === false) return profile;
  const native = await image(resolve(cwd, binary)).catch(error => {
    if (!['ENOENT', 'EACCES'].includes(error.code)) throw error;
  });
  if (!native) return profile;
  const identity = createHash('sha256').update(JSON.stringify([
    paths.cacheRoot, paths.selectionRevision,
    cwd, env.KCODER_STUDIO_WORKSPACE, env.KCODER_STUDIO_SERVERS_STORE, env.KCODER_STUDIO_WEB_ROOT,
    options.authRevision ?? null, policyKeys.map(name => [name, env[name] ?? null]),
    env.KCODER_STUDIO_DESKTOP_PORT, options.moduleArchiveSha256,
    await image(nodeBinary), await image(gatewayScript), native,
  ])).digest('hex');
  return profile + '.' + identity;
}

function control({ write, close, bound }) {
  let pending;
  function settle(error, value) {
    if (!pending) return;
    const { timer, resolve, reject } = pending;
    pending = null;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(value);
  }
  function request(input, timeout = 10_000) {
    if (!bound() || pending) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      pending = { id, resolve, reject, timer: setTimeout(() => settle(unavailable()), timeout) };
      try { write({ ...input, id }, error => { if (error && pending?.id === id) settle(unavailable()); }); }
      catch { settle(unavailable()); }
    });
  }
  return {
    request, close,
    receive(frame) {
      if (pending && frame.id === pending.id) settle(frame.ok === true ? null : unavailable(), frame.result);
    },
    disconnected: () => settle(unavailable()),
  };
}

function withBackground(transport, gateway, cookie) {
  let released = false, stopping = false, preview;
  const ordinaryStop = gateway.stop;
  Object.defineProperty(gateway, 'released', { get: () => released });
  gateway.stop = () => {
    if (released) return Promise.resolve();
    stopping = true;
    return ordinaryStop();
  };
  gateway.background = {
    async status() {
      const id = cookie?.();
      const status = await transport.request({ action: 'status', cookie: id });
      preview = { status, id };
      return status;
    },
    async leave(status, minutes) {
      const id = cookie?.();
      if (released || stopping || preview?.status !== status || preview.id !== id ||
          status?.pid !== gateway.pid || status.mode !== 'foreground') throw unavailable();
      const result = await transport.request({ action: 'leave', generation: status.generation, minutes, cookie: id });
      if (stopping || result?.generation !== status.generation || !(result.expiresAt > Date.now())) throw unavailable();
      released = true;
      transport.close();
      return result;
    },
  };
  return gateway;
}

export function withDesktopControl(child, gateway) {
  const type = 'desktop-gateway-host';
  const channel = control({
    write: (frame, done) => child.send({ type, ...frame }, done),
    bound: () => child.connected,
    close() {
      child.disconnect();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    },
  });
  child.on('message', frame => { if (frame?.type === type) channel.receive(frame); });
  child.once('disconnect', channel.disconnected);
  return withBackground(channel, gateway, () => gateway.cookieValue);
}

async function connect(root) {
  const endpoint = await openHostEndpoint(root).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!endpoint) return;
  let socket;
  try {
    const inode = await endpoint.inspect();
    if (!inode) return;
    if (endpoint.portable) {
      const { unixEndpointOperation } = await import('../src/desktop-gateway-unix.mjs');
      socket = await unixEndpointOperation(endpoint, 'connect', inode);
      if (inode !== await endpoint.inspect()) throw unavailable();
      return socket;
    }
    socket = createConnection(endpoint.socket);
    socket.setTimeout(3000, () => socket.destroy(unavailable()));
    await once(socket, 'connect');
    socket.setTimeout(0);
    if (inode !== await endpoint.inspect()) throw unavailable();
    return socket;
  } catch (error) {
    socket?.destroy();
    if (error.code === 'ECONNREFUSED') return null;
    throw error;
  } finally { await endpoint.close(); }
}

// undefined permits a fresh foreground start. A declined or stopped lease
// returns null so the caller exits without creating a replacement.
export async function reconnectDesktopGateway({ root, scope, decide, signal }) {
  const socket = process.platform === 'win32' ? await connectWindowsHost(root, scope) : await connect(root);
  if (socket === undefined) return;
  if (socket === null) {
    if (await decide({ mode: 'unknown' }) === 'recover' && !signal?.aborted) return;
    return null;
  }
  const transport = control({
    bound: () => !socket.destroyed,
    write: (frame, done) => socket.write(JSON.stringify(frame) + '\n', done),
    close: () => socket.end(),
  });
  const exit = new Promise(resolveExit => socket.once('close', () => {
    transport.disconnected();
    resolveExit({ code: null, signal: 'disconnected' });
  }));
  onHostFrame(socket, transport.receive);
  let attached = false;
  try {
    const stop = async generation => {
      await transport.request({ action: 'stop', generation, scope }, 25_000);
      if (process.platform === 'win32') await waitForWindowsOwnerExit(root);
    };
    const status = await transport.request({ action: 'status', scope });
    if (status?.mode !== 'background' || !Number.isInteger(status.pid) || !status.generation) throw unavailable();
    const action = await decide(status);
    if (signal?.aborted || action === 'cancel') return null;
    if (action === 'stop') {
      await stop(status.generation);
      return null;
    }
    if (action !== 'attach' || status.compatible !== true) throw unavailable();
    const result = await transport.request({ action, generation: status.generation, scope });
    if (result?.pid !== status.pid || result.generation === status.generation ||
        !Number.isInteger(result.port) || result.port < 1 || result.port > 65535 ||
        !/^[a-f0-9-]{36}$/.test(result.cookie) || !(result.ttlMs > 0)) throw unavailable();
    let stopping;
    const gateway = {
      baseUrl: 'http://127.0.0.1:' + result.port, pid: result.pid, cookieValue: result.cookie,
      exit, reattached: true,
      get sessionTtlMs() { return result.ttlMs; },
      get sessionRenewalDelayMs() { return Math.max(50, Math.floor(result.ttlMs / 2)); },
      async renewSession() {
        const renewed = await transport.request({ action: 'renew', generation: result.generation });
        result.ttlMs = renewed.ttlMs;
      },
      workspaceTrust: process.platform === 'win32' ? (operation, params) => transport.request({
        action: 'trust', generation: result.generation, operation, params,
      }, 15_000) : undefined,
      getRecentLogs: () => '',
      stop: () => stopping ??= stop(result.generation).finally(() => socket.destroy()),
    };
    attached = true;
    return withBackground(transport, gateway);
  } finally { if (!attached) socket.destroy(); }
}
