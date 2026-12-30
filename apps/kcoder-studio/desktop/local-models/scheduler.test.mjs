import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelScheduler } from './scheduler.mjs';
import { localModelError } from './process-errors.mjs';
import { createManualTimers } from './test-support/manual-timers.mjs';

function harness({ maxLoadedModels = 1, idleUnloadMinutes = 30, startDelay = null, stopConfirmed = true } = {}) {
  const timers = createManualTimers();
  const started = [];
  const instances = [];
  const states = [];
  let nextPort = 50_000;
  let prepareError = null;
  let startError = null;
  let gate = null;
  const scheduler = createModelScheduler({
    maxLoadedModels, idleUnloadMinutes, timers, now: timers.now,
    prepareLaunch: async modelId => {
      if (prepareError) throw prepareError;
      return { launch: { modelId }, expectedContextTokens: 8192, backend: 'cpu' };
    },
    startInstance: async ({ modelId, signal }) => {
      started.push(modelId);
      if (startError) throw startError;
      if (gate) await gate.promise;
      if (startDelay) await new Promise(resolve => setTimeout(resolve, startDelay));
      if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', stopConfirmed: true });
      let resolveExit;
      const exited = new Promise(resolve => { resolveExit = resolve; });
      const instance = {
        modelId, port: nextPort++, internalKey: 'k'.repeat(43), contextTokens: 8192, launchArgs: ['-m', '/m.gguf'],
        exited, healthy: true, stops: 0,
        stop: async () => { instance.stops += 1; if (stopConfirmed) resolveExit({ code: 0, signal: 'SIGTERM' }); return { confirmed: stopConfirmed }; },
        crash: (code = 139) => resolveExit({ code, signal: null }),
        logTail: () => ['srv load_model: ok'],
        lastExit: () => null,
        healthCheck: async () => instance.healthy,
      };
      instances.push(instance);
      return instance;
    },
    onState: (modelId, status) => states.push([modelId, status.state]),
  });
  return {
    scheduler, timers, started, instances, states,
    failPrepare: error => { prepareError = error; },
    failStart: error => { startError = error; },
    hold: () => { let release; gate = { promise: new Promise(resolve => { release = resolve; }) }; return () => { gate = null; release(); }; },
  };
}

test('JIT start and concurrent acquires coalesce into one start', async () => {
  const h = harness();
  const release = h.hold();
  const first = h.scheduler.acquire('model-a');
  const second = h.scheduler.acquire('model-a');
  await h.timers.settle();
  assert.equal(h.scheduler.status('model-a').state, 'starting');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(h.started, ['model-a']);
  assert.equal(a.port, b.port);
  assert.equal(h.scheduler.status('model-a').inFlight, 2);
  a.release();
  a.release();
  assert.equal(h.scheduler.status('model-a').inFlight, 1);
  b.release();
  const status = h.scheduler.status('model-a');
  assert.equal(status.state, 'ready');
  assert.equal(status.inFlight, 0);
  assert.equal(status.backend, 'cpu');
  assert.equal(status.contextTokens, 8192);
});

test('max one loaded model evicts the least-recently-used idle model', async () => {
  const h = harness();
  (await h.scheduler.acquire('model-a')).release();
  const lease = await h.scheduler.acquire('model-b');
  assert.deepEqual(h.started, ['model-a', 'model-b']);
  assert.equal(h.instances[0].stops, 1);
  assert.equal(h.scheduler.status('model-a').state, 'idle');
  assert.equal(h.scheduler.status('model-b').state, 'ready');
  lease.release();
});

test('when every loaded model is busy, requests queue for 60 s then fail LOCAL_MODEL_BUSY', async () => {
  const h = harness();
  const busy = await h.scheduler.acquire('model-a');
  let outcome = null;
  h.scheduler.acquire('model-b').then(() => { outcome = 'ok'; }, error => { outcome = error.code; });
  await h.timers.advance(59_000);
  assert.equal(outcome, null);
  await h.timers.advance(1_500);
  assert.equal(outcome, 'LOCAL_MODEL_BUSY');
  assert.deepEqual(h.started, ['model-a']);
  busy.release();
});

test('a queued request proceeds once the busy model is released', async () => {
  const h = harness();
  const busy = await h.scheduler.acquire('model-a');
  const queued = h.scheduler.acquire('model-b');
  await h.timers.advance(10_000);
  busy.release();
  const lease = await queued;
  assert.equal(lease.modelId, 'model-b');
  assert.equal(h.scheduler.status('model-a').state, 'idle');
  lease.release();
});

