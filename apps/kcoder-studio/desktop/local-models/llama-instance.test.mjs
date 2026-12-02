import assert from 'node:assert/strict';
import { readdir, readFile, rm, utimes, writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { allocateLoopbackPort, pruneModelLogs, startLlamaInstance } from './llama-instance.mjs';
import { createFakeModel, fakeBuildLaunch, testSpawnOptions } from './test-support/fake-launch.mjs';

async function readJsonLines(path) {
  const text = await readFile(path, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function instanceOptions(fixture, overrides = {}) {
  return {
    launch: fixture.launch, buildLaunch: fakeBuildLaunch, spawnOptions: testSpawnOptions(fixture.statusDir),
    logsDir: fixture.logsDir, runDir: fixture.runDir, modelId: fixture.launch.modelId,
    expectedContextTokens: 8192, loadTimeoutMs: 20_000, ...overrides,
  };
}

test('becomes ready after /health 503s, verifies /props and keeps the key out of argv', async () => {
  const fixture = await createFakeModel({ control: { healthDelayMs: 800 } });
  const states = [];
  let instance;
  try {
    instance = await startLlamaInstance(instanceOptions(fixture, { onState: state => states.push(state.phase) }));
    assert.equal(instance.contextTokens, 8192);
    assert.ok(instance.port > 0);
    assert.match(instance.internalKey, /^[A-Za-z0-9_-]{43}$/);
    assert.match(instance.launchNonce, /^[0-9a-f]{32}$/);
    assert.deepEqual(states, ['loading', 'ready']);
    assert.ok(!instance.launchArgs.some(arg => arg.includes(instance.internalKey)));
    const [evidence] = await readJsonLines(`${fixture.modelPath}.evidence.jsonl`);
    assert.equal(evidence.llamaApiKeyPresent, true);
    assert.ok(evidence.envKeys.includes('LLAMA_API_KEY'));
    assert.ok(!evidence.envKeys.some(name => name.startsWith('LLAMA_ARG_') || name.startsWith('HF_')));
    assert.equal(evidence.argv[evidence.argv.indexOf('--host') + 1], '127.0.0.1');
    assert.ok(!evidence.argv.includes('--api-key'));
    assert.deepEqual(await readdir(fixture.runDir), [`${instance.launchNonce}.json`]);
    assert.ok(await instance.healthCheck());
    assert.deepEqual(await readJsonLines(`${fixture.modelPath}.events.jsonl`), []);
    const stopped = await instance.stop({ graceMs: 2_000 });
    assert.deepEqual(stopped, { confirmed: true });
    assert.deepEqual(await readdir(fixture.runDir), []);
    assert.equal(await instance.healthCheck(), false);
  } finally {
    await instance?.stop({ graceMs: 500 });
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('checks actual speculative activation once at launch using the owned runtime key', async () => {
  const fixture = await createFakeModel({ control: { healthDelayMs: 0, speculativeAvailable: true } });
  let instance;
  try {
    instance = await startLlamaInstance(instanceOptions(fixture, { launch: { ...fixture.launch, speculativeDecoding: 'ngram-simple' } }));
    assert.equal(instance.speculativeDecoding, 'ngram-simple');
    assert.deepEqual(instance.launchArgs.slice(-6), ['--spec-type', 'ngram-simple', '--spec-ngram-simple-size-n', '8', '--spec-ngram-simple-size-m', '8']);
    assert.ok(await instance.healthCheck());
    assert.deepEqual(await readJsonLines(`${fixture.modelPath}.events.jsonl`), [{ event: 'slots-probe', authorization: 'internal-key' }]);
  } finally {
    await instance?.stop({ graceMs: 500 });
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('stops the owned server when upstream starts without the requested speculator', async () => {
  const fixture = await createFakeModel({ control: { healthDelayMs: 0 } });
  try {
    await assert.rejects(startLlamaInstance(instanceOptions(fixture, { launch: { ...fixture.launch, speculativeDecoding: 'draft-mtp' } })), {
      code: 'LOCAL_MODEL_SPECULATIVE_UNAVAILABLE', detail: 'draft-mtp',
    });
    assert.deepEqual(await readdir(fixture.runDir), []);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('retries with a new port when the first port cannot be bound', async () => {
  const fixture = await createFakeModel({ control: { healthDelayMs: 100 } });
  const blocker = createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocker.address().port;
  let calls = 0;
  let instance;
  try {
    instance = await startLlamaInstance(instanceOptions(fixture, {
      allocatePort: async () => (calls++ === 0 ? blockedPort : allocateLoopbackPort()),
    }));
    assert.notEqual(instance.port, blockedPort);
    assert.equal(calls, 2);
    assert.equal((await readJsonLines(`${fixture.modelPath}.evidence.jsonl`)).length, 2);
  } finally {
    await instance?.stop({ graceMs: 500 });
    blocker.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('load timeout stops the process and reports LOCAL_MODEL_LOAD_TIMEOUT', async () => {
  const fixture = await createFakeModel({ control: { mode: 'hang' } });
  try {
    await assert.rejects(startLlamaInstance(instanceOptions(fixture, { loadTimeoutMs: 1_500 })), error => {
      assert.equal(error.code, 'LOCAL_MODEL_LOAD_TIMEOUT');
      assert.ok(Array.isArray(error.logTail));
      return true;
    });
    assert.deepEqual(await readdir(fixture.runDir), []);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('a smaller actual context fails with LOCAL_MODEL_CONTEXT_MISMATCH and is stopped', async () => {
  const fixture = await createFakeModel({ control: { healthDelayMs: 50, nCtx: 4096 } });
  try {
    await assert.rejects(startLlamaInstance(instanceOptions(fixture)), error => {
      assert.equal(error.code, 'LOCAL_MODEL_CONTEXT_MISMATCH');
      assert.equal(error.detail, 'actual 4096 < declared 8192');
      return true;
    });
    assert.deepEqual(await readdir(fixture.runDir), []);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('CUDA OOM output is classified and the redacted tail is kept', async () => {
  const fixture = await createFakeModel({ control: { mode: 'cuda-oom' } });
  try {
    await assert.rejects(startLlamaInstance(instanceOptions(fixture)), error => {
      assert.equal(error.code, 'LOCAL_MODEL_GPU_OOM');
      assert.ok(error.logTail.some(line => /out of memory/.test(line)));
      assert.ok(error.launchArgs.includes('--no-ui'));
      assert.equal(error.lastExit.code, 1);
      return true;
    });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('unknown architecture at start is classified', async () => {
  const fixture = await createFakeModel({ control: { mode: 'crash-on-start' } });
  try {
    await assert.rejects(startLlamaInstance(instanceOptions(fixture)), /LOCAL_MODEL_UNSUPPORTED_ARCHITECTURE/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('abort during load stops the process', async () => {
  const fixture = await createFakeModel({ control: { mode: 'hang' } });
  const controller = new AbortController();
  try {
    const started = startLlamaInstance(instanceOptions(fixture, { signal: controller.signal }));
    setTimeout(() => controller.abort(), 500);
    await assert.rejects(started, error => error.name === 'AbortError' && error.stopConfirmed === true);
    assert.deepEqual(await readdir(fixture.runDir), []);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('log rotation keeps the newest three logs of this model and never touches other files', async () => {
  const fixture = await createFakeModel();
  try {
    await mkdir(fixture.logsDir, { recursive: true });
    const modelId = fixture.launch.modelId;
    const names = [];
    for (let index = 0; index < 4; index += 1) {
      const name = `${modelId}-${String(index).repeat(32)}.log`;
      names.push(name);
      await writeFile(join(fixture.logsDir, name), 'old');
      const time = new Date(Date.now() - (10 - index) * 60_000);
      await utimes(join(fixture.logsDir, name), time, time);
    }
    await writeFile(join(fixture.logsDir, `${modelId}-2-${'f'.repeat(32)}.log`), 'other model');
    await writeFile(join(fixture.logsDir, 'notes.txt'), 'user file');
    const instance = await startLlamaInstance(instanceOptions(fixture, { loadTimeoutMs: 20_000 }));
    await instance.stop({ graceMs: 1_000 });
    const remaining = (await readdir(fixture.logsDir)).sort();
    const own = remaining.filter(name => new RegExp(`^${modelId.replace(/[.-]/g, '\\$&')}-[0-9a-f]{32}\\.log$`).test(name));
    assert.equal(own.length, 3);
    assert.ok(own.includes(`${modelId}-${instance.launchNonce}.log`));
    assert.ok(own.includes(names[3]) && own.includes(names[2]));
    assert.ok(remaining.includes('notes.txt'));
    assert.ok(remaining.includes(`${modelId}-2-${'f'.repeat(32)}.log`));
    const log = await readFile(join(fixture.logsDir, `${modelId}-${instance.launchNonce}.log`), 'utf8');
    assert.match(log, /fake llama-server/);
    assert.ok(!log.includes(instance.internalKey));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('log files stop at the size cap with a truncation marker', async () => {
  const fixture = await createFakeModel();
  try {
    const instance = await startLlamaInstance(instanceOptions(fixture, { logMaxBytes: 64 }));
    await instance.stop({ graceMs: 1_000 });
    const log = await readFile(join(fixture.logsDir, `${fixture.launch.modelId}-${instance.launchNonce}.log`), 'utf8');
    assert.match(log, /log truncated/);
    assert.ok(Buffer.byteLength(log) < 64 + 200);
    assert.deepEqual(await pruneModelLogs({ logsDir: fixture.logsDir, modelId: fixture.launch.modelId }), []);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
