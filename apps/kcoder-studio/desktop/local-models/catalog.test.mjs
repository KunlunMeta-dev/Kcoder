import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  entryTotalBytes, loadCatalog, loadRuntimeManifest, runtimeOptionsFor, selectRuntimeOptions, validateCatalog, validateRuntimeManifest,
} from './catalog.mjs';

async function raw(name) {
  return JSON.parse(await readFile(new URL(`./${name}`, import.meta.url), 'utf8'));
}

test('the shipped catalog validates and pins the four ggml-org Q4_K_M entries', async () => {
  const catalog = await loadCatalog();
  assert.equal(catalog.catalogVersion, '2026-11-27.1');
  assert.deepEqual(catalog.entries.map(entry => entry.id), [
    'qwen3.6-35b-a3b-q4_k_m', 'qwen3-coder-30b-a3b-instruct-q4_k_m', 'qwen3.5-4b-q4_k_m', 'qwen3.8-27b-q4_k_m',
  ]);
  for (const entry of catalog.entries) {
    assert.equal(entry.toolsVerified, false);
    assert.equal(entry.capabilities.tools, true);
    assert.equal(entry.license, 'Apache-2.0');
    const hasMmproj = entry.files.some(file => file.role === 'mmproj');
    assert.equal(entry.capabilities.vision, hasMmproj, entry.id);
    for (const file of entry.files) {
      assert.deepEqual(file.sources.map(source => source.kind), ['huggingface', 'modelscope']);
      assert.equal(file.sources[0].repo, file.sources[1].repo);
    }
  }
  const coder = catalog.entries[1];
  assert.equal(coder.files.length, 1);
  assert.equal(coder.capabilities.reasoning, false);
  assert.equal(entryTotalBytes(catalog.entries[2]), 3032091584 + 366894560);
  assert.ok(Object.isFrozen(catalog.entries[0].files[0]));
  assert.equal(await loadCatalog(), catalog);
});

test('the shipped runtime manifest validates', async () => {
  const manifest = await loadRuntimeManifest();
  assert.equal(manifest.build, 'b12774');
  assert.equal(manifest.semver, 'v1.1.0');
  assert.equal(manifest.githubBase, 'https://github.com/ggml-org/llama.cpp/releases/download');
});

function mutate(doc, change) {
  const copy = structuredClone(doc);
  change(copy);
  return copy;
}

test('catalog schema rejects bad digests, duplicates and unknown keys', async () => {
  const doc = await raw('catalog.v1.json');
  const broken = [
    copy => { copy.entries[0].files[0].sha256 = 'F'.repeat(64); },
    copy => { copy.entries[0].files[0].sha256 = 'abc'; },
    copy => { copy.entries[1].id = copy.entries[0].id; },
    copy => { copy.entries[0].unexpected = true; },
    copy => { copy.entries[0].files[0].size = 0; },
    copy => { copy.entries[0].files[0].size = 2 ** 53; },
    copy => { copy.entries[0].files[0].sources[0].revision = 'main'; },
    copy => { copy.entries[0].files[0].sources[1].revision = 'v1'; },
    copy => { copy.entries[0].files[0].sources.pop(); },
    copy => { copy.entries[0].files[0].name = '../escape.gguf'; },
    copy => { copy.entries[0].capabilities.tools = 'true'; },
    copy => { copy.entries[0].toolsVerified = 'false'; },
    copy => { delete copy.entries[0].toolsVerified; },
    copy => { copy.entries[1].capabilities.vision = true; },
    copy => { copy.entries[0].defaults.maxOutputTokens = copy.entries[0].defaults.contextTokens; },
    copy => { copy.entries[0].architecture = 'hybrid'; },
    copy => { copy.entries[0].files.push({ ...copy.entries[0].files[1], name: 'mmproj-2.gguf' }); },
    copy => { delete copy.entries[0].description.en; },
    copy => { copy.version = 2; },
    copy => { copy.entries[0].qualityRank = copy.entries[1].qualityRank; },
    copy => { copy.entries[0].qualityRank = 0; },
    copy => { copy.entries[0].layout.extra = 1; },
    copy => { copy.entries[0].layout.expertUsedCount = 0; },
    copy => { copy.entries[0].layout.expertUsedCount = copy.entries[0].layout.expertCount + 1; },
    copy => { copy.entries[2].layout.expertCount = 8; },
    copy => { copy.entries[0].layout.expertBytes = copy.entries[0].files[0].size; },
    copy => { copy.entries[0].layout.kvBytesPerToken = 0; },
  ];
  for (const change of broken) assert.throws(() => validateCatalog(mutate(doc, change)), { code: 'LOCAL_MODEL_INVALID_REQUEST' }, change.toString());
});

