import assert from 'node:assert/strict';
import test from 'node:test';
import { localModelPaths } from './paths.mjs';
import {
  endpointUrl, entryDownloadFiles, modelViewById, platformSupport, runtimeView, settingsView, snapshotView,
} from './manager-views.mjs';

const GIB = 1024 ** 3;
const paths = localModelPaths({ desktopRoot: '/fixture/desktop', cacheRoot: '/fixture/cache', platform: 'linux' });
const capabilities = { text: true, tools: false, vision: false, reasoning: true, structured_output: false };
const entry = Object.freeze({
  id: 'demo-q4_k_m',
  displayName: 'Demo',
  description: { 'zh-CN': '演示模型', en: 'Demo model' },
  license: 'Apache-2.0',
  architecture: 'dense',
  parameters: '4B',
  quantization: 'Q4_K_M',
  files: [{
    role: 'model', name: 'Demo-Q4_K_M.gguf', size: 2 * GIB, sha256: 'a'.repeat(64),
    sources: [
      { kind: 'huggingface', repo: 'ggml-org/Demo-GGUF', revision: 'b'.repeat(40) },
      { kind: 'modelscope', repo: 'ggml-org/Demo-GGUF', revision: 'master' },
    ],
  }],
  requirements: { minRamGiB: 8, recommendedVramGiB: 4, minDiskGiB: 3 },
  defaults: { contextTokens: 32_768, maxOutputTokens: 8_192 },
  capabilities,
  toolsVerified: false,
});

function registered(overrides = {}) {
  return {
    id: entry.id, source: 'catalog', catalogId: entry.id, displayName: 'Demo', ownership: 'owned',
    files: [{
      role: 'model', name: 'Demo-Q4_K_M.gguf', relativePath: 'ggml-org/Demo-GGUF/Demo-Q4_K_M.gguf', path: null,
      size: 2 * GIB, sha256: 'a'.repeat(64), identity: { size: 2 * GIB, mtimeNs: '1', dev: '1', ino: '1' }, verifiedAt: '2026-11-27T00:00:00.000Z',
    }],
    origin: { kind: 'huggingface', repo: 'ggml-org/Demo-GGUF', revision: 'b'.repeat(40) },
    capabilities, contextTokens: 32_768, maxOutputTokens: 8_192, architecture: 'dense', quantization: 'Q4_K_M',
    license: 'Apache-2.0', registration: { recorded: false, endpoint: null, recordedAt: null }, createdAt: '2026-11-27T00:00:00.000Z',
    ...overrides,
  };
}

function state(extra = {}) {
  return {
    platform: 'linux', arch: 'x64', paths,
    catalog: { catalogVersion: '2026-11-27.1', entries: [entry] },
    manifest: { build: 'b12774', semver: 'v1.1.0' },
    runtimeOptions: [{
      backend: 'cpu', label: 'CPU', build: 'b12774', binary: 'llama-server', experimental: false, requirement: null, minCudaVersion: null,
      assets: [{ name: 'llama-b12774-bin-ubuntu-x64.tar.gz', size: 10, sha256: 'c'.repeat(64), format: 'tar.gz' }], totalBytes: 10,
    }],
    settings: null,
    registry: { version: 1, revision: 1, selectedBackend: null, models: [], customEntries: [], runtimes: [] },
    downloads: new Map(), scheduler: new Map(), flags: new Map(), transient: new Map(),
    runtimeMissing: new Set(), installingBackends: new Set(),
    endpoint: { state: 'listening', port: 43_210, error: null },
    host: null, probedHost: null,
    ...extra,
  };
}

const withModel = (model = registered(), extra = {}) =>
  state({ registry: { version: 1, revision: 2, selectedBackend: 'cpu', models: [model], customEntries: [], runtimes: [] }, ...extra });

test('a catalog entry without a registry model is not-downloaded with unknown fit and no files on disk', () => {
  const view = modelViewById(state(), entry.id, { now: 0 });
  assert.equal(view.status, 'not-downloaded');
  assert.equal(view.source, 'catalog');
  assert.equal(view.catalogId, entry.id);
  assert.equal(view.ownership, null);
  assert.deepEqual(view.files, [{ role: 'model', name: 'Demo-Q4_K_M.gguf', size: 2 * GIB, path: null, present: false }]);
  assert.equal(view.origin, 'ggml-org/Demo-GGUF');
  assert.equal(view.fit.level, 'unknown');
  assert.equal(view.contextTokens, 32_768);
  assert.equal(view.agentSuitable, true);
  assert.equal(view.download, null);
  assert.equal(view.run, null);
  assert.deepEqual(view.registration, { recorded: false, endpoint: null, recordedAt: null });
});

