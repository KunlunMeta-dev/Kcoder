// `<desktopRoot>/local-models/registry.json`: authoritative record of downloaded,
// imported and custom models, installed runtimes and the selected backend.
//
// Read-time validation is structural only (a catalog entry disappearing in a later
// app version must not make the registry unreadable). Write helpers additionally
// reserve catalog ids for catalog-sourced models.

import * as nodeFs from 'node:fs/promises';
import { createJsonStore } from './json-store.mjs';
import {
  LOCAL_MODEL_BACKENDS, MODEL_ID_PATTERN, boolean, exactKeys, isPlainObject, nullableString,
  sha256, string, validateCapabilities, validateCatalogEntry, validateLayout, validateRuntimeManifest,
} from './catalog.mjs';
import { GITHUB_RELEASE_BASE } from './download-sources.mjs';
import { isOwnedRelativePath, localModelError, pathModuleFor } from './paths.mjs';
import { validateLaunchOptions } from './launch-args.mjs';

const MAX_MODELS = 512;
const MAX_CUSTOM_ENTRIES = 256;
const MAX_RUNTIMES = 32;
const MAX_FILES = 64;
const DECIMAL = /^(0|[1-9][0-9]{0,39})$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

function invalid(detail) {
  return localModelError('LOCAL_MODEL_INVALID_REQUEST', detail);
}

export function defaultRegistry() {
  return { version: 1, revision: 0, selectedBackend: null, models: [], customEntries: [], runtimes: [] };
}

function isoTime(value, path) {
  string(value, path, { max: 40, pattern: ISO_PATTERN });
  if (Number.isNaN(Date.parse(value))) throw invalid(`${path} is not a timestamp`);
  return value;
}

function nullableIso(value, path) {
  return value === null ? null : isoTime(value, path);
}

