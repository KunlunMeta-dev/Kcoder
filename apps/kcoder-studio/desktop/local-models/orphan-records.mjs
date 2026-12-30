// Owner records for launched llama-server processes (`<runDir>/<launchNonce>.json`).
// A record is written before the target starts serving and removed after a confirmed
// stop. At manager start, `reapOrphans` terminates only processes whose pid, start time
// and executable all match a record; anything else is left alone (PID reuse).
import { randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readProcessExe as defaultReadExe, readProcessStartTime as defaultReadStartTime } from './owned-process.mjs';
import { localModelError } from './process-errors.mjs';

export const RUN_RECORD_VERSION = 1;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const RECORD_NAME_PATTERN = /^([A-Za-z0-9_-]{8,128})\.json$/;
const TEMP_NAME_PATTERN = /^[A-Za-z0-9_-]{8,128}\.json\.[0-9a-f-]{36}\.tmp$/;
const MAX_RECORD_BYTES = 16 * 1024;
const MAX_RECORDS = 256;
const defaultExecFile = promisify(nodeExecFile);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms).unref?.());
}

function assertNonce(launchNonce) {
  if (typeof launchNonce !== 'string' || !NONCE_PATTERN.test(launchNonce)) {
    throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'invalid launch nonce');
  }
  return launchNonce;
}

function validRecord(value, expectedNonce) {
  return value && typeof value === 'object' && value.version === RUN_RECORD_VERSION
    && Number.isSafeInteger(value.pid) && value.pid > 0
    && (value.startTime === null || typeof value.startTime === 'string')
    && (value.exe === null || typeof value.exe === 'string')
    && value.launchNonce === expectedNonce;
}

/** Atomically writes `<runDir>/<launchNonce>.json` (tmp → fsync → rename, mode 0600). */
export async function writeRunRecord({ runDir, record, fs = nodeFs }) {
  assertNonce(record?.launchNonce);
  const value = {
    version: RUN_RECORD_VERSION,
    pid: record.pid,
    startTime: record.startTime ?? null,
    exe: record.exe ?? null,
    port: record.port ?? null,
    modelId: record.modelId ?? null,
    launchNonce: record.launchNonce,
    createdAt: record.createdAt ?? new Date().toISOString(),
  };
  if (!Number.isSafeInteger(value.pid) || value.pid <= 0) throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'invalid pid');
  await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
  const target = join(runDir, `${value.launchNonce}.json`);
  const temporary = `${target}.${randomUUID()}.tmp`;
  let handle = null;
  let created = false;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    created = true;
    await handle.writeFile(`${JSON.stringify(value)}\n`);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temporary, target);
    created = false;
  } finally {
    await handle?.close().catch(() => {});
    if (created) await fs.unlink(temporary).catch(() => {});
  }
  return value;
}

/** Removes this owner's record; a missing record is not an error. */
export async function removeRunRecord({ runDir, launchNonce, fs = nodeFs }) {
  assertNonce(launchNonce);
  await fs.unlink(join(runDir, `${launchNonce}.json`)).catch(error => { if (error?.code !== 'ENOENT') throw error; });
}

