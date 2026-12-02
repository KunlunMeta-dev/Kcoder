// Shared primitives for the local-model downloader and runtime installer:
// coded errors, strict component validation, atomic sidecar writes, no-follow
// opens, sliding-window rate metering and abortable delays. No Electron imports.
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";

export const SHA256_RE = /^[0-9a-f]{64}$/;
export const COMPONENT_RE = /^[A-Za-z0-9._-]{1,128}$/;
export const MODEL_ID_RE = /^[A-Za-z0-9._-]{1,96}$/;
export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;
const MAX_DETAIL = 300;

/** Error whose message starts with a LocalModelErrorCode (see contract.d.ts). */
export function localModelError(code, detail = null, extra = {}) {
  const bounded = detail == null ? null : String(detail).replace(/[\r\n\t]+/g, " ").slice(0, MAX_DETAIL);
  const error = new Error(bounded ? `${code}: ${bounded}` : code);
  error.code = code;
  error.detail = bounded;
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) error[key] = value;
  }
  return error;
}

export function isLocalModelError(error) {
  return typeof error?.code === "string" && error.code.startsWith("LOCAL_MODEL_");
}

export function abortError(reason) {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal.reason);
}

/** A single safe path component: `[A-Za-z0-9._-]`, never `.`/`..`. */
export function isSafeComponent(value) {
  return typeof value === "string" && COMPONENT_RE.test(value) && value !== "." && value !== "..";
}

/**
 * Splits a posix relative path and validates each component. `hidden: false`
 * rejects components starting with "." (protects `.kcoder-partial` and lock files).
 */
export function safeRelativeComponents(value, { maxComponents = 16, hidden = false } = {}) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return null;
  const parts = value.split("/");
  if (parts.length > maxComponents) return null;
  for (const part of parts) {
    if (!isSafeComponent(part)) return null;
    if (!hidden && part.startsWith(".")) return null;
  }
  return parts;
}