function nonNegativeInteger(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${path} must be a non-negative integer`);
  return value;
}

function nullableNonNegativeInteger(value, path) {
  return value === null ? null : nonNegativeInteger(value, path);
}

/**
 * File identity from `fs.stat(path, { bigint: true })`. On Windows `dev` is the
 * volume serial number and `ino` the file index. `mtimeNs`, `dev` and `ino` are
 * decimal strings so 64-bit values survive JSON.
 */
export function fileIdentity(stat) {
  if (!stat || typeof stat.size !== 'bigint' || typeof stat.mtimeNs !== 'bigint') {
    throw new TypeError('fileIdentity requires fs.stat(path, { bigint: true })');
  }
  const size = Number(stat.size);
  if (!Number.isSafeInteger(size)) throw new RangeError('file size exceeds the safe integer range');
  return { size, mtimeNs: stat.mtimeNs.toString(), dev: stat.dev.toString(), ino: stat.ino.toString() };
}

/** True when two identities name the same unchanged file. */
export function sameIdentity(a, b) {
  return Boolean(a && b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.dev === b.dev && a.ino === b.ino;
}

function validateIdentity(identity, path) {
  exactKeys(identity, ['size', 'mtimeNs', 'dev', 'ino'], path);
  nonNegativeInteger(identity.size, `${path}.size`);
  for (const key of ['mtimeNs', 'dev', 'ino']) string(identity[key], `${path}.${key}`, { max: 40, pattern: DECIMAL });
}

function validateModelFile(file, path, { ownership, platform }) {
  exactKeys(file, ['role', 'name', 'relativePath', 'path', 'size', 'sha256', 'identity', 'verifiedAt'], path);
  if (file.role !== 'model' && file.role !== 'mmproj') throw invalid(`${path}.role is invalid`);
  string(file.name, `${path}.name`, { max: 255 });
  if (/[\\/]/.test(file.name)) throw invalid(`${path}.name must be a file name`);
  if (ownership === 'owned') {
    if (!isOwnedRelativePath(file.relativePath)) throw invalid(`${path}.relativePath is unsafe`);
    if (file.path !== null) throw invalid(`${path}.path must be null for owned files`);
  } else {
    if (file.relativePath !== null) throw invalid(`${path}.relativePath must be null for referenced files`);
    string(file.path, `${path}.path`, { max: 4096 });
    if (!pathModuleFor(platform).isAbsolute(file.path)) throw invalid(`${path}.path must be absolute`);
  }
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw invalid(`${path}.size must be positive`);
  sha256(file.sha256, `${path}.sha256`);
  validateIdentity(file.identity, `${path}.identity`);
  isoTime(file.verifiedAt, `${path}.verifiedAt`);
}

const MODEL_KEYS = ['id', 'source', 'catalogId', 'displayName', 'ownership', 'files', 'origin', 'capabilities',
  'contextTokens', 'maxOutputTokens', 'architecture', 'quantization', 'license', 'registration', 'createdAt'];

export function validateModel(model, { path = 'model', platform = process.platform } = {}) {
  // `layout` is optional: measured once from the GGUF header at the import/download
  // boundary for non-catalog models (catalog models use the catalog layout).
  exactKeys(model, MODEL_KEYS, path, ['layout', 'automaticContext', 'launchOptions']);
  if (Object.hasOwn(model, 'layout') && model.layout !== null) validateLayout(model.layout, `${path}.layout`);
  if (Object.hasOwn(model, 'automaticContext')) boolean(model.automaticContext, `${path}.automaticContext`);
  if (Object.hasOwn(model, 'launchOptions')) validateLaunchOptions(model.launchOptions);
  string(model.id, `${path}.id`, { max: 96, pattern: MODEL_ID_PATTERN });
  if (!['catalog', 'custom', 'imported'].includes(model.source)) throw invalid(`${path}.source is invalid`);
  if (model.source === 'catalog') string(model.catalogId, `${path}.catalogId`, { max: 96, pattern: MODEL_ID_PATTERN });
  else if (model.catalogId !== null) throw invalid(`${path}.catalogId must be null`);
  string(model.displayName, `${path}.displayName`, { max: 128 });
  const expectedOwnership = model.source === 'imported' ? 'referenced' : 'owned';
  if (model.ownership !== expectedOwnership) throw invalid(`${path}.ownership must be ${expectedOwnership}`);
  if (!Array.isArray(model.files) || model.files.length < 1 || model.files.length > MAX_FILES) throw invalid(`${path}.files is invalid`);
  let models = 0;
  let mmproj = 0;
  const names = new Set();
  model.files.forEach((file, index) => {
    validateModelFile(file, `${path}.files[${index}]`, { ownership: model.ownership, platform });
    const key = file.relativePath ?? file.path;
    if (names.has(key)) throw invalid(`${path}.files has duplicate paths`);
    names.add(key);
    if (file.role === 'model') models += 1; else mmproj += 1;
  });
  if (models < 1 || mmproj > 1) throw invalid(`${path}.files needs one or more model files and at most one mmproj`);
  if (model.origin !== null) {
    exactKeys(model.origin, ['kind', 'repo', 'revision'], `${path}.origin`);
    if (!['huggingface', 'modelscope', 'local'].includes(model.origin.kind)) throw invalid(`${path}.origin.kind is invalid`);
    nullableString(model.origin.repo, `${path}.origin.repo`, { max: 257 });
    nullableString(model.origin.revision, `${path}.origin.revision`, { max: 128 });
  }
  validateCapabilities(model.capabilities, `${path}.capabilities`);
  if (!Number.isSafeInteger(model.contextTokens) || model.contextTokens < 512 || model.contextTokens > 4_194_304) throw invalid(`${path}.contextTokens is invalid`);
  if (!Number.isSafeInteger(model.maxOutputTokens) || model.maxOutputTokens < 1 || model.maxOutputTokens >= model.contextTokens) {
    throw invalid(`${path}.maxOutputTokens must be positive and smaller than contextTokens`);
  }
  if (model.architecture !== null && model.architecture !== 'moe' && model.architecture !== 'dense') throw invalid(`${path}.architecture is invalid`);
  nullableString(model.quantization, `${path}.quantization`, { max: 32 });
  nullableString(model.license, `${path}.license`, { max: 64 });
  exactKeys(model.registration, ['recorded', 'endpoint', 'recordedAt'], `${path}.registration`);
  boolean(model.registration.recorded, `${path}.registration.recorded`);
  nullableString(model.registration.endpoint, `${path}.registration.endpoint`, { max: 256 });
  nullableIso(model.registration.recordedAt, `${path}.registration.recordedAt`);
  isoTime(model.createdAt, `${path}.createdAt`);
  return model;
}

export function validateRuntime(runtime, { path = 'runtime', platform = process.platform } = {}) {
  exactKeys(runtime, ['backend', 'build', 'directory', 'manifestSha256', 'bytes', 'installedAt', 'devices', 'state'], path, ['active', 'release']);
  if (!LOCAL_MODEL_BACKENDS.includes(runtime.backend)) throw invalid(`${path}.backend is invalid`);
  string(runtime.build, `${path}.build`, { max: 16, pattern: /^b\d{1,8}$/ });
  string(runtime.directory, `${path}.directory`, { max: 4096 });
  if (!pathModuleFor(platform).isAbsolute(runtime.directory)) throw invalid(`${path}.directory must be absolute`);
  sha256(runtime.manifestSha256, `${path}.manifestSha256`);
  nonNegativeInteger(runtime.bytes, `${path}.bytes`);
  isoTime(runtime.installedAt, `${path}.installedAt`);
  if (runtime.devices !== null) {
    if (!Array.isArray(runtime.devices) || runtime.devices.length > 16) throw invalid(`${path}.devices is invalid`);
    runtime.devices.forEach((device, index) => {
      const devicePath = `${path}.devices[${index}]`;
      exactKeys(device, ['name', 'description', 'totalBytes', 'freeBytes'], devicePath);
      string(device.name, `${devicePath}.name`, { max: 128 });
      string(device.description, `${devicePath}.description`, { min: 0, max: 256 });
      nullableNonNegativeInteger(device.totalBytes, `${devicePath}.totalBytes`);
      nullableNonNegativeInteger(device.freeBytes, `${devicePath}.freeBytes`);
    });
  }
  if (runtime.state !== 'ready' && runtime.state !== 'corrupt') throw invalid(`${path}.state is invalid`);
  if (Object.hasOwn(runtime, 'active')) boolean(runtime.active, `${path}.active`);
  if (Object.hasOwn(runtime, 'release')) {
    const release = validateRuntimeManifest(runtime.release);
    const variant = release.runtimes[0];
    if (release.build !== runtime.build || release.githubBase !== GITHUB_RELEASE_BASE || release.runtimes.length !== 1
        || variant.platform !== platform || variant.backend !== runtime.backend) throw invalid(`${path}.release does not match the installed runtime`);
  }
  return runtime;
}

function validateCustomEntry(entry, path) {
  validateCatalogEntry(entry, { path, custom: true });
  isoTime(entry.createdAt, `${path}.createdAt`);
  return entry;
}

/** Structural validation of a whole registry document. */
export function validateRegistry(doc, { platform = process.platform } = {}) {
  exactKeys(doc, ['version', 'revision', 'selectedBackend', 'models', 'customEntries', 'runtimes'], 'registry');
  if (doc.version !== 1) throw invalid('registry.version must be 1');
  nonNegativeInteger(doc.revision, 'registry.revision');
  if (doc.selectedBackend !== null && !LOCAL_MODEL_BACKENDS.includes(doc.selectedBackend)) throw invalid('registry.selectedBackend is invalid');
  if (!Array.isArray(doc.models) || doc.models.length > MAX_MODELS) throw invalid('registry.models is invalid');
  if (!Array.isArray(doc.customEntries) || doc.customEntries.length > MAX_CUSTOM_ENTRIES) throw invalid('registry.customEntries is invalid');
  if (!Array.isArray(doc.runtimes) || doc.runtimes.length > MAX_RUNTIMES) throw invalid('registry.runtimes is invalid');
  const ids = new Set();
  const ownedPaths = new Set();
  doc.models.forEach((model, index) => {
    validateModel(model, { path: `registry.models[${index}]`, platform });
    if (ids.has(model.id)) throw invalid(`registry.models[${index}].id is duplicated`);
    ids.add(model.id);
    for (const file of model.files) {
      if (file.relativePath === null) continue;
      if (ownedPaths.has(file.relativePath)) throw invalid(`registry.models[${index}] shares an owned file with another model`);
      ownedPaths.add(file.relativePath);
    }
  });
  doc.customEntries.forEach((entry, index) => {
    validateCustomEntry(entry, `registry.customEntries[${index}]`);
    if (ids.has(entry.id)) throw invalid(`registry.customEntries[${index}].id collides with another model`);
    ids.add(entry.id);
  });
  const runtimeKeys = new Set();
  const activeBackends = new Set();
  doc.runtimes.forEach((runtime, index) => {
    validateRuntime(runtime, { path: `registry.runtimes[${index}]`, platform });
    if (runtime.active) {
      if (activeBackends.has(runtime.backend)) throw invalid('multiple active runtime builds for a backend');
      activeBackends.add(runtime.backend);
    }
    const key = `${runtime.build}-${runtime.backend}`;
    if (runtimeKeys.has(key)) throw invalid(`registry.runtimes[${index}] is duplicated`);
    runtimeKeys.add(key);
  });
  return doc;
}

/**
 * @param {object} options
 * @param {ReturnType<import('./paths.mjs').localModelPaths>} options.paths
 * @param {Iterable<string>} [options.catalogIds] ids reserved for catalog-sourced models.
 */
export function createRegistryStore({ paths, catalogIds = [], fs = nodeFs, isPidAlive, now, hostname, clock = () => new Date() } = {}) {
  const platform = paths.platform ?? process.platform;
  const reserved = new Set(catalogIds);
  const store = createJsonStore({
    file: paths.registryFile,
    lockFile: paths.registryLock,
    version: 1,
    defaults: defaultRegistry,
    validate: doc => validateRegistry(doc, { platform }),
    fs,
    platform,
    ...(isPidAlive ? { isPidAlive } : {}),
    ...(now ? { now } : {}),
    ...(hostname ? { hostname } : {}),
  });

  /** { state: 'absent'|'ok'|'unreadable', reason, registry|null } */
  async function read() {
    const { state, reason, doc } = await store.read();
    return { state, reason, registry: doc };
  }

  /** `fn(clone)` returns the next document or undefined (no write). */
  function update(fn, options) {
    return store.update(fn, options);
  }

  function checkReserved(id, source) {
    if (source !== 'catalog' && reserved.has(id)) throw invalid(`model id ${id} is reserved by the catalog`);
  }

  function upsertModel(model) {
    if (!isPlainObject(model)) throw invalid('model must be an object');
    validateModel(model, { platform });
    checkReserved(model.id, model.source);
    if (model.source === 'catalog' && reserved.size > 0 && !reserved.has(model.catalogId)) throw invalid('unknown catalog entry');
    return update(doc => {
      if (doc.customEntries.some(entry => entry.id === model.id)) throw invalid('model id collides with a custom entry');
      const index = doc.models.findIndex(item => item.id === model.id);
      if (index >= 0) doc.models[index] = structuredClone(model);
      else doc.models.push(structuredClone(model));
      return doc;
    });
  }

  /** Atomically replace a custom entry with its downloaded model. */
  function promoteCustomEntry(entryId, model) {
    validateModel(model, { platform });
    if (model.id !== entryId || model.source !== 'custom') throw invalid('promoted model must keep the custom entry id');
    return update(doc => {
      const index = doc.customEntries.findIndex(entry => entry.id === entryId);
      if (index < 0) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'custom entry not found');
      if (doc.models.some(item => item.id === model.id)) throw invalid('model id already registered');
      doc.customEntries.splice(index, 1);
      doc.models.push(structuredClone(model));
      return doc;
    });
  }

  function removeModel(id) {
    return update(doc => {
      const next = doc.models.filter(model => model.id !== id);
      if (next.length === doc.models.length) return undefined;
      return { ...doc, models: next };
    });
  }

  /** Record `{ recorded, endpoint, recordedAt }`; recordedAt defaults to now. */
  function setRegistration(id, record) {
    exactKeys(record, ['recorded', 'endpoint'], 'registration', ['recordedAt']);
    boolean(record.recorded, 'registration.recorded');
    nullableString(record.endpoint, 'registration.endpoint', { max: 256 });
    const registration = {
      recorded: record.recorded,
      endpoint: record.endpoint,
      recordedAt: record.recordedAt === undefined ? clock().toISOString() : nullableIso(record.recordedAt, 'registration.recordedAt'),
    };
    return update(doc => {
      const model = doc.models.find(item => item.id === id);
      if (!model) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model not found');
      model.registration = registration;
      return doc;
    });
  }

  function upsertRuntime(runtime, { activate = false } = {}) {
    validateRuntime(runtime, { platform });
    return update(doc => {
      const index = doc.runtimes.findIndex(item => item.backend === runtime.backend && item.build === runtime.build);
      if (index >= 0) doc.runtimes[index] = structuredClone(runtime);
      else doc.runtimes.push(structuredClone(runtime));
      if (activate) activateBuild(doc, runtime.backend, runtime.build);
      return doc;
    });
  }

  function activateBuild(doc, backend, build, expectedHash) {
    const selected = doc.runtimes.find(item => item.backend === backend && item.build === build);
    if (!selected || selected.state !== 'ready' || (expectedHash !== undefined && selected.manifestSha256 !== expectedHash)) {
      throw localModelError('LOCAL_MODEL_RUNTIME_MISSING', backend);
    }
    for (const item of doc.runtimes) {
      if (item.backend !== backend) continue;
      if (item === selected) item.active = true;
      else delete item.active;
    }
  }

  function selectRuntimeBuild(backend, build, expectedHash) {
    return update(doc => { activateBuild(doc, backend, build, expectedHash); return doc; });
  }

  /** Remove runtime records of `backend` (only `build` when given). Never touches disk. */
  function removeRuntime(backend, { build } = {}) {
    return update(doc => {
      const next = doc.runtimes.filter(item => !(item.backend === backend && (build === undefined || item.build === build)));
      if (next.length === doc.runtimes.length) return undefined;
      const selectedBackend = doc.selectedBackend === backend && !next.some(item => item.backend === backend && item.state === 'ready')
        ? next.find(item => item.state === 'ready')?.backend ?? null : doc.selectedBackend;
      return { ...doc, selectedBackend, runtimes: next };
    });
  }

  function setSelectedBackend(backend) {
    if (backend !== null && !LOCAL_MODEL_BACKENDS.includes(backend)) throw invalid('backend is invalid');
    return update(doc => (doc.selectedBackend === backend ? undefined : { ...doc, selectedBackend: backend }));
  }

  /** Add a URL-defined, not yet downloaded entry; `createdAt` defaults to now. */
  function addCustomEntry(entry, { expectedRevision } = {}) {
    const value = { ...entry, createdAt: entry?.createdAt ?? clock().toISOString() };
    validateCustomEntry(value, 'customEntry');
    checkReserved(value.id, 'custom');
    return update(doc => {
      if (doc.models.some(model => model.id === value.id) || doc.customEntries.some(item => item.id === value.id)) {
        throw invalid('model id is already used');
      }
      doc.customEntries.push(structuredClone(value));
      return doc;
    }, { expectedRevision });
  }

  function removeCustomEntry(id) {
    return update(doc => {
      const next = doc.customEntries.filter(entry => entry.id !== id);
      if (next.length === doc.customEntries.length) return undefined;
      return { ...doc, customEntries: next };
    });
  }

  return {
    read, update, upsertModel, promoteCustomEntry, removeModel, setRegistration, upsertRuntime, removeRuntime, selectRuntimeBuild,
    setSelectedBackend, addCustomEntry, removeCustomEntry, status: store.status,
  };
}
