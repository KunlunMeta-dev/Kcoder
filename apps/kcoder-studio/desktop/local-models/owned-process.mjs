// Production owner for one llama-server process tree.
// - POSIX: detached spawn creates a private process group; stop signals only `-pgid`.
// - Windows: launches through kcoder_process_supervisor (private Job with
//   KILL_ON_JOB_CLOSE, see crates/kcoder_process_supervisor/src/windows.rs). The target
//   inherits the helper's stdout/stderr handles, so the helper's pipes carry target logs.
// Processes are never located or killed by name.
import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { localModelError } from './process-errors.mjs';

const SUPERVISOR_PROTOCOL_VERSION = 1;
const SUPERVISOR_READY_TIMEOUT_MS = 10_000;
const MAX_STATUS_BYTES = 64 * 1024;
const CONFIRM_WAIT_MS = 2_000;
const defaultExecFile = promisify(nodeExecFile);

function sleep(ms, timers = globalThis) {
  // Ownership checks must finish even after the child closes its handles.
  return new Promise(resolve => timers.setTimeout(resolve, ms));
}

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function waitSpawned(child) {
  return new Promise((resolve, reject) => {
    const onSpawn = () => { child.off('error', onError); resolve(); };
    const onError = error => { child.off('spawn', onSpawn); reject(error); };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

function trackClose(child) {
  const state = { closed: false, result: null };
  state.promise = new Promise(resolve => {
    child.once('close', (code, signal) => {
      state.closed = true;
      state.result = { code: code ?? null, signal: signal ?? null };
      resolve(state.result);
    });
  });
  // Errors after spawn (e.g. a failed kill) must not become unhandled.
  child.on('error', () => {});
  return state;
}

async function waitWithin(promise, ms, timers) {
  let timer;
  const timeout = new Promise(resolve => { timer = timers.setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    timers.clearTimeout(timer);
  }
}

function wireOutput(child, onStdout, onStderr) {
  if (child.stdout) child.stdout.on('data', chunk => { try { onStdout?.(chunk); } catch {} });
  if (child.stderr) child.stderr.on('data', chunk => { try { onStderr?.(chunk); } catch {} });
}

function envValue(env, name) {
  const key = Object.keys(env ?? {}).find(candidate => candidate.toUpperCase() === name.toUpperCase());
  return key ? env[key] : undefined;
}

/**
 * Spawns an owned process. Resolves after the OS accepted the spawn (and, on Windows,
 * after the supervisor reported READY and `beforeStart` returned and START was sent).
 * `beforeStart(identity)` runs before the target can do work on Windows (it is created
 * suspended) and right after spawn on POSIX; a throw stops the process and rejects.
 * Returns `{ pid, identity: { pid, startTime, exe }, exited, stop({ graceMs }) }`.
 */
export async function spawnOwnedProcess({
  command, args = [], env = {}, cwd, platform = process.platform, supervisorBin = null, statusDir = null,
  spawn = nodeSpawn, onStdout, onStderr, beforeStart, allowUnsupervisedForDevelopment = false,
  kill = (pid, signal) => process.kill(pid, signal), execFile = defaultExecFile, fs = nodeFs,
  readStartTime = readProcessStartTime, readExe = readProcessExe, systemRoot, timers = globalThis,
} = {}) {
  if (platform === 'win32') {
    if (supervisorBin) {
      return spawnWindowsSupervised({ command, args, env, cwd, supervisorBin, statusDir, spawn, onStdout, onStderr, beforeStart, fs, timers });
    }
    if (!allowUnsupervisedForDevelopment) {
      throw localModelError('LOCAL_MODEL_SUPERVISOR_UNAVAILABLE', 'kcoder-process-supervisor is required on Windows');
    }
    return spawnWindowsUnsupervised({ command, args, env, cwd, spawn, onStdout, onStderr, beforeStart, execFile, systemRoot: systemRoot ?? envValue(env, 'SystemRoot') ?? process.env.SystemRoot, timers });
  }
  return spawnPosixGroup({ command, args, env, cwd, platform, spawn, onStdout, onStderr, beforeStart, kill, execFile, fs, readStartTime, readExe, timers });
}

async function spawnPosixGroup({ command, args, env, cwd, platform, spawn, onStdout, onStderr, beforeStart, kill, execFile, fs, readStartTime, readExe, timers }) {
  const child = spawn(command, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env, cwd, windowsHide: true });
  try {
    await waitSpawned(child);
  } catch (error) {
    throw localModelError('LOCAL_MODEL_START_FAILED', error?.code ?? 'spawn failed', { cause: error });
  }
  const close = trackClose(child);
  wireOutput(child, onStdout, onStderr);
  const pgid = child.pid;
  const groupAlive = () => {
    try { kill(-pgid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
  };
  const signalGroup = signal => {
    try { kill(-pgid, signal); } catch (error) { if (error?.code !== 'ESRCH') throw error; }
  };
  const [startTime, exe] = await Promise.all([
    Promise.resolve().then(() => readStartTime(pgid, { platform, readFile: fs.readFile, execFile })).catch(() => null),
    Promise.resolve().then(() => readExe(pgid, { platform, readlink: fs.readlink, execFile })).catch(() => null),
  ]);
  const identity = { pid: pgid, startTime, exe: exe ?? command };
  let stopping = null;
  // The leader's close is not enough: descendants that dropped the pipes may survive, so
  // confirmation also requires the process group to be gone (ESRCH).
  const waitGroupGone = async ms => {
    const deadline = Date.now() + ms;
    while (groupAlive()) {
      if (Date.now() >= deadline) return false;
      await sleep(50, timers);
    }
    return true;
  };
  const stop = ({ graceMs = 5_000 } = {}) => {
    stopping ??= (async () => {
      if (!close.closed) signalGroup('SIGTERM');
      if (await waitWithin(close.promise, graceMs, timers) && await waitGroupGone(Math.min(graceMs, 250))) return { confirmed: true };
      signalGroup('SIGKILL');
      const closed = await waitWithin(close.promise, CONFIRM_WAIT_MS, timers);
      return { confirmed: closed && await waitGroupGone(CONFIRM_WAIT_MS) };
    })();
    const current = stopping;
    // An unconfirmed stop may be retried by the owner (e.g. at quit).
    current.then(result => { if (!result.confirmed && stopping === current) stopping = null; }, () => { if (stopping === current) stopping = null; });
    return current;
  };
  if (beforeStart) {
    try {
      await beforeStart(identity);
    } catch (error) {
      await stop({ graceMs: 1_000 });
      throw error;
    }
  }
  return { pid: pgid, identity, exited: close.promise, stop, supervised: false };
}

async function spawnWindowsSupervised({ command, args, env, cwd, supervisorBin, statusDir, spawn, onStdout, onStderr, beforeStart, fs, timers }) {
  for (const [label, value] of [['supervisorBin', supervisorBin], ['statusDir', statusDir], ['command', command], ['cwd', cwd]]) {
    if (typeof value !== 'string' || !win32.isAbsolute(value) || value.includes('\u0000')) {
      throw localModelError('LOCAL_MODEL_SUPERVISOR_UNAVAILABLE', `${label} must be absolute`);
    }
  }
  await fs.mkdir(statusDir, { recursive: true, mode: 0o700 });
  const nonce = randomBytes(24).toString('hex');
  const statusFile = join(statusDir, `${nonce}.jsonl`);
  const helperEnv = {};
  for (const name of ['SystemRoot', 'WINDIR']) {
    const value = envValue(env, name) ?? process.env[name];
    if (typeof value === 'string') helperEnv[name] = value;
  }
  const helper = spawn(supervisorBin, [], { cwd, env: helperEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    await waitSpawned(helper);
  } catch (error) {
    throw localModelError('LOCAL_MODEL_SUPERVISOR_UNAVAILABLE', error?.code ?? 'supervisor spawn failed', { cause: error });
  }
  const close = trackClose(helper);
  helper.stdin.on('error', () => {});
  wireOutput(helper, onStdout, onStderr);
  const removeStatus = () => fs.unlink(statusFile).catch(() => {});
  close.promise.then(removeStatus);
  const writeControl = message => new Promise((resolve, reject) => {
    if (helper.stdin.destroyed || helper.stdin.writableEnded) { reject(new Error('supervisor control pipe is closed')); return; }
    helper.stdin.write(`${JSON.stringify(message)}\n`, error => error ? reject(error) : resolve());
  });
  const abortHelper = async () => {
    helper.stdin.destroy();
    if (!await waitWithin(close.promise, CONFIRM_WAIT_MS, timers)) {
      try { helper.kill(); } catch {}
      await waitWithin(close.promise, CONFIRM_WAIT_MS, timers);
    }
  };
  let ready;
  try {
    // Field names follow crates/kcoder_process_supervisor/src/protocol.rs SpawnRequest
    // (deny_unknown_fields). The status file must not exist (create_new).
    await writeControl({ version: SUPERVISOR_PROTOCOL_VERSION, nonce, executable: command, cwd, status_file: statusFile, args, env });
    ready = await waitForSupervisorReady({ statusFile, nonce, fs, timers, closed: () => close.closed });
  } catch (error) {
    await abortHelper();
    throw localModelError('LOCAL_MODEL_SUPERVISOR_UNAVAILABLE', error?.message ?? 'supervisor failed', { cause: error });
  }
  const identity = { pid: ready.pid, startTime: null, exe: command };
  if (beforeStart) {
    try {
      await beforeStart(identity);
    } catch (error) {
      // Closing control input before START makes the helper terminate its Job.
      await abortHelper();
      throw error;
    }
  }
  try {
    await writeControl({ command: 'START', version: SUPERVISOR_PROTOCOL_VERSION, nonce });
  } catch (error) {
    await abortHelper();
    throw localModelError('LOCAL_MODEL_SUPERVISOR_UNAVAILABLE', 'START command failed', { cause: error });
  }
  let stopping = null;
  const stop = ({ graceMs = 5_000 } = {}) => {
    stopping ??= (async () => {
      if (close.closed) return { confirmed: true };
      // KILL terminates the private Job; closing stdin afterwards is also a terminate signal.
      await writeControl({ command: 'KILL', version: SUPERVISOR_PROTOCOL_VERSION, nonce }).catch(() => {});
      helper.stdin.end();
      if (await waitWithin(close.promise, graceMs, timers)) return { confirmed: true };
      // Terminating the helper closes the only Job handle, so KILL_ON_JOB_CLOSE ends the tree.
      try { helper.kill(); } catch {}
      return { confirmed: await waitWithin(close.promise, CONFIRM_WAIT_MS, timers) };
    })();
    const current = stopping;
    // An unconfirmed stop may be retried by the owner (e.g. at quit).
    current.then(result => { if (!result.confirmed && stopping === current) stopping = null; }, () => { if (stopping === current) stopping = null; });
    return current;
  };
  return { pid: ready.pid, identity, exited: close.promise, stop, supervised: true };
}

async function waitForSupervisorReady({ statusFile, nonce, fs, timers, closed }) {
  const deadline = Date.now() + SUPERVISOR_READY_TIMEOUT_MS;
  for (;;) {
    let content = '';
    try {
      const handle = await fs.open(statusFile, 'r');
      try {
        const buffer = Buffer.alloc(MAX_STATUS_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, MAX_STATUS_BYTES, 0);
        content = buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    // Only complete (newline-terminated) frames are parsed.
    for (const line of content.split(/\r?\n/).slice(0, -1)) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.event === 'ERROR') throw new Error(`supervisor error: ${String(event.code ?? '')} ${String(event.message ?? '').slice(0, 256)}`);
      if (event?.event === 'READY' && event.nonce === nonce && validPid(event.pid)) return event;
    }
    if (closed()) throw new Error('supervisor exited before READY');
    if (Date.now() >= deadline) throw new Error('timed out waiting for supervisor READY');
    await sleep(25, timers);
  }
}

async function spawnWindowsUnsupervised({ command, args, env, cwd, spawn, onStdout, onStderr, beforeStart, execFile, systemRoot, timers }) {
  if (typeof systemRoot !== 'string' || !win32.isAbsolute(systemRoot)) {
    throw localModelError('LOCAL_MODEL_SUPERVISOR_UNAVAILABLE', 'SystemRoot is unavailable');
  }
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env, cwd, windowsHide: true });
  try {
    await waitSpawned(child);
  } catch (error) {
    throw localModelError('LOCAL_MODEL_START_FAILED', error?.code ?? 'spawn failed', { cause: error });
  }
  const close = trackClose(child);
  wireOutput(child, onStdout, onStderr);
  const pid = child.pid;
  const identity = { pid, startTime: null, exe: command };
  const taskkill = win32.join(systemRoot, 'System32', 'taskkill.exe');
  let stopping = null;
  const stop = ({ graceMs = 5_000 } = {}) => {
    stopping ??= (async () => {
      if (close.closed) return { confirmed: true };
      // Development-only path: owner PID tree, never an image-name match.
      await execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }).catch(() => {});
      return { confirmed: await waitWithin(close.promise, graceMs + CONFIRM_WAIT_MS, timers) };
    })();
    const current = stopping;
    // An unconfirmed stop may be retried by the owner (e.g. at quit).
    current.then(result => { if (!result.confirmed && stopping === current) stopping = null; }, () => { if (stopping === current) stopping = null; });
    return current;
  };
  if (beforeStart) {
    try { await beforeStart(identity); } catch (error) { await stop({ graceMs: 1_000 }); throw error; }
  }
  return { pid, identity, exited: close.promise, stop, supervised: false };
}

/**
 * Returns an opaque process start-time string, or null when unknown, gone or a zombie.
 * linux: `/proc/<pid>/stat` field 22 (clock ticks since boot); darwin: `ps` lstart;
 * win32: null (the supervisor does not report creation time).
 */
export async function readProcessStartTime(pid, { platform = process.platform, readFile = nodeFs.readFile, execFile = defaultExecFile } = {}) {
  if (!validPid(pid)) return null;
  try {
    if (platform === 'linux') {
      const text = String(await readFile(`/proc/${pid}/stat`, 'utf8')).slice(0, 4096);
      const end = text.lastIndexOf(')');
      if (end < 0) return null;
      const fields = text.slice(end + 2).trim().split(/\s+/);
      // fields[0] is field 3 (state); field 22 (starttime) is fields[19].
      if (/^[ZXx]$/.test(fields[0] ?? '')) return null;
      return /^\d+$/.test(fields[19] ?? '') ? fields[19] : null;
    }
    if (platform === 'darwin') {
      const { stdout } = await execFile('/bin/ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], { timeout: 5_000 });
      const text = String(stdout).trim().slice(0, 256);
      const match = /^(\S+)\s+(.+)$/.exec(text);
      if (!match || match[1].startsWith('Z')) return null;
      return match[2].trim();
    }
  } catch {
    return null;
  }
  return null;
}

/** Returns the executable path of a live process (linux readlink, darwin `ps comm`), else null. */
export async function readProcessExe(pid, { platform = process.platform, readlink = nodeFs.readlink, execFile = defaultExecFile } = {}) {
  if (!validPid(pid)) return null;
  try {
    if (platform === 'linux') return String(await readlink(`/proc/${pid}/exe`)).slice(0, 32 * 1024);
    if (platform === 'darwin') {
      const { stdout } = await execFile('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 5_000 });
      const value = String(stdout).trim();
      return value ? value.slice(0, 32 * 1024) : null;
    }
  } catch {
    return null;
  }
  return null;
}