export function exactKeys(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const allowed = new Set([...required, ...optional]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return false;
  return required.every((key) => Object.hasOwn(value, key));
}

export function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export async function lstatOrNull(fs, filePath, options) {
  try {
    return await fs.lstat(filePath, options);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Opens a file without following a final symlink. POSIX uses O_NOFOLLOW; on
 * Windows (no O_NOFOLLOW) the path is lstat'ed first and the opened handle's
 * identity is compared afterwards.
 */
export async function openNoFollow(fs, filePath, { write = false, create = false, truncate = false } = {}) {
  const c = fsConstants;
  let flags = write ? c.O_RDWR : c.O_RDONLY;
  if (create) flags |= c.O_CREAT;
  if (truncate) flags |= c.O_TRUNC;
  if (c.O_NOFOLLOW) flags |= c.O_NOFOLLOW;
  if (c.O_NONBLOCK && !write) flags |= c.O_NONBLOCK;
  const before = await lstatOrNull(fs, filePath, { bigint: true });
  if (before && !before.isFile()) throw localModelError("LOCAL_MODEL_PATH_UNSAFE", "not-regular-file");
  let handle;
  try {
    handle = await fs.open(filePath, flags, 0o600);
  } catch (error) {
    if (error?.code === "ELOOP" || error?.code === "EMLINK") throw localModelError("LOCAL_MODEL_PATH_UNSAFE", "symlink");
    throw error;
  }
  try {
    const after = await handle.stat({ bigint: true });
    if (!after.isFile()) throw localModelError("LOCAL_MODEL_PATH_UNSAFE", "not-regular-file");
    if (before && before.ino !== 0n && after.ino !== 0n && (before.ino !== after.ino || before.dev !== after.dev)) {
      throw localModelError("LOCAL_MODEL_PATH_UNSAFE", "file-replaced");
    }
    return { handle, size: Number(after.size) };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/** Writes the whole buffer at `position`, looping over partial writes. */
export async function writeAll(handle, buffer, position) {
  let written = 0;
  while (written < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, written, buffer.length - written, position + written);
    if (bytesWritten <= 0) throw Object.assign(new Error("short write"), { code: "EIO" });
    written += bytesWritten;
  }
}

/** Best-effort directory fsync (POSIX only; Windows cannot open directories). */
export async function fsyncDirectory(fs, directory, platform = process.platform) {
  if (platform === "win32") return;
  let handle;
  try {
    handle = await fs.open(directory, fsConstants.O_RDONLY);
    await handle.sync();
  } catch {
    // Some filesystems reject directory fsync; the rename itself is still atomic.
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** tmp (exclusive create) → write → fsync → rename → directory fsync. */
export async function writeFileAtomic(fs, filePath, data, { platform = process.platform, directory } = {}) {
  const temporary = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  let handle;
  let created = false;
  try {
    handle = await fs.open(temporary, "wx", 0o600);
    created = true;
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temporary, filePath);
    created = false;
    if (directory) await fsyncDirectory(fs, directory, platform);
  } finally {
    await handle?.close().catch(() => {});
    if (created) await fs.unlink(temporary).catch(() => {});
  }
}

export async function unlinkIfExists(fs, filePath) {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/** Free bytes for unprivileged users on the volume holding `directory`, or null when unknown. */
export async function availableBytes(statfs, directory) {
  if (typeof statfs !== "function") return null;
  try {
    const info = await statfs(directory);
    const value = Number(info.bavail) * Number(info.bsize);
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch (error) {
    if (["ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(error?.code)) return null;
    throw error;
  }
}

/** Sliding-window rate: bytes per second over the last `windowMs`, null with < 1 s of samples. */
export function createRateMeter(now, windowMs = 5000) {
  let samples = [];
  return {
    record(totalBytes) {
      const t = now();
      samples.push([t, totalBytes]);
      while (samples.length > 2 && samples[1][0] <= t - windowMs) samples.shift();
    },
    rate() {
      if (samples.length < 2) return null;
      const [t0, b0] = samples[0];
      const [t1, b1] = samples[samples.length - 1];
      const elapsed = t1 - t0;
      if (elapsed < 1000) return null;
      return Math.max(0, Math.round(((b1 - b0) * 1000) / elapsed));
    },
    reset() {
      samples = [];
    },
  };
}

export function delay(ms, signal, timers = globalThis) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal.reason));
    const onAbort = () => {
      timers.clearTimeout(timer);
      reject(abortError(signal.reason));
    };
    const timer = timers.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Maps filesystem failures to contract codes; leaves coded errors untouched. */
export function toLocalModelError(error, fallback = "LOCAL_MODEL_SOURCE_UNAVAILABLE") {
  if (isLocalModelError(error)) return error;
  const code = error?.code;
  if (code === "ENOSPC" || code === "EDQUOT") return localModelError("LOCAL_MODEL_DISK_SPACE", code);
  if (["EACCES", "EPERM", "EROFS"].includes(code)) return localModelError("LOCAL_MODEL_DIRECTORY_UNWRITABLE", code);
  if (code === "ENAMETOOLONG") return localModelError("LOCAL_MODEL_PATH_TOO_LONG", code);
  if (code === "ELOOP") return localModelError("LOCAL_MODEL_PATH_UNSAFE", code);
  return localModelError(fallback, typeof code === "string" ? code : error?.message ?? null);
}

/** `{ code, detail }` for update payloads. */
export function errorPayload(error) {
  if (!error) return null;
  const coded = toLocalModelError(error);
  const payload = { code: coded.code, detail: coded.detail ?? null };
  if (coded.action) payload.action = coded.action;
  if (coded.requiredBytes != null) payload.requiredBytes = coded.requiredBytes;
  if (coded.availableBytes != null) payload.availableBytes = coded.availableBytes;
  return payload;
}
