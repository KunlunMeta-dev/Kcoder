import { fork } from 'node:child_process';
import { once } from 'node:events';
import { check, hash } from './storage.mjs';

const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const heartbeatInterval = 15000;

// A session is opened only for a bounded call. Renew a live registration
// before the next admission step, never by reopening a worker in the
// background. Expiry invalidates the connection, not the durable attempt.
export function admissionWatch(heartbeat, clock = () => performance.now()) {
  let confirmed;
  return {
    async admit(force = false) {
      const now = clock();
      if (confirmed !== undefined) {
        const elapsed = now - confirmed;
        check(elapsed >= 0 && elapsed < 3 * heartbeatInterval, 'PILOT_HEARTBEAT');
        if (!force && elapsed < heartbeatInterval) return;
      }
      await heartbeat();
      const latency = clock() - now;
      check(latency >= 0 && latency < 3 * heartbeatInterval, 'PILOT_HEARTBEAT');
      confirmed = now;
    },
  };
}
const methods = new Set([
  'register',
  'heartbeat',
  'claim',
  'arm',
  'execute',
  'report',
  'inspect',
  'stop',
  'release',
]);

// Keep the child boundary structural even if a future caller supplies
// additional fields. Only dependency indices, opaque digests and counters
// cross the private IPC channel.
export function envelope(input) {
  const { action, binding, registration } = input;
  check(
    methods.has(action) &&
      digest(binding) &&
      Number.isSafeInteger(registration) &&
      registration > 0 &&
      Object.keys(input).length === (action === 'execute' ? 6 : action === 'arm' ? 5 : 3),
    'PILOT_ENVELOPE',
  );
  const base = { action, binding, registration };
  if (action === 'arm') {
    check(digest(input.permit) && digest(input.planHash), 'PILOT_ENVELOPE');
    return { ...base, permit: input.permit, planHash: input.planHash };
  }
  if (action !== 'execute') return base;
  const { permit, edges, planHash } = input;
  check(
    digest(permit) &&
      digest(planHash) &&
      Array.isArray(edges) &&
      edges.length > 0 &&
      edges.length <= 32 &&
      edges.every(
        (deps) =>
          Array.isArray(deps) &&
          deps.length <= 32 &&
          deps.every((id) => Number.isSafeInteger(id) && id >= 0 && id < edges.length),
      ),
    'PILOT_ENVELOPE',
  );
  const indices = edges.map((deps) => [...deps]);
  check(hash(indices) === planHash, 'PILOT_ENVELOPE');
  return { ...base, permit, edges: indices, planHash };
}

// Electron's Gateway runs as Node. Its fork reuses the Electron executable
// and would try to open a GUI with no display unless it also enters Node mode.
export function workerEnvironment(root, worker, versions = process.versions) {
  return {
    KCODER_CONFIG_DIR: root,
    KCODER_TEAM_WORKER_ID: worker,
    ...(versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  };
}

// Private, ordered request/reply channel. No user-supplied executable or argv.
export async function withWorker(root, worker, verify, use) {
  await verify();
  const child = fork(new URL('./worker.mjs', import.meta.url), [], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: [],
    env: workerEnvironment(root, worker),
  });
  let pending;
  const fail = () => pending?.reject(new Error('PILOT_DISCONNECTED'));
  child.on('error', fail);
  child.on('exit', fail);
  child.on('message', (value) => pending?.resolve(value));
  try {
    return await use(async (input) => {
      const message = envelope(input);
      await verify(message.action);
      check(child.connected && !pending, 'PILOT_DISCONNECTED');
      const reply = await new Promise((resolve, reject) => {
        pending = { resolve, reject };
        const timer = setTimeout(fail, 5000);
        pending.timer = timer;
        child.send(message, (error) => {
          if (error) fail();
        });
      }).finally(() => {
        clearTimeout(pending.timer);
        pending = null;
      });
      await verify();
      if (reply.error) throw new Error(reply.error);
      check(reply.ok?.binding === message.binding && reply.ok.registration === message.registration);
      return reply.ok;
    });
  } finally {
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
      try {
        await once(child, 'exit');
      } finally {
        clearTimeout(timer);
      }
    }
  }
}
