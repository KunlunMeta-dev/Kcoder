// Shipped curated model catalog and pinned llama.cpp runtime manifest.
//
// Both JSON files ship inside the ASAR and are validated by hand-written schema
// checks (exact keys, types, digests, sizes, uniqueness). Keep the literal
// `new URL('./…json', import.meta.url)` expressions: the desktop entry-closure
// check discovers packaged data files from them.

import { readFile as nodeReadFile } from 'node:fs/promises';
import { ownedModelRelativePath } from './paths.mjs';

export const LOCAL_MODEL_BACKENDS = Object.freeze(['cpu', 'vulkan', 'cuda-12.4', 'cuda-13.5', 'cuda-12.8', 'rocm-10.0', 'metal']);
export const MODEL_ID_PATTERN = /^[A-Za-z0-9._-]{1,96}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const HF_COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,128}$/;
const CAPABILITY_KEYS = ['text', 'tools', 'vision', 'reasoning', 'structured_output'];

export class CatalogSchemaError extends Error {
  constructor(path, message) {
    super(`LOCAL_MODEL_INVALID_REQUEST: ${path}: ${message}`);
    this.code = 'LOCAL_MODEL_INVALID_REQUEST';
    this.detail = `${path}: ${message}`;
  }
}

function fail(path, message) { throw new CatalogSchemaError(path, message); }

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function exactKeys(value, keys, path, optional = []) {
  if (!isPlainObject(value)) fail(path, 'must be an object');
  for (const key of Object.keys(value)) if (!keys.includes(key) && !optional.includes(key)) fail(path, `unknown key ${key}`);
  for (const key of keys) if (!Object.hasOwn(value, key)) fail(path, `missing key ${key}`);
}

export function string(value, path, { min = 1, max = 256, pattern } = {}) {
  if (typeof value !== 'string' || value.length < min || value.length > max || value.includes('\0')) fail(path, `must be a string of ${min}..${max} characters`);
  if (pattern && !pattern.test(value)) fail(path, 'has an invalid format');
  return value;
}

export function nullableString(value, path, options) {
  return value === null ? null : string(value, path, options);
}

export function positiveSafeInteger(value, path) {
  if (!Number.isSafeInteger(value) || value <= 0) fail(path, 'must be a positive safe integer');
  return value;
}

export function boolean(value, path) {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean');
  return value;
}

export function sha256(value, path) {
  return string(value, path, { min: 64, max: 64, pattern: SHA256_PATTERN });
}

export function validateCapabilities(value, path) {
  exactKeys(value, CAPABILITY_KEYS, path);
  for (const key of CAPABILITY_KEYS) boolean(value[key], `${path}.${key}`);
  return value;
}

function splitRepo(repo, path) {
  string(repo, path, { max: 257 });
  const parts = repo.split('/');
  if (parts.length !== 2) fail(path, 'must be <owner>/<repo>');
  return { owner: parts[0], repo: parts[1] };
}

function validateSource(source, path, { custom }) {
  exactKeys(source, ['kind', 'repo', 'revision'], path);
  if (source.kind !== 'huggingface' && source.kind !== 'modelscope') fail(`${path}.kind`, 'must be huggingface or modelscope');
  splitRepo(source.repo, `${path}.repo`);
  if (source.kind === 'huggingface') string(source.revision, `${path}.revision`, { min: 40, max: 40, pattern: HF_COMMIT_PATTERN });
  else if (custom) string(source.revision, `${path}.revision`, { pattern: BRANCH_PATTERN });
  else if (source.revision !== 'master') fail(`${path}.revision`, 'catalog ModelScope sources track master');
}

