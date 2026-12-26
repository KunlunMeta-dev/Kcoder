// Cross-process exclusive lock files (O_EXCL create) with conservative stale takeover.
//
// A lock file records { pid, host, nonce, createdAtMs, label }. A lock is stale only
// when it was written on this host, its pid is no longer alive, AND it is older than
// `staleMs` (default 30 s). Unparseable lock content counts as "pid not alive" but
// still needs the age condition (a holder may be between create and write).
// Release removes the file only while it still carries our nonce.

import { randomUUID } from 'node:crypto';
import { hostname as osHostname } from 'node:os';
import * as nodeFs from 'node:fs/promises';
import { localModelError } from './paths.mjs';

const MAX_LOCK_BYTES = 4096;

export function defaultIsPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function readBounded(fs, file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const buffer = Buffer.alloc(MAX_LOCK_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_LOCK_BYTES, 0);
    const stat = await handle.stat();
    return { raw: buffer.subarray(0, bytesRead).toString('utf8'), mtimeMs: Number(stat.mtimeMs) };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function parseHolder(raw) {
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    return {
      pid: Number.isSafeInteger(value.pid) ? value.pid : null,
      host: typeof value.host === 'string' ? value.host : null,
      nonce: typeof value.nonce === 'string' ? value.nonce : null,
      createdAtMs: Number.isFinite(value.createdAtMs) ? value.createdAtMs : null,
      label: typeof value.label === 'string' ? value.label.slice(0, 128) : null,
    };
  } catch {
    return null;
  }
}

/**
 * Create a lock controller. All side effects are injectable for tests.
 * @returns {{ tryAcquire(): Promise<Lock|null>, acquire(opts?): Promise<Lock>, inspect(): Promise<object|null> }}
 */
export function createFileLock({
  lockFile,
  label = 'kcoder-studio',
  fs = nodeFs,
  isPidAlive = defaultIsPidAlive,
  now = Date.now,
  hostname = osHostname,
  pid = process.pid,
  staleMs = 30_000,
  pollMs = 25,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  if (typeof lockFile !== 'string' || !lockFile) throw new TypeError('lockFile is required');

  async function isStale(current) {
    const holder = parseHolder(current.raw);
    if (holder?.host && holder.host !== hostname()) return false;
    if (holder?.pid != null && await isPidAlive(holder.pid)) return false;
    const writtenAt = holder?.createdAtMs ?? current.mtimeMs;
    return now() - writtenAt > staleMs;
  }

  async function takeOver(current) {
    // Move the stale file aside under a unique name, then confirm we moved the same
    // bytes we judged stale. If a fresh holder replaced it meanwhile, put it back
    // without replacing anything that appeared since.
    const aside = `${lockFile}.stale-${randomUUID()}`;
    try {
      await fs.rename(lockFile, aside);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    const moved = await readBounded(fs, aside);
    if (moved && moved.raw !== current.raw) {
      try { await fs.link(aside, lockFile); } catch { /* a newer holder exists or links are unsupported */ }
    }
    await fs.unlink(aside).catch(() => {});
  }

  async function tryCreate() {
    const nonce = randomUUID();
    const content = `${JSON.stringify({ pid, host: hostname(), nonce, createdAtMs: now(), createdAt: new Date(now()).toISOString(), label })}\n`;
    let handle;
    try {
      handle = await fs.open(lockFile, 'wx', 0o600);
    } catch (error) {
      if (error?.code === 'EEXIST') return null;
      throw error;
    }
    try {
      await handle.writeFile(content);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.unlink(lockFile).catch(() => {});
      throw error;
    }
    await handle.close();
    let released = false;
    return {
      lockFile,
      nonce,
      async release() {
        if (released) return;
        released = true;
        const current = await readBounded(fs, lockFile).catch(() => null);
        if (current && parseHolder(current.raw)?.nonce === nonce) {
          await fs.unlink(lockFile).catch(error => { if (error?.code !== 'ENOENT') throw error; });
        }
      },
    };
  }

  async function tryAcquire() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const lock = await tryCreate();
      if (lock) return lock;
      const current = await readBounded(fs, lockFile);
      if (!current) continue;
      if (!(await isStale(current))) return null;
      await takeOver(current);
    }
    return null;
  }

  async function acquire({ timeoutMs = 10_000, signal } = {}) {
    const deadline = now() + timeoutMs;
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? localModelError('LOCAL_MODEL_BUSY', 'lock wait aborted');
      const lock = await tryAcquire();
      if (lock) return lock;
      if (now() >= deadline) throw localModelError('LOCAL_MODEL_BUSY', 'lock held by another process');
      await sleep(pollMs);
    }
  }

  async function inspect() {
    const current = await readBounded(fs, lockFile);
    if (!current) return null;
    return { holder: parseHolder(current.raw), stale: await isStale(current) };
  }

  return { tryAcquire, acquire, inspect };
}