test('idle unload counts from the last completed request and ignores in-flight duration', async () => {
  const h = harness({ idleUnloadMinutes: 5 });
  (await h.scheduler.acquire('model-a')).release();
  await h.timers.advance(4 * 60_000);
  assert.equal(h.scheduler.status('model-a').state, 'ready');
  const long = await h.scheduler.acquire('model-a');
  await h.timers.advance(20 * 60_000);
  assert.equal(h.scheduler.status('model-a').state, 'ready', 'in-flight request keeps the model loaded');
  long.release();
  await h.timers.advance(4 * 60_000);
  assert.equal(h.scheduler.status('model-a').state, 'ready');
  await h.timers.advance(61_000);
  assert.equal(h.scheduler.status('model-a').state, 'idle');
  assert.equal(h.instances[0].stops, 1);
});

test('idle unload can be disabled and re-armed', async () => {
  const h = harness({ idleUnloadMinutes: 0 });
  (await h.scheduler.acquire('model-a')).release();
  await h.timers.advance(24 * 60 * 60_000);
  assert.equal(h.scheduler.status('model-a').state, 'ready');
  h.scheduler.setIdleUnloadMinutes(15);
  await h.timers.advance(15 * 60_000 + 1);
  assert.equal(h.scheduler.status('model-a').state, 'idle');
  assert.throws(() => h.scheduler.setIdleUnloadMinutes(-1), /LOCAL_MODEL_INVALID_REQUEST/);
});

test('a crash marks the model failed, ends leases without replay, and the next acquire restarts', async () => {
  const h = harness();
  const lease = await h.scheduler.acquire('model-a');
  h.instances[0].crash(139);
  const ended = await lease.crashed;
  assert.equal(ended.reason, 'crashed');
  assert.ok(lease.signal.aborted);
  await h.timers.settle();
  const status = h.scheduler.status('model-a');
  assert.equal(status.state, 'failed');
  assert.equal(status.error.code, 'LOCAL_MODEL_CRASHED');
  assert.equal(status.lastExit.code, 139);
  lease.release();
  const next = await h.scheduler.acquire('model-a');
  assert.equal(h.started.length, 2);
  assert.notEqual(next.port, lease.port);
  next.release();
});

test('three crashes within ten minutes block JIT starts until resetFailures', async () => {
  const h = harness();
  for (let index = 0; index < 3; index += 1) {
    const lease = await h.scheduler.acquire('model-a');
    h.instances.at(-1).crash(1);
    await lease.crashed;
    lease.release();
    await h.timers.advance(60_000);
  }
  await assert.rejects(h.scheduler.acquire('model-a'), /LOCAL_MODEL_CRASH_LOOP/);
  assert.equal(h.scheduler.status('model-a').error.code, 'LOCAL_MODEL_CRASH_LOOP');
  assert.equal(h.started.length, 3);
  h.scheduler.resetFailures('model-a');
  assert.equal(h.scheduler.status('model-a').state, 'idle');
  (await h.scheduler.acquire('model-a')).release();
  assert.equal(h.started.length, 4);
});

test('crashes spread beyond ten minutes do not trip the crash-loop guard', async () => {
  const h = harness();
  for (let index = 0; index < 3; index += 1) {
    const lease = await h.scheduler.acquire('model-a');
    h.instances.at(-1).crash(1);
    await lease.crashed;
    lease.release();
    await h.timers.advance(6 * 60_000);
  }
  (await h.scheduler.acquire('model-a')).release();
  assert.equal(h.started.length, 4);
});

test('start failures surface the coded error to every coalesced waiter', async () => {
  const h = harness();
  h.failPrepare(localModelError('LOCAL_MODEL_RUNTIME_CORRUPT', 'llama-server sha256 mismatch', { action: 'reinstall-runtime' }));
  const results = await Promise.allSettled([h.scheduler.acquire('model-a'), h.scheduler.acquire('model-a')]);
  for (const result of results) assert.equal(result.reason.code, 'LOCAL_MODEL_RUNTIME_CORRUPT');
  const status = h.scheduler.status('model-a');
  assert.equal(status.state, 'failed');
  assert.deepEqual(status.error, { code: 'LOCAL_MODEL_RUNTIME_CORRUPT', detail: 'llama-server sha256 mismatch', action: 'reinstall-runtime' });
});

