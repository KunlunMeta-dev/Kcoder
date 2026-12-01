// Path layout and path-safety helpers for the local models feature.
//
// Persistent business data lives under `<desktopRoot>/local-models/`; rebuildable
// runtimes and staging live under `<cacheRoot>/local-models/`; the default models
// directory is `<cacheRoot>/local-models/models` (pinned on first use, see
// settings-store.mjs). All helpers are pure except `assertNoSymlinkComponents`.

import nodePath from 'node:path';
import { lstat as nodeLstat } from 'node:fs/promises';

/** Build an Error whose message starts with a LocalModelErrorCode (contract.d.ts). */
export function localModelError(code, detail = null, extra = {}) {
  const message = detail ? `${code}: ${detail}` : code;
  return Object.assign(new Error(message), { code, detail: detail ?? null }, extra);
}

/** Path module that matches the host platform semantics (win32 vs posix). */
export function pathModuleFor(platform = process.platform) {
  return platform === 'win32' ? nodePath.win32 : nodePath.posix;
}

function requireAbsolute(value, label, path) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || !path.isAbsolute(value)) {
    throw localModelError('LOCAL_MODEL_INVALID_REQUEST', `${label} must be an absolute path`);
  }
  return path.resolve(value);
}

/**
 * Resolve every local-model location from the desktop storage roots.
 * `cacheRoot` in the result is the feature's cache leaf (`<cacheRoot>/local-models`);
 * the original storage cache root is returned as `storageCacheRoot`.
 */
export function localModelPaths({ desktopRoot, cacheRoot, platform = process.platform } = {}) {
  const path = pathModuleFor(platform);
  const desktop = requireAbsolute(desktopRoot, 'desktopRoot', path);
  const cache = requireAbsolute(cacheRoot, 'cacheRoot', path);
  const root = path.join(desktop, 'local-models');
  const featureCache = path.join(cache, 'local-models');
  return Object.freeze({
    platform,
    root,
    settingsFile: path.join(root, 'settings.json'),
    settingsLock: path.join(root, 'settings.lock'),
    registryFile: path.join(root, 'registry.json'),
    registryLock: path.join(root, 'registry.lock'),
    endpointPortFile: path.join(root, 'endpoint-port'),
    runDir: path.join(root, 'run'),
    logsDir: path.join(root, 'logs'),
    storageCacheRoot: cache,
    cacheRoot: featureCache,
    runtimesDir: path.join(featureCache, 'runtimes'),
    downloadsDir: path.join(featureCache, 'downloads'),
    defaultModelsDir: path.join(featureCache, 'models'),
  });
}

/** Files KCoder keeps inside a models directory; never valid owner/repo names. */
export const MODELS_DIRECTORY_LOCK_NAME = '.kcoder-models.lock';
export const MODELS_PARTIAL_DIR_NAME = '.kcoder-partial';

const COMPONENT_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const MAX_FILE_SUBDIRECTORIES = 3;

function validComponent(value) {
  return typeof value === 'string'
    && COMPONENT_PATTERN.test(value)
    && value !== '.' && value !== '..'
    // Leading dots would collide with KCoder's own `.kcoder-*` entries and hidden files;
    // trailing dots are silently stripped by Windows and could alias another name.
    && !value.startsWith('.') && !value.endsWith('.')
    && !WINDOWS_RESERVED.test(value);
}

function unsafe(detail) {
  return localModelError('LOCAL_MODEL_PATH_UNSAFE', detail);
}

/**
 * Relative posix path of an owned model file: `<owner>/<repo>/<file>`, where `file`
 * may carry up to three `/`-separated subdirectories from the source repository.
 * Throws LOCAL_MODEL_PATH_UNSAFE instead of rewriting unsafe components.
 */
