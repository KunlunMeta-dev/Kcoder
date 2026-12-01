// Owner classification for Studio local-model storage. This is the pure Node
// counterpart of crates/kcoder_config/src/storage/local_models.rs: it derives
// paths from already resolved storage roots and never creates, moves or reads
// anything on disk.
import { posix, win32 } from 'node:path';

export const LOCAL_MODELS_DIRECTORY = 'local-models';
export const LOCAL_MODELS_SETTINGS_FILE = 'settings.json';

/**
 * Exact leaves of `<cacheRoot>/local-models`. None is copied by a storage
 * migration. Runtimes and downloads are owner-rebuildable; the default models
 * directory is user-managed data that storage cleanup must never remove while
 * it is (or may be) the configured models directory.
 */
export const LOCAL_MODEL_STORAGE_LEAVES = Object.freeze([
  Object.freeze({ name: 'runtimes', owner: 'local-model-runtimes', class: 'rebuildable-cache',
    copy: 'exclude', cleanup: 'owner-rebuildable' }),
  Object.freeze({ name: 'downloads', owner: 'local-model-runtimes', class: 'staging',
    copy: 'exclude', cleanup: 'owner-rebuildable' }),
  Object.freeze({ name: 'models', owner: 'local-model-files', class: 'user-managed-data',
    copy: 'exclude', cleanup: 'refuse-while-configured' }),
]);

/** `<desktopRoot>/local-models` holds registry, settings and logs and moves with Desktop data. */
export const LOCAL_MODEL_DESKTOP_DIRECTORY = Object.freeze({ name: LOCAL_MODELS_DIRECTORY,
  owner: 'local-model-manager', class: 'persistent-business-data', copy: 'copy', cleanup: 'desktop-root' });

const pathsFor = platform => platform === 'win32' ? win32 : posix;
const fail = code => { throw Object.assign(new Error(code), { code }); };

function absolute(value, paths) {
  if (typeof value !== 'string' || value.includes('\0') || !paths.isAbsolute(value)) fail('LOCAL_MODEL_PATH_UNSAFE');
  return paths.normalize(value);
}

/** Local-model paths for one resolved `resolveStoragePaths`/`loadStoragePaths` result. */
export function localModelStoragePaths(storagePaths, { platform = process.platform } = {}) {
  const paths = pathsFor(platform);
  const cache = paths.join(absolute(storagePaths?.cacheRoot, paths), LOCAL_MODELS_DIRECTORY);
  const desktop = paths.join(absolute(storagePaths?.desktopRoot, paths), LOCAL_MODELS_DIRECTORY);
  return Object.freeze({
    cacheDirectory: cache,
    runtimesDirectory: paths.join(cache, 'runtimes'),
    downloadsDirectory: paths.join(cache, 'downloads'),
    defaultModelsDirectory: paths.join(cache, 'models'),
    desktopDirectory: desktop,
    settingsFile: paths.join(desktop, LOCAL_MODELS_SETTINGS_FILE),
  });
}

function relativeInside(base, target, paths, platform) {
  const fold = value => platform === 'win32' ? value.toLowerCase() : value;
  const relative = paths.relative(fold(base), fold(target));
  if (relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) return null;
  return relative === '' ? '' : paths.relative(base, target);
}

/**
 * Classify an absolute path against resolved roots. Returns the owning leaf (exact
 * leaf or descendant), the persistent Desktop directory, or null for anything else.
 */
export function classifyLocalModelStoragePath(storagePaths, target, { platform = process.platform } = {}) {
  const paths = pathsFor(platform);
  const resolved = localModelStoragePaths(storagePaths, { platform });
  const candidate = absolute(target, paths);
  for (const leaf of LOCAL_MODEL_STORAGE_LEAVES) {
    const relative = relativeInside(paths.join(resolved.cacheDirectory, leaf.name), candidate, paths, platform);
    if (relative !== null) return Object.freeze({ root: 'cacheRoot', leaf, relative });
  }
  const relative = relativeInside(resolved.desktopDirectory, candidate, paths, platform);
  if (relative !== null) return Object.freeze({ root: 'desktopRoot', leaf: LOCAL_MODEL_DESKTOP_DIRECTORY, relative });
  return null;
}