async function readRecordFile(fs, path) {
  const stat = await fs.lstat(path);
  if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return { unsafe: !stat.isFile(), value: null };
  const handle = await fs.open(path, 'r');
  try {
    const buffer = Buffer.alloc(MAX_RECORD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_RECORD_BYTES, 0);
    return { unsafe: false, value: JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')) };
  } catch {
    return { unsafe: false, value: null };
  } finally {
    await handle.close();
  }
}

function samePath(a, b, platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function defaultKill(pid, signal) {
  process.kill(pid, signal);
}

/**
 * Reaps processes left by a previous run. For each record:
 * - process gone → delete the record;
 * - pid alive and startTime (non-null) and exe all match → terminate the owned group
 *   (POSIX: SIGTERM to -pgid, SIGKILL after `graceMs`; win32: taskkill by that pid only)
 *   and delete the record once termination is confirmed;
 * - identity mismatched or unverifiable → delete the record WITHOUT killing (PID reuse).
 * Returns `{ killed, removed, mismatched, unconfirmed }` arrays of launch nonces.
 */
export async function reapOrphans({
  runDir, platform = process.platform, readProcessStartTime = defaultReadStartTime,
  readProcessExe = defaultReadExe, kill = defaultKill, fs = nodeFs, execFile = defaultExecFile,
  systemRoot = process.env.SystemRoot, log = () => {}, graceMs = 5_000,
} = {}) {
  const summary = { killed: [], removed: [], mismatched: [], unconfirmed: [] };
  let names;
  try {
    names = await fs.readdir(runDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return summary;
    throw error;
  }
  for (const name of names.slice(0, MAX_RECORDS * 2)) {
    if (TEMP_NAME_PATTERN.test(name)) {
      // Interrupted atomic writes from this owner's naming scheme.
      const stat = await fs.lstat(join(runDir, name)).catch(() => null);
      if (stat?.isFile()) await fs.unlink(join(runDir, name)).catch(() => {});
      continue;
    }
    const match = RECORD_NAME_PATTERN.exec(name);
    if (!match) continue;
    const nonce = match[1];
    const path = join(runDir, name);
    let read;
    try { read = await readRecordFile(fs, path); } catch { continue; }
    if (read.unsafe) { log({ event: 'orphan-record-unsafe', launchNonce: nonce }); continue; }
    const record = read.value;
    if (!validRecord(record, nonce)) {
      await fs.unlink(path).catch(() => {});
      summary.removed.push(nonce);
      log({ event: 'orphan-record-invalid', launchNonce: nonce });
      continue;
    }
    const alive = processAlive(kill, record.pid);
    if (!alive) {
      await fs.unlink(path).catch(() => {});
      summary.removed.push(nonce);
      continue;
    }
    const [startTime, exe] = await Promise.all([
      Promise.resolve().then(() => readProcessStartTime(record.pid, { platform })).catch(() => null),
      Promise.resolve().then(() => readProcessExe(record.pid, { platform })).catch(() => null),
    ]);
    const verified = record.startTime !== null && startTime !== null && startTime === record.startTime
      && samePath(exe, record.exe, platform);
    if (!verified) {
      await fs.unlink(path).catch(() => {});
      summary.mismatched.push(nonce);
      log({ event: 'orphan-identity-mismatch', launchNonce: nonce, pid: record.pid });
      continue;
    }
    const stillOurs = async () => processAlive(kill, record.pid)
      && (await Promise.resolve(readProcessStartTime(record.pid, { platform })).catch(() => null)) === record.startTime;
    const confirmed = platform === 'win32'
      ? await terminateWindows({ pid: record.pid, execFile, systemRoot, stillOurs, graceMs })
      : await terminatePosixGroup({ pid: record.pid, kill, stillOurs, graceMs });
    if (confirmed) {
      await fs.unlink(path).catch(() => {});
      summary.killed.push(nonce);
      log({ event: 'orphan-reaped', launchNonce: nonce, pid: record.pid });
    } else {
      // Keep the record so the next start retries; never fall back to name matching.
      summary.unconfirmed.push(nonce);
      log({ event: 'orphan-reap-unconfirmed', launchNonce: nonce, pid: record.pid });
    }
  }
  return summary;
}

function processAlive(kill, pid) {
  try {
    kill(pid, 0);
    return true;
  } catch {
    // ESRCH: gone. EPERM: a live process of another account, which cannot be ours.
    return false;
  }
}

async function waitGone(stillOurs, ms) {
  const deadline = Date.now() + ms;
  while (await stillOurs()) {
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
  return true;
}

async function terminatePosixGroup({ pid, kill, stillOurs, graceMs }) {
  const signal = name => {
    // The recorded process was spawned detached, so it leads its own group (pgid = pid).
    try { kill(-pid, name); } catch { /* ESRCH: already gone; EPERM: not ours */ }
  };
  signal('SIGTERM');
  if (await waitGone(stillOurs, graceMs)) return true;
  if (!await stillOurs()) return true;
  signal('SIGKILL');
  return waitGone(stillOurs, 2_000);
}

async function terminateWindows({ pid, execFile, systemRoot, stillOurs, graceMs }) {
  if (typeof systemRoot !== 'string' || !/^[A-Za-z]:\\/.test(systemRoot)) return false;
  const taskkill = `${systemRoot.replace(/\\+$/, '')}\\System32\\taskkill.exe`;
  await execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }).catch(() => {});
  return waitGone(stillOurs, graceMs);
}
