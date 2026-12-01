// `<desktopRoot>/local-models/settings.json`: host-local settings of the local models
// feature (never written to the target profile). Locking, CAS and atomic writes
// come from json-store.mjs.
//
// `modelsDirectory: null` means the default has not been pinned yet; the effective
// directory is then `paths.defaultModelsDir` with origin 'default'. The first download
// or import pins it (`pinDefault`) so later cache-root migrations never silently move
// where models live.

import * as nodeFs from 'node:fs/promises';
import { createJsonStore } from './json-store.mjs';
import { exactKeys, isPlainObject } from './catalog.mjs';
import { isOwnedRelativePath, localModelError, pathModuleFor } from './paths.mjs';

export const DOWNLOAD_SOURCES = Object.freeze(['auto', 'huggingface', 'modelscope']);
export const IDLE_UNLOAD_MINUTES = Object.freeze([0, 5, 15, 30, 60]);
export const MAX_RUNTIME_MIRRORS = 8;
const MAX_MIRROR_LENGTH = 512;
const MAX_RESIDUE_FILES = 4096;
const ORIGINS = ['default', 'default-pinned', 'user'];
const SETTINGS_KEYS = ['version', 'revision', 'modelsDirectory', 'downloadSource', 'idleUnloadMinutes',
  'maxLoadedModels', 'runtimeMirrors', 'modelsDirectoryResidue'];
const PATCH_KEYS = ['downloadSource', 'idleUnloadMinutes', 'runtimeMirrors'];

function invalid(detail) {
  return localModelError('LOCAL_MODEL_INVALID_REQUEST', detail);
}

export function defaultSettings() {
  return {
    version: 1,
    revision: 0,
    modelsDirectory: null,
    downloadSource: 'auto',
    idleUnloadMinutes: 30,
    maxLoadedModels: 1,
    runtimeMirrors: [],
    modelsDirectoryResidue: null,
  };
}

/**
 * Normalize one runtime mirror base URL: https only, no credentials, query or
 * fragment, ≤ 512 characters, trailing slashes removed. Throws on anything else.
 */
export function normalizeRuntimeMirror(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_MIRROR_LENGTH) throw invalid('mirror must be a URL of at most 512 characters');
  if (value.includes('?') || value.includes('#') || /[\s\\]/.test(value)) throw invalid('mirror must not contain a query, fragment, spaces or backslashes');
  let url;
  try { url = new URL(value); } catch { throw invalid('mirror is not a URL'); }
  if (url.protocol !== 'https:') throw invalid('mirror must use https');
  if (url.username || url.password || value.includes('@')) throw invalid('mirror must not contain credentials');
  if (!url.hostname) throw invalid('mirror needs a host');
  const pathname = url.pathname.replace(/\/+$/, '');
  const normalized = `${url.protocol}//${url.host}${pathname}`;
  if (normalized.length > MAX_MIRROR_LENGTH) throw invalid('mirror is too long');
  return normalized;
}

/** Validate and deduplicate (first occurrence wins) a mirror list. */
export function normalizeRuntimeMirrors(list) {
  if (!Array.isArray(list) || list.length > MAX_RUNTIME_MIRRORS) throw invalid(`runtimeMirrors must be an array of at most ${MAX_RUNTIME_MIRRORS} URLs`);
  const result = [];
  for (const value of list) {
    const normalized = normalizeRuntimeMirror(value);
    if (!result.includes(normalized)) result.push(normalized);
  }
  return result;
}

function validateAbsolute(value, label, platform) {
  const path = pathModuleFor(platform);
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.includes('\0') || !path.isAbsolute(value)) {
    throw invalid(`${label} must be an absolute path`);
  }
  return value;
}