test('download progress maps downloader phases, source and rate', () => {
  const downloads = new Map([[entry.id, {
    downloadId: 'dl-00000001', modelId: entry.id, phase: 'downloading', receivedBytes: GIB, totalBytes: 2 * GIB,
    bytesPerSecond: 1_000, source: 'modelscope', error: null, result: null,
  }]]);
  const view = modelViewById(state({ downloads }), entry.id, { now: 0 });
  assert.equal(view.status, 'downloading');
  assert.deepEqual(view.download, { downloadId: 'dl-00000001', receivedBytes: GIB, totalBytes: 2 * GIB, bytesPerSecond: 1_000, source: 'modelscope', phase: 'downloading' });
  downloads.set(entry.id, { ...downloads.get(entry.id), phase: 'paused' });
  const paused = modelViewById(state({ downloads }), entry.id, { now: 0 });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.download.bytesPerSecond, null);
  downloads.set(entry.id, { ...downloads.get(entry.id), phase: 'failed', error: { code: 'LOCAL_MODEL_CHECKSUM_MISMATCH', detail: 'x', action: 'redownload' } });
  const failed = modelViewById(state({ downloads }), entry.id, { now: 0 });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.error, { code: 'LOCAL_MODEL_CHECKSUM_MISMATCH', detail: 'x', action: 'redownload' });
  assert.equal(failed.download.phase, 'paused');
});

test('downloaded models resolve owned paths and map scheduler states to running views', () => {
  const idle = modelViewById(withModel(), entry.id, { now: 0 });
  assert.equal(idle.status, 'downloaded');
  assert.equal(idle.ownership, 'owned');
  assert.deepEqual(idle.files[0].path, '/fixture/cache/local-models/models/ggml-org/Demo-GGUF/Demo-Q4_K_M.gguf');
  assert.equal(idle.files[0].present, true);
  const scheduler = new Map([[entry.id, { state: 'ready', backend: 'cpu', contextTokens: 16_384, startedAt: '2026-11-27T00:00:00.000Z', loadingSince: null, inFlight: 2 }]]);
  const running = modelViewById(withModel(registered(), { scheduler }), entry.id, { now: 0 });
  assert.equal(running.status, 'running');
  assert.deepEqual(running.run, { backend: 'cpu', contextTokens: 16_384, startedAt: '2026-11-27T00:00:00.000Z', loadingSinceMs: null, inFlight: 2 });
  scheduler.set(entry.id, { state: 'starting', backend: null, contextTokens: null, startedAt: null, loadingSince: new Date(1_000).toISOString(), inFlight: 0 });
  const starting = modelViewById(withModel(registered(), { scheduler }), entry.id, { now: 19_000 });
  assert.equal(starting.status, 'starting');
  assert.equal(starting.run.loadingSinceMs, 18_000);
  assert.equal(starting.run.backend, 'cpu');
  scheduler.set(entry.id, { state: 'stopping', inFlight: 0 });
  assert.equal(modelViewById(withModel(registered(), { scheduler }), entry.id, { now: 0 }).status, 'stopping');
});

test('scheduler failures carry their error, stop-unconfirmed and log actions', () => {
  const scheduler = new Map([[entry.id, { state: 'failed', error: { code: 'LOCAL_MODEL_GPU_OOM', detail: 'cudaMalloc failed', action: 'view-log' } }]]);
  const failed = modelViewById(withModel(registered(), { scheduler }), entry.id, { now: 0 });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.error, { code: 'LOCAL_MODEL_GPU_OOM', detail: 'cudaMalloc failed', action: 'view-log' });
  scheduler.set(entry.id, { state: 'failed', error: { code: 'LOCAL_MODEL_CONTEXT_MISMATCH', detail: '8192', action: null } });
  assert.equal(modelViewById(withModel(registered(), { scheduler }), entry.id, { now: 0 }).error.action, 'view-log');
  scheduler.set(entry.id, { state: 'failed', stopUnconfirmed: true, error: { code: 'LOCAL_MODEL_CRASHED', detail: 'stop-unconfirmed', action: 'retry' } });
  assert.equal(modelViewById(withModel(registered(), { scheduler }), entry.id, { now: 0 }).error.code, 'LOCAL_MODEL_STOP_UNCONFIRMED');
});

