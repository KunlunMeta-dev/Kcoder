import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createFileLock } from './file-lock.mjs';
import { loadCatalog } from './catalog.mjs';
import { createLocalModelManager } from './manager.mjs';
import { buildLlamaServerLaunch } from './launch-args.mjs';
import { MODELS_DIRECTORY_LOCK_NAME, localModelPaths } from './paths.mjs';
import { fileIdentity } from './registry-store.mjs';
import { defaultSettings } from './settings-store.mjs';
import { GITHUB_RELEASE_BASE } from './download-sources.mjs';

const FILE_SIZE = 4096;
const platform = process.platform;
const arch = platform === 'darwin' ? 'arm64' : 'x64';
const backend = platform === 'darwin' ? 'metal' : 'cpu';
const capabilities = { text: true, tools: false, vision: false, reasoning: false, structured_output: false };
const entry = {
  id: 'demo-q4_k_m', displayName: 'Demo', description: { 'zh-CN': '演示', en: 'Demo' }, license: 'Apache-2.0',
  architecture: 'dense', parameters: '1B', quantization: 'Q4_K_M',
  files: [{
    role: 'model', name: 'Demo-Q4_K_M.gguf', size: FILE_SIZE, sha256: 'a'.repeat(64),
    sources: [
      { kind: 'huggingface', repo: 'ggml-org/Demo-GGUF', revision: 'b'.repeat(40) },
      { kind: 'modelscope', repo: 'ggml-org/Demo-GGUF', revision: 'master' },
    ],
  }],
  requirements: { minRamGiB: 1, recommendedVramGiB: 1, minDiskGiB: 1 },
  defaults: { contextTokens: 32_768, maxOutputTokens: 8_192 },
  capabilities, toolsVerified: false,
};
const manifest = {
  version: 1, build: 'b12774', semver: 'v1.1.0', githubBase: 'https://github.com/ggml-org/llama.cpp/releases/download', license: 'MIT',
  runtimes: [{
    platform, arch, backend, label: backend.toUpperCase(), binary: platform === 'win32' ? 'llama-server.exe' : 'llama-server',
    experimental: false, requirement: null, minCudaVersion: null,
    assets: [{ name: `llama-b12774-${backend}.zip`, size: 10, sha256: 'c'.repeat(64), format: 'zip' }],
  }],
};
const RELATIVE = 'ggml-org/Demo-GGUF/Demo-Q4_K_M.gguf';

function countingFs() {
  const counter = { calls: 0 };
  const fs = {};
  for (const [name, value] of Object.entries(nodeFs)) {
    fs[name] = typeof value === 'function' ? (...args) => { counter.calls += 1; return value(...args); } : value;
  }
  return { fs, counter };
}