function validateResidue(residue, platform) {
  if (residue === null) return null;
  exactKeys(residue, ['path', 'bytes', 'files'], 'modelsDirectoryResidue');
  validateAbsolute(residue.path, 'modelsDirectoryResidue.path', platform);
  if (!Number.isSafeInteger(residue.bytes) || residue.bytes < 0) throw invalid('modelsDirectoryResidue.bytes must be a non-negative integer');
  if (!Array.isArray(residue.files) || residue.files.length > MAX_RESIDUE_FILES) throw invalid('modelsDirectoryResidue.files is invalid');
  const seen = new Set();
  let total = 0;
  for (const file of residue.files) {
    exactKeys(file, ['relativePath', 'size'], 'modelsDirectoryResidue.files[]');
    if (!isOwnedRelativePath(file.relativePath)) throw invalid('modelsDirectoryResidue.files[].relativePath is unsafe');
    if (!Number.isSafeInteger(file.size) || file.size < 0) throw invalid('modelsDirectoryResidue.files[].size is invalid');
    if (seen.has(file.relativePath)) throw invalid('modelsDirectoryResidue.files has duplicates');
    seen.add(file.relativePath);
    total += file.size;
  }
  if (total !== residue.bytes) throw invalid('modelsDirectoryResidue.bytes does not match its files');
  return { path: residue.path, bytes: residue.bytes, files: residue.files.map(file => ({ ...file })) };
}

/** Validate a whole settings document; missing v1 keys take their defaults. */
export function validateSettings(doc, { platform = process.platform } = {}) {
  if (!isPlainObject(doc)) throw invalid('settings must be an object');
  for (const key of Object.keys(doc)) if (!SETTINGS_KEYS.includes(key)) throw invalid(`unknown settings key ${key}`);
  const value = { ...defaultSettings(), ...doc };
  if (value.version !== 1) throw invalid('settings.version must be 1');
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) throw invalid('settings.revision is invalid');
  let modelsDirectory = null;
  if (value.modelsDirectory !== null) {
    exactKeys(value.modelsDirectory, ['path', 'origin'], 'modelsDirectory');
    validateAbsolute(value.modelsDirectory.path, 'modelsDirectory.path', platform);
    // 'default' is never persisted: an unpinned default is represented by null.
    if (!['default-pinned', 'user'].includes(value.modelsDirectory.origin)) throw invalid('modelsDirectory.origin is invalid');
    modelsDirectory = { path: value.modelsDirectory.path, origin: value.modelsDirectory.origin };
  }
  if (!DOWNLOAD_SOURCES.includes(value.downloadSource)) throw invalid('downloadSource is invalid');
  if (!IDLE_UNLOAD_MINUTES.includes(value.idleUnloadMinutes)) throw invalid('idleUnloadMinutes is invalid');
  if (value.maxLoadedModels !== 1) throw invalid('maxLoadedModels must be 1');
  const runtimeMirrors = normalizeRuntimeMirrors(value.runtimeMirrors);
  if (runtimeMirrors.length !== value.runtimeMirrors.length || runtimeMirrors.some((mirror, index) => mirror !== value.runtimeMirrors[index])) {
    throw invalid('runtimeMirrors are not normalized');
  }
  return {
    version: 1,
    revision: value.revision,
    modelsDirectory,
    downloadSource: value.downloadSource,
    idleUnloadMinutes: value.idleUnloadMinutes,
    maxLoadedModels: 1,
    runtimeMirrors,
    modelsDirectoryResidue: validateResidue(value.modelsDirectoryResidue, platform),
  };
}

/**
 * Validate an IPC settings patch. Only downloadSource, idleUnloadMinutes and
 * runtimeMirrors are accepted; everything else (including modelsDirectory) is
 * rejected with LOCAL_MODEL_INVALID_REQUEST.
 */
