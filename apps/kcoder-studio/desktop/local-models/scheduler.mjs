// JIT scheduling of llama-server instances: one process per model, coalesced starts,
// LRU eviction of idle models, a bounded busy queue, idle unloading and crash policy.
// State machine per model: idle → starting → ready → stopping → idle | failed.
import { assertModelId } from './launch-args.mjs';
import { classifyLlamaFailure } from './llama-output.mjs';
import { abortError, errorView, isAbortError, localModelError } from './process-errors.mjs';

const LOADED_STATES = new Set(['starting', 'ready', 'stopping']);
const MINUTE_MS = 60_000;

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function validIdleMinutes(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1440) {
    throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'idleUnloadMinutes must be 0..1440');
  }
  return value;
}

/**
 * Creates the scheduler. `prepareLaunch(modelId)` resolves `{ launch, expectedContextTokens,
 * backend? }` (and throws coded errors); `startInstance({ modelId, launch,
 * expectedContextTokens, signal })` resolves a llama-instance handle.
 * `onState(modelId, status)` fires on every observable change.
 */
export function createModelScheduler({
  maxLoadedModels = 1, idleUnloadMinutes = 30, prepareLaunch, startInstance, onState = () => {},
  now = () => Date.now(), timers = globalThis, busyQueueMs = 60_000, crashWindowMs = 10 * MINUTE_MS,
  crashLimit = 3, stopGraceMs = 5_000, healthTimeoutMs = 3_000, log = () => {},
} = {}) {
  if (typeof prepareLaunch !== 'function' || typeof startInstance !== 'function') {
    throw new TypeError('prepareLaunch and startInstance are required');
  }
  if (!Number.isSafeInteger(maxLoadedModels) || maxLoadedModels < 1 || maxLoadedModels > 8) {
    throw new TypeError('maxLoadedModels must be 1..8');
  }
  let idleMinutes = validIdleMinutes(idleUnloadMinutes);
  let launchBlocks = 0;
  let disposed = false;
  const entries = new Map();
  let waiters = new Set();

  function entryFor(modelId) {
    assertModelId(modelId);
    let entry = entries.get(modelId);
    if (!entry) {
      entry = {
        modelId, state: 'idle', inFlight: 0, instance: null, startPromise: null, startAbort: null,
        stopPromise: null, startedAt: null, loadingSince: null, lastUsedAt: 0, backend: null,
        contextTokens: null, error: null, lastExit: null, failures: [], blocked: false, idleTimer: null,
        leases: new Set(), diagnostics: { launchArgs: null, logTail: () => [] }, unconfirmed: null,
      };
      entries.set(modelId, entry);
    }
    return entry;
  }

  function statusOf(entry) {
    return {
      modelId: entry.modelId,
      state: entry.state,
      inFlight: entry.inFlight,
      startedAt: iso(entry.startedAt),
      loadingSince: iso(entry.loadingSince),
      loadingSinceMs: entry.state === 'starting' && entry.loadingSince !== null ? Math.max(0, now() - entry.loadingSince) : null,
      backend: entry.backend,
      contextTokens: entry.contextTokens,
      ...(entry.instance?.speculativeDecoding ? { speculativeDecoding: entry.instance.speculativeDecoding } : {}),
      port: entry.instance?.port ?? null,
      error: entry.error,
      lastExit: entry.lastExit,
      blocked: entry.blocked,
      stopUnconfirmed: entry.unconfirmed !== null,
    };
  }

  function changed(entry) {
    try { onState(entry.modelId, statusOf(entry)); } catch (error) { log({ event: 'scheduler-onstate-failed', message: String(error?.message ?? error).slice(0, 200) }); }
    const current = waiters;
    waiters = new Set();
    for (const wake of current) wake();
  }

  function waitForChange(ms, signal) {
    return new Promise(resolve => {
      let timer = null;
      const done = value => {
        waiters.delete(wake);
        if (timer !== null) timers.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const wake = () => done('changed');
      const onAbort = () => done('aborted');
      waiters.add(wake);
      timer = timers.setTimeout(() => done('timeout'), Math.max(0, ms));
      timer?.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function awaitAbortable(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  function clearIdle(entry) {
    if (entry.idleTimer !== null) timers.clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  function armIdle(entry) {
    clearIdle(entry);
    if (idleMinutes === 0 || entry.state !== 'ready' || entry.inFlight !== 0) return;
    entry.idleTimer = timers.setTimeout(() => {
      entry.idleTimer = null;
      if (entry.state === 'ready' && entry.inFlight === 0) {
        log({ event: 'local-model-idle-unload', modelId: entry.modelId });
        stopEntry(entry, { graceMs: stopGraceMs }).catch(() => {});
      }
    }, idleMinutes * MINUTE_MS);
    entry.idleTimer?.unref?.();
  }

  function recordFailure(entry) {
    const at = now();
    entry.failures = entry.failures.filter(time => at - time < crashWindowMs);
    entry.failures.push(at);
    if (entry.failures.length >= crashLimit) {
      entry.blocked = true;
      entry.error = { code: 'LOCAL_MODEL_CRASH_LOOP', detail: entry.error?.code ?? null, action: 'retry' };
    }
  }

  function blockedError(entry) {
    return localModelError('LOCAL_MODEL_CRASH_LOOP', entry.error?.detail ?? null, { action: 'retry' });
  }

  function entryError(entry) {
    const view = entry.error ?? { code: 'LOCAL_MODEL_START_FAILED', detail: null, action: null };
    return localModelError(view.code, view.detail, { action: view.action });
  }

  function loadedOthers(entry) {
    return [...entries.values()].filter(other => other !== entry && LOADED_STATES.has(other.state));
  }

  function notifyLeases(entry, reason, exit = null) {
    for (const record of entry.leases) record.end(reason, exit);
  }

  function onInstanceExit(entry, instance, exit) {
    if (entry.instance !== instance || entry.state === 'stopping') return;
    // Unexpected exit while ready: crash. In-flight requests are told; nothing is replayed.
    const tail = safeTail(instance);
    entry.instance = null;
    entry.lastExit = { code: exit?.code ?? null, signal: exit?.signal ?? null, at: iso(now()) };
    entry.diagnostics = { launchArgs: instance.launchArgs ?? null, logTail: () => tail };
    const classified = classifyLlamaFailure(tail, { exitCode: exit?.code ?? null });
    entry.state = 'failed';
    entry.startedAt = null;
    entry.error = {
      code: 'LOCAL_MODEL_CRASHED',
      detail: classified ? `${classified.code}${classified.detail ? `: ${classified.detail}` : ''}` : `exit ${exit?.code ?? exit?.signal ?? 'unknown'}`,
      action: 'retry',
    };
    recordFailure(entry);
    clearIdle(entry);
    notifyLeases(entry, 'crashed', exit);
    log({ event: 'local-model-crashed', modelId: entry.modelId, code: exit?.code ?? null, signal: exit?.signal ?? null });
    changed(entry);
  }

  function safeTail(instance) {
    try { return instance?.logTail?.() ?? []; } catch { return []; }
  }

  function beginStart(entry) {
    entry.state = 'starting';
    entry.loadingSince = now();
    entry.startedAt = null;
    entry.error = null;
    const controller = new AbortController();
    entry.startAbort = controller;
    // Starting from a resolved promise keeps synchronous throws inside the async chain.
    const promise = Promise.resolve().then(async () => {
      try {
        const prepared = await prepareLaunch(entry.modelId);
        if (controller.signal.aborted || disposed) throw abortError();
        const instance = await startInstance({
          modelId: entry.modelId, launch: prepared.launch, expectedContextTokens: prepared.expectedContextTokens,
          signal: controller.signal,
        });
        if (controller.signal.aborted || disposed) {
          const stopped = await instance.stop({ graceMs: stopGraceMs }).catch(() => ({ confirmed: false }));
          throw Object.assign(abortError(), stopped.confirmed
            ? { stopConfirmed: true }
            : { stopConfirmed: false, unconfirmedInstance: instance });
        }
        entry.instance = instance;
        entry.state = 'ready';
        entry.startedAt = now();
        entry.lastUsedAt = now();
        entry.contextTokens = instance.contextTokens ?? prepared.expectedContextTokens ?? null;
        entry.backend = prepared.backend ?? null;
        entry.diagnostics = { launchArgs: instance.launchArgs ?? null, logTail: () => safeTail(instance) };
        instance.exited.then(exit => onInstanceExit(entry, instance, exit), () => {});
        armIdle(entry);
        return instance;
      } catch (error) {
        entry.instance = null;
        if (error?.unconfirmedInstance) markUnconfirmed(entry, error.unconfirmedInstance);
        if (isAbortError(error)) {
          if (error.stopConfirmed === false) {
            entry.state = 'failed';
            entry.error = { code: 'LOCAL_MODEL_CRASHED', detail: 'stop-unconfirmed', action: 'retry' };
          } else {
            entry.state = 'idle';
          }
          throw localModelError('LOCAL_MODEL_START_FAILED', 'start cancelled', { extra: { cancelled: true, stopConfirmed: error.stopConfirmed !== false } });
        }
        entry.state = 'failed';
        if (!entry.unconfirmed) entry.error = errorView(error);
        const tail = Array.isArray(error?.logTail) ? error.logTail : [];
        entry.diagnostics = { launchArgs: error?.launchArgs ?? null, logTail: () => tail };
        if (error?.lastExit) entry.lastExit = error.lastExit;
        recordFailure(entry);
        log({ event: 'local-model-start-failed', modelId: entry.modelId, code: entry.error.code });
        throw error;
      } finally {
        entry.startAbort = null;
        entry.loadingSince = null;
        entry.startPromise = null;
        changed(entry);
      }
    });
    promise.catch(() => {});
    entry.startPromise = promise;
    changed(entry);
    return promise;
  }

  function createLease(entry) {
    const instance = entry.instance;
    entry.inFlight += 1;
    entry.lastUsedAt = now();
    clearIdle(entry);
    const controller = new AbortController();
    let resolveEnded;
    const ended = new Promise(resolve => { resolveEnded = resolve; });
    const record = {
      end(reason, exit) {
        resolveEnded({ reason, exit });
        controller.abort(localModelError(reason === 'crashed' ? 'LOCAL_MODEL_CRASHED' : 'LOCAL_MODEL_START_FAILED', reason));
      },
    };
    entry.leases.add(record);
    let released = false;
    changed(entry);
    return {
      modelId: entry.modelId,
      port: instance.port,
      internalKey: instance.internalKey,
      /** Aborted when the instance crashes or is stopped while this lease is held. */
      signal: controller.signal,
      /** Resolves `{ reason: 'crashed' | 'stopped', exit }`; never resolves on normal release. */
      crashed: ended,
      release() {
        if (released) return;
        released = true;
        entry.leases.delete(record);
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        // Idle time counts from the completion of the last request.
        entry.lastUsedAt = now();
        armIdle(entry);
        changed(entry);
      },
    };
  }

  async function acquire(modelId, { signal = null } = {}) {
    const entry = entryFor(modelId);
    let busyDeadline = null;
    let startedHere = false;
    for (;;) {
      if (disposed) throw localModelError('LOCAL_MODEL_ENDPOINT_UNAVAILABLE', 'scheduler disposed');
      if (signal?.aborted) throw abortError();
      if (entry.state === 'ready') return createLease(entry);
      if (entry.state === 'starting') {
        await awaitAbortable(entry.startPromise, signal);
        continue;
      }
      if (entry.state === 'stopping') {
        if (entry.stopPromise) await awaitAbortable(entry.stopPromise.catch(() => {}), signal);
        else if (await waitForChange(1_000, signal) === 'aborted') throw abortError();
        continue;
      }
      // idle or failed
      if (startedHere) throw entryError(entry);
      if (entry.unconfirmed) {
        await awaitAbortable(stopEntry(entry), signal);
        if (entry.unconfirmed) throw localModelError('LOCAL_MODEL_STOP_UNCONFIRMED', null, { action: 'view-log' });
        continue;
      }
      if (entry.blocked) throw blockedError(entry);
      if (launchBlocks > 0) throw localModelError('LOCAL_MODEL_BUSY', 'launches are paused');
      const loaded = loadedOthers(entry);
      if (loaded.length >= maxLoadedModels) {
        const evictable = loaded.filter(other => other.state === 'ready' && other.inFlight === 0)
          .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        if (evictable.length > 0) {
          log({ event: 'local-model-evict', modelId: evictable[0].modelId, for: modelId });
          await stopEntry(evictable[0], { graceMs: stopGraceMs });
          continue;
        }
        busyDeadline ??= now() + busyQueueMs;
        const remaining = busyDeadline - now();
        if (remaining <= 0) throw localModelError('LOCAL_MODEL_BUSY', 'all loaded models are serving requests');
        if (await waitForChange(remaining, signal) === 'aborted') throw abortError();
        continue;
      }
      startedHere = true;
      await awaitAbortable(beginStart(entry), signal);
    }
  }

  function stopEntry(entry, { graceMs = stopGraceMs } = {}) {
    if (entry.stopPromise) return entry.stopPromise;
    if (entry.state === 'starting') {
      entry.startAbort?.abort();
      return entry.startPromise.then(() => stopEntry(entry, { graceMs }), error => ({ confirmed: error?.stopConfirmed !== false }));
    }
    if (entry.state !== 'ready' || !entry.instance) {
      if (!entry.unconfirmed) return Promise.resolve({ confirmed: true });
      // Retry a previously unconfirmed stop of the same owned instance.
      const pending = entry.unconfirmed;
      entry.stopPromise = Promise.resolve().then(() => pending.stop({ graceMs })).catch(() => ({ confirmed: false })).then(result => {
        if (result?.confirmed) clearUnconfirmed(entry, pending);
        return { confirmed: result?.confirmed === true };
      }).finally(() => { entry.stopPromise = null; });
      return entry.stopPromise;
    }
    const instance = entry.instance;
    entry.state = 'stopping';
    clearIdle(entry);
    notifyLeases(entry, 'stopped');
    const promise = (async () => {
      let result;
      try { result = await instance.stop({ graceMs }); } catch { result = { confirmed: false }; }
      const tail = safeTail(instance);
      entry.diagnostics = { launchArgs: instance.launchArgs ?? null, logTail: () => tail };
      const exit = typeof instance.lastExit === 'function' ? instance.lastExit() : null;
      if (exit) entry.lastExit = exit;
      entry.instance = null;
      entry.startedAt = null;
      if (result?.confirmed) {
        entry.state = 'idle';
        if (!entry.blocked) entry.error = null;
      } else {
        markUnconfirmed(entry, instance);
      }
      return { confirmed: result?.confirmed === true };
    })().finally(() => {
      entry.stopPromise = null;
      changed(entry);
    });
    entry.stopPromise = promise;
    changed(entry);
    return promise;
  }

  function markUnconfirmed(entry, instance) {
    entry.state = 'failed';
    entry.error = { code: 'LOCAL_MODEL_CRASHED', detail: 'stop-unconfirmed', action: 'retry' };
    entry.unconfirmed = instance;
    instance.exited?.then(() => clearUnconfirmed(entry, instance), () => {});
  }

  function clearUnconfirmed(entry, instance) {
    if (entry.unconfirmed !== instance) return;
    entry.unconfirmed = null;
    if (entry.state === 'failed' && entry.error?.detail === 'stop-unconfirmed') {
      entry.state = 'idle';
      entry.error = entry.blocked ? { code: 'LOCAL_MODEL_CRASH_LOOP', detail: null, action: 'retry' } : null;
    }
    changed(entry);
  }

  function crashUnhealthy(entry, instance) {
    if (entry.instance !== instance || entry.state !== 'ready') return Promise.resolve();
    entry.state = 'stopping';
    clearIdle(entry);
    notifyLeases(entry, 'crashed');
    const promise = (async () => {
      const result = await Promise.resolve().then(() => instance.stop({ graceMs: stopGraceMs })).catch(() => ({ confirmed: false }));
      const tail = safeTail(instance);
      entry.diagnostics = { launchArgs: instance.launchArgs ?? null, logTail: () => tail };
      entry.instance = null;
      entry.startedAt = null;
      entry.lastExit = (typeof instance.lastExit === 'function' && instance.lastExit()) || { code: null, signal: null, at: iso(now()) };
      entry.state = 'failed';
      entry.error = { code: 'LOCAL_MODEL_CRASHED', detail: 'unhealthy after resume', action: 'retry' };
      recordFailure(entry);
      if (!result?.confirmed) markUnconfirmed(entry, instance);
      return { confirmed: result?.confirmed === true };
    })().finally(() => {
      entry.stopPromise = null;
      changed(entry);
    });
    entry.stopPromise = promise;
    changed(entry);
    return promise;
  }

  function stoppableEntries() {
    return [...entries.values()].filter(entry => LOADED_STATES.has(entry.state) || entry.unconfirmed);
  }

  return {
    acquire,
    /** Explicit warm-up through the same JIT path; the idle timer starts afterwards. */
    async start(modelId) {
      const lease = await acquire(modelId);
      lease.release();
    },
    /** Stops one model and waits for confirmation; in-flight leases are aborted ('stopped'). */
    stop(modelId, { graceMs = stopGraceMs } = {}) {
      const entry = entries.get(assertModelId(modelId));
      return entry ? stopEntry(entry, { graceMs }) : Promise.resolve({ confirmed: true });
    },
    async stopAll({ graceMs = stopGraceMs } = {}) {
      launchBlocks += 1;
      try {
        const results = await Promise.all(stoppableEntries().map(entry => stopEntry(entry, { graceMs }).catch(() => ({ confirmed: false }))));
        return { confirmed: results.every(result => result.confirmed) };
      } finally {
        launchBlocks -= 1;
      }
    },
    setIdleUnloadMinutes(minutes) {
      idleMinutes = validIdleMinutes(minutes);
      for (const entry of entries.values()) {
        if (entry.state === 'ready' && entry.inFlight === 0) armIdle(entry); else clearIdle(entry);
      }
    },
    resetFailures(modelId) {
      const entry = entryFor(modelId);
      entry.failures = [];
      entry.blocked = false;
      if (entry.state === 'failed') {
        entry.state = 'idle';
        entry.error = null;
      }
      changed(entry);
    },
    status(modelId) {
      const entry = entries.get(assertModelId(modelId));
      return entry ? statusOf(entry) : statusOf(entryFor(modelId));
    },
    diagnostics(modelId) {
      const entry = entries.get(assertModelId(modelId));
      if (!entry) return { launchArgs: null, logTail: [], lastExit: null };
      return { launchArgs: entry.diagnostics.launchArgs, logTail: entry.diagnostics.logTail(), lastExit: entry.lastExit };
    },
    list() {
      return [...entries.values()].map(statusOf);
    },
    /** Forgets an idle/failed model (e.g. after deletion); loaded models must be stopped first. */
    forget(modelId) {
      const entry = entries.get(assertModelId(modelId));
      if (!entry) return true;
      if (LOADED_STATES.has(entry.state) || entry.inFlight > 0 || entry.unconfirmed) return false;
      clearIdle(entry);
      entries.delete(modelId);
      return true;
    },
    /** Rejects new process launches (LOCAL_MODEL_BUSY) until the returned function is called. */
    blockLaunches() {
      launchBlocks += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        launchBlocks -= 1;
      };
    },
    /** Power-resume hook: health-check each ready instance; failures are handled as crashes. */
    async onResume() {
      await Promise.all([...entries.values()].filter(entry => entry.state === 'ready' && entry.instance).map(async entry => {
        const instance = entry.instance;
        const healthy = await Promise.resolve().then(() => instance.healthCheck?.({ timeoutMs: healthTimeoutMs }) ?? true).catch(() => false);
        if (!healthy) await crashUnhealthy(entry, instance);
      }));
    },
    async dispose({ graceMs = stopGraceMs } = {}) {
      disposed = true;
      for (const entry of entries.values()) clearIdle(entry);
      const current = waiters;
      waiters = new Set();
      for (const wake of current) wake();
      const results = await Promise.all(stoppableEntries().map(entry => stopEntry(entry, { graceMs }).catch(() => ({ confirmed: false }))));
      return { confirmed: results.every(result => result.confirmed) };
    },
  };
}
