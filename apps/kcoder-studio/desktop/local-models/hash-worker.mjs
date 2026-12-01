// worker_threads entry for sha256 hashing off the Electron main event loop.
// Modes (workerData.mode):
//   "file":        hash bytes [start, end) of a regular file → { type: "done", sha256, bytes }
//   "incremental": optionally hash prefix [0, bytes) of a file, post { type: "ready" },
//                  then hash posted { type: "chunk", data } messages in order, ack each
//                  with { type: "ack", bytes }, and answer { type: "digest" } once.
// Progress: { type: "progress", bytes } at most every workerData.progressIntervalMs.
// Failures: { type: "error", code, message }.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";

const READ_CHUNK = 1024 * 1024;

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

async function openRegular(path) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) throw coded("HASH_NOT_REGULAR_FILE", "not a regular file");
  let flags = constants.O_RDONLY;
  if (constants.O_NOFOLLOW) flags |= constants.O_NOFOLLOW;
  // O_NONBLOCK keeps a FIFO swapped in after lstat from blocking the open.
  if (constants.O_NONBLOCK) flags |= constants.O_NONBLOCK;
  let handle;
  try {
    handle = await open(path, flags);
  } catch (error) {
    if (error?.code === "ELOOP" || error?.code === "EMLINK") throw coded("HASH_NOT_REGULAR_FILE", "symlink");
    throw error;
  }
  try {
    const after = await handle.stat({ bigint: true });
    if (!after.isFile()) throw coded("HASH_NOT_REGULAR_FILE", "not a regular file");
    if (before.ino !== 0n && after.ino !== 0n && (before.ino !== after.ino || before.dev !== after.dev)) {
      throw coded("HASH_FILE_REPLACED", "file replaced while opening");
    }
    return { handle, size: after.size };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

function createProgress(intervalMs) {
  let last = 0;
  return (bytes, force = false) => {
    const now = Date.now();
    if (!force && now - last < intervalMs) return;
    last = now;
    parentPort.postMessage({ type: "progress", bytes });
  };
}

async function hashRange(path, hash, start, end, progress, { exact }) {
  const { handle, size } = await openRegular(path);
  try {
    const limit = end == null ? Number(size) : Math.min(end, Number(size));
    if (exact && limit < end) throw coded("HASH_PREFIX_SHORT", "file is shorter than the requested range");
    const buffer = Buffer.allocUnsafe(READ_CHUNK);
    let position = start;
    let total = 0;
    while (position < limit) {
      const want = Math.min(READ_CHUNK, limit - position);
      const { bytesRead } = await handle.read(buffer, 0, want, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
      total += bytesRead;
      progress?.(total);
    }
    if (exact && position < end) throw coded("HASH_PREFIX_SHORT", "file is shorter than the requested range");
    return total;
  } finally {
    await handle.close().catch(() => {});
  }
}

function report(error) {
  parentPort.postMessage({
    type: "error",
    code: typeof error?.code === "string" ? error.code : "HASH_FAILED",
    message: String(error?.message ?? error).slice(0, 300),
  });
}

async function runFile({ path, start, end, progressIntervalMs }) {
  const hash = createHash("sha256");
  const progress = createProgress(progressIntervalMs);
  const bytes = await hashRange(path, hash, start, end, progress, { exact: false });
  progress(bytes, true);
  parentPort.postMessage({ type: "done", sha256: hash.digest("hex"), bytes });
}

function runIncremental({ prefix, progressIntervalMs }) {
  const hash = createHash("sha256");
  const queue = [];
  let ready = false;
  let failed = false;
  let bytes = 0;
  const handle = (message) => {
    if (message?.type === "chunk") {
      const data = message.data;
      hash.update(data);
      bytes += data.byteLength;
      parentPort.postMessage({ type: "ack", bytes: data.byteLength });
    } else if (message?.type === "digest") {
      parentPort.postMessage({ type: "digest", sha256: hash.digest("hex"), bytes });
      parentPort.close();
    }
  };
  // Messages can arrive while the prefix is still being read; queue them so the
  // digest covers the prefix first and chunks strictly in posting order.
  parentPort.on("message", (message) => {
    if (failed) return;
    if (!ready) queue.push(message);
    else handle(message);
  });
  (async () => {
    if (prefix && prefix.bytes > 0) {
      const progress = createProgress(progressIntervalMs);
      bytes = await hashRange(prefix.path, hash, 0, prefix.bytes, progress, { exact: true });
    }
    ready = true;
    parentPort.postMessage({ type: "ready", bytes });
    while (queue.length) handle(queue.shift());
  })().catch((error) => {
    failed = true;
    report(error);
  });
}

if (!parentPort) throw new Error("hash-worker.mjs must run inside worker_threads");
if (workerData?.mode === "file") runFile(workerData).catch(report);
else if (workerData?.mode === "incremental") runIncremental(workerData);
else report(coded("HASH_INVALID_REQUEST", "unknown hash worker mode"));