async function fixture(t, { statfsBytes = 1024 ** 4, seed = null, host = null, catalogEntries = [entry], runtimeBackend = backend,
  resolveCustomSource, readGguf, http = null, runtimeHelp = null } = {}) {
  const root = await nodeFs.mkdtemp(join(tmpdir(), 'kcoder-local-models-manager-'));
  // Teardown is registered once below so the manager is disposed before its root is removed.
  const paths = localModelPaths({ desktopRoot: join(root, 'desktop'), cacheRoot: join(root, 'cache'), platform });
  await nodeFs.mkdir(paths.root, { recursive: true });
  const { fs, counter } = countingFs();
  const calls = { starts: [], cancels: [], resumes: [], installs: [], verifies: [], removals: [], stops: [], hashes: 0, order: [] };
  const control = { stopConfirmed: true, verifyError: null, disposeConfirmed: true };
  const openedFolders = [];
  let downloaderOptions = null;
  let schedulerOptions = null;
  const downloader = {
    async start(input) { calls.starts.push(input); const id = `dl-0000000${calls.starts.length}`; downloaderOptions.onUpdate({ downloadId: id, modelId: input.modelId, phase: 'downloading', receivedBytes: 0, totalBytes: FILE_SIZE, bytesPerSecond: null, source: 'huggingface', error: null, result: null }); return id; },
    async pause() {},
    async resume(id) { calls.resumes.push(id); },
    async cancel(id) { calls.cancels.push(id); },
    async inspectPartial() { return { resumable: [], unknownEntries: [] }; },
    getUpdate: () => null,
    async dispose() { calls.order.push('downloader'); },
  };
  const installer = {
    async install({ option, build }) {
      calls.installs.push(option.backend);
      const directory = join(paths.runtimesDir, `${build}-${option.backend}`);
      return { backend: option.backend, build, directory, manifestSha256: 'd'.repeat(64), bytes: 10, binaryPath: join(directory, option.binary) };
    },
    async cancel() {},
    async verify(input) { calls.verifies.push(input); if (control.verifyError) throw control.verifyError; return { binaryPath: join(input.directory, input.binary) }; },
    async remove({ directory }) { calls.removals.push(directory); },
    isInstalling: () => false,
  };
  const scheduler = {
    setIdleUnloadMinutes() {},
    async start() {},
    async stop(id) { calls.stops.push(id); if (control.stopConfirmed) schedulerOptions.onState(id, { modelId: id, state: 'idle', inFlight: 0 }); return { confirmed: control.stopConfirmed }; },
    async stopAll() { return { confirmed: true }; },
    diagnostics: () => ({ launchArgs: null, logTail: [], lastExit: null }),
    forget: () => true,
    blockLaunches: () => () => {},
    resetFailures() {},
    async onResume() {},
    async dispose() { calls.order.push('scheduler'); return { confirmed: control.disposeConfirmed }; },
  };
  if (seed) await seed(paths);
  const manager = createLocalModelManager({
    paths, platform, arch, fs, now: () => Date.now(), env: { PATH: '/usr/bin' },
    openPath: async directory => { openedFolders.push(directory); return control.openPathFailure ?? ''; },
    statfs: async () => ({ bavail: statfsBytes, bsize: 1 }),
    hashing: { hashFile: async () => { calls.hashes += 1; return { sha256: 'a'.repeat(64), bytes: FILE_SIZE }; }, createIncrementalHasher() { calls.hashes += 1; throw new Error('unexpected'); } },
    execFile: async (_program, args) => ({ stdout: args[0] === '--help' ? runtimeHelp ?? '' : 'Available devices:\n', stderr: '' }),
    ...(resolveCustomSource ? { resolveCustomSource, http: {} } : {}),
    ...(http ? { http } : {}),
    ...(readGguf ? { readGguf } : {}),
    loadCatalogDocument: async () => ({ version: 1, catalogVersion: '2026-11-27.1', entries: catalogEntries }),
    loadManifestDocument: async () => (runtimeBackend === backend ? manifest : {
      ...manifest,
      runtimes: [{ ...manifest.runtimes[0], backend: runtimeBackend, label: runtimeBackend, assets: [{ name: `llama-b12774-${runtimeBackend}.zip`, size: 10, sha256: 'c'.repeat(64), format: 'zip' }] }],
    }),
    createProbe: () => ({ probe: async () => host, cached: () => host }),
    createDownloader: options => { downloaderOptions = options; return downloader; },
    createInstaller: () => installer,
    createScheduler: options => { schedulerOptions = options; return scheduler; },
    reap: async () => ({ killed: [], removed: [], mismatched: [], unconfirmed: [] }),
    resolvePort: async () => ({ port: 43_210, changed: false, previous: 43_210 }),
    createProxy: () => ({ start: async () => ({ port: 43_210 }), stop: async () => { calls.order.push('proxy'); return { confirmed: true, drained: true }; } }),
  });
  t.after(async () => {
    await manager.dispose();
    await nodeFs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const events = [];
  manager.subscribe(event => events.push(event));
  await manager.start();
  return {
    root, paths, manager, calls, control, counter, events, openedFolders,
    complete: update => downloaderOptions.onUpdate(update),
    setState: (id, status) => schedulerOptions.onState(id, status),
  };
}

async function waitFor(events, predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('event not observed');
}

async function readJson(file) {
  return JSON.parse(await nodeFs.readFile(file, 'utf8'));
}

test('opening the default models folder creates it on demand without pinning it', async t => {
  const f = await fixture(t);
  await assert.rejects(nodeFs.lstat(f.paths.defaultModelsDir), { code: 'ENOENT' });

  await f.manager.openFolder({ kind: 'models' });

  assert.deepEqual(f.openedFolders, [f.paths.defaultModelsDir]);
  assert.equal((await nodeFs.lstat(f.paths.defaultModelsDir)).isDirectory(), true);
  assert.equal(f.manager.snapshot().settings.modelsDirectory.writable, true);
  assert.equal(f.manager.snapshot().settings.modelsDirectory.origin, 'default');
  await assert.rejects(nodeFs.lstat(f.paths.settingsFile), { code: 'ENOENT' });
});

test('opening the default models folder refuses to create it through a linked cache subdirectory', async t => {
  const f = await fixture(t);
  const outside = join(f.root, 'other-cache');
  await nodeFs.mkdir(outside);
  await nodeFs.mkdir(f.paths.storageCacheRoot);
  await nodeFs.symlink(outside, f.paths.cacheRoot, platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(f.manager.openFolder({ kind: 'models' }), { code: 'LOCAL_MODEL_PATH_UNSAFE' });
  await assert.rejects(nodeFs.lstat(join(outside, 'models')), { code: 'ENOENT' });
  assert.deepEqual(f.openedFolders, []);
});

test('opening a configured folder reports a missing path or a shell failure without recreating it', async t => {
  let directory;
  const f = await fixture(t, {
    seed: async paths => {
      directory = join(paths.root, '..', 'Custom 模型');
      await nodeFs.writeFile(paths.settingsFile, JSON.stringify({
        ...defaultSettings(), modelsDirectory: { path: directory, origin: 'user' },
      }));
    },
  });
  await assert.rejects(f.manager.openFolder({ kind: 'models' }), { code: 'LOCAL_MODEL_FOLDER_NOT_FOUND' });
  await assert.rejects(nodeFs.lstat(directory), { code: 'ENOENT' });
  assert.deepEqual(f.openedFolders, []);

  await nodeFs.mkdir(directory);
  f.control.openPathFailure = `Shell error for ${directory}`;
  await assert.rejects(f.manager.openFolder({ kind: 'models' }), { message: 'LOCAL_MODEL_FOLDER_OPEN_FAILED' });
  assert.deepEqual(f.openedFolders, [directory]);
});

function modelRecord(overrides = {}) {
  return {
    id: entry.id, source: 'catalog', catalogId: entry.id, displayName: 'Demo', ownership: 'owned', files: [],
    origin: { kind: 'huggingface', repo: 'ggml-org/Demo-GGUF', revision: 'b'.repeat(40) },
    capabilities, contextTokens: 32_768, maxOutputTokens: 8_192, architecture: 'dense', quantization: 'Q4_K_M',
    license: 'Apache-2.0', registration: { recorded: false, endpoint: null, recordedAt: null }, createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/** Seeds pinned settings, a real owned model file (+ an unknown sibling) and optionally a runtime. */
function seedOwned({ runtime = false, sibling = true } = {}) {
  return async paths => {
    const directory = paths.defaultModelsDir;
    const file = join(directory, ...RELATIVE.split('/'));
    await nodeFs.mkdir(join(file, '..'), { recursive: true });
    await nodeFs.writeFile(file, Buffer.alloc(FILE_SIZE, 1));
    if (sibling) await nodeFs.writeFile(join(file, '..', 'notes.txt'), 'user file');
    const identity = fileIdentity(await nodeFs.stat(file, { bigint: true }));
    const model = modelRecord({ files: [{ role: 'model', name: 'Demo-Q4_K_M.gguf', relativePath: RELATIVE, path: null, size: FILE_SIZE, sha256: 'a'.repeat(64), identity, verifiedAt: new Date().toISOString() }] });
    await nodeFs.writeFile(paths.settingsFile, JSON.stringify({
      version: 1, revision: 1, modelsDirectory: { path: directory, origin: 'default-pinned' }, downloadSource: 'auto',
      idleUnloadMinutes: 30, maxLoadedModels: 1, runtimeMirrors: [], modelsDirectoryResidue: null,
    }));
    await nodeFs.writeFile(paths.registryFile, JSON.stringify({
      version: 1, revision: 1, selectedBackend: runtime ? backend : null, models: [model], customEntries: [],
      runtimes: runtime ? [{ backend, build: 'b12774', directory: join(paths.runtimesDir, `b12774-${backend}`), manifestSha256: 'd'.repeat(64), bytes: 10, installedAt: new Date().toISOString(), devices: null, state: 'ready' }] : [],
    }));
  };
}

test('download preview requires acknowledgement when unmet; the first download pins the directory', async t => {
  const f = await fixture(t, { statfsBytes: 0 });
  const preview = await f.manager.previewDownload({ modelId: entry.id });
  assert.equal(preview.requirementsMet, false);
  assert.equal(preview.firstDownload, true);
  assert.equal(preview.directory, f.paths.defaultModelsDir);
  assert.deepEqual(preview.runtimeNeeded, { backend, totalBytes: 10 });
  await assert.rejects(f.manager.download({ token: preview.token, acknowledgeRequirements: false }), /LOCAL_MODEL_INVALID_REQUEST/);
  assert.equal(f.calls.starts.length, 0);
  const { downloadId } = await f.manager.download({ token: preview.token, acknowledgeRequirements: true });
  assert.equal(downloadId, 'dl-00000001');
  assert.equal(f.calls.starts[0].files[0].relativePath, RELATIVE);
  assert.equal(f.calls.starts[0].sourcePreference, 'auto');
  const settings = await readJson(f.paths.settingsFile);
  assert.deepEqual(settings.modelsDirectory, { path: f.paths.defaultModelsDir, origin: 'default-pinned' });
  await nodeFs.access(join(f.paths.defaultModelsDir, MODELS_DIRECTORY_LOCK_NAME));
  await assert.rejects(f.manager.download({ token: preview.token, acknowledgeRequirements: true }), /LOCAL_MODEL_TOKEN_EXPIRED/);
  // The runtime install was started in parallel with the model download.
  await waitFor(f.events, event => event.kind === 'runtime' && event.runtime.installs.length === 1);
  assert.deepEqual(f.calls.installs, [backend]);
});

test('a completed catalog download keeps its tool default and waits for Provider registration', async t => {
  const catalogCapabilities = { ...capabilities, tools: true };
  const f = await fixture(t, { catalogEntries: [{ ...entry, capabilities: catalogCapabilities }] });
  const preview = await f.manager.previewDownload({ modelId: entry.id });
  assert.equal(preview.requirementsMet, true);
  const { downloadId } = await f.manager.download({ token: preview.token, acknowledgeRequirements: false });
  const files = f.calls.starts[0].files.map(file => ({ role: file.role, name: file.name, relativePath: file.relativePath, size: file.size, sha256: file.sha256, identity: { size: file.size, mtimeNs: '1', dev: '2', ino: '3' } }));
  f.complete({ downloadId, modelId: entry.id, phase: 'completed', receivedBytes: FILE_SIZE, totalBytes: FILE_SIZE, bytesPerSecond: null, source: 'modelscope', error: null, result: { files } });
  // The runtime installs in parallel, so the row may briefly wait for it.
  const completed = await waitFor(f.events, event => event.kind === 'model' && event.model.id === entry.id && ['downloaded', 'waiting-runtime'].includes(event.model.status));
  assert.deepEqual(completed.model.capabilities, catalogCapabilities);
  assert.equal(completed.model.toolsVerified, false);
  const registry = await readJson(f.paths.registryFile);
  assert.equal(registry.models.length, 1);
  assert.deepEqual(registry.models[0].capabilities, catalogCapabilities);
  assert.deepEqual(registry.models[0].registration, { recorded: false, endpoint: null, recordedAt: null });
  assert.equal(registry.models[0].origin.kind, 'modelscope');
  assert.equal(registry.models[0].files[0].relativePath, RELATIVE);
  assert.equal(registry.models[0].files[0].path, null);
  assert.equal(f.calls.hashes, 0);
});

test('delete stops the running model first and removes only recorded owned files', async t => {
  const f = await fixture(t, { seed: seedOwned() });
  const file = join(f.paths.defaultModelsDir, ...RELATIVE.split('/'));
  f.setState(entry.id, { modelId: entry.id, state: 'ready', inFlight: 0, backend, contextTokens: 32_768, startedAt: new Date().toISOString(), loadingSince: null });
  const preview = await f.manager.previewDelete({ modelId: entry.id });
  assert.equal(preview.running, true);
  assert.deepEqual(preview.files, [{ path: file, size: FILE_SIZE }]);
  f.control.stopConfirmed = false;
  await assert.rejects(f.manager.delete({ token: preview.token }), /LOCAL_MODEL_STOP_UNCONFIRMED/);
  await nodeFs.access(file);
  f.control.stopConfirmed = true;
  const again = await f.manager.previewDelete({ modelId: entry.id });
  await f.manager.delete({ token: again.token });
  assert.deepEqual(f.calls.stops, [entry.id, entry.id]);
  await assert.rejects(nodeFs.access(file), { code: 'ENOENT' });
  assert.equal(await nodeFs.readFile(join(file, '..', 'notes.txt'), 'utf8'), 'user file');
  assert.equal((await readJson(f.paths.registryFile)).models.length, 0);
  // Catalog rows reappear as not-downloaded.
  const event = await waitFor(f.events, item => item.kind === 'model' && item.model.id === entry.id && item.model.status === 'not-downloaded');
  assert.equal(event.model.ownership, null);
});

test('deleting a referenced import keeps the file on disk', async t => {
  let external;
  const f = await fixture(t, {
    seed: async paths => {
      external = join(paths.root, '..', 'external.gguf');
      await nodeFs.writeFile(external, Buffer.alloc(FILE_SIZE, 2));
      const identity = fileIdentity(await nodeFs.stat(external, { bigint: true }));
      await nodeFs.writeFile(paths.registryFile, JSON.stringify({
        version: 1, revision: 1, selectedBackend: null, customEntries: [], runtimes: [],
        models: [modelRecord({
          id: 'local-demo', source: 'imported', catalogId: null, ownership: 'referenced', origin: { kind: 'local', repo: null, revision: null }, license: null,
          files: [{ role: 'model', name: 'external.gguf', relativePath: null, path: external, size: FILE_SIZE, sha256: 'e'.repeat(64), identity, verifiedAt: new Date().toISOString() }],
        })],
      }));
    },
  });
  const preview = await f.manager.previewDelete({ modelId: 'local-demo' });
  assert.equal(preview.ownership, 'referenced');
  assert.deepEqual(preview.files, []);
  await f.manager.delete({ token: preview.token });
  await nodeFs.access(external);
  assert.equal((await readJson(f.paths.registryFile)).models.length, 0);
  await waitFor(f.events, event => event.kind === 'model-removed' && event.modelId === 'local-demo');
});

test('recordRegistration writes once for the same outcome', async t => {
  const f = await fixture(t, { seed: seedOwned() });
  const endpoint = 'http://127.0.0.1:43210/v1';
  await f.manager.recordRegistration({ modelId: entry.id, state: 'registered', endpoint });
  const first = await readJson(f.paths.registryFile);
  await f.manager.recordRegistration({ modelId: entry.id, state: 'registered', endpoint });
  const second = await readJson(f.paths.registryFile);
  assert.equal(second.revision, first.revision);
  assert.equal(second.models[0].registration.recorded, true);
  assert.equal(second.models[0].registration.endpoint, endpoint);
  await f.manager.recordRegistration({ modelId: entry.id, state: 'removed', endpoint });
  assert.equal((await readJson(f.paths.registryFile)).models[0].registration.recorded, false);
  await assert.rejects(f.manager.recordRegistration({ modelId: entry.id, state: 'registered', endpoint: 'http://evil.example/v1' }), /LOCAL_MODEL_INVALID_REQUEST/);
});

test('a models directory locked by another instance is read-only', async t => {
  let other;
  const f = await fixture(t, {
    seed: async paths => {
      await seedOwned()(paths);
      other = await createFileLock({ lockFile: join(paths.defaultModelsDir, MODELS_DIRECTORY_LOCK_NAME), label: 'other-instance' }).tryAcquire();
      assert.ok(other);
    },
  });
  t.after(() => other?.release());
  assert.equal(f.manager.snapshot().settings.modelsDirectory.locked, true);
  await assert.rejects(f.manager.previewDelete({ modelId: entry.id }), /LOCAL_MODEL_DIRECTORY_LOCKED/);
  await assert.rejects(f.manager.previewDownload({ modelId: entry.id }), /LOCAL_MODEL_DIRECTORY_LOCKED/);
  await assert.rejects(f.manager.previewModelsDirectory({ mode: 'move' }, {}), /LOCAL_MODEL_DIRECTORY_LOCKED/);
  await nodeFs.access(join(f.paths.defaultModelsDir, ...RELATIVE.split('/')));
});

test('creating a new folder from the move picker produces a valid sibling directory', async t => {
  const f = await fixture(t, { seed: seedOwned() });
  const from = f.paths.defaultModelsDir;
  const preview = await f.manager.previewModelsDirectory({ mode: 'move' }, {
    async showOpenDialog({ defaultPath, properties }) {
      assert.ok(properties.includes('createDirectory'));
      const selected = join(defaultPath, 'New models folder');
      await nodeFs.mkdir(selected);
      return { canceled: false, filePaths: [selected] };
    },
  });
  const target = await nodeFs.realpath(join(dirname(from), 'New models folder'));
  assert.equal(preview.to, target);
  assert.equal(preview.matched.length, 1);
  const settings = await f.manager.applyModelsDirectory({ token: preview.token });
  assert.equal(settings.modelsDirectory.path, target);
  assert.equal((await nodeFs.stat(join(target, ...RELATIVE.split('/')))).size, FILE_SIZE);
  assert.equal(await nodeFs.readFile(join(from, dirname(RELATIVE), 'notes.txt'), 'utf8'), 'user file');
});

test('prepareLaunch verifies the runtime on every launch and rejects identity changes without hashing models', async t => {
  const f = await fixture(t, { seed: seedOwned({ runtime: true }) });
  const file = join(f.paths.defaultModelsDir, ...RELATIVE.split('/'));
  const first = await f.manager.prepareLaunch(entry.id);
  assert.equal(first.launch.modelPath, file);
  assert.equal(first.launch.mmprojPath, null);
  assert.equal(first.expectedContextTokens, 32_768);
  assert.equal(first.backend, backend);
  await f.manager.prepareLaunch(entry.id);
  assert.equal(f.calls.verifies.length, 2);
  await nodeFs.appendFile(file, 'changed');
  await assert.rejects(f.manager.prepareLaunch(entry.id), /LOCAL_MODEL_FILE_CHANGED/);
  assert.equal(f.calls.hashes, 0);
  assert.equal(f.manager.snapshot().models.find(model => model.id === entry.id).status, 'file-changed');
  assert.equal(f.manager.resolveModel(entry.id).state, 'unavailable');
  await nodeFs.rm(file);
  await assert.rejects(f.manager.prepareLaunch(entry.id), /LOCAL_MODEL_FILE_MISSING/);
  assert.equal(f.manager.snapshot().models.find(model => model.id === entry.id).status, 'missing');
  f.control.verifyError = Object.assign(new Error('LOCAL_MODEL_RUNTIME_CORRUPT: llama-server: sha256'), { code: 'LOCAL_MODEL_RUNTIME_CORRUPT', detail: 'llama-server: sha256' });
  await assert.rejects(f.manager.prepareLaunch(entry.id), /LOCAL_MODEL_RUNTIME_CORRUPT/);
  assert.equal((await readJson(f.paths.registryFile)).runtimes[0].state, 'corrupt');
  assert.equal(f.calls.hashes, 0);
});

test('snapshot() is an in-memory projection without filesystem calls', async t => {
  const f = await fixture(t, { seed: seedOwned({ runtime: true }) });
  f.counter.calls = 0;
  for (let index = 0; index < 3; index += 1) {
    const snapshot = f.manager.snapshot();
    assert.equal(snapshot.models.length, 1);
    assert.equal(snapshot.endpoint.url, 'http://127.0.0.1:43210/v1');
  }
  assert.equal(f.manager.resolveModel(entry.id).state, 'ok');
  assert.deepEqual(f.manager.listModels(), [{ id: entry.id, contextTokens: 32_768, capabilities }]);
  assert.equal(f.counter.calls, 0);
});

test('dispose drains the proxy before stopping llama-server and reports unconfirmed stops', async t => {
  const f = await fixture(t);
  f.control.disposeConfirmed = false;
  assert.deepEqual(await f.manager.dispose(), { confirmed: false });
  assert.deepEqual(f.calls.order, ['proxy', 'scheduler', 'downloader']);
  assert.equal(await f.manager.dispose(), await f.manager.dispose());
});

const GIB = 1024 ** 3;
const moeEntry = {
  ...entry, id: 'moe-q4_k_m', displayName: 'MoE', architecture: 'moe', parameters: '35B-A3B',
  files: [{ ...entry.files[0], name: 'MoE-Q4_K_M.gguf', size: 20 * GIB }],
  layout: { blockCount: 40, expertCount: 256, expertUsedCount: 8, expertBytes: 18 * GIB, nonExpertBytes: 2 * GIB - 4096, kvBytesPerToken: 20_480, provenance: 'test' },
  qualityRank: 1,
};
const nvidiaHost = {
  platform, arch, osLabel: 'Test', memory: { totalBytes: 32 * GIB, availableBytes: 16 * GIB, confidence: 'known' },
  gpus: [{ name: 'NVIDIA GeForce RTX 4060', vendor: 'nvidia', integrated: false, vramBytes: 8 * GIB, freeBytes: null, confidence: 'known', source: 'nvidia-smi' }],
  nvidia: { driverVersion: '580.0', maxCudaVersion: '13.0' }, rocm: { gfx: [] }, vulkan: { devices: null }, probedAt: new Date().toISOString(),
};

test('a custom download estimates an unset context after probing its GGUF and keeps a manual 32K limit', { skip: platform !== 'linux' }, async t => {
  const file = { path: 'Custom-Q4_K_M.gguf', size: FILE_SIZE, sha256: 'a'.repeat(64) };
  const host = { ...nvidiaHost, gpus: [{ ...nvidiaHost.gpus[0], vramBytes: 16 * GIB, freeBytes: 14 * GIB }] };
  for (const [manual, expected] of [[undefined, 262_144], [32_768, 32_768]]) {
    await t.test(manual ? 'manual' : 'automatic', async subtest => {
      const f = await fixture(subtest, {
        host, runtimeBackend: 'vulkan',
        resolveCustomSource: async () => ({
          source: 'huggingface', repo: 'fixture/Custom-GGUF', revision: 'b'.repeat(40), selected: file.path,
          candidates: [{ name: file.path, role: 'model', size: file.size, sha256: file.sha256, shards: 1, files: [file] }],
        }),
        readGguf: async () => ({ blockCount: 32, attentionLayers: 8, headCountKv: 8, keyLength: 128, valueLength: 128,
          contextLength: 262_144, nonExpertBytes: FILE_SIZE - 1, expertBytes: 0 }),
        seed: paths => nodeFs.writeFile(paths.registryFile, JSON.stringify({
          version: 1, revision: 1, selectedBackend: 'vulkan', models: [], customEntries: [],
          runtimes: [{ backend: 'vulkan', build: 'b12774', directory: join(paths.runtimesDir, 'b12774-vulkan'),
            manifestSha256: 'd'.repeat(64), bytes: 10, installedAt: new Date().toISOString(), devices: null, state: 'ready' }],
        })),
      });
      const resolved = await f.manager.resolveCustom({ url: 'https://huggingface.co/fixture/Custom-GGUF' });
      const added = await f.manager.addCustom({ token: resolved.token, file: file.path, modelId: 'custom-demo', capabilities,
        maxOutputTokens: 8192, ...(manual ? { contextTokens: manual } : {}) });
      const initial = await readJson(f.paths.registryFile);
      assert.equal(initial.customEntries[0].automaticContext, manual ? undefined : true);
      const preview = await f.manager.previewDownload({ modelId: added.id });
      const { downloadId } = await f.manager.download({ token: preview.token, acknowledgeRequirements: true });
      const [download] = f.calls.starts[0].files;
      const absolute = join(f.paths.defaultModelsDir, ...download.relativePath.split('/'));
      await nodeFs.mkdir(join(absolute, '..'), { recursive: true });
      await nodeFs.writeFile(absolute, Buffer.alloc(download.size));
      const identity = fileIdentity(await nodeFs.stat(absolute, { bigint: true }));
      f.complete({ downloadId, modelId: added.id, phase: 'completed', receivedBytes: file.size, totalBytes: file.size,
        bytesPerSecond: null, source: 'huggingface', error: null, result: { files: [{ ...download, identity }] } });
      await waitFor(f.events, event => event.kind === 'model' && event.model.id === added.id && event.model.status === 'downloaded');
      const registry = await readJson(f.paths.registryFile);
      assert.equal(registry.models[0].contextTokens, expected);
      const prepared = await f.manager.prepareLaunch(added.id);
      assert.equal(prepared.expectedContextTokens, expected);
      const { args } = buildLlamaServerLaunch({ ...prepared.launch, port: 43_210, internalKey: 'a'.repeat(32) });
      assert.equal(args[args.indexOf('-c') + 1], String(expected));
    });
  }
});

test('market downloads reuse the normal preview and keep one owner for the same GGUF path', async t => {
  const path = 'Market-Q4_K_M.gguf';
  let sha256 = 'a'.repeat(64);
  const f = await fixture(t, { resolveCustomSource: async () => ({
    source: 'huggingface', repo: 'fixture/Market-GGUF', revision: 'b'.repeat(40),
    candidates: [{ name: path, role: 'model', size: FILE_SIZE, sha256, shards: 1, files: [{ path, size: FILE_SIZE, sha256 }] }],
  }) });
  const resolved = await f.manager.resolveCustom({ url: 'https://huggingface.co/fixture/Market-GGUF' });
  const request = { token: resolved.token, file: path, mmproj: null };
  const prepared = await f.manager.prepareMarketDownload(request);
  assert.equal(prepared.kind, 'preview');
  assert.equal(prepared.preview.modelId, prepared.model.id);
  assert.equal(prepared.model.displayName, 'Market-Q4_K_M');
  const registry = await readJson(f.paths.registryFile);
  assert.equal(registry.customEntries.length, 1);
  assert.equal(registry.customEntries[0].automaticContext, true);
  await f.manager.download({ token: prepared.preview.token, acknowledgeRequirements: true });
  const [download] = f.calls.starts;
  assert.equal(download.files[0].relativePath, 'fixture/Market-GGUF/Market-Q4_K_M.gguf');
  assert.equal(download.files[0].sources[0].revision, 'b'.repeat(40));
  assert.equal(download.files[0].sha256, sha256);
  const again = await f.manager.prepareMarketDownload(request);
  assert.equal(again.kind, 'downloading');
  assert.equal(again.model.id, prepared.model.id);
  assert.equal(f.calls.starts.length, 1);

  sha256 = 'c'.repeat(64);
  const changed = await f.manager.resolveCustom({ url: 'https://huggingface.co/fixture/Market-GGUF' });
  await assert.rejects(f.manager.prepareMarketDownload({ ...request, token: changed.token }), { code: 'LOCAL_MODEL_MARKET_FILE_CONFLICT' });
  assert.equal((await readJson(f.paths.registryFile)).customEntries.length, 1);
});

test('concurrent market selections of changing bytes cannot claim the same file twice', async t => {
  const path = 'Market-Q4_K_M.gguf';
  let sha256 = 'a'.repeat(64);
  const f = await fixture(t, { resolveCustomSource: async () => ({
    source: 'huggingface', repo: 'fixture/Market-GGUF', revision: 'b'.repeat(40),
    candidates: [{ name: path, role: 'model', size: FILE_SIZE, sha256, shards: 1, files: [{ path, size: FILE_SIZE, sha256 }] }],
  }) });
  const url = 'https://huggingface.co/fixture/Market-GGUF';
  const first = await f.manager.resolveCustom({ url });
  sha256 = 'c'.repeat(64);
  const second = await f.manager.resolveCustom({ url });
  const selected = await Promise.allSettled([first, second].map(({ token }) =>
    f.manager.prepareMarketDownload({ token, file: path, mmproj: null })));
  assert.equal(selected.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(selected.find(result => result.status === 'rejected').reason.code, 'LOCAL_MODEL_REVISION_CONFLICT');
  assert.equal((await readJson(f.paths.registryFile)).customEntries.length, 1);
});

/** A sparse 20 GiB MoE model file plus a ready Vulkan runtime (optionally with --list-devices results). */
function seedMoe({ devices = null, automaticContext } = {}) {
  return async paths => {
    const relative = 'ggml-org/Demo-GGUF/MoE-Q4_K_M.gguf';
    const file = join(paths.defaultModelsDir, ...relative.split('/'));
    await nodeFs.mkdir(join(file, '..'), { recursive: true });
    await nodeFs.writeFile(file, '');
    await nodeFs.truncate(file, 20 * GIB);
    const identity = fileIdentity(await nodeFs.stat(file, { bigint: true }));
    const model = modelRecord({
      id: moeEntry.id, catalogId: moeEntry.id, displayName: 'MoE', architecture: 'moe',
      ...(automaticContext === undefined ? {} : { automaticContext }),
      files: [{ role: 'model', name: 'MoE-Q4_K_M.gguf', relativePath: relative, path: null, size: 20 * GIB, sha256: 'a'.repeat(64), identity, verifiedAt: new Date().toISOString() }],
    });
    await nodeFs.writeFile(paths.settingsFile, JSON.stringify({
      version: 1, revision: 1, modelsDirectory: { path: paths.defaultModelsDir, origin: 'default-pinned' }, downloadSource: 'auto',
      idleUnloadMinutes: 30, maxLoadedModels: 1, runtimeMirrors: [], modelsDirectoryResidue: null,
    }));
    await nodeFs.writeFile(paths.registryFile, JSON.stringify({
      version: 1, revision: 1, selectedBackend: 'vulkan', models: [model], customEntries: [],
      runtimes: [{ backend: 'vulkan', build: 'b12774', directory: join(paths.runtimesDir, 'b12774-vulkan'), manifestSha256: 'd'.repeat(64), bytes: 10, installedAt: new Date().toISOString(), devices, state: 'ready' }],
    }));
  };
}

test('the row requires a complete accelerator fit and an explicit launch can still offload', { skip: platform !== 'linux' }, async t => {
  const f = await fixture(t, { seed: seedMoe(), host: nvidiaHost, catalogEntries: [moeEntry], runtimeBackend: 'vulkan' });
  const view = f.manager.snapshot().models.find(model => model.id === moeEntry.id);
  assert.equal(view.plan.badge, 'insufficient');
  assert.equal(f.manager.snapshot().recommendation.modelId, null);
  assert.equal(view.plan.placement, 'none');
  assert.equal(view.fit.level, 'unlikely');
  const prepared = await f.manager.prepareLaunch(moeEntry.id);
  assert.equal(prepared.backend, 'vulkan');
  assert.equal(prepared.expectedContextTokens, view.contextTokens);
  assert.equal(prepared.launch.gpuLayers, 'all');
  assert.ok(prepared.launch.nCpuMoe > 0);
  assert.equal(prepared.launch.fit, 'off');
  assert.equal(prepared.launch.contextTokens, view.plan.contextTokens);

  // Measured free VRAM after the runtime install is lower than the total: fewer experts stay on the GPU.
  const devices = [{ name: 'Vulkan0', description: 'NVIDIA GeForce RTX 4060', totalBytes: 8 * GIB, freeBytes: 5 * GIB }];
  const measured = await fixture(t, { seed: seedMoe({ devices }), host: nvidiaHost, catalogEntries: [moeEntry], runtimeBackend: 'vulkan' });
  const measuredView = measured.manager.snapshot().models.find(model => model.id === moeEntry.id);
  assert.equal(measuredView.plan.badge, 'insufficient');
  assert.ok((await measured.manager.prepareLaunch(moeEntry.id)).launch.nCpuMoe > prepared.launch.nCpuMoe);
  assert.equal(measured.manager.snapshot().recommendation.topology.gpuUsableBytes, 3.5 * GIB);
});

test('a saved hardware suggestion is passed to llama-server -c on the next start', { skip: platform !== 'linux' }, async t => {
  const catalogEntry = { ...moeEntry, layout: { ...moeEntry.layout, contextLength: 131_072 } };
  const host = { ...nvidiaHost, gpus: [{ ...nvidiaHost.gpus[0], vramBytes: 48 * GIB }] };
  const f = await fixture(t, { seed: seedMoe({ automaticContext: false }), host, catalogEntries: [catalogEntry], runtimeBackend: 'vulkan' });
  const [initial] = f.manager.snapshot().models;
  assert.equal(initial.contextTokens, 32_768);
  assert.equal(initial.suggestedContextTokens, 131_072);
  await f.manager.updateModel({ modelId: initial.id, contextTokens: initial.suggestedContextTokens });
  const prepared = await f.manager.prepareLaunch(initial.id);
  assert.equal(prepared.expectedContextTokens, 131_072);
  const { args } = buildLlamaServerLaunch({ ...prepared.launch, port: 43_210, internalKey: 'a'.repeat(32) });
  assert.equal(args[args.indexOf('-c') + 1], '131072');
});

test('a legacy 4B default is upgraded and saved overrides are used by the next owned launch', { skip: platform !== 'linux' }, async t => {
  const catalog = await loadCatalog();
  const model = catalog.entries.find(item => item.id === 'qwen3.5-4b-q4_k_m');
  const host = { ...nvidiaHost, gpus: [{ ...nvidiaHost.gpus[0], vramBytes: 16 * GIB, freeBytes: 14 * GIB }] };
  const f = await fixture(t, { host, catalogEntries: [model], runtimeBackend: 'vulkan', seed: async paths => {
    await seedMoe({ devices: [{ name: 'Vulkan0', description: host.gpus[0].name, totalBytes: 16 * GIB, freeBytes: 6 * GIB }] })(paths);
    const files = [];
    for (const asset of model.files) {
      const relativePath = `${asset.sources[0].repo}/${asset.name}`;
      const absolute = join(paths.defaultModelsDir, ...relativePath.split('/'));
      await nodeFs.mkdir(join(absolute, '..'), { recursive: true });
      await nodeFs.writeFile(absolute, '');
      await nodeFs.truncate(absolute, asset.size);
      files.push({ role: asset.role, name: asset.name, relativePath, path: null, size: asset.size, sha256: asset.sha256,
        identity: fileIdentity(await nodeFs.stat(absolute, { bigint: true })), verifiedAt: new Date().toISOString() });
    }
    const registry = await readJson(paths.registryFile);
    registry.models = [modelRecord({ id: model.id, catalogId: model.id, displayName: model.displayName, files, contextTokens: 32_768, maxOutputTokens: 8_192 })];
    await nodeFs.writeFile(paths.registryFile, JSON.stringify(registry));
  } });
  const first = await f.manager.prepareLaunch(model.id);
  assert.equal(first.expectedContextTokens, 262_144);
  assert.equal(first.launch.speculativeDecoding, 'none');
  const [upgraded] = (await readJson(f.paths.registryFile)).models;
  assert.equal(upgraded.contextTokens, 262_144);
  assert.equal(upgraded.automaticContext, true);

  const launchOptions = { threads: 8, gpuLayers: 20, fit: 'off', flashAttn: 'off', nCpuMoe: 0, speculativeDecoding: 'ngram-simple' };
  await f.manager.updateModel({ modelId: model.id, contextTokens: 65_536, automaticContext: false, launchOptions });
  await f.manager.refreshHardware();
  const prepared = await f.manager.prepareLaunch(model.id);
  assert.equal(prepared.expectedContextTokens, 65_536);
  const { args } = buildLlamaServerLaunch({ ...prepared.launch, port: 43_210, internalKey: 'a'.repeat(32) });
  for (const [flag, value] of [['-c', '65536'], ['-ngl', '20'], ['--threads', '8'], ['--fit', 'off'], ['--flash-attn', 'off'], ['--spec-type', 'ngram-simple']]) {
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
  const [saved] = (await readJson(f.paths.registryFile)).models;
  assert.equal(saved.contextTokens, 65_536);
  assert.equal(saved.automaticContext, false);
  assert.deepEqual(saved.launchOptions, launchOptions);
});

test('embedded MTP checks the main GGUF at launch and keeps warm reads in memory', async t => {
  for (const nextnPredictLayers of [null, 1]) {
    await t.test(nextnPredictLayers ? 'compatible metadata' : 'missing MTP head', async scenario => {
      let headerReads = 0;
      const f = await fixture(scenario, { seed: seedOwned({ runtime: true }), readGguf: async () => {
        headerReads += 1;
        return { nextnPredictLayers };
      } });
      await f.manager.updateModel({ modelId: entry.id, launchOptions: { speculativeDecoding: 'draft-mtp' } });
      f.counter.calls = 0;
      assert.equal(f.manager.snapshot().models[0].launchOptions.speculativeDecoding, 'draft-mtp');
      assert.equal(f.manager.resolveModel(entry.id).state, 'ok');
      assert.equal(headerReads, 0);
      assert.equal(f.counter.calls, 0);
      if (nextnPredictLayers === null) {
        await assert.rejects(f.manager.prepareLaunch(entry.id), { code: 'LOCAL_MODEL_MTP_UNAVAILABLE' });
      } else {
        assert.equal((await f.manager.prepareLaunch(entry.id)).launch.speculativeDecoding, 'draft-mtp');
        assert.equal((await f.manager.prepareLaunch(entry.id)).launch.speculativeDecoding, 'draft-mtp');
        const main = join(f.paths.defaultModelsDir, ...RELATIVE.split('/'));
        await nodeFs.appendFile(main, 'changed');
        await assert.rejects(f.manager.prepareLaunch(entry.id), { code: 'LOCAL_MODEL_FILE_CHANGED' });
      }
      assert.equal(headerReads, 1);
      assert.equal(f.calls.hashes, 0);
    });
  }
});

function officialStableFixture({ validPointer = true } = {}) {
  const requested = [];
  const api = 'https://api.github.com/repos/ggml-org/llama.cpp/releases';
  const blob = (tag, name, size, digest) => ({
    name, size, digest: `sha256:${digest}`, state: 'uploaded', browser_download_url: `${GITHUB_RELEASE_BASE}/${tag}/${name}`,
  });
  const build = 'b12800';
  const tag = 'v1.2.0';
  const pointer = Buffer.from(`${build}\n`);
  const pointerHash = validPointer ? createHash('sha256').update(pointer).digest('hex') : '0'.repeat(64);
  const pointerAsset = blob(tag, 'nightly-tag.txt', pointer.length, pointerHash);
  const packed = manifest.runtimes[0].assets.map(file => blob(build, file.name.replace(manifest.build, build), 15, 'e'.repeat(64)));
  const responses = new Map([
    [`${api}/latest`, Buffer.from(JSON.stringify({ tag_name: tag, prerelease: false, draft: false, assets: [pointerAsset] }))],
    [pointerAsset.browser_download_url, pointer],
    [`${api}/tags/${build}`, Buffer.from(JSON.stringify({ tag_name: build, prerelease: true, draft: false, assets: packed }))],
  ]);
  return { requested, build, tag, http: {
    async fetchFollowing(url, { allowRedirect }) {
      requested.push(url);
      assert.equal(allowRedirect(url, 'https://other.invalid/file'), false);
      assert.ok(responses.has(url), url);
      return { status: 200, headers: {}, abort() {}, body: [responses.get(url)] };
    },
  } };
}

test('explicit official update installs alongside the running version and supports validated rollback', async t => {
  const upstream = officialStableFixture();
  const runtimeHelp = '--host --port --no-ui --ctx-size --gpu-layers --fit --flash-attn --jinja --mmproj '
    + '--spec-type ngram-simple,draft-mtp --spec-ngram-simple-size-n --spec-ngram-simple-size-m';
  const f = await fixture(t, { seed: seedOwned({ runtime: true }), http: upstream.http, runtimeHelp });
  assert.deepEqual(upstream.requested, []);
  const update = await f.manager.checkRuntimeUpdate({ backend });
  assert.equal(update.build, upstream.build);
  assert.equal(update.semver, upstream.tag);
  assert.equal(update.available, true);
  await f.manager.installRuntime({ backend, build: update.build });
  const installed = f.manager.snapshot().runtime;
  assert.deepEqual(installed.installs.map(item => item.build), ['b12774', 'b12800']);
  assert.equal(installed.build, 'b12800');
  assert.equal(installed.update.available, false);
  assert.equal((await f.manager.prepareLaunch(entry.id)).launch.runtimeDirectory, join(f.paths.runtimesDir, `b12800-${backend}`));
  const saved = await readJson(f.paths.registryFile);
  assert.equal(saved.runtimes.find(item => item.active).release.semver, upstream.tag);
  assert.equal(upstream.requested.length, 3);
  f.counter.calls = 0;
  for (let i = 0; i < 4; i += 1) {
    f.manager.snapshot();
    assert.equal(f.manager.resolveModel(entry.id).state, 'ok');
  }
  assert.equal(f.counter.calls, 0);
  assert.equal(upstream.requested.length, 3);
  await f.manager.selectRuntimeVersion({ backend, build: 'b12774' });
  assert.equal(f.manager.snapshot().runtime.build, 'b12774');
  assert.deepEqual(f.calls.removals, []);
});

test('a bad release pointer and incompatible staged engine leave the previous version ready', async t => {
  const invalid = officialStableFixture({ validPointer: false });
  const f = await fixture(t, { seed: seedOwned({ runtime: true }), http: invalid.http });
  await assert.rejects(f.manager.checkRuntimeUpdate({ backend }), { code: 'LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE', detail: 'stable-pointer-checksum' });
  assert.equal(invalid.requested.length, 2);
  assert.equal(f.manager.snapshot().runtime.build, 'b12774');
  assert.deepEqual(f.calls.installs, []);
  const valid = officialStableFixture();
  const g = await fixture(t, { seed: seedOwned({ runtime: true }), http: valid.http, runtimeHelp: '--host --port' });
  await g.manager.checkRuntimeUpdate({ backend });
  await assert.rejects(g.manager.installRuntime({ backend, build: valid.build }), { code: 'LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE', detail: 'runtime-flag-incompatible' });
  assert.equal(g.manager.snapshot().runtime.build, 'b12774');
  assert.deepEqual(g.calls.removals, [join(g.paths.runtimesDir, `b12800-${backend}`)]);
});