function validateFile(file, path, { custom }) {
  exactKeys(file, ['role', 'name', 'size', 'sha256', 'sources'], path);
  if (file.role !== 'model' && file.role !== 'mmproj') fail(`${path}.role`, 'must be model or mmproj');
  string(file.name, `${path}.name`, { max: 512 });
  positiveSafeInteger(file.size, `${path}.size`);
  sha256(file.sha256, `${path}.sha256`);
  if (!Array.isArray(file.sources) || file.sources.length < 1 || file.sources.length > 2) fail(`${path}.sources`, 'must list 1..2 sources');
  const kinds = new Set();
  file.sources.forEach((source, index) => {
    validateSource(source, `${path}.sources[${index}]`, { custom });
    if (kinds.has(source.kind)) fail(`${path}.sources[${index}]`, 'duplicate source kind');
    kinds.add(source.kind);
    try {
      const { owner, repo } = splitRepo(source.repo, `${path}.sources[${index}].repo`);
      ownedModelRelativePath({ owner, repo, file: file.name });
    } catch (error) {
      if (error instanceof CatalogSchemaError) throw error;
      fail(`${path}.name`, 'is not a safe owned model path');
    }
  });
  if (!custom && (!kinds.has('huggingface') || !kinds.has('modelscope'))) fail(`${path}.sources`, 'catalog files need huggingface and modelscope sources');
}

const LAYOUT_KEYS = ['blockCount', 'expertCount', 'expertUsedCount', 'expertBytes', 'nonExpertBytes', 'kvBytesPerToken', 'provenance'];

/**
 * Placement layout of a model file (design §8.4): expert vs non-expert tensor bytes,
 * block count and f16 KV bytes per token, measured from the GGUF header and tensor
 * table. Dense models have expertCount = expertUsedCount = expertBytes = 0.
 */
export function validateLayout(layout, path) {
  exactKeys(layout, LAYOUT_KEYS, path, ['contextLength']);
  if (!Number.isSafeInteger(layout.blockCount) || layout.blockCount < 1 || layout.blockCount > 4096) fail(`${path}.blockCount`, 'must be 1..4096');
  for (const key of ['expertCount', 'expertUsedCount', 'expertBytes']) {
    if (!Number.isSafeInteger(layout[key]) || layout[key] < 0) fail(`${path}.${key}`, 'must be a non-negative safe integer');
  }
  positiveSafeInteger(layout.nonExpertBytes, `${path}.nonExpertBytes`);
  const moe = layout.expertCount > 0;
  if (moe !== (layout.expertBytes > 0) || moe !== (layout.expertUsedCount > 0) || layout.expertUsedCount > layout.expertCount) {
    fail(path, 'expert fields must all be zero (dense) or describe used <= total experts');
  }
  if (layout.kvBytesPerToken !== null) positiveSafeInteger(layout.kvBytesPerToken, `${path}.kvBytesPerToken`);
  if (Object.hasOwn(layout, 'contextLength')) positiveSafeInteger(layout.contextLength, `${path}.contextLength`);
  string(layout.provenance, `${path}.provenance`, { max: 256 });
  return layout;
}

/**
 * Validate one catalog-shaped entry. `custom: true` relaxes fields a URL-added
 * definition cannot know (description, requirements, architecture, parameters).
 */