export function ownedModelRelativePath({ owner, repo, file } = {}) {
  if (!validComponent(owner)) throw unsafe('invalid owner component');
  if (!validComponent(repo)) throw unsafe('invalid repository component');
  if (typeof file !== 'string') throw unsafe('invalid file name');
  const parts = file.split('/');
  if (parts.length > MAX_FILE_SUBDIRECTORIES + 1) throw unsafe('too many subdirectories');
  for (const part of parts) if (!validComponent(part)) throw unsafe('invalid file path component');
  if (!parts.at(-1).toLowerCase().endsWith('.gguf')) throw unsafe('model files must end with .gguf');
  return [owner, repo, ...parts].join('/');
}

/** Validate a stored owned relative path (same rules as ownedModelRelativePath). */
export function isOwnedRelativePath(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  if (parts.length < 3) return false;
  try {
    return ownedModelRelativePath({ owner: parts[0], repo: parts[1], file: parts.slice(2).join('/') }) === value;
  } catch {
    return false;
  }
}

/** Join an owned posix relative path onto a platform directory. */
export function resolveOwnedPath(directory, relativePath, { platform = process.platform } = {}) {
  if (!isOwnedRelativePath(relativePath)) throw unsafe('invalid owned relative path');
  const path = pathModuleFor(platform);
  return path.join(directory, ...relativePath.split('/'));
}

/** MAX_PATH limit in UTF-16 code units, excluding the terminating NUL. */
export const WINDOWS_MAX_PATH_UNITS = 259;

/**
 * True when `absPath` fits in MAX_PATH for tools that are not longPathAware.
 * A `\\?\` (or `\\?\UNC\`) prefix does not exempt the path: the length is measured
 * on the path the child process would see without the prefix.
 * On non-win32 platforms (`platform` option) the check always passes.
 */
export function checkWindowsPathLength(absPath, { platform = 'win32' } = {}) {
  if (platform !== 'win32') return true;
  if (typeof absPath !== 'string') return false;
  let value = absPath;
  if (value.startsWith('\\\\?\\UNC\\')) value = `\\\\${value.slice(8)}`;
  else if (value.startsWith('\\\\?\\') || value.startsWith('\\\\.\\')) value = value.slice(4);
  return value.length <= WINDOWS_MAX_PATH_UNITS;
}

function caseInsensitive(platform) {
  return platform === 'win32' || platform === 'darwin';
}

/**
 * Lexical containment: `child` is strictly inside `parent` (or equal when allowEqual).
 * Comparison is case-insensitive on win32 and darwin (default volume semantics).
 */
export function isInside(parent, child, { platform = process.platform, allowEqual = false } = {}) {
  const path = pathModuleFor(platform);
  if (typeof parent !== 'string' || typeof child !== 'string') return false;
  let a = path.resolve(parent);
  let b = path.resolve(child);
  if (caseInsensitive(platform)) { a = a.toLowerCase(); b = b.toLowerCase(); }
  if (a === b) return allowEqual;
  const relative = path.relative(a, b);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

/** True when the two paths name the same location (case rules as isInside). */
export function samePath(a, b, { platform = process.platform } = {}) {
  return isInside(a, b, { platform, allowEqual: true }) && isInside(b, a, { platform, allowEqual: true });
}

/**
 * Reject symbolic links (and Windows junctions, which lstat reports as links) on
 * every component strictly below `stopAt` down to and including `target`.
 * `stopAt` itself is trusted (it may legitimately be a link chosen by the user).
 * Missing components end the walk: nothing below them can be followed.
 */
export async function assertNoSymlinkComponents(target, { stopAt, platform = process.platform, lstat = nodeLstat } = {}) {
  const path = pathModuleFor(platform);
  if (!isInside(stopAt, target, { platform, allowEqual: true })) throw unsafe('path escapes its root');
  const root = path.resolve(stopAt);
  const relative = path.relative(root, path.resolve(target));
  if (relative === '') return;
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
      throw error;
    }
    if (stat.isSymbolicLink()) throw unsafe('symbolic link in path');
  }
}