test('identity flags from launch/verify boundaries become file-changed and missing', () => {
  const changed = new Map([[entry.id, { fileState: 'file-changed', missing: new Set(), error: null, verifying: null }]]);
  const view = modelViewById(withModel(registered(), { flags: changed }), entry.id, { now: 0 });
  assert.equal(view.status, 'file-changed');
  assert.equal(view.error.code, 'LOCAL_MODEL_FILE_CHANGED');
  const missing = new Map([[entry.id, {
    fileState: 'missing', missing: new Set(['ggml-org/Demo-GGUF/Demo-Q4_K_M.gguf']),
    error: { code: 'LOCAL_MODEL_FILE_MISSING', detail: 'Demo-Q4_K_M.gguf', action: 'redownload' }, verifying: null,
  }]]);
  const gone = modelViewById(withModel(registered(), { flags: missing }), entry.id, { now: 0 });
  assert.equal(gone.status, 'missing');
  assert.equal(gone.files[0].present, false);
  assert.equal(gone.error.action, 'redownload');
});

test('registration records and the endpoint URL are exact strings', () => {
  const registration = { recorded: true, endpoint: endpointUrl(43_210), recordedAt: '2026-11-27T01:00:00.000Z' };
  const view = modelViewById(withModel(registered({ registration })), entry.id, { now: 0 });
  assert.deepEqual(view.registration, registration);
  const snapshot = snapshotView(withModel(), { seq: 7, now: 0 });
  assert.equal(snapshot.endpoint.url, 'http://127.0.0.1:43210/v1');
  assert.equal(snapshot.seq, 7);
  assert.equal(snapshotView(state({ endpoint: { state: 'failed', port: null, error: { code: 'LOCAL_MODEL_ENDPOINT_UNAVAILABLE' } } })).endpoint.url, null);
});

test('fit uses host facts when they are known', () => {
  const host = {
    platform: 'linux', arch: 'x64', osLabel: 'Ubuntu 24.04',
    memory: { totalBytes: 64 * GIB, availableBytes: 48 * GIB, confidence: 'known' },
    gpus: [{ name: 'RTX', vendor: 'nvidia', integrated: false, vramBytes: 24 * GIB, freeBytes: 23 * GIB, confidence: 'known', source: 'nvidia-smi' }],
    nvidia: { driverVersion: '580.0', maxCudaVersion: '13.0' }, probedAt: '2026-11-27T00:00:00.000Z',
  };
  // Only a CPU runtime exists for this platform: plans (and the fit level) follow the backend.
  const cpuOnly = modelViewById(state({ host, probedHost: host }), entry.id, { now: 0 });
  assert.equal(cpuOnly.fit.level, 'cpu');
  assert.equal(cpuOnly.plan.placement, 'cpu');
  const view = modelViewById(state({ host, probedHost: host, runtimeOptions: [...state().runtimeOptions, CUDA_OPTION] }), entry.id, { now: 0 });
  assert.equal(view.fit.level, 'full');
  assert.equal(view.plan.placement, 'full-gpu');
  // Entries without a qualityRank are badged but never recommended.
  assert.equal(view.plan.badge, 'runnable');
  assert.equal(view.fit.ram.requiredBytes, 0);
  assert.equal(view.fit.vram.met, true);
});

const CUDA_OPTION = Object.freeze({
  backend: 'cuda-12.8', label: 'CUDA 12.8', build: 'b12774', binary: 'llama-server', experimental: false, requirement: null, minCudaVersion: '12.8',
  assets: [{ name: 'llama-b12774-bin-ubuntu-cuda-12.8-x64.tar.gz', size: 10, sha256: 'd'.repeat(64), format: 'tar.gz' }], totalBytes: 10,
});