const rocmOf = copy => copy.runtimes.find(runtime => runtime.backend.startsWith('rocm-'));

test('manifest schema rejects bad digests, unknown backends and inconsistent assets', async () => {
  const doc = await raw('runtime-manifest.v1.json');
  const broken = [
    copy => { copy.runtimes[0].backend = 'opencl'; },
    copy => { copy.runtimes[0].assets[0].sha256 = '0'.repeat(63); },
    copy => { copy.runtimes[0].assets[0].format = 'tar.gz'; },
    copy => { copy.runtimes[1].assets[0].name = copy.runtimes[0].assets[0].name; },
    copy => { copy.runtimes.push(structuredClone(copy.runtimes[0])); },
    copy => { copy.runtimes[2].minCudaVersion = '12.8'; },
    copy => { copy.runtimes[0].minCudaVersion = '12.4'; },
    copy => { copy.runtimes[0].binary = '../llama-server'; },
    copy => { copy.runtimes[0].platform = 'freebsd'; },
    copy => { copy.githubBase = 'http://github.com/ggml-org/llama.cpp/releases/download'; },
    copy => { copy.githubBase = 'https://github.com/ggml-org/llama.cpp/releases/download/'; },
    copy => { copy.build = 'latest'; },
    copy => { copy.runtimes[0].extra = 1; },
    // ROCm gpuTargets: only on ROCm, together with a source, well-formed and unique.
    copy => { copy.runtimes[0].gpuTargets = ['gfx1100']; copy.runtimes[0].gpuTargetsSource = 'https://example.invalid'; },
    copy => { delete rocmOf(copy).gpuTargetsSource; },
    copy => { rocmOf(copy).gpuTargets = ['gfx1100', 'gfx1100']; },
    copy => { rocmOf(copy).gpuTargets = ['navi31']; },
    copy => { rocmOf(copy).gpuTargets = []; },
    copy => { rocmOf(copy).gpuTargetsSource = 'http://example.invalid'; },
  ];
  for (const change of broken) assert.throws(() => validateRuntimeManifest(mutate(doc, change)), { code: 'LOCAL_MODEL_INVALID_REQUEST' }, change.toString());
});

test('runtime options per platform and architecture', async () => {
  const backends = async (platform, arch) => (await runtimeOptionsFor({ platform, arch })).map(option => option.backend);
  assert.deepEqual(await backends('win32', 'x64'), ['cpu', 'vulkan', 'cuda-12.4', 'cuda-13.5', 'rocm-10.0']);
  assert.deepEqual(await backends('linux', 'x64'), ['cpu', 'vulkan', 'cuda-12.8', 'rocm-10.0']);
  assert.deepEqual(await backends('darwin', 'arm64'), ['metal']);
  assert.deepEqual(await backends('darwin', 'x64'), ['metal']);
  assert.deepEqual(await backends('linux', 'arm64'), []);
  assert.deepEqual(await backends('win32', 'arm64'), []);
  const win = await runtimeOptionsFor({ platform: 'win32', arch: 'x64' });
  const cuda = win.find(option => option.backend === 'cuda-12.4');
  assert.equal(cuda.assets.length, 2);
  assert.equal(cuda.totalBytes, 357985904 + 391443627);
  assert.equal(cuda.minCudaVersion, '12.4');
  assert.equal(cuda.binary, 'llama-server.exe');
  const rocm = win.find(option => option.backend === 'rocm-10.0');
  assert.equal(rocm.experimental, true);
  assert.equal(rocm.requirement, 'amd-rocm-gpu');
  assert.equal(rocm.gpuTargets.length, 20);
  assert.equal(cuda.gpuTargets, null);
  const linux = selectRuntimeOptions(await loadRuntimeManifest(), { platform: 'linux', arch: 'x64' });
  assert.equal(linux.find(option => option.backend === 'cuda-12.8').requirement, 'system-cuda-12');
  assert.equal(linux.find(option => option.backend === 'vulkan').requirement, 'system-vulkan');
  assert.equal(linux[0].binary, 'llama-b12774/llama-server');
  const macX64 = await runtimeOptionsFor({ platform: 'darwin', arch: 'x64' });
  assert.equal(macX64[0].experimental, true);
});

test('loading with an injected reader validates instead of trusting the file', async () => {
  const text = JSON.stringify(mutate(await raw('catalog.v1.json'), copy => { copy.entries[0].files[0].sha256 = 'nope'; }));
  await assert.rejects(loadCatalog({ readFile: async () => text }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
});
