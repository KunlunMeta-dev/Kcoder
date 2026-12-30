import { randomUUID } from 'node:crypto';
import { chmod, mkdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { listenWindowsHost } from './desktop-gateway-windows.mjs';
import { loadStorageNative } from './storage-lease.mjs';
import { hostDirectory, openHostEndpoint, onHostFrame, unavailable } from './desktop-gateway-transport.mjs';

const kind = 'desktop-gateway-host';
const readScope = () => {
  const value = process.env.KCODER_STUDIO_DESKTOP_CONTROL;
  delete process.env.KCODER_STUDIO_DESKTOP_CONTROL;
  const supported = process.platform === 'linux' ||
    (process.platform === 'darwin' && process.env.KCODER_STUDIO_MACOS_BACKGROUND_PILOT === '1') ||
    (process.platform === 'win32' && process.env.KCODER_STUDIO_WINDOWS_BACKGROUND_PILOT === '1');
  return supported && /^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(value) ? value : null;
};

function observedTasks(registry, id, session) {
  const owner = session.stableLoginOwner || id;
  const projects = [];
  let turns = 0;
  for (const group of registry.values()) for (const broker of group) {
    if (broker.closed || !session.allowedServerIds.has(broker.targetId)) continue;
    for (const turn of broker.activeTurns.values()) if (turn.owner?.authorizationOwner === owner) turns++;
    for (const graph of broker.teamInteractions.backgroundProjects(owner)) {
      if (projects.length < 32) projects.push(graph);
    }
  }
  return { projects, turns };
}

export function unattendedDeadline(minutes, session, now = Date.now()) {
  if (![15, 60].includes(minutes) || !Number.isSafeInteger(session?.expiresAt) || session.expiresAt <= now) throw unavailable();
  return Math.min(now + minutes * 60_000, session.expiresAt);
}

// Claim before opening any runtime, Relay, channel or external connection.
export async function claimDesktopGateway(storage) {
  const scope = readScope();
  if (!scope || !process.send || process.env.KCODER_STUDIO_DESKTOP_HOST !== '1') return;
  const root = storage.paths.gatewayRoot;
  const native = await loadStorageNative();
  if (process.platform === 'win32') {
    const lock = native.tryExclusive(hostDirectory(root), 'kcoder-storage.lock', true);
    if (!lock) throw unavailable();
    return { scope, native, lock };
  }
  await mkdir(hostDirectory(root), { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const lock = native.tryExclusive(hostDirectory(root), 'kcoder-storage.lock', false);
  if (!lock) throw unavailable();
  const endpoint = await openHostEndpoint(root);
  const previous = await endpoint.inspect();
  if (previous) {
    // The exclusive lock is held from startup until process exit. A crashed
    // predecessor can leave a socket inode, never a transferable run lease.
    if (previous !== await endpoint.inspect()) throw unavailable();
    if (endpoint.portable) {
      const { unixEndpointOperation } = await import('./desktop-gateway-unix.mjs');
      await unixEndpointOperation(endpoint, 'clear', previous);
    } else await unlink(endpoint.socket);
  }
  return { scope, native, lock, endpoint };
}

/** Keep the original supervisor, app-server pipes, receipts and approval policy.
 * Only the desktop control channel changes, never the execution owner. */
export function registerDesktopGateway({ claim, lease, sessions, brokers, port, shutdown, trust }) {
  if (!process.send || process.env.KCODER_STUDIO_DESKTOP_HOST !== '1') return;
  if (!claim) {
    process.on('message', message => { if (message?.type === 'desktop-gateway-shutdown') void shutdown(); });
    process.once('disconnect', () => void shutdown());
    return;
  }
  const { scope, native, lock, endpoint } = claim;
  const profile = scope.split('.')[0];
  let owner = process, generation = randomUUID(), grant, listener, inode;
  let browserId, timer, watchdog, checking = false, stopping = false;
  let drained, revoking = false;
  const peers = new Set();

  function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    clearInterval(watchdog);
    void shutdown();
  }
  async function verify() {
    native.verify(lock);
    lease.verify();
    if (inode && inode !== await endpoint.inspect()) throw unavailable();
  }
  async function authorize(id) {
    if (revoking || !id || typeof id !== 'string') throw unavailable();
    const session = await sessions.get(id);
    if (!session?.browserAdmin || session.deviceId || session.expiresAt <= Date.now()) throw unavailable();
    await verify();
    return session;
  }
  function current() {
    if (stopping || (grant && Date.now() >= grant.expiresAt)) { stop(); throw unavailable(); }
  }
  function disconnected(peer) {
    peers.delete(peer);
    if (owner !== peer) return;
    owner = null;
    if (!grant) stop();
  }
  async function listen() {
    if (listener) {
      if ((endpoint && !inode) || !listener.listening) throw unavailable();
      return;
    }
    const connected = socket => {
      if (peers.size >= 4 || stopping) return socket.destroy();
      peers.add(socket);
      socket.setTimeout(30_000, () => socket.destroy());
      socket.once('close', () => disconnected(socket));
      let busy = false;
      onHostFrame(socket, message => {
        if (busy) return socket.destroy();
        busy = true;
        void handle(socket, message, reply => {
          busy = false;
          if (!socket.destroyed) socket.write(JSON.stringify(reply) + '\n');
        });
      });
    };
    if (!endpoint) {
      listener = await listenWindowsHost(profile, connected, stop);
    } else if (endpoint.portable) {
      const { listenUnixHost } = await import('./desktop-gateway-unix.mjs');
      listener = await listenUnixHost(endpoint, connected, stop);
      inode = await endpoint.inspect();
      if (!inode) throw unavailable();
    } else {
      listener = createServer(connected);
      await new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(endpoint.socket, resolve);
      });
      listener.on('error', stop);
      await chmod(endpoint.socket, 0o600);
      inode = await endpoint.inspect();
      if (!inode) throw unavailable();
    }
    // Electron owns the original diagnostic pipes. Once it leaves, a broken
    // stream cannot be used for logging or allowed to terminate live tasks.
    for (const stream of [process.stdout, process.stderr]) stream.on('error', error => {
      if (!['EPIPE', 'ECONNRESET'].includes(error.code)) stop();
    });
  }
  function watch(expected) {
    timer = setTimeout(stop, Math.max(0, expected.expiresAt - Date.now()));
    watchdog = setInterval(async () => {
      if (grant !== expected || stopping) return;
      if (Date.now() >= expected.expiresAt || checking) return stop();
      checking = true;
      try { await authorize(browserId); }
      catch { if (grant === expected) stop(); }
      finally { checking = false; }
    }, 5000);
  }
  function status(facts) {
    return { pid: process.pid, generation, mode: owner ? 'foreground' : 'background',
      expiresAt: grant?.expiresAt, ...facts };
  }
  async function command(peer, input) {
    current();
    const epoch = generation;
    const active = () => {
      current();
      if (generation !== epoch || (peer === process ? !process.connected : peer.destroyed)) throw unavailable();
    };
    if (input.action !== 'status' && input.generation !== epoch) throw unavailable();
    if (!owner && grant) {
      if (typeof input.scope !== 'string' || input.scope.split('.')[0] !== profile) throw unavailable();
      if (input.action === 'stop') {
        await verify();
        active();
        return 'stop';
      }
      const session = await authorize(browserId);
      active();
      if (owner || !grant) throw unavailable();
      if (input.action === 'status') {
        peer.setTimeout(Math.max(1, grant.expiresAt - Date.now()));
        return { ...status(grant.facts), compatible: input.scope === scope };
      }
      if (input.action !== 'attach' || input.scope !== scope || peer === process) throw unavailable();
      owner = peer;
      owner.setTimeout(0);
      generation = randomUUID();
      grant = undefined;
      clearTimeout(timer);
      clearInterval(watchdog);
      return { ...status({}), port: port(), cookie: browserId, ttlMs: session.expiresAt - Date.now() };
    }
    if (peer !== owner || grant) throw unavailable();
    if (input.action === 'stop') return 'stop';
    const id = peer === process ? input.cookie : browserId;
    const session = await authorize(id);
    active();
    if (grant) throw unavailable();
    if (input.action === 'trust' && process.platform === 'win32' && peer !== process && trust) {
      return trust(input.operation, input.params, () => {
        active();
        if (peer !== owner || grant || revoking || sessions.sessions.get(id) !== session) throw unavailable();
      });
    }
    if (input.action === 'renew') {
      if (peer === process || !await sessions.renew(id)) throw unavailable();
      active();
      return { ttlMs: session.expiresAt - Date.now() };
    }
    const facts = observedTasks(brokers(), id, session);
    if (input.action === 'status') return status(facts);
    if (input.action !== 'leave') throw unavailable();
    const expiresAt = unattendedDeadline(input.minutes, session);
    await listen();
    active();
    if (grant || expiresAt <= Date.now() || sessions.sessions.get(id) !== session) throw unavailable();
    browserId = id;
    grant = { expiresAt, facts };
    watch(grant);
    return { generation, expiresAt };
  }
  async function handle(peer, input, respond) {
    let result;
    try { result = await command(peer, input); }
    catch { respond({ id: input.id, ok: false }); return; }
    const send = () => respond({ id: input.id, ok: true, result });
    if (result === 'stop') { drained = send; stop(); }
    else send();
  }
  process.on('message', message => {
    if (message?.type === 'desktop-gateway-shutdown') return stop();
    if (message?.type !== kind) return;
    void handle(process, message, reply => {
      if (process.connected) process.send({ type: kind, ...reply }, error => { if (error) stop(); });
    });
  });
  process.once('disconnect', () => disconnected(process));
  if (!process.connected) stop();
  async function close(confirmed) {
    stopping = true;
    clearTimeout(timer);
    clearInterval(watchdog);
    // Keep stale control evidence on an unconfirmed drain. No peer receives a
    // success receipt merely because SIGKILL was requested.
    if (!endpoint) listener?.close();
    if (confirmed && listener && inode) {
      if (await endpoint.inspect() === inode) listener.close();
      else confirmed = false;
    }
    if (confirmed) drained?.();
    await Promise.all([...peers].map(peer => new Promise(resolve => {
      if (peer.destroyed) return resolve();
      peer.setTimeout(500);
      peer.end(resolve);
    })));
    await endpoint?.close();
    await listener?.drained?.();
    // The OS releases the exclusive lock at exit, after the final receipt.
    return confirmed;
  }
  return { close, revoked(id) {
    if (!grant || browserId !== id || revoking) return;
    revoking = true;
    // Queue behind the durable logout transaction. Let the HTTP caller receive
    // its response before shutdown destroys open sockets, with a hard bound.
    const timeout = setTimeout(stop, 1000);
    void sessions.get(id).catch(() => null).finally(() => {
      clearTimeout(timeout);
      setImmediate(stop);
    });
  } };
}