const MOE_LAYOUT = Object.freeze({
  blockCount: 40, expertCount: 256, expertUsedCount: 8, expertBytes: 18 * GIB, nonExpertBytes: 2 * GIB, kvBytesPerToken: 20_480, provenance: 'test',
});
const moeEntry = Object.freeze({
  ...entry, id: 'moe-q4_k_m', displayName: 'MoE', architecture: 'moe', parameters: '35B-A3B',
  files: [{ ...entry.files[0], name: 'MoE-Q4_K_M.gguf', size: 20 * GIB }], layout: MOE_LAYOUT, qualityRank: 1,
});
const smallEntry = Object.freeze({ ...entry, qualityRank: 2 });
const nvidiaHost = (vramGiB, ramGiB) => ({
  platform: 'linux', arch: 'x64', osLabel: 'Ubuntu 24.04',
  memory: { totalBytes: ramGiB * GIB, availableBytes: ramGiB * GIB / 2, confidence: 'known' },
  gpus: [{ name: 'RTX', vendor: 'nvidia', integrated: false, vramBytes: vramGiB * GIB, freeBytes: null, confidence: 'known', source: 'nvidia-smi' }],
  nvidia: { driverVersion: '580.0', maxCudaVersion: '13.0' }, probedAt: '2026-11-27T00:00:00.000Z',
});

test('the snapshot recommends one catalog row and badges the rest in catalog order', () => {
  const host = nvidiaHost(8, 32);
  const snapshot = snapshotView(state({
    host, probedHost: host, runtimeOptions: [...state().runtimeOptions, CUDA_OPTION],
    catalog: { catalogVersion: '2026-11-27.1', entries: [smallEntry, moeEntry] },
  }), { now: 0 });
  assert.deepEqual(snapshot.models.map(model => model.id), [smallEntry.id, moeEntry.id], 'catalog order is kept');
  assert.equal(snapshot.models.filter(model => model.plan.badge === 'recommended').length, 1);
  const moe = snapshot.models.find(model => model.id === moeEntry.id);
  assert.equal(moe.plan.badge, 'insufficient');
  assert.equal(moe.plan.placement, 'none');
  assert.ok(moe.plan.shortfallBytes > 0);
  assert.equal(snapshot.models[0].plan.badge, 'recommended');
  assert.equal(snapshot.recommendation.modelId, smallEntry.id);
  assert.equal(snapshot.recommendation.topology.kind, 'discrete');
  assert.equal(snapshot.recommendation.topology.backend, 'cuda-12.8');
  assert.equal(snapshot.recommendation.topology.gpuTotalBytes, 8 * GIB);
  // Selecting the CPU runtime re-plans every row for system RAM only.
  const cpu = snapshotView(state({
    host, probedHost: host, runtimeOptions: [...state().runtimeOptions, CUDA_OPTION],
    catalog: { catalogVersion: '2026-11-27.1', entries: [smallEntry, moeEntry] },
    registry: { version: 1, revision: 1, selectedBackend: 'cpu', models: [], customEntries: [], runtimes: [] },
  }), { now: 0 });
  assert.equal(cpu.recommendation.topology.kind, 'cpu');
  assert.deepEqual(cpu.recommendation.topology.notes, ['cpu-backend']);
  assert.ok(cpu.models.every(model => model.plan.placement === 'cpu'));
  assert.equal(cpu.recommendation.modelId, null);
});

test('without host facts every row is unknown and nothing is recommended', () => {
  const snapshot = snapshotView(state(), { now: 0 });
  assert.equal(snapshot.recommendation, null);
  assert.equal(snapshot.models[0].plan.badge, 'unknown');
  assert.equal(snapshot.models[0].fit.level, 'unknown');
});

test('a downloaded model keeps its registered context and is planned for it', () => {
  const host = nvidiaHost(8, 32);
  const view = modelViewById(withModel(registered({ contextTokens: 16_384, maxOutputTokens: 4_096 }), {
    host, probedHost: host, runtimeOptions: [...state().runtimeOptions, CUDA_OPTION],
    registry: { version: 1, revision: 2, selectedBackend: null, models: [registered({ contextTokens: 16_384, maxOutputTokens: 4_096 })], customEntries: [], runtimes: [] },
  }), entry.id, { now: 0 });
  assert.equal(view.contextTokens, 16_384);
  assert.equal(view.plan.contextTokens, 16_384);
});

