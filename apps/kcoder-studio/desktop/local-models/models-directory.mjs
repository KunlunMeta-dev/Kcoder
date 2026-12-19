// Models directory operations (design §2.3 move/repoint, §2.7 instance lock).
//
// - preview(): validates a dialog-chosen target and returns a one-time token bound
//   to the settings and registry revisions (10 minute TTL).
// - apply(): move = stop users + block launches, then per file a hard link (same
//   volume, atomic, never replaces) or a streaming copy into `.kcoder-partial/`
//   with incremental sha256 checked against the registry before a no-replace
//   publish; then registry identities, then the settings CAS, then residue.
//   Copied originals are never deleted here: they become recorded residue that only
//   deleteResidue() removes after explicit confirmation. Linked originals share
//   the inode with the new file, so their old names are unlinked after the commit.
//   repoint = verify each size-matched file's sha256 once and adopt it.
// - Referenced (imported) models are never touched.

import { randomUUID as nodeRandomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { createFileLock } from './file-lock.mjs';
import { fileIdentity } from './registry-store.mjs';
import {
  MODELS_DIRECTORY_LOCK_NAME, MODELS_PARTIAL_DIR_NAME, assertNoSymlinkComponents, checkWindowsPathLength,
  isInside, localModelError, pathModuleFor, resolveOwnedPath,
} from './paths.mjs';

const GIB = 1024 ** 3;
export const DIRECTORY_TOKEN_TTL_MS = 10 * 60 * 1000;
const COPY_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_TOKENS = 8;
const LINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'EINVAL', 'ENOSYS', 'EACCES']);

function invalid(detail) {
  return localModelError('LOCAL_MODEL_INVALID_REQUEST', detail);
}

function exactRequest(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('request must be an object');
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw invalid(`unknown key ${key}`);
}

/** Owned files of a registry document (referenced imports are excluded). */
export function ownedFiles(registry) {
  const files = [];
  for (const model of registry?.models ?? []) {
    if (model.ownership !== 'owned') continue;
    for (const file of model.files) {
      if (file.relativePath) files.push({ modelId: model.id, name: file.name, role: file.role, relativePath: file.relativePath, size: file.size, sha256: file.sha256 });
    }
  }
  return files;
}

/** Sum of registered owned file sizes; never walks a directory. */
export function usedBytes(registry) {
  return ownedFiles(registry).reduce((sum, file) => sum + file.size, 0);
}