export function validateSettingsPatch(patch) {
  if (!isPlainObject(patch)) throw invalid('patch must be an object');
  const keys = Object.keys(patch);
  if (keys.length === 0) throw invalid('patch is empty');
  for (const key of keys) if (!PATCH_KEYS.includes(key)) throw invalid(`settings key ${key} cannot be updated here`);
  const result = {};
  if (Object.hasOwn(patch, 'downloadSource')) {
    if (!DOWNLOAD_SOURCES.includes(patch.downloadSource)) throw invalid('downloadSource is invalid');
    result.downloadSource = patch.downloadSource;
  }
  if (Object.hasOwn(patch, 'idleUnloadMinutes')) {
    if (!IDLE_UNLOAD_MINUTES.includes(patch.idleUnloadMinutes)) throw invalid('idleUnloadMinutes is invalid');
    result.idleUnloadMinutes = patch.idleUnloadMinutes;
  }
  if (Object.hasOwn(patch, 'runtimeMirrors')) result.runtimeMirrors = normalizeRuntimeMirrors(patch.runtimeMirrors);
  return result;
}

function requireRevision(options) {
  if (!isPlainObject(options) || !Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0) {
    throw invalid('expectedRevision is required');
  }
  return options.expectedRevision;
}

/**
 * @param {{ paths: ReturnType<import('./paths.mjs').localModelPaths>, fs?: object, isPidAlive?: Function, now?: Function }} options
 */
export function createSettingsStore({ paths, fs = nodeFs, isPidAlive, now, hostname } = {}) {
  const platform = paths.platform ?? process.platform;
  const store = createJsonStore({
    file: paths.settingsFile,
    lockFile: paths.settingsLock,
    version: 1,
    defaults: defaultSettings,
    validate: doc => validateSettings(doc, { platform }),
    fs,
    platform,
    ...(isPidAlive ? { isPidAlive } : {}),
    ...(now ? { now } : {}),
    ...(hostname ? { hostname } : {}),
  });

  /** { state: 'absent'|'ok'|'unreadable', reason, settings|null } */
  async function read() {
    const { state, reason, doc } = await store.read();
    return { state, reason, settings: doc };
  }

  /** Effective { path, origin } for a settings document (or defaults when null). */
  function effectiveModelsDirectory(settings) {
    if (settings?.modelsDirectory) return { ...settings.modelsDirectory };
    return { path: paths.defaultModelsDir, origin: 'default' };
  }

  /** Pin the default directory as an absolute path; no write when already set. */
  function pinDefault({ expectedRevision } = {}) {
    return store.update(current => {
      if (current.modelsDirectory) return undefined;
      return { ...current, modelsDirectory: { path: paths.defaultModelsDir, origin: 'default-pinned' } };
    }, expectedRevision === undefined ? {} : { expectedRevision });
  }

  function update(patch, options) {
    const expectedRevision = requireRevision(options);
    const valid = validateSettingsPatch(patch);
    return store.update(current => ({ ...current, ...valid }), { expectedRevision });
  }

  /**
   * Internal: change the models directory (move/repoint). `residue` undefined keeps
   * the recorded residue; null clears it; an object replaces it.
   */
  function setModelsDirectory(directory, options) {
    const expectedRevision = requireRevision(options);
    exactKeys(directory, ['path', 'origin'], 'modelsDirectory');
    if (!ORIGINS.includes(directory.origin) || directory.origin === 'default') throw invalid('modelsDirectory.origin is invalid');
    validateAbsolute(directory.path, 'modelsDirectory.path', platform);
    const residue = options.residue === undefined ? undefined : validateResidue(options.residue, platform);
    return store.update(current => ({
      ...current,
      modelsDirectory: { path: pathModuleFor(platform).resolve(directory.path), origin: directory.origin },
      ...(residue === undefined ? {} : { modelsDirectoryResidue: residue }),
    }), { expectedRevision });
  }

  /** Internal: record or clear old-location residue after a move. */
  function setResidue(residue, options) {
    const expectedRevision = requireRevision(options);
    const valid = validateResidue(residue, platform);
    return store.update(current => ({ ...current, modelsDirectoryResidue: valid }), { expectedRevision });
  }

  return { read, effectiveModelsDirectory, pinDefault, update, setModelsDirectory, setResidue, status: store.status };
}
