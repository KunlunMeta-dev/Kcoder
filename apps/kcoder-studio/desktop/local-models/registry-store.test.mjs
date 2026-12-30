import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localModelPaths } from './paths.mjs';
import { createRegistryStore, fileIdentity, sameIdentity, validateRegistry } from './registry-store.mjs';

const SHA = 'a'.repeat(64);
const IDENTITY = { size: 10, mtimeNs: '1700000000000000000', dev: '2049', ino: '12345' };
const NOW = '2026-11-27T01:02:03.456Z';

function ownedModel(overrides = {}) {
  return {
    id: 'qwen3.5-4b-q4_k_m',
    source: 'catalog',
    catalogId: 'qwen3.5-4b-q4_k_m',
    displayName: 'Qwen3.5 4B',
    ownership: 'owned',
    files: [{ role: 'model', name: 'm.gguf', relativePath: 'ggml-org/Qwen3.5-4B-GGUF/m.gguf', path: null, size: 10, sha256: SHA, identity: IDENTITY, verifiedAt: NOW }],
    origin: { kind: 'huggingface', repo: 'ggml-org/Qwen3.5-4B-GGUF', revision: '8d43d974efc48399cb58957ad49c8b26bf5a109c' },
    capabilities: { text: true, tools: false, vision: false, reasoning: true, structured_output: false },
    contextTokens: 32768,
    maxOutputTokens: 8192,
    architecture: 'dense',
    quantization: 'Q4_K_M',
    license: 'Apache-2.0',
    registration: { recorded: false, endpoint: null, recordedAt: null },
    createdAt: NOW,
    ...overrides,
  };
}

function importedModel(path, overrides = {}) {
  return ownedModel({
    id: 'my-import', source: 'imported', catalogId: null, ownership: 'referenced', displayName: 'Import',
    files: [{ role: 'model', name: 'x.gguf', relativePath: null, path, size: 10, sha256: SHA, identity: IDENTITY, verifiedAt: NOW }],
    origin: { kind: 'local', repo: null, revision: null }, ...overrides,
  });
}