export function validateCatalogEntry(entry, { path = 'entry', custom = false } = {}) {
  exactKeys(entry, ['id', 'displayName', 'description', 'license', 'architecture', 'parameters', 'quantization',
    'files', 'requirements', 'defaults', 'capabilities', 'toolsVerified'], path, custom ? ['createdAt', 'automaticContext'] : ['layout', 'qualityRank']);
  string(entry.id, `${path}.id`, { max: 96, pattern: MODEL_ID_PATTERN });
  string(entry.displayName, `${path}.displayName`, { max: 128 });
  if (!(custom && entry.description === null)) {
    exactKeys(entry.description, ['zh-CN', 'en'], `${path}.description`);
    string(entry.description['zh-CN'], `${path}.description.zh-CN`, { max: 500 });
    string(entry.description.en, `${path}.description.en`, { max: 500 });
  }
  if (custom) nullableString(entry.license, `${path}.license`, { max: 64 });
  else string(entry.license, `${path}.license`, { max: 64 });
  const architectures = custom ? ['moe', 'dense', null] : ['moe', 'dense'];
  if (!architectures.includes(entry.architecture)) fail(`${path}.architecture`, 'must be moe or dense');
  if (custom) nullableString(entry.parameters, `${path}.parameters`, { max: 32 });
  else string(entry.parameters, `${path}.parameters`, { max: 32 });
  if (custom) nullableString(entry.quantization, `${path}.quantization`, { max: 32 });
  else if (entry.quantization !== 'Q4_K_M') fail(`${path}.quantization`, 'catalog entries are Q4_K_M');
  if (!Array.isArray(entry.files) || entry.files.length < 1 || entry.files.length > 64) fail(`${path}.files`, 'must list 1..64 files');
  const names = new Set();
  let models = 0;
  let mmproj = 0;
  entry.files.forEach((file, index) => {
    validateFile(file, `${path}.files[${index}]`, { custom });
    if (names.has(file.name)) fail(`${path}.files[${index}].name`, 'duplicate file name');
    names.add(file.name);
    if (file.role === 'model') models += 1; else mmproj += 1;
  });
  if (models < 1) fail(`${path}.files`, 'needs at least one model file');
  if (mmproj > 1) fail(`${path}.files`, 'allows at most one mmproj file');
  if (!(custom && entry.requirements === null)) {
    exactKeys(entry.requirements, ['minRamGiB', 'recommendedVramGiB', 'minDiskGiB'], `${path}.requirements`);
    for (const key of ['minRamGiB', 'recommendedVramGiB', 'minDiskGiB']) {
      const value = entry.requirements[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 4096) fail(`${path}.requirements.${key}`, 'must be a positive number of GiB');
    }
  }
  exactKeys(entry.defaults, ['contextTokens', 'maxOutputTokens'], `${path}.defaults`);
  const context = positiveSafeInteger(entry.defaults.contextTokens, `${path}.defaults.contextTokens`);
  const output = positiveSafeInteger(entry.defaults.maxOutputTokens, `${path}.defaults.maxOutputTokens`);
  if (context > 4_194_304) fail(`${path}.defaults.contextTokens`, 'is too large');
  if (output >= context) fail(`${path}.defaults.maxOutputTokens`, 'must be smaller than contextTokens');
  if (Object.hasOwn(entry, 'automaticContext')) boolean(entry.automaticContext, `${path}.automaticContext`);
  validateCapabilities(entry.capabilities, `${path}.capabilities`);
  if (entry.capabilities.vision && mmproj === 0 && !custom) fail(`${path}.capabilities.vision`, 'requires an mmproj file');
  // End-to-end verification is recorded independently of the declared default.
  boolean(entry.toolsVerified, `${path}.toolsVerified`);
  if (Object.hasOwn(entry, 'layout')) {
    validateLayout(entry.layout, `${path}.layout`);
    if ((entry.layout.expertCount > 0) !== (entry.architecture === 'moe')) fail(`${path}.layout`, 'expert fields must match the architecture');
    const modelBytes = entry.files.filter(file => file.role === 'model').reduce((total, file) => total + file.size, 0);
    if (entry.layout.expertBytes + entry.layout.nonExpertBytes > modelBytes) fail(`${path}.layout`, 'tensor bytes exceed the model files');
  }
  if (Object.hasOwn(entry, 'qualityRank') && (!Number.isSafeInteger(entry.qualityRank) || entry.qualityRank < 1 || entry.qualityRank > 256)) {
    fail(`${path}.qualityRank`, 'must be 1..256 (1 = highest quality)');
  }
  return entry;
}

export function validateCatalog(doc) {
  exactKeys(doc, ['version', 'catalogVersion', 'entries'], 'catalog');
  if (doc.version !== 1) fail('catalog.version', 'must be 1');
  string(doc.catalogVersion, 'catalog.catalogVersion', { max: 32, pattern: /^\d{4}-\d{2}-\d{2}\.\d+$/ });
  if (!Array.isArray(doc.entries) || doc.entries.length < 1 || doc.entries.length > 256) fail('catalog.entries', 'must list 1..256 entries');
  const ids = new Set();
  const ranks = new Set();
  doc.entries.forEach((entry, index) => {
    validateCatalogEntry(entry, { path: `catalog.entries[${index}]` });
    if (ids.has(entry.id)) fail(`catalog.entries[${index}].id`, 'duplicate id');
    ids.add(entry.id);
    if (Object.hasOwn(entry, 'qualityRank')) {
      // Recommendation tie-breaks need a strict order.
      if (ranks.has(entry.qualityRank)) fail(`catalog.entries[${index}].qualityRank`, 'duplicate rank');
      ranks.add(entry.qualityRank);
    }
  });
  return doc;
}

