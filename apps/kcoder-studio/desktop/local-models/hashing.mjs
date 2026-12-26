// sha256 hashing in worker_threads so multi-GB files never block the main loop.
//
// hashFile(path, { signal, onProgress, start = 0, end }) → Promise<{ sha256, bytes }>
//   Hashes bytes [start, end) (end exclusive, default EOF) of a regular file opened
//   without following a final symlink. Rejects non-regular files. Aborting the signal
//   terminates the worker. onProgress(bytesSoFar) is throttled (~4/s).
//
// createIncrementalHasher({ signal, prefix: { path, bytes } | null }) → {
//   ready: Promise<void>       resolves once prefix bytes [0, bytes) of path are hashed
//   update(chunk): Promise<void>
//       Copies the chunk (callers may reuse their buffer) and transfers the copy to
//       the worker in order. The returned promise is the backpressure signal: it
//       resolves immediately while fewer than `highWaterBytes` (16 MiB) are queued
//       in the worker, otherwise once the queue drains below it. Callers that await
//       every update() bound queued memory to highWaterBytes + one chunk.
//   drain(): Promise<void>     resolves when queued bytes ≤ highWaterBytes
//   digest(): Promise<string>  lower-case hex sha256 of prefix + all chunks; once
//   abort(): void              terminates the worker; pending promises reject (AbortError)
//   bytes: number              bytes hashed so far (acknowledged by the worker)
// }
import { Worker as NodeWorker } from "node:worker_threads";

/**
 * worker_threads cannot load a module from inside an ASAR archive; packaging unpacks
 * hash-worker.mjs (package.json build.asarUnpack), so map `app.asar/` to
 * `app.asar.unpacked/`. Source-tree URLs are returned unchanged.
 */
export function unpackedAsarUrl(url) {
  const href = url instanceof URL ? url.href : String(url);
  return /\/app\.asar\//.test(href) ? new URL(href.replace(/\/app\.asar\//, "/app.asar.unpacked/")) : new URL(href);
}

const DEFAULT_WORKER_URL = unpackedAsarUrl(new URL("./hash-worker.mjs", import.meta.url));

