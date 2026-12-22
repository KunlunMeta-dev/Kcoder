import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';

const reasons = new Set(['network_storage', 'reparse_point', 'unsafe_file', 'identity_unavailable', 'validation_failed', 'store_busy']);
const startupTimeoutMs = 30_000;
const requestTimeoutMs = 10_000;
const unavailable = reason => {
  const recovery = reason === 'store_busy'
    ? 'Wait for the current store operation to finish, then retry.'
    : 'Check that the original local device store is available and contains ordinary files.';
  return Object.assign(new Error(`Windows mobile device storage unavailable (${reason}). ${recovery}`), { code: 'MOBILE_DEVICE_STORAGE_UNAVAILABLE', reason });
};

// Worker threads do not inherit the package's module hooks. Use only these held
// bootstrap bytes and Node builtins; the executable and arguments remain data.
const guardEntry = `
  import { spawn } from 'node:child_process';
  import { parentPort, workerData } from 'node:worker_threads';
  const started = performance.now();
  const child = spawn(workerData.executable, workerData.args, {
    env: process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const spawned = performance.now();
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  process.once('exit', stop);
  parentPort.once('close', stop);
  parentPort.on('message', name => {
    if (name === 'stdout' || name === 'stderr') child[name].resume();
    else stop();
  });
  child.once('spawn', () => parentPort.postMessage({ started, spawned }));
  child.once('error', error => { throw error; });
  // The worker's virtual stdin can otherwise outlive the exited guard.
  child.once('close', () => process.exit(0));
  child.stdin.once('error', stop);
  process.stdin.pipe(child.stdin);
  for (const name of ['stdout', 'stderr']) {
    child[name].on('data', bytes => {
      child[name].pause();
      parentPort.postMessage({ name, bytes });
    });
  }
  child.stdout.once('end', stop);
`;