test('blockLaunches rejects new starts but keeps serving ready models', async () => {
  const h = harness({ maxLoadedModels: 2 });
  (await h.scheduler.acquire('model-a')).release();
  const unblock = h.scheduler.blockLaunches();
  (await h.scheduler.acquire('model-a')).release();
  await assert.rejects(h.scheduler.acquire('model-b'), /LOCAL_MODEL_BUSY/);
  unblock();
  unblock();
  (await h.scheduler.acquire('model-b')).release();
});

test('explicit stop aborts in-flight leases and stopAll reports confirmation', async () => {
  const h = harness({ maxLoadedModels: 2 });
  const lease = await h.scheduler.acquire('model-a');
  await h.scheduler.start('model-b');
  assert.deepEqual(await h.scheduler.stop('model-a'), { confirmed: true });
  assert.equal((await lease.crashed).reason, 'stopped');
  lease.release();
  assert.deepEqual(await h.scheduler.stopAll({ graceMs: 1_000 }), { confirmed: true });
  assert.equal(h.scheduler.status('model-b').state, 'idle');
});

test('unconfirmed stops are reported and retried by stopAll', async () => {
  const h = harness({ stopConfirmed: false });
  (await h.scheduler.acquire('model-a')).release();
  assert.deepEqual(await h.scheduler.stop('model-a'), { confirmed: false });
  assert.equal(h.scheduler.status('model-a').stopUnconfirmed, true);
  assert.deepEqual(await h.scheduler.stopAll(), { confirmed: false });
  assert.equal(h.instances[0].stops, 2);
});

test('a rejected speculative launch retains its owner and blocks replacement until stopped', async () => {
  const h = harness();
  let confirmed = false;
  let stopAttempts = 0;
  const rejectedInstance = { async stop() { stopAttempts += 1; return { confirmed }; } };
  h.failStart(localModelError('LOCAL_MODEL_SPECULATIVE_UNAVAILABLE', null, {
    extra: { unconfirmedInstance: rejectedInstance, stopConfirmed: false },
  }));
  await assert.rejects(h.scheduler.acquire('model-a'), { code: 'LOCAL_MODEL_SPECULATIVE_UNAVAILABLE' });
  assert.equal(h.scheduler.status('model-a').stopUnconfirmed, true);
  await assert.rejects(h.scheduler.acquire('model-a'), { code: 'LOCAL_MODEL_STOP_UNCONFIRMED' });
  assert.deepEqual(h.started, ['model-a']);
  confirmed = true;
  h.failStart(null);
  const leases = await Promise.all([h.scheduler.acquire('model-a'), h.scheduler.acquire('model-a')]);
  assert.equal(stopAttempts, 2);
  assert.deepEqual(h.started, ['model-a', 'model-a']);
  leases.forEach(lease => lease.release());
  assert.deepEqual(await h.scheduler.dispose(), { confirmed: true });
});

test('stop during starting cancels the launch', async () => {
  const h = harness();
  const release = h.hold();
  const pending = h.scheduler.acquire('model-a');
  await h.timers.settle();
  const stopping = h.scheduler.stop('model-a');
  release();
  await assert.rejects(pending, /LOCAL_MODEL_START_FAILED/);
  assert.deepEqual(await stopping, { confirmed: true });
  assert.equal(h.scheduler.status('model-a').state, 'idle');
});

test('power resume treats a failed health check as a crash', async () => {
  const h = harness();
  (await h.scheduler.acquire('model-a')).release();
  h.instances[0].healthy = false;
  await h.scheduler.onResume();
  const status = h.scheduler.status('model-a');
  assert.equal(status.state, 'failed');
  assert.equal(status.error.code, 'LOCAL_MODEL_CRASHED');
  assert.equal(h.instances[0].stops, 1);
});

test('aborting a queued acquire rejects without starting anything', async () => {
  const h = harness();
  const busy = await h.scheduler.acquire('model-a');
  const controller = new AbortController();
  const queued = h.scheduler.acquire('model-b', { signal: controller.signal });
  await h.timers.advance(1_000);
  controller.abort();
  await assert.rejects(queued, error => error.name === 'AbortError');
  assert.deepEqual(h.started, ['model-a']);
  busy.release();
  assert.deepEqual(await h.scheduler.dispose(), { confirmed: true });
  await assert.rejects(h.scheduler.acquire('model-a'), /LOCAL_MODEL_ENDPOINT_UNAVAILABLE/);
});