test('a downloaded model waits for a runtime only while one is being installed', () => {
  const waiting = modelViewById(withModel(registered(), { installingBackends: new Set(['cpu']) }), entry.id, { now: 0 });
  assert.equal(waiting.status, 'waiting-runtime');
  assert.equal(modelViewById(withModel(), entry.id, { now: 0 }).status, 'downloaded');
});

test('unsupported hosts expose no models and a reason', () => {
  assert.deepEqual(platformSupport({ platform: 'freebsd', arch: 'x64' }), { supported: false, unsupportedReason: 'platform' });
  assert.deepEqual(platformSupport({ platform: 'linux', arch: 'arm64', options: [] }), { supported: false, unsupportedReason: 'arch' });
  assert.deepEqual(platformSupport({ platform: 'darwin', arch: 'x64', options: [{ backend: 'metal' }] }), { supported: true, unsupportedReason: null });
  const snapshot = snapshotView(state({ platform: 'linux', arch: 'arm64', runtimeOptions: [] }));
  assert.equal(snapshot.supported, false);
  assert.equal(snapshot.unsupportedReason, 'arch');
  assert.deepEqual(snapshot.models, []);
});

test('settings view sums registered owned sizes and only uses facts for the same directory', () => {
  const pinned = { revision: 3, modelsDirectory: { path: paths.defaultModelsDir, origin: 'default-pinned' }, downloadSource: 'modelscope', idleUnloadMinutes: 15, runtimeMirrors: ['https://mirror.example/llama'], modelsDirectoryResidue: null };
  const view = settingsView(withModel(registered(), { settings: pinned, directoryLocked: true, directoryFacts: { path: paths.defaultModelsDir, writable: true, freeBytes: 5 * GIB } }));
  assert.equal(view.revision, 3);
  assert.equal(view.modelsDirectory.usedBytes, 2 * GIB);
  assert.equal(view.modelsDirectory.freeBytes, 5 * GIB);
  assert.equal(view.modelsDirectory.locked, true);
  assert.equal(view.modelsDirectory.outsideDefault, false);
  assert.deepEqual(view.runtimeMirrors, ['https://mirror.example/llama']);
  const stale = settingsView(withModel(registered(), { settings: pinned, directoryFacts: { path: '/elsewhere', writable: true, freeBytes: 1 } }));
  assert.equal(stale.modelsDirectory.freeBytes, null);
  assert.equal(stale.modelsDirectory.writable, null);
});

test('runtime view marks the recommendation and launch-missing installs', () => {
  const registry = { version: 1, revision: 1, selectedBackend: 'cpu', models: [], customEntries: [], runtimes: [{
    backend: 'cpu', build: 'b12774', directory: '/fixture/cache/local-models/runtimes/b12774-cpu', manifestSha256: 'd'.repeat(64),
    bytes: 100, installedAt: '2026-11-27T00:00:00.000Z', devices: [], state: 'ready',
  }] };
  const view = runtimeView(state({ registry, runtimeMissing: new Set(['b12774-cpu']) }));
  assert.equal(view.options[0].recommended, true);
  assert.equal(view.recommendedBackend, 'cpu');
  assert.equal(view.installs[0].state, 'missing');
  assert.equal(view.activity, null);
});

test('entry download files place owned files under the Hugging Face owner/repo', () => {
  assert.deepEqual(entryDownloadFiles(entry), [{
    role: 'model', name: 'Demo-Q4_K_M.gguf', relativePath: 'ggml-org/Demo-GGUF/Demo-Q4_K_M.gguf', size: 2 * GIB, sha256: 'a'.repeat(64),
    sources: [
      { kind: 'huggingface', repo: 'ggml-org/Demo-GGUF', revision: 'b'.repeat(40), path: 'Demo-Q4_K_M.gguf' },
      { kind: 'modelscope', repo: 'ggml-org/Demo-GGUF', revision: 'master', path: 'Demo-Q4_K_M.gguf' },
    ],
  }]);
});

test('snapshots are pure projections of the same state', () => {
  const input = withModel();
  assert.deepEqual(snapshotView(input, { seq: 1, now: 5 }), snapshotView(input, { seq: 1, now: 5 }));
});