/** Keep blocking CreateProcess work off the Gateway thread, with the same parent PID. */
export function createThreadedWindowsStorageGuard({ executable, args, env }, observe) {
  const entry = new URL('data:text/javascript;charset=utf-8,' + encodeURIComponent(guardEntry));
  const thread = new Worker(entry, {
    env, execArgv: [], workerData: { executable, args }, stdin: true,
  });
  // Reading Worker.stdout directly pins the Gateway even while idle. Acknowledge
  // one output chunk at a time so the worker cannot queue unbounded output.
  const streams = { stdout: new EventEmitter(), stderr: new EventEmitter() };
  let spawnedAt, stopping, exited = false;
  thread.on('message', ({ started, spawned, name, bytes }) => {
    if (name === 'stdout' || name === 'stderr') {
      streams[name].emit('data', Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      if (!stopping) thread.postMessage(name);
      return;
    }
    spawnedAt = spawned;
    try { observe?.('device_guard_spawn', spawned - started); } catch { /* Optional timing only. */ }
  });
  thread.once('exit', () => { exited = true; clearTimeout(stopping); });
  return createWindowsStorageGuardClient({
    ...streams, stdin: thread.stdin,
    ref: () => thread.ref(), unref: () => thread.unref(), once: (...args) => thread.once(...args),
  },
    () => { if (spawnedAt !== undefined) observe?.('device_guard_ready', performance.now() - spawnedAt); },
    () => {
      if (exited) return;
      thread.postMessage('close');
      stopping = setTimeout(() => { void thread.terminate().catch(() => {}); }, 2_000);
      stopping.unref();
    });
}

/** One owned guard child. A lost receipt retires it; no request is replayed. */
export function createWindowsStorageGuardClient(child, onReady, stop = () => child.kill()) {
  let retired = false, ready = false, sequence = 0, bytes = Buffer.alloc(0);
  let startupFailure;
  const pending = new Map();
  const reference = active => {
    for (const handle of [child, child.stdin, child.stdout, child.stderr]) handle?.[active ? 'ref' : 'unref']?.();
  };
  const retire = reason => {
    if (retired) return;
    retired = true;
    if (!ready && !pending.size) startupFailure = reason;
    clearTimeout(startupTimer);
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(unavailable(reason)); }
    pending.clear(); bytes = Buffer.alloc(0);
    child.stdin.destroy(); stop(); reference(false);
  };
  // Prewarming can precede the first transaction. A silent child must still expire.
  const startupTimer = setTimeout(() => retire('timeout'), startupTimeoutMs);
  startupTimer.unref?.();
  const send = request => {
    request.timer = setTimeout(() => retire('timeout'), requestTimeoutMs);
    const line = request.line;
    request.line = undefined;
    child.stdin.write(line, error => { if (error) retire('execution_failed'); });
  };
  child.once('error', error => retire(error.code === 'ENOENT' ? 'powershell_unavailable' : 'execution_failed'));
  child.once('exit', () => retire('execution_failed'));
  child.stdin.on('error', () => retire('execution_failed'));
  child.stdout.on('error', () => retire('execution_failed'));
  child.stderr.on('error', () => retire('execution_failed'));
  child.stdout.on('data', chunk => {
    if (retired) return;
    if (!Buffer.isBuffer(chunk) || bytes.length + chunk.length > 8192) { retire('output_limit'); return; }
    bytes = Buffer.concat([bytes, chunk]);
    let end;
    while (!retired && (end = bytes.indexOf(10)) >= 0) {
      const line = bytes.subarray(0, end); bytes = bytes.subarray(end + 1);
      const text = line.toString('utf8');
      if (!ready) {
        if (text !== '{"ready":1}' && text !== '{"ready":1}\r') { retire('invalid_identity'); return; }
        clearTimeout(startupTimer);
        ready = true;
        try { onReady?.(); } catch { /* Observation cannot change guard semantics. */ }
        for (const request of pending.values()) send(request);
        continue;
      }
      if (text.includes('\\') || (text.match(/"id"\s*:/g) ?? []).length !== 1
        || (text.match(/"(?:identity|error)"\s*:/g) ?? []).length !== 1) { retire('invalid_identity'); return; }
      let value; try { value = JSON.parse(text); } catch { retire('invalid_identity'); return; }
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Number.isSafeInteger(value.id)
        || !pending.has(value.id) || Object.keys(value).length !== 2
        || !Object.hasOwn(value, 'id') || (Object.hasOwn(value, 'identity') === Object.hasOwn(value, 'error'))
        || (Object.hasOwn(value, 'identity') ? !/^[A-F0-9]{8}:[A-F0-9]{16}$/.test(value.identity)
          : !reasons.has(value.error))) { retire('invalid_identity'); return; }
      const request = pending.get(value.id); pending.delete(value.id); clearTimeout(request.timer);
      if (Object.hasOwn(value, 'error')) request.reject(unavailable(value.error));
      else request.resolve(`windows-volume-file:${value.identity}`);
      if (!pending.size) reference(false);
    }
  });
  let stderrBytes = 0;
  child.stderr.on('data', chunk => {
    stderrBytes += Buffer.byteLength(chunk);
    if (stderrBytes > 8192) retire('output_limit');
  });
  child.stdout.once('end', () => retire('execution_failed'));
  reference(false);
  return {
    check(path) {
      if (retired) return Promise.reject(unavailable(startupFailure ?? 'execution_failed'));
      if (typeof path !== 'string' || !path || path.length > 32767
        || pending.size >= 64 || sequence >= Number.MAX_SAFE_INTEGER) return Promise.reject(unavailable('validation_failed'));
      const id = ++sequence, line = JSON.stringify({ id, path }) + '\n';
      if (Buffer.byteLength(line) > 131072) return Promise.reject(unavailable('validation_failed'));
      return new Promise((resolve, reject) => {
        const request = { resolve, reject, line, timer: undefined };
        pending.set(id, request); reference(true);
        if (ready) send(request);
      });
    },
    close() { retire('execution_failed'); },
  };
}