function abortError() {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

function workerError(message) {
  const code = typeof message?.code === "string" ? message.code : "HASH_FAILED";
  return Object.assign(new Error(`${code}: ${message?.message ?? "hash worker failed"}`), { code });
}

function validRange(start, end) {
  if (!Number.isSafeInteger(start) || start < 0) return false;
  if (end === undefined || end === null) return true;
  return Number.isSafeInteger(end) && end >= start;
}

export function createHashing({
  Worker = NodeWorker,
  workerUrl = DEFAULT_WORKER_URL,
  progressIntervalMs = 250,
  highWaterBytes = 16 * 1024 * 1024,
} = {}) {
  function hashFile(path, { signal, onProgress, start = 0, end } = {}) {
    if (typeof path !== "string" || path.length === 0 || path.includes("\0")) {
      return Promise.reject(Object.assign(new Error("HASH_INVALID_REQUEST: path"), { code: "HASH_INVALID_REQUEST" }));
    }
    if (!validRange(start, end)) {
      return Promise.reject(Object.assign(new Error("HASH_INVALID_REQUEST: range"), { code: "HASH_INVALID_REQUEST" }));
    }
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      let settled = false;
      const worker = new Worker(workerUrl, {
        workerData: { mode: "file", path, start, end: end ?? null, progressIntervalMs },
      });
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (error) {
          worker.terminate().catch(() => {});
          reject(error);
        } else {
          resolve(value);
        }
      };
      const onAbort = () => finish(abortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.on("message", (message) => {
        if (message?.type === "progress") {
          if (!settled) onProgress?.(message.bytes);
        } else if (message?.type === "done") {
          finish(null, { sha256: message.sha256, bytes: message.bytes });
        } else if (message?.type === "error") {
          finish(workerError(message));
        }
      });
      worker.on("error", (error) => finish(workerError({ code: "HASH_WORKER_ERROR", message: error?.message })));
      worker.on("exit", (code) => finish(workerError({ code: "HASH_WORKER_EXITED", message: `exit ${code}` })));
    });
  }

  function createIncrementalHasher({ signal, prefix = null } = {}) {
    if (prefix !== null) {
      if (!prefix || typeof prefix.path !== "string" || !Number.isSafeInteger(prefix.bytes) || prefix.bytes < 0) {
        throw Object.assign(new Error("HASH_INVALID_REQUEST: prefix"), { code: "HASH_INVALID_REQUEST" });
      }
    }
    let failure = null;
    let finished = false;
    let queued = 0;
    let hashed = 0;
    let drainWaiters = [];
    let digestWaiter = null;
    let readyResolve;
    let readyReject;
    const ready = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    // Mark handled; consumers awaiting `ready` still observe the rejection.
    ready.catch(() => {});

    const worker = new Worker(workerUrl, {
      workerData: {
        mode: "incremental",
        prefix: prefix && prefix.bytes > 0 ? { path: prefix.path, bytes: prefix.bytes } : null,
        progressIntervalMs,
      },
    });

    const fail = (error) => {
      if (failure || finished) return;
      failure = error;
      signal?.removeEventListener("abort", onAbort);
      worker.terminate().catch(() => {});
      readyReject(error);
      for (const waiter of drainWaiters) waiter.reject(error);
      drainWaiters = [];
      digestWaiter?.reject(error);
      digestWaiter = null;
    };
    const onAbort = () => fail(abortError());
    if (signal?.aborted) queueMicrotask(onAbort);
    else signal?.addEventListener("abort", onAbort, { once: true });

    const releaseDrainWaiters = () => {
      if (queued > highWaterBytes) return;
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const waiter of waiters) waiter.resolve();
    };

    worker.on("message", (message) => {
      if (failure) return;
      if (message?.type === "ready") {
        hashed = message.bytes;
        readyResolve();
      } else if (message?.type === "ack") {
        queued -= message.bytes;
        hashed += message.bytes;
        releaseDrainWaiters();
      } else if (message?.type === "digest") {
        finished = true;
        signal?.removeEventListener("abort", onAbort);
        hashed = message.bytes;
        digestWaiter?.resolve(message.sha256);
        digestWaiter = null;
      } else if (message?.type === "error") {
        fail(workerError(message));
      }
    });
    worker.on("error", (error) => fail(workerError({ code: "HASH_WORKER_ERROR", message: error?.message })));
    worker.on("exit", (code) => {
      if (!finished) fail(workerError({ code: "HASH_WORKER_EXITED", message: `exit ${code}` }));
    });

    const waitForDrain = () => {
      if (failure) return Promise.reject(failure);
      if (queued <= highWaterBytes) return Promise.resolve();
      return new Promise((resolve, reject) => drainWaiters.push({ resolve, reject }));
    };

    return {
      ready,
      get bytes() {
        return hashed;
      },
      update(chunk) {
        if (failure) return Promise.reject(failure);
        if (finished || digestWaiter) return Promise.reject(new Error("HASH_INVALID_REQUEST: digest already requested"));
        if (!(chunk instanceof Uint8Array)) return Promise.reject(new Error("HASH_INVALID_REQUEST: chunk"));
        if (chunk.byteLength === 0) return waitForDrain();
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        queued += copy.byteLength;
        worker.postMessage({ type: "chunk", data: copy }, [copy.buffer]);
        return waitForDrain();
      },
      drain: waitForDrain,
      digest() {
        if (failure) return Promise.reject(failure);
        if (finished || digestWaiter) return Promise.reject(new Error("HASH_INVALID_REQUEST: digest already requested"));
        return new Promise((resolve, reject) => {
          digestWaiter = { resolve, reject };
          worker.postMessage({ type: "digest" });
        });
      },
      abort() {
        if (!finished) fail(abortError());
      },
    };
  }

  return { hashFile, createIncrementalHasher };
}

const defaultHashing = createHashing();
export const hashFile = defaultHashing.hashFile;
export const createIncrementalHasher = defaultHashing.createIncrementalHasher;
export default defaultHashing;