const PLATFORMS = ['win32', 'linux', 'darwin'];
const ARCHES = ['x64', 'arm64'];
const BINARY_PATTERN = /^[A-Za-z0-9._-]{1,128}(\/[A-Za-z0-9._-]{1,128}){0,3}$/;
const ASSET_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;

const GFX_PATTERN = /^gfx[0-9a-f]{3,4}$/;

/**
 * ROCm runtimes may list the GPU targets their build was compiled for
 * (`AMDGPU_TARGETS`/`GPU_TARGETS` of the pinned release workflow) together with the
 * source of that list. Both keys are present together and only on ROCm backends.
 */
function validateGpuTargets(runtime, path) {
  const hasTargets = Object.hasOwn(runtime, 'gpuTargets');
  if (hasTargets !== Object.hasOwn(runtime, 'gpuTargetsSource')) fail(`${path}.gpuTargets`, 'requires gpuTargetsSource');
  if (!hasTargets) return;
  if (!runtime.backend.startsWith('rocm-')) fail(`${path}.gpuTargets`, 'is only valid for ROCm backends');
  if (!Array.isArray(runtime.gpuTargets) || runtime.gpuTargets.length < 1 || runtime.gpuTargets.length > 64) fail(`${path}.gpuTargets`, 'must list 1..64 targets');
  runtime.gpuTargets.forEach((target, index) => string(target, `${path}.gpuTargets[${index}]`, { max: 8, pattern: GFX_PATTERN }));
  if (new Set(runtime.gpuTargets).size !== runtime.gpuTargets.length) fail(`${path}.gpuTargets`, 'duplicate target');
  string(runtime.gpuTargetsSource, `${path}.gpuTargetsSource`, { max: 512, pattern: /^https:\/\/[^\s]+$/ });
}

export function validateRuntimeManifest(doc) {
  exactKeys(doc, ['version', 'build', 'semver', 'githubBase', 'license', 'runtimes'], 'manifest');
  if (doc.version !== 1) fail('manifest.version', 'must be 1');
  string(doc.build, 'manifest.build', { max: 16, pattern: /^b\d{1,8}$/ });
  string(doc.semver, 'manifest.semver', { max: 32, pattern: /^v\d+\.\d+\.\d+$/ });
  string(doc.githubBase, 'manifest.githubBase', { max: 512 });
  let base;
  try { base = new URL(doc.githubBase); } catch { fail('manifest.githubBase', 'must be a URL'); }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || doc.githubBase.endsWith('/')) {
    fail('manifest.githubBase', 'must be an https base URL without credentials, query, fragment or trailing slash');
  }
  string(doc.license, 'manifest.license', { max: 64 });
  if (!Array.isArray(doc.runtimes) || doc.runtimes.length < 1 || doc.runtimes.length > 64) fail('manifest.runtimes', 'must list 1..64 runtimes');
  const keys = new Set();
  const assetNames = new Set();
  doc.runtimes.forEach((runtime, index) => {
    const path = `manifest.runtimes[${index}]`;
    exactKeys(runtime, ['platform', 'arch', 'backend', 'label', 'binary', 'experimental', 'requirement', 'minCudaVersion', 'assets'], path, ['gpuTargets', 'gpuTargetsSource']);
    if (!PLATFORMS.includes(runtime.platform)) fail(`${path}.platform`, 'is not supported');
    if (!ARCHES.includes(runtime.arch)) fail(`${path}.arch`, 'is not supported');
    if (!LOCAL_MODEL_BACKENDS.includes(runtime.backend)) fail(`${path}.backend`, 'is not a known backend');
    string(runtime.label, `${path}.label`, { max: 64 });
    string(runtime.binary, `${path}.binary`, { max: 512, pattern: BINARY_PATTERN });
    if (runtime.binary.split('/').some(part => part === '.' || part === '..')) fail(`${path}.binary`, 'must stay inside the runtime');
    boolean(runtime.experimental, `${path}.experimental`);
    nullableString(runtime.requirement, `${path}.requirement`, { max: 64, pattern: /^[a-z0-9.-]+$/ });
    const cuda = runtime.backend.startsWith('cuda-');
    if (cuda) {
      string(runtime.minCudaVersion, `${path}.minCudaVersion`, { max: 16, pattern: /^\d+\.\d+$/ });
      if (`cuda-${runtime.minCudaVersion}` !== runtime.backend) fail(`${path}.minCudaVersion`, 'must match the backend');
    } else if (runtime.minCudaVersion !== null) fail(`${path}.minCudaVersion`, 'is only valid for CUDA backends');
    validateGpuTargets(runtime, path);
    const key = `${runtime.platform}/${runtime.arch}/${runtime.backend}`;
    if (keys.has(key)) fail(path, 'duplicate platform/arch/backend');
    keys.add(key);
    if (!Array.isArray(runtime.assets) || runtime.assets.length < 1 || runtime.assets.length > 4) fail(`${path}.assets`, 'must list 1..4 assets');
    runtime.assets.forEach((asset, assetIndex) => {
      const assetPath = `${path}.assets[${assetIndex}]`;
      exactKeys(asset, ['name', 'size', 'sha256', 'format'], assetPath);
      string(asset.name, `${assetPath}.name`, { max: 200, pattern: ASSET_PATTERN });
      positiveSafeInteger(asset.size, `${assetPath}.size`);
      sha256(asset.sha256, `${assetPath}.sha256`);
      if (asset.format !== 'zip' && asset.format !== 'tar.gz') fail(`${assetPath}.format`, 'must be zip or tar.gz');
      if (!asset.name.endsWith(asset.format === 'zip' ? '.zip' : '.tar.gz')) fail(`${assetPath}.name`, 'does not match its format');
      if (assetNames.has(asset.name)) fail(`${assetPath}.name`, 'duplicate asset');
      assetNames.add(asset.name);
    });
  });
  return doc;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