export function createModelsDirectoryOps({
  paths,
  settingsStore,
  registryStore,
  hashing,
  statfs = nodeFs.statfs,
  fs = nodeFs,
  platform = paths?.platform ?? process.platform,
  stopAllUsers = async () => {},
  blockLaunches = () => () => {},
  now = Date.now,
  clock = () => new Date(),
  randomUUID = nodeRandomUUID,
  isPidAlive,
  hostname,
  instanceLabel = 'kcoder-studio',
} = {}) {
  const path = pathModuleFor(platform);
  const tokens = new Map();
  let busy = false;

  function lockFor(directory) {
    return createFileLock({
      lockFile: path.join(directory, MODELS_DIRECTORY_LOCK_NAME), label: instanceLabel, fs, now,
      ...(isPidAlive ? { isPidAlive } : {}), ...(hostname ? { hostname } : {}),
    });
  }

  /**
   * Hold `.kcoder-models.lock` in `directory`. `locked: true` means another live
   * instance holds it: this instance must treat the directory as read-only.
   * A missing directory is only created with `create: true`.
   */
  async function acquireInstanceLock(directory, { create = false } = {}) {
    if (create) await fs.mkdir(directory, { recursive: true });
    else {
      try {
        const stat = await fs.lstat(directory);
        if (!stat.isDirectory()) throw localModelError('LOCAL_MODEL_PATH_UNSAFE', 'models directory is not a directory');
      } catch (error) {
        if (error?.code === 'ENOENT') return { directory, locked: false, missing: true, holder: null, release: async () => {} };
        throw error;
      }
    }
    const lock = lockFor(directory);
    const held = await lock.tryAcquire();
    if (held) return { directory, locked: false, missing: false, holder: null, release: () => held.release() };
    const info = await lock.inspect().catch(() => null);
    return { directory, locked: true, missing: false, holder: info?.holder ?? null, release: async () => {} };
  }

  async function lockedByOther(directory) {
    const info = await lockFor(directory).inspect().catch(() => null);
    return Boolean(info && !info.stale);
  }

  /** Free bytes of the volume holding `directory` (nearest existing ancestor); null if unknown. */
  async function freeBytes(directory) {
    let current = path.resolve(directory);
    for (let depth = 0; depth < 64; depth += 1) {
      try {
        const stat = await statfs(current);
        const value = Number(stat.bavail) * Number(stat.bsize);
        return Number.isFinite(value) ? value : null;
      } catch (error) {
        if (error?.code !== 'ENOENT') return null;
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
      }
    }
    return null;
  }

  async function writable(directory) {
    const probe = path.join(directory, `.kcoder-write-probe-${randomUUID()}`);
    let handle;
    try {
      handle = await fs.open(probe, 'wx', 0o600);
      await handle.close();
      handle = null;
      await fs.unlink(probe);
      return true;
    } catch {
      await handle?.close().catch(() => {});
      await fs.unlink(probe).catch(() => {});
      return false;
    }
  }

  async function readStores() {
    const [settingsRead, registryRead] = await Promise.all([settingsStore.read(), registryStore.read()]);
    for (const read of [settingsRead, registryRead]) {
      if (read.state === 'unreadable') throw localModelError('LOCAL_MODEL_BUSY', `store-unreadable:${read.reason}`);
    }
    return { settings: settingsRead.settings, registry: registryRead.registry };
  }

  function overlaps(a, b) {
    return isInside(a, b, { platform, allowEqual: true }) || isInside(b, a, { platform, allowEqual: true });
  }

  async function lstatOrNull(target) {
    try { return await fs.lstat(target); } catch (error) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null; throw error; }
  }

  async function resolveTarget(to, from) {
    if (typeof to !== 'string' || to.length === 0 || to.length > 4096 || to.includes('\0') || !path.isAbsolute(to)) {
      throw invalid('target directory must be an absolute path');
    }
    let real;
    try {
      real = await fs.realpath(path.resolve(to));
    } catch (error) {
      if (error?.code === 'ENOENT') throw invalid('target directory does not exist');
      throw error;
    }
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw invalid('target is not a directory');
    const fromReal = await fs.realpath(from).catch(() => path.resolve(from));
    if (overlaps(from, real) || overlaps(fromReal, real) || overlaps(from, to)) {
      throw localModelError('LOCAL_MODEL_DIRECTORY_OVERLAP', null, { action: 'choose-directory' });
    }
    return real;
  }

  function pruneTokens() {
    for (const [token, plan] of tokens) if (plan.expiresAt <= now()) tokens.delete(token);
    while (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value);
  }

  /**
   * @param {{ mode: 'move'|'repoint', to: string }} request `to` comes from the main-process dialog.
   * @returns {Promise<import('./contract').LocalModelDirectoryPreview>}
   */
  async function preview(request) {
    exactRequest(request, ['mode', 'to']);
    const { mode, to } = request;
    if (mode !== 'move' && mode !== 'repoint') throw invalid('mode must be move or repoint');
    if (busy) throw localModelError('LOCAL_MODEL_BUSY', 'directory operation in progress');
    const { settings, registry } = await readStores();
    const from = settingsStore.effectiveModelsDirectory(settings).path;
    if (mode === 'move' && settings.modelsDirectoryResidue) throw invalid('residue-pending');
    const target = await resolveTarget(to, from);
    if (!(await writable(target))) throw localModelError('LOCAL_MODEL_DIRECTORY_UNWRITABLE');
    if (await lockedByOther(target)) throw localModelError('LOCAL_MODEL_DIRECTORY_LOCKED');

    const files = ownedFiles(registry);
    const pathTooLong = files.some(file => !checkWindowsPathLength(resolveOwnedPath(target, file.relativePath, { platform }), { platform }));
    const matched = [];
    const missing = [];
    const conflicts = [];
    for (const file of files) {
      const destination = await lstatOrNull(resolveOwnedPath(target, file.relativePath, { platform }));
      if (mode === 'move') {
        const source = await lstatOrNull(resolveOwnedPath(from, file.relativePath, { platform }));
        if (source?.isFile() && source.size === file.size) matched.push(file);
        else missing.push(file);
        if (destination) conflicts.push({ name: file.relativePath });
      } else if (destination?.isFile() && destination.size === file.size) {
        matched.push(file);
      } else {
        missing.push(file);
        if (destination) conflicts.push({ name: file.relativePath });
      }
    }
    const totalBytes = matched.reduce((sum, file) => sum + file.size, 0);
    const requiredBytes = mode === 'move' && matched.length > 0 ? Math.ceil(totalBytes * 1.05) + GIB : 0;
    pruneTokens();
    const token = randomUUID();
    tokens.set(token, {
      mode, from, to: target, pathTooLong, requiredBytes, conflicts,
      matched: matched.map(file => file.relativePath),
      settingsRevision: settings.revision, registryRevision: registry.revision,
      expiresAt: now() + DIRECTORY_TOKEN_TTL_MS,
    });
    return {
      token,
      mode,
      from,
      to: target,
      freeBytes: await freeBytes(target),
      requiredBytes,
      pathTooLong,
      matched: matched.map(file => ({ modelId: file.modelId, name: file.name, size: file.size })),
      missing: missing.map(file => ({ modelId: file.modelId, name: file.name })),
      conflicts,
    };
  }

  async function publishNoReplace(temporary, destination) {
    try {
      await fs.link(temporary, destination);
      await fs.unlink(temporary).catch(() => {});
      return;
    } catch (error) {
      if (error?.code === 'EEXIST') throw invalid('destination-conflict');
      if (!LINK_FALLBACK_CODES.has(error?.code)) throw error;
    }
    if (await lstatOrNull(destination)) throw invalid('destination-conflict');
    await fs.rename(temporary, destination);
  }

  async function copyVerified(source, destination, file, { target, signal, onBytes }) {
    const partialDir = path.join(target, MODELS_PARTIAL_DIR_NAME);
    await fs.mkdir(partialDir, { recursive: true });
    const temporary = path.join(partialDir, `move-${randomUUID()}.part`);
    const noFollow = platform !== 'win32' && fsConstants.O_NOFOLLOW ? fsConstants.O_NOFOLLOW : 0;
    let input;
    let output;
    let created = false;
    let published = false;
    const hasher = hashing.createIncrementalHasher({ signal });
    try {
      input = await fs.open(source, fsConstants.O_RDONLY | noFollow);
      const stat = await input.stat();
      if (!stat.isFile() || stat.size !== file.size) throw localModelError('LOCAL_MODEL_FILE_CHANGED', file.name);
      output = await fs.open(temporary, 'wx', 0o644);
      created = true;
      let position = 0;
      // hashing.mjs copies each chunk before queueing it, so one buffer is reused;
      // awaiting update() applies the hasher's backpressure.
      const buffer = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(file.size, 1)));
      while (position < file.size) {
        signal?.throwIfAborted();
        const length = Math.min(buffer.length, file.size - position);
        const { bytesRead } = await input.read(buffer, 0, length, position);
        if (bytesRead === 0) throw localModelError('LOCAL_MODEL_FILE_CHANGED', file.name);
        const chunk = buffer.subarray(0, bytesRead);
        let written = 0;
        while (written < bytesRead) {
          const { bytesWritten } = await output.write(chunk, written, bytesRead - written, position + written);
          written += bytesWritten;
        }
        await hasher.update(chunk);
        position += bytesRead;
        onBytes(bytesRead);
      }
      const digest = await hasher.digest();
      if (digest !== file.sha256) throw localModelError('LOCAL_MODEL_CHECKSUM_MISMATCH', file.name);
      await output.sync();
      await output.close();
      output = null;
      await publishNoReplace(temporary, destination);
      published = true;
    } catch (error) {
      try { hasher.abort(); } catch { /* already settled */ }
      throw error;
    } finally {
      await input?.close().catch(() => {});
      await output?.close().catch(() => {});
      if (created && !published) await fs.unlink(temporary).catch(() => {});
    }
  }

  async function identityOf(target) {
    return fileIdentity(await fs.stat(target, { bigint: true }));
  }

  function updateIdentities(doc, updates, verifiedAt) {
    for (const model of doc.models) {
      if (model.ownership !== 'owned') continue;
      for (const file of model.files) {
        const update = updates.get(file.relativePath);
        if (!update) continue;
        file.identity = update.identity;
        if (update.verified) file.verifiedAt = verifiedAt;
      }
    }
    return doc;
  }

  async function applyMove(plan, registry, { onProgress, signal }) {
    const wanted = new Set(plan.matched);
    const files = ownedFiles(registry).filter(file => wanted.has(file.relativePath));
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    let bytesDone = 0;
    const created = [];
    const linked = [];
    const copied = [];
    let committed = false;
    let registryUpdated = false;
    try {
      for (const file of files) {
        signal?.throwIfAborted();
        const source = resolveOwnedPath(plan.from, file.relativePath, { platform });
        const destination = resolveOwnedPath(plan.to, file.relativePath, { platform });
        await assertNoSymlinkComponents(source, { stopAt: plan.from, platform, lstat: fs.lstat });
        const sourceStat = await lstatOrNull(source);
        if (!sourceStat?.isFile() || sourceStat.size !== file.size) throw localModelError('LOCAL_MODEL_FILE_CHANGED', file.name);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await assertNoSymlinkComponents(destination, { stopAt: plan.to, platform, lstat: fs.lstat });
        let isLinked = false;
        try {
          await fs.link(source, destination);
          isLinked = true;
        } catch (error) {
          if (error?.code === 'EEXIST') throw invalid('destination-conflict');
          if (!LINK_FALLBACK_CODES.has(error?.code)) throw error;
        }
        if (isLinked) {
          created.push(destination);
          linked.push({ source, destination, file });
          bytesDone += file.size;
          onProgress?.({ phase: 'moving', name: file.name, bytesDone, totalBytes });
          continue;
        }
        await copyVerified(source, destination, file, {
          target: plan.to,
          signal,
          onBytes: bytes => { bytesDone += bytes; onProgress?.({ phase: 'copying', name: file.name, bytesDone, totalBytes }); },
        });
        created.push(destination);
        copied.push(file);
      }

      const updates = new Map();
      for (const file of files) {
        const destination = resolveOwnedPath(plan.to, file.relativePath, { platform });
        updates.set(file.relativePath, { identity: await identityOf(destination), verified: copied.includes(file) });
      }
      const verifiedAt = clock().toISOString();
      await registryStore.update(doc => updateIdentities(doc, updates, verifiedAt), { expectedRevision: plan.registryRevision });
      registryUpdated = true;

      const residue = copied.length === 0 ? null : {
        path: plan.from,
        bytes: copied.reduce((sum, file) => sum + file.size, 0),
        files: copied.map(file => ({ relativePath: file.relativePath, size: file.size })),
      };
      let nextSettings = await settingsStore.setModelsDirectory({ path: plan.to, origin: 'user' }, { expectedRevision: plan.settingsRevision, residue });
      committed = true;

      // Old names of hard-linked files share the inode with the new files: removing
      // them frees nothing and loses no data. Keep any we cannot prove identical.
      const leftovers = [];
      for (const item of linked) {
        try {
          const [a, b] = await Promise.all([fs.stat(item.source, { bigint: true }), fs.stat(item.destination, { bigint: true })]);
          if (a.dev === b.dev && a.ino === b.ino) await fs.unlink(item.source);
          else leftovers.push(item.file);
        } catch {
          leftovers.push(item.file);
        }
      }
      if (leftovers.length > 0) {
        const all = [...(residue?.files ?? []), ...leftovers.map(file => ({ relativePath: file.relativePath, size: file.size }))];
        nextSettings = await settingsStore.setResidue({
          path: plan.from, bytes: all.reduce((sum, file) => sum + file.size, 0), files: all,
        }, { expectedRevision: nextSettings.revision });
      }
      return { mode: 'move', settings: nextSettings, moved: files.length, copied: copied.length, linked: linked.length - leftovers.length };
    } catch (error) {
      if (!committed) {
        for (const destination of created) await fs.unlink(destination).catch(() => {});
        if (registryUpdated) {
          // Best effort: restore the identities recorded for the original files.
          const originals = new Map();
          for (const model of registry.models) for (const file of model.files) if (file.relativePath) originals.set(file.relativePath, file);
          await registryStore.update(doc => {
            for (const model of doc.models) for (const file of model.files) {
              const original = file.relativePath ? originals.get(file.relativePath) : null;
              if (original) { file.identity = original.identity; file.verifiedAt = original.verifiedAt; }
            }
            return doc;
          }).catch(() => {});
        }
      }
      throw error;
    }
  }

  async function applyRepoint(plan, registry, settings, { onProgress, signal }) {
    const wanted = new Set(plan.matched);
    const files = ownedFiles(registry);
    const totalBytes = files.filter(file => wanted.has(file.relativePath)).reduce((sum, file) => sum + file.size, 0);
    let bytesDone = 0;
    const updates = new Map();
    const adopted = [];
    const missing = [];
    for (const file of files) {
      signal?.throwIfAborted();
      if (!wanted.has(file.relativePath)) { missing.push(file); continue; }
      const destination = resolveOwnedPath(plan.to, file.relativePath, { platform });
      await assertNoSymlinkComponents(destination, { stopAt: plan.to, platform, lstat: fs.lstat });
      const stat = await lstatOrNull(destination);
      if (!stat?.isFile() || stat.size !== file.size) { missing.push(file); bytesDone += file.size; continue; }
      const base = bytesDone;
      const result = await hashing.hashFile(destination, {
        signal,
        onProgress: bytes => onProgress?.({ phase: 'verifying', name: file.name, bytesDone: base + Math.min(bytes, file.size), totalBytes }),
      });
      bytesDone += file.size;
      if (result?.sha256 === file.sha256) {
        updates.set(file.relativePath, { identity: await identityOf(destination), verified: true });
        adopted.push(file);
      } else {
        missing.push(file);
      }
    }
    if (updates.size > 0) {
      const verifiedAt = clock().toISOString();
      await registryStore.update(doc => updateIdentities(doc, updates, verifiedAt), { expectedRevision: plan.registryRevision });
    }
    // Repointing onto the recorded residue location makes those files active again.
    const residue = settings.modelsDirectoryResidue && overlaps(settings.modelsDirectoryResidue.path, plan.to) ? null : undefined;
    const nextSettings = await settingsStore.setModelsDirectory({ path: plan.to, origin: 'user' }, { expectedRevision: plan.settingsRevision, residue });
    return {
      mode: 'repoint',
      settings: nextSettings,
      adopted: adopted.map(file => ({ modelId: file.modelId, name: file.name })),
      missing: missing.map(file => ({ modelId: file.modelId, name: file.name })),
    };
  }

  /**
   * Apply a previewed change. Resolves with `{ mode, settings, lock, ... }` where
   * `lock` is the new directory's instance lock: the caller releases the old lock
   * and keeps this one. On failure nothing is committed and the new lock is released.
   */
  async function apply(token, { onProgress, signal } = {}) {
    const plan = typeof token === 'string' ? tokens.get(token) : undefined;
    if (plan) tokens.delete(token);
    if (!plan || plan.expiresAt <= now()) throw localModelError('LOCAL_MODEL_TOKEN_EXPIRED');
    if (busy) throw localModelError('LOCAL_MODEL_BUSY', 'directory operation in progress');
    busy = true;
    try {
      const { settings, registry } = await readStores();
      if (settings.revision !== plan.settingsRevision || registry.revision !== plan.registryRevision) {
        throw localModelError('LOCAL_MODEL_REVISION_CONFLICT');
      }
      if (plan.pathTooLong) throw localModelError('LOCAL_MODEL_PATH_TOO_LONG');
      if (plan.mode === 'move') {
        if (plan.conflicts.length > 0) throw invalid('destination-conflict');
        const free = await freeBytes(plan.to);
        if (free !== null && free < plan.requiredBytes) throw localModelError('LOCAL_MODEL_DISK_SPACE');
      }
      const lock = await acquireInstanceLock(plan.to);
      if (lock.locked || lock.missing) throw localModelError(lock.locked ? 'LOCAL_MODEL_DIRECTORY_LOCKED' : 'LOCAL_MODEL_INVALID_REQUEST', lock.missing ? 'target directory does not exist' : null);
      const unblock = blockLaunches();
      try {
        await stopAllUsers();
        const result = plan.mode === 'move'
          ? await applyMove(plan, registry, { onProgress, signal })
          : await applyRepoint(plan, registry, settings, { onProgress, signal });
        return { ...result, lock };
      } catch (error) {
        await lock.release().catch(() => {});
        throw error;
      } finally {
        if (typeof unblock === 'function') unblock();
      }
    } finally {
      busy = false;
    }
  }

  /**
   * Delete ONLY the recorded residue files after explicit confirmation, then remove
   * directories they leave empty (rmdir never removes non-empty directories).
   */
  async function deleteResidue(request) {
    exactRequest(request, ['confirmPath']);
    if (busy) throw localModelError('LOCAL_MODEL_BUSY', 'directory operation in progress');
    busy = true;
    try {
      const { settings, registry } = await readStores();
      const residue = settings.modelsDirectoryResidue;
      if (!residue) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'no residue recorded');
      if (request.confirmPath !== residue.path) throw invalid('confirm-path-mismatch');
      const current = settingsStore.effectiveModelsDirectory(settings).path;
      if (overlaps(residue.path, current)) throw invalid('residue-is-active');
      const referenced = new Set();
      for (const model of registry.models) for (const file of model.files) if (file.path) referenced.add(path.resolve(file.path));
      const deleted = [];
      const skipped = [];
      const directories = new Set();
      for (const file of residue.files) {
        let target;
        try {
          target = resolveOwnedPath(residue.path, file.relativePath, { platform });
          await assertNoSymlinkComponents(target, { stopAt: residue.path, platform, lstat: fs.lstat });
        } catch {
          skipped.push(file.relativePath);
          continue;
        }
        if (referenced.has(path.resolve(target))) { skipped.push(file.relativePath); continue; }
        const stat = await lstatOrNull(target);
        if (!stat) { deleted.push(file.relativePath); continue; }
        if (!stat.isFile() || stat.size !== file.size) { skipped.push(file.relativePath); continue; }
        await fs.unlink(target);
        deleted.push(file.relativePath);
        const parts = file.relativePath.split('/');
        for (let depth = parts.length - 1; depth >= 1; depth -= 1) directories.add(parts.slice(0, depth).join('/'));
      }
      const ordered = [...directories].sort((a, b) => b.split('/').length - a.split('/').length);
      for (const relative of ordered) {
        await fs.rmdir(path.join(residue.path, ...relative.split('/'))).catch(() => {});
      }
      const nextSettings = await settingsStore.setResidue(null, { expectedRevision: settings.revision });
      return { settings: nextSettings, deleted, skipped };
    } finally {
      busy = false;
    }
  }

  async function writableState(directory) {
    try {
      await fs.access(directory, fsConstants.W_OK);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      return ['EACCES', 'EPERM', 'EROFS'].includes(error?.code) ? false : null;
    }
  }

  /**
   * LocalModelSettingsView['modelsDirectory'] for the given documents.
   * `candidateRelativePaths` (e.g. catalog file paths) extend the path-length check.
   */
  async function describe({ settings, registry, locked = false, candidateRelativePaths = [] }) {
    const effective = settingsStore.effectiveModelsDirectory(settings);
    const relatives = [...ownedFiles(registry).map(file => file.relativePath), ...candidateRelativePaths];
    return {
      path: effective.path,
      origin: effective.origin,
      outsideDefault: effective.origin !== 'default' && !isInside(paths.storageCacheRoot, effective.path, { platform, allowEqual: true }),
      writable: await writableState(effective.path),
      freeBytes: await freeBytes(effective.path),
      usedBytes: usedBytes(registry),
      pathTooLong: relatives.some(relative => !checkWindowsPathLength(resolveOwnedPath(effective.path, relative, { platform }), { platform })),
      locked: Boolean(locked),
      residue: settings?.modelsDirectoryResidue ? { path: settings.modelsDirectoryResidue.path, bytes: settings.modelsDirectoryResidue.bytes } : null,
    };
  }

  return { acquireInstanceLock, preview, apply, deleteResidue, describe, usedBytes, freeBytes };
}
