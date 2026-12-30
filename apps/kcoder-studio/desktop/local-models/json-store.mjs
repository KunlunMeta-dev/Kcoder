// Generic versioned JSON document persistence with an exclusive lock file,
// revision CAS and atomic replacement (tmp `wx` -> write -> fsync -> close ->
// rename -> fsync directory). Mirrors the desktop-port.mjs write pattern.
//
// A corrupt, oversized, invalid or future-version file is never overwritten or
// renamed: reads report `state: 'unreadable'` and every update is refused until the
// file is repaired (or removed) out of band.

import { randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import nodePath from 'node:path';
import { createFileLock, defaultIsPidAlive } from './file-lock.mjs';
import { localModelError } from './paths.mjs';

export const MAX_STORE_BYTES = 8 * 1024 * 1024;

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

async function readBoundedFile(fs, file, maxBytes) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') return { absent: true };
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { tooLarge: false, invalid: 'not-a-file' };
    if (stat.size > maxBytes) return { tooLarge: true };
    const buffer = Buffer.alloc(Math.min(Number(stat.size), maxBytes) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) return { tooLarge: true };
    return { text: buffer.subarray(0, offset).toString('utf8') };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function fsyncDirectory(fs, directory, platform) {
  if (platform === 'win32') return;
  let handle;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    if (!['EISDIR', 'EPERM', 'EINVAL', 'EBADF', 'ENOTSUP', 'EACCES'].includes(error?.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Atomically replace `file` with `text`; the temporary file is removed on failure. */
export async function atomicWriteFile(file, text, { fs = nodeFs, platform = process.platform, mode = 0o600 } = {}) {
  const directory = nodePath.dirname(file);
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle;
  let created = false;
  let renamed = false;
  try {
    handle = await fs.open(temporary, 'wx', mode);
    created = true;
    await handle.writeFile(text);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temporary, file);
    renamed = true;
    await fsyncDirectory(fs, directory, platform);
  } finally {
    await handle?.close().catch(() => {});
    if (created && !renamed) await fs.unlink(temporary).catch(() => {});
  }
}

/**
 * @param {object} options
 * @param {string} options.file JSON document path.
 * @param {string} options.lockFile Lock file path (e.g. settings.lock).
 * @param {number} [options.version=1] Supported document version.
 * @param {() => object} options.defaults Document body used when the file is absent.
 * @param {(doc: object) => object} options.validate Returns the normalized document or throws.
 */
export function createJsonStore({
  file,
  lockFile,
  version = 1,
  defaults,
  validate,
  fs = nodeFs,
  platform = process.platform,
  isPidAlive = defaultIsPidAlive,
  now = Date.now,
  hostname,
  maxBytes = MAX_STORE_BYTES,
  lockTimeoutMs = 10_000,
  staleLockMs = 30_000,
  label = 'kcoder-studio',
} = {}) {
  if (typeof file !== 'string' || typeof lockFile !== 'string') throw new TypeError('file and lockFile are required');
  if (typeof defaults !== 'function' || typeof validate !== 'function') throw new TypeError('defaults and validate are required');
  const lock = createFileLock({ lockFile, label, fs, isPidAlive, now, staleMs: staleLockMs, ...(hostname ? { hostname } : {}) });
  let lastStatus = { state: 'unknown', reason: null };
  let queue = Promise.resolve();

  function defaultDocument() {
    return validate({ ...clone(defaults()), version, revision: 0 });
  }

  async function read() {
    let loaded;
    try {
      loaded = await readBoundedFile(fs, file, maxBytes);
    } catch (error) {
      lastStatus = { state: 'unreadable', reason: `io:${error?.code ?? 'unknown'}` };
      return { ...lastStatus, doc: null };
    }
    if (loaded.absent) {
      lastStatus = { state: 'absent', reason: null };
      return { ...lastStatus, doc: defaultDocument() };
    }
    if (loaded.tooLarge || loaded.invalid) {
      lastStatus = { state: 'unreadable', reason: loaded.tooLarge ? 'too-large' : loaded.invalid };
      return { ...lastStatus, doc: null };
    }
    let parsed;
    try {
      parsed = JSON.parse(loaded.text);
    } catch {
      lastStatus = { state: 'unreadable', reason: 'corrupt' };
      return { ...lastStatus, doc: null };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      lastStatus = { state: 'unreadable', reason: 'corrupt' };
      return { ...lastStatus, doc: null };
    }
    if (parsed.version !== version) {
      const future = Number.isSafeInteger(parsed.version) && parsed.version > version;
      lastStatus = { state: 'unreadable', reason: future ? 'future-version' : 'invalid-version' };
      return { ...lastStatus, doc: null };
    }
    if (!Number.isSafeInteger(parsed.revision) || parsed.revision < 0) {
      lastStatus = { state: 'unreadable', reason: 'invalid' };
      return { ...lastStatus, doc: null };
    }
    try {
      const doc = validate(parsed);
      lastStatus = { state: 'ok', reason: null };
      return { ...lastStatus, doc };
    } catch (error) {
      lastStatus = { state: 'unreadable', reason: 'invalid', detail: String(error?.detail ?? error?.message ?? '').slice(0, 200) };
      return { ...lastStatus, doc: null };
    }
  }

  async function runUpdate(fn, { expectedRevision } = {}) {
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
      throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'expectedRevision must be a non-negative integer');
    }
    await fs.mkdir(nodePath.dirname(file), { recursive: true });
    const held = await lock.acquire({ timeoutMs: lockTimeoutMs });
    try {
      const current = await read();
      if (current.state === 'unreadable') {
        throw localModelError('LOCAL_MODEL_BUSY', `store-unreadable:${current.reason}`, { storeState: 'unreadable', storeReason: current.reason });
      }
      if (expectedRevision !== undefined && current.doc.revision !== expectedRevision) {
        throw localModelError('LOCAL_MODEL_REVISION_CONFLICT', null, { currentRevision: current.doc.revision });
      }
      const proposed = await fn(clone(current.doc));
      if (proposed === undefined) return current.doc;
      if (!proposed || typeof proposed !== 'object' || Array.isArray(proposed)) {
        throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'store update must return an object');
      }
      let next;
      try {
        next = validate({ ...proposed, version, revision: current.doc.revision + 1 });
      } catch (error) {
        if (typeof error?.code === 'string' && error.code.startsWith('LOCAL_MODEL_')) throw error;
        throw localModelError('LOCAL_MODEL_INVALID_REQUEST', String(error?.message ?? error).slice(0, 200));
      }
      const text = `${JSON.stringify(next, null, 2)}\n`;
      if (Buffer.byteLength(text) > maxBytes) throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'document too large');
      await atomicWriteFile(file, text, { fs, platform });
      lastStatus = { state: 'ok', reason: null };
      return clone(next);
    } finally {
      await held.release().catch(() => {});
    }
  }

  /**
   * Run `fn(currentDocClone)` under the lock. Return the next document to write,
   * or `undefined` to leave the file untouched. Updates within this process are
   * serialized; other processes are serialized by the lock file.
   */
  function update(fn, options) {
    const result = queue.then(() => runUpdate(fn, options));
    queue = result.catch(() => {});
    return result;
  }

  return {
    file,
    read,
    update,
    /** Last observed state without touching the disk. */
    status: () => ({ ...lastStatus }),
  };
}