let catalogPromise = null;
let manifestPromise = null;

/** Load and validate the shipped catalog once per process (deep-frozen). */
export function loadCatalog({ readFile = nodeReadFile } = {}) {
  const load = async () => deepFreeze(validateCatalog(JSON.parse(await readFile(new URL('./catalog.v1.json', import.meta.url), 'utf8'))));
  if (readFile !== nodeReadFile) return load();
  catalogPromise ??= load().catch(error => { catalogPromise = null; throw error; });
  return catalogPromise;
}

/** Load and validate the shipped runtime manifest once per process (deep-frozen). */
export function loadRuntimeManifest({ readFile = nodeReadFile } = {}) {
  const load = async () => deepFreeze(validateRuntimeManifest(JSON.parse(await readFile(new URL('./runtime-manifest.v1.json', import.meta.url), 'utf8'))));
  if (readFile !== nodeReadFile) return load();
  manifestPromise ??= load().catch(error => { manifestPromise = null; throw error; });
  return manifestPromise;
}

/** Runtime options of `manifest` for one platform/arch, in manifest order. */
export function selectRuntimeOptions(manifest, { platform, arch }) {
  return manifest.runtimes
    .filter(runtime => runtime.platform === platform && runtime.arch === arch)
    .map(runtime => ({
      backend: runtime.backend,
      label: runtime.label,
      build: manifest.build,
      binary: runtime.binary,
      experimental: runtime.experimental,
      requirement: runtime.requirement,
      minCudaVersion: runtime.minCudaVersion,
      gpuTargets: runtime.gpuTargets ? [...runtime.gpuTargets] : null,
      assets: runtime.assets.map(asset => ({ ...asset })),
      totalBytes: runtime.assets.reduce((sum, asset) => sum + asset.size, 0),
    }));
}

/** Async convenience over the shipped manifest; `manifest` may be injected. */
export async function runtimeOptionsFor({ platform = process.platform, arch = process.arch, manifest } = {}) {
  return selectRuntimeOptions(manifest ?? await loadRuntimeManifest(), { platform, arch });
}

/** Sum of an entry's file sizes. */
export function entryTotalBytes(entry) {
  return entry.files.reduce((sum, file) => sum + file.size, 0);
}