function customEntry(id = 'custom-model') {
  return {
    id, displayName: 'Custom', description: null, license: null, architecture: null, parameters: null, quantization: 'Q5_K_M',
    files: [{ role: 'model', name: 'custom.gguf', size: 100, sha256: SHA, sources: [{ kind: 'huggingface', repo: 'someone/custom-GGUF', revision: 'b'.repeat(40) }] }],
    requirements: null, defaults: { contextTokens: 16384, maxOutputTokens: 4096 },
    capabilities: { text: true, tools: false, vision: false, reasoning: false, structured_output: false }, toolsVerified: false,
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-local-registry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = localModelPaths({ desktopRoot: join(root, 'desktop'), cacheRoot: join(root, 'cache') });
  const store = createRegistryStore({ paths, catalogIds: ['qwen3.5-4b-q4_k_m'], clock: () => new Date(NOW) });
  return { root, paths, store };
}

test('starts empty and upserts models with lock + CAS', async t => {
  const { store, paths } = await fixture(t);
  const { state, registry } = await store.read();
  assert.equal(state, 'absent');
  assert.deepEqual(registry, { version: 1, revision: 0, selectedBackend: null, models: [], customEntries: [], runtimes: [] });
  await store.upsertModel(ownedModel());
  const updated = await store.upsertModel(ownedModel({ displayName: 'Renamed' }));
  assert.equal(updated.revision, 2);
  assert.equal(updated.models.length, 1);
  assert.equal(JSON.parse(await readFile(paths.registryFile, 'utf8')).models[0].displayName, 'Renamed');
  assert.equal((await store.removeModel('qwen3.5-4b-q4_k_m')).models.length, 0);
});

test('model validation rejects unsafe or inconsistent records', async t => {
  const { store, root } = await fixture(t);
  const invalid = [
    ownedModel({ id: 'bad id' }),
    ownedModel({ id: 'x'.repeat(97) }),
    ownedModel({ ownership: 'referenced' }),
    ownedModel({ files: [{ ...ownedModel().files[0], relativePath: 'ggml-org/../escape/m.gguf' }] }),
    ownedModel({ files: [{ ...ownedModel().files[0], path: '/abs/m.gguf' }] }),
    ownedModel({ files: [{ ...ownedModel().files[0], sha256: 'A'.repeat(64) }] }),
    ownedModel({ files: [{ ...ownedModel().files[0], role: 'mmproj' }] }),
    ownedModel({ maxOutputTokens: 32768 }),
    ownedModel({ architecture: 'qwen3moe' }),
    ownedModel({ extra: true }),
    importedModel('relative/x.gguf'),
    importedModel(join(root, 'x.gguf'), { id: 'qwen3.5-4b-q4_k_m' }),
    ownedModel({ id: 'custom-1', source: 'custom', catalogId: 'qwen3.5-4b-q4_k_m' }),
    ownedModel({ catalogId: 'not-in-catalog' }),
    importedModel(join(root, 'x.gguf'), { layout: { blockCount: 0, expertCount: 0, expertUsedCount: 0, expertBytes: 0, nonExpertBytes: 10, kvBytesPerToken: null, provenance: 'local-gguf-header' } }),
  ];
  for (const model of invalid) {
    assert.throws(() => store.upsertModel(model), { code: 'LOCAL_MODEL_INVALID_REQUEST' }, JSON.stringify(model).slice(0, 120));
  }
  await store.upsertModel(importedModel(join(root, 'x.gguf')));
  // Import-time layouts are optional and validated when present.
  await store.upsertModel(importedModel(join(root, 'x.gguf'), {
    layout: { blockCount: 32, expertCount: 0, expertUsedCount: 0, expertBytes: 0, nonExpertBytes: 10, kvBytesPerToken: 32_768, provenance: 'local-gguf-header' },
  }));
  await store.upsertModel(importedModel(join(root, 'x.gguf'), { layout: null }));
});

test('owned files cannot be shared between models', async t => {
  const { store } = await fixture(t);
  await store.upsertModel(ownedModel());
  await assert.rejects(store.upsertModel(ownedModel({ id: 'other', source: 'custom', catalogId: null })), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
});

test('registration, runtimes and backend selection', async t => {
  const { store, root } = await fixture(t);
  await store.upsertModel(ownedModel());
  const registered = await store.setRegistration('qwen3.5-4b-q4_k_m', { recorded: true, endpoint: 'http://127.0.0.1:43210/v1' });
  assert.deepEqual(registered.models[0].registration, { recorded: true, endpoint: 'http://127.0.0.1:43210/v1', recordedAt: NOW });
  await assert.rejects(store.setRegistration('missing', { recorded: false, endpoint: null }), { code: 'LOCAL_MODEL_NOT_FOUND' });
  const runtime = { backend: 'vulkan', build: 'b12774', directory: join(root, 'rt'), manifestSha256: SHA, bytes: 1, installedAt: NOW, devices: null, state: 'ready' };
  await store.upsertRuntime(runtime);
  await store.upsertRuntime({ ...runtime, build: 'b12800' });
  const replaced = await store.upsertRuntime({ ...runtime, state: 'corrupt', devices: [{ name: 'Vulkan0', description: 'GPU', totalBytes: 8, freeBytes: null }] });
  assert.equal(replaced.runtimes.length, 2);
  assert.equal(replaced.runtimes[0].state, 'corrupt');
  assert.throws(() => store.upsertRuntime({ ...runtime, backend: 'opencl' }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  assert.throws(() => store.upsertRuntime({ ...runtime, directory: 'rt' }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  assert.equal((await store.removeRuntime('vulkan', { build: 'b12800' })).runtimes.length, 1);
  assert.equal((await store.setSelectedBackend('vulkan')).selectedBackend, 'vulkan');
  assert.throws(() => store.setSelectedBackend('cuda-11'), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  const removed = await store.removeRuntime('vulkan');
  assert.equal(removed.runtimes.length, 0);
  assert.equal(removed.selectedBackend, null);
  await store.upsertRuntime({ ...runtime, backend: 'cuda-12.4' });
  await store.upsertRuntime(runtime);
  await store.setSelectedBackend('cuda-12.4');
  assert.equal((await store.removeRuntime('cuda-12.4')).selectedBackend, 'vulkan');
});

test('custom entries share the id space and can be promoted atomically', async t => {
  const { store } = await fixture(t);
  const added = await store.addCustomEntry(customEntry());
  assert.equal(added.customEntries[0].createdAt, NOW);
  await assert.rejects(store.addCustomEntry(customEntry()), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  assert.throws(() => store.addCustomEntry(customEntry('qwen3.5-4b-q4_k_m')), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  assert.throws(() => store.addCustomEntry({ ...customEntry('c2'), files: [{ ...customEntry().files[0], name: '../x.gguf' }] }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  await assert.rejects(store.upsertModel(ownedModel({ id: 'custom-model', source: 'custom', catalogId: null })), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  const promoted = await store.promoteCustomEntry('custom-model', ownedModel({ id: 'custom-model', source: 'custom', catalogId: null }));
  assert.equal(promoted.customEntries.length, 0);
  assert.equal(promoted.models[0].id, 'custom-model');
  await store.addCustomEntry(customEntry('later'));
  assert.equal((await store.removeCustomEntry('later')).customEntries.length, 0);
});

test('a registry with an unknown field or duplicate ids is preserved as unreadable', async t => {
  const { store, paths } = await fixture(t);
  await mkdir(paths.root, { recursive: true });
  const doc = { version: 1, revision: 3, selectedBackend: null, models: [ownedModel(), ownedModel()], customEntries: [], runtimes: [] };
  await writeFile(paths.registryFile, JSON.stringify(doc));
  const read = await store.read();
  assert.equal(read.state, 'unreadable');
  await assert.rejects(store.removeModel('qwen3.5-4b-q4_k_m'), { code: 'LOCAL_MODEL_BUSY' });
  assert.deepEqual(JSON.parse(await readFile(paths.registryFile, 'utf8')), doc);
  // Catalog membership is not a read-time condition.
  assert.doesNotThrow(() => validateRegistry({ ...doc, models: [ownedModel({ catalogId: 'removed-in-later-catalog' })] }));
});

test('file identity comes from bigint stat values', async t => {
  const { root } = await fixture(t);
  const file = join(root, 'f.bin');
  await writeFile(file, 'hello');
  const identity = fileIdentity(await stat(file, { bigint: true }));
  assert.equal(identity.size, 5);
  for (const key of ['mtimeNs', 'dev', 'ino']) assert.match(identity[key], /^\d+$/);
  assert.equal(sameIdentity(identity, { ...identity }), true);
  assert.equal(sameIdentity(identity, { ...identity, mtimeNs: '1' }), false);
  const plain = await stat(file);
  assert.throws(() => fileIdentity(plain), TypeError);
});
