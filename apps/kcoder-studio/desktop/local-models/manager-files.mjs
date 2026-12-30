// File-boundary operations of the LocalModelManager: GGUF import by reference (D7),
// relocate, explicit verify, models directory move/repoint/residue and opening
// folders. Paths always come from main-process dialogs or the registry; the
// renderer never supplies one. Each selected file is realpath'ed, lstat'ed as a
// regular file and hashed exactly once at this boundary.

import { ggufLayout } from './gguf.mjs';
import * as views from './manager-views.mjs';
import { assertNoSymlinkComponents, checkWindowsPathLength, isInside, samePath } from './paths.mjs';
import { localModelError } from './process-errors.mjs';
import { placementInput, suggestContextTokens } from './placement.mjs';
import { fileIdentity, sameIdentity } from './registry-store.mjs';
import { validateCapabilities, validateLimits } from './manager-models.mjs';

const GGUF_FILTERS = [{ name: 'GGUF', extensions: ['gguf'] }];

function invalid(detail) {
  return localModelError('LOCAL_MODEL_INVALID_REQUEST', detail);
}

/** Provider-safe id suggestion from a file name. */
export function suggestModelId(fileName, inUse) {
  const base = String(fileName ?? '').replace(/\.gguf$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-._]+/, '').replace(/[-.]+$/, '').slice(0, 88) || 'local-model';
  let candidate = base;
  for (let index = 2; inUse(candidate) && index < 10_000; index += 1) candidate = `${base}-${index}`;
  return candidate;
}

export function createFileOps(ctx) {
  const { state, platform, path } = ctx;

  function flagsFor(modelId) {
    let flags = state.flags.get(modelId);
    if (!flags) {
      flags = { fileState: null, missing: new Set(), error: null, verifying: null };
      state.flags.set(modelId, flags);
    }
    return flags;
  }

  function tidyFlags(modelId) {
    const flags = state.flags.get(modelId);
    if (flags && !flags.fileState && !flags.error && !flags.verifying && flags.missing.size === 0) state.flags.delete(modelId);
  }

  function view(id) {
    return views.modelViewById(state, id, { now: ctx.now() });
  }

  async function chooseFile(context, options) {
    const show = context?.showOpenDialog
      ?? (ctx.showOpenDialog ? dialogOptions => ctx.showOpenDialog(context?.window ?? null, dialogOptions) : null);
    if (!show) throw invalid('dialog-unavailable');
    const result = await show(options);
    if (!result || result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) return null;
    if (result.filePaths.length !== 1) throw invalid('single-selection-required');
    const value = result.filePaths[0];
    if (typeof value !== 'string' || value.length === 0 || value.length > 32_767 || value.includes('\0') || !path.isAbsolute(value)) {
      throw invalid('dialog-path');
    }
    return value;
  }

  async function identityOf(absolute) {
    const stat = await ctx.fs.lstat(absolute, { bigint: true });
    if (!stat.isFile()) throw localModelError('LOCAL_MODEL_FILE_CHANGED', path.basename(absolute), { action: 'relocate' });
    return fileIdentity(stat);
  }

  /** Realpath + lstat + GGUF header at the import boundary. */
  async function inspectSelection(selected, role) {
    let real;
    try {
      real = await ctx.fs.realpath(selected);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw localModelError('LOCAL_MODEL_FILE_MISSING', path.basename(selected));
      throw error;
    }
    const stat = await ctx.fs.lstat(real, { bigint: true });
    if (!stat.isFile()) throw localModelError('LOCAL_MODEL_NOT_GGUF', 'not-a-file');
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size <= 0) throw localModelError('LOCAL_MODEL_NOT_GGUF', 'empty');
    if (!checkWindowsPathLength(real, { platform })) throw localModelError('LOCAL_MODEL_PATH_TOO_LONG', null, { action: 'relocate' });
    // Owned files are managed by the models directory; referencing them would let
    // one record delete another record's file.
    if (isInside(ctx.modelsDirectory(), real, { platform })) throw invalid('inside-models-directory');
    const meta = await ctx.readGguf(real, { fs: ctx.fs });
    if (role === 'model' && meta.isMmproj) throw localModelError('LOCAL_MODEL_NOT_GGUF', 'mmproj-not-model');
    if (role === 'mmproj' && !meta.isMmproj) throw localModelError('LOCAL_MODEL_NOT_GGUF', 'not-mmproj');
    return { path: real, size, meta, identity: fileIdentity(stat) };
  }

  function alreadyReferenced(real) {
    return (state.registry?.models ?? []).some(model => model.files.some(file => file.path && samePath(file.path, real, { platform })));
  }

  function previewOf(token, plan) {
    const meta = plan.model.meta;
    const input = placementInput({ weightsBytes: plan.model.size, mmprojBytes: plan.mmproj?.size,
      layout: ggufLayout(meta), meta });
    return {
      token,
      path: plan.model.path,
      size: plan.model.size,
      suggestedId: plan.suggestedId,
      metadata: {
        architecture: typeof meta.architecture === 'string' ? meta.architecture.slice(0, 64) : null,
        contextLength: Number.isSafeInteger(meta.contextLength) ? meta.contextLength : null,
        suggestedContextTokens: suggestContextTokens(input, views.planningTopology(state)),
        hasChatTemplate: meta.hasChatTemplate === true,
        toolsSuggested: meta.toolsSuggested === true,
        visionCapable: Boolean(plan.mmproj?.meta?.visionCapable),
      },
      mmproj: plan.mmproj ? { path: plan.mmproj.path, size: plan.mmproj.size } : null,
    };
  }

  // ---- import ------------------------------------------------------------------------

  async function pickImport(_request, context) {
    ctx.guards.writable();
    const selected = await chooseFile(context, { properties: ['openFile'], filters: GGUF_FILTERS });
    if (!selected) return null;
    const model = await inspectSelection(selected, 'model');
    if (alreadyReferenced(model.path)) throw invalid('already-imported');
    await ctx.initialHardware();
    const plan = { model, mmproj: null, suggestedId: suggestModelId(path.basename(model.path), ctx.modelOps.idInUse) };
    return previewOf(ctx.tokens.issue('import', plan), plan);
  }

  async function pickImportMmproj({ token }, context) {
    ctx.guards.writable();
    ctx.tokens.peek(token, 'import');
    const selected = await chooseFile(context, { properties: ['openFile'], filters: GGUF_FILTERS });
    if (!selected) return null;
    const plan = ctx.tokens.peek(token, 'import');
    const mmproj = await inspectSelection(selected, 'mmproj');
    if (samePath(mmproj.path, plan.model.path, { platform })) throw invalid('same-file');
    plan.mmproj = mmproj;
    return previewOf(token, plan);
  }

  /** Hash `files` once with throttled progress; identities must be stable across the hash. */
  async function hashOnce(files, progress, onProgress) {
    const results = [];
    let done = 0;
    for (const file of files) {
      const before = await identityOf(file.path);
      const hashed = await ctx.hashing.hashFile(file.path, {
        signal: ctx.signal,
        onProgress: bytes => { progress.receivedBytes = done + Math.min(bytes, file.size); onProgress(); },
      });
      const after = await identityOf(file.path);
      if (!sameIdentity(before, after) || hashed.bytes !== file.size || after.size !== file.size) {
        throw localModelError('LOCAL_MODEL_FILE_CHANGED', path.basename(file.path), { action: 'verify' });
      }
      done += file.size;
      progress.receivedBytes = done;
      results.push({ sha256: hashed.sha256, identity: after });
    }
    return results;
  }

  async function confirmImport({ token, modelId, capabilities, contextTokens, maxOutputTokens, automaticContext = false }) {
    ctx.guards.writable();
    const plan = ctx.tokens.peek(token, 'import');
    ctx.modelOps.validateNewModelId(modelId);
    const caps = validateCapabilities(capabilities);
    if (caps.vision && !plan.mmproj) throw invalid('vision-requires-mmproj');
    validateLimits(contextTokens, maxOutputTokens);
    if (typeof automaticContext !== 'boolean') throw invalid('automaticContext');
    ctx.tokens.take(token, 'import');
    const sources = [{ role: 'model', ...plan.model }, ...(plan.mmproj ? [{ role: 'mmproj', ...plan.mmproj }] : [])];
    const createdAt = new Date(ctx.now()).toISOString();
    const draft = {
      id: modelId,
      source: 'imported',
      catalogId: null,
      displayName: path.basename(plan.model.path).replace(/\.gguf$/i, '').slice(0, 128) || modelId,
      ownership: 'referenced',
      files: sources.map(file => ({
        role: file.role, name: path.basename(file.path).slice(0, 255), relativePath: null, path: file.path, size: file.size,
        sha256: null, identity: file.identity, verifiedAt: createdAt,
      })),
      origin: { kind: 'local', repo: null, revision: null },
      capabilities: caps,
      contextTokens,
      automaticContext,
      maxOutputTokens,
      architecture: plan.model.meta.architectureKind ?? null,
      // Measured once here (header only) so views and launches never re-read the file.
      layout: ggufLayout(plan.model.meta),
      quantization: typeof plan.model.meta.quantization === 'string' ? plan.model.meta.quantization.slice(0, 32) : null,
      license: null,
      registration: { recorded: false, endpoint: null, recordedAt: null },
      createdAt,
    };
    const progress = { id: modelId, receivedBytes: 0, totalBytes: sources.reduce((total, file) => total + file.size, 0) };
    state.transient.set(modelId, { model: draft, progress });
    ctx.emit.model(modelId, { force: true });
    try {
      const hashed = await hashOnce(sources, progress, () => ctx.emit.model(modelId));
      if (!state.settings?.modelsDirectory) {
        await ctx.commitSettings(ctx.settingsStore.pinDefault());
        ctx.emit.settings();
      }
      const verifiedAt = new Date(ctx.now()).toISOString();
      const model = { ...draft, files: draft.files.map((file, index) => ({ ...file, sha256: hashed[index].sha256, identity: hashed[index].identity, verifiedAt })) };
      await ctx.commitRegistry(ctx.registryStore.upsertModel(model));
      state.transient.delete(modelId);
    } catch (error) {
      state.transient.delete(modelId);
      ctx.emit.model(modelId, { force: true });
      throw error;
    }
    ctx.emit.model(modelId, { force: true });
    return view(modelId);
  }

  // ---- relocate / verify ---------------------------------------------------------------

  function requireModel(modelId) {
    const model = ctx.registryModel(modelId);
    if (!model) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
    if (ctx.modelOps.isDeleting(modelId) || state.flags.get(modelId)?.verifying || ctx.state.transient.has(modelId)) {
      throw localModelError('LOCAL_MODEL_BUSY', 'model-busy');
    }
    return model;
  }

  async function relocate({ modelId }, context) {
    ctx.guards.writable();
    let model = requireModel(modelId);
    if (model.ownership !== 'referenced') throw invalid('owned-model');
    const flags = state.flags.get(modelId);
    const target = model.files.find(file => flags?.missing?.has(file.path)) ?? model.files.find(file => file.role === 'model');
    const selected = await chooseFile(context, { properties: ['openFile'], filters: GGUF_FILTERS, defaultPath: path.dirname(target.path) });
    if (!selected) return null;
    model = requireModel(modelId);
    let real;
    try { real = await ctx.fs.realpath(selected); } catch { throw localModelError('LOCAL_MODEL_FILE_MISSING', path.basename(selected)); }
    const identity = await identityOf(real);
    if (identity.size !== target.size) throw localModelError('LOCAL_MODEL_CHECKSUM_MISMATCH', 'size', { action: 'relocate' });
    if (!checkWindowsPathLength(real, { platform })) throw localModelError('LOCAL_MODEL_PATH_TOO_LONG', null, { action: 'relocate' });
    if (isInside(ctx.modelsDirectory(), real, { platform })) throw invalid('inside-models-directory');
    const marks = flagsFor(modelId);
    marks.verifying = { id: modelId, receivedBytes: 0, totalBytes: target.size };
    ctx.emit.model(modelId, { force: true });
    try {
      const [hashed] = await hashOnce([{ path: real, size: target.size }], marks.verifying, () => ctx.emit.model(modelId));
      if (hashed.sha256 !== target.sha256) throw localModelError('LOCAL_MODEL_CHECKSUM_MISMATCH', target.name, { action: 'relocate' });
      const verifiedAt = new Date(ctx.now()).toISOString();
      await ctx.commitRegistry(ctx.registryStore.update(doc => {
        const record = doc.models.find(item => item.id === modelId);
        const file = record?.files.find(item => item.path === target.path && item.role === target.role);
        if (!file) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'file');
        file.path = real;
        file.identity = hashed.identity;
        file.verifiedAt = verifiedAt;
        return doc;
      }));
      marks.missing.delete(target.path);
      if (marks.missing.size === 0) { marks.fileState = null; marks.error = null; }
    } finally {
      marks.verifying = null;
      tidyFlags(modelId);
      ctx.emit.model(modelId, { force: true });
    }
    return view(modelId);
  }

  async function verify({ modelId }) {
    ctx.guards.writable();
    const model = requireModel(modelId);
    const directory = ctx.modelsDirectory();
    const marks = flagsFor(modelId);
    marks.verifying = { id: modelId, receivedBytes: 0, totalBytes: model.files.reduce((total, file) => total + file.size, 0) };
    ctx.emit.model(modelId, { force: true });
    try {
      const files = [];
      for (const file of model.files) {
        const absolute = views.recordedFilePath(state, model, file);
        if (model.ownership === 'owned') await assertNoSymlinkComponents(absolute, { stopAt: directory, platform, lstat: ctx.fs.lstat });
        try {
          await ctx.fs.lstat(absolute);
        } catch (error) {
          if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
          const action = model.ownership === 'referenced' ? 'relocate' : 'redownload';
          marks.fileState = 'missing';
          marks.missing.add(file.relativePath ?? file.path);
          marks.error = { code: 'LOCAL_MODEL_FILE_MISSING', detail: file.name, action };
          throw localModelError('LOCAL_MODEL_FILE_MISSING', file.name, { action });
        }
        files.push({ path: absolute, size: file.size });
      }
      const hashed = await hashOnce(files, marks.verifying, () => ctx.emit.model(modelId));
      const mismatch = model.files.find((file, index) => hashed[index].sha256 !== file.sha256);
      if (mismatch) {
        const action = model.ownership === 'referenced' ? 'relocate' : 'redownload';
        marks.fileState = 'file-changed';
        marks.error = { code: 'LOCAL_MODEL_CHECKSUM_MISMATCH', detail: mismatch.name, action };
        throw localModelError('LOCAL_MODEL_CHECKSUM_MISMATCH', mismatch.name, { action });
      }
      const verifiedAt = new Date(ctx.now()).toISOString();
      await ctx.commitRegistry(ctx.registryStore.update(doc => {
        const record = doc.models.find(item => item.id === modelId);
        if (!record) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
        record.files.forEach((file, index) => {
          if (index < hashed.length) { file.identity = hashed[index].identity; file.verifiedAt = verifiedAt; }
        });
        return doc;
      }));
      marks.fileState = null;
      marks.error = null;
      marks.missing.clear();
    } catch (error) {
      if (error?.code === 'LOCAL_MODEL_FILE_CHANGED') {
        marks.fileState = 'file-changed';
        marks.error = { code: error.code, detail: error.detail ?? null, action: 'verify' };
      }
      throw error;
    } finally {
      marks.verifying = null;
      tidyFlags(modelId);
      ctx.emit.model(modelId, { force: true });
    }
  }

  // ---- models directory ------------------------------------------------------------------

  async function previewModelsDirectory({ mode }, context) {
    ctx.guards.writable();
    if (mode === 'move') ctx.guards.directory();
    if (ctx.modelOps.hasPendingDownloads()) throw localModelError('LOCAL_MODEL_BUSY', 'downloads-pending');
    const show = context?.showOpenDialog
      ?? (ctx.showOpenDialog ? options => ctx.showOpenDialog(context?.window ?? null, options) : null);
    if (!show) throw invalid('dialog-unavailable');
    const currentDirectory = ctx.modelsDirectory();
    // Creating a folder in the picker should create a sibling of the current directory.
    const defaultPath = mode === 'move' ? path.dirname(currentDirectory) : currentDirectory;
    const result = await show({ properties: ['openDirectory', 'createDirectory'], defaultPath });
    if (!result || result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) return null;
    const to = result.filePaths[0];
    if (result.filePaths.length !== 1 || typeof to !== 'string' || to.length > 4096 || to.includes('\0') || !path.isAbsolute(to)) throw invalid('dialog-path');
    return ctx.dirOps.preview({ mode, to });
  }

  async function applyModelsDirectory({ token }) {
    ctx.guards.writable();
    // Partial downloads are not moved; finish or cancel them first.
    if (ctx.modelOps.hasPendingDownloads()) throw localModelError('LOCAL_MODEL_BUSY', 'downloads-pending');
    const result = await ctx.dirOps.apply(token, { signal: ctx.signal });
    const previous = state.dirLock;
    state.dirLock = result.lock;
    state.directoryLocked = false;
    if (previous && previous !== result.lock && !previous.locked && !previous.missing) await previous.release().catch(() => {});
    state.settings = result.settings;
    const registryRead = await ctx.registryStore.read();
    if (registryRead.state !== 'unreadable') ctx.setRegistry(registryRead.registry);
    // Identities were re-recorded by the move/repoint; stale boundary flags no longer apply.
    for (const model of state.registry?.models ?? []) if (model.ownership === 'owned') state.flags.delete(model.id);
    await ctx.refreshDirectoryFacts();
    ctx.emit.invalidate();
    return views.settingsView(state);
  }

  async function deleteModelsDirectoryResidue({ confirmPath }) {
    ctx.guards.writable();
    const result = await ctx.dirOps.deleteResidue({ confirmPath });
    state.settings = result.settings;
    ctx.emit.settings();
    return views.settingsView(state);
  }

  // ---- open folders --------------------------------------------------------------------

  async function openFolder({ kind, modelId }) {
    ctx.guards.supported();
    if (kind === 'model') {
      const model = ctx.registryModel(modelId);
      if (!model) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
      const file = model.files.find(item => item.role === 'model') ?? model.files[0];
      const absolute = views.recordedFilePath(state, model, file);
      const stat = absolute ? await ctx.fs.lstat(absolute).catch(() => null) : null;
      if (!stat?.isFile()) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'file');
      if (typeof ctx.showItemInFolder !== 'function') throw invalid('shell-unavailable');
      ctx.showItemInFolder(absolute);
      return;
    }
    const models = views.effectiveModelsDirectory(state);
    const directories = { models: models.path, runtimes: ctx.paths.runtimesDir, logs: ctx.paths.logsDir };
    const directory = directories[kind];
    if (typeof directory !== 'string') throw invalid('kind');
    if (typeof ctx.openPath !== 'function') throw localModelError('LOCAL_MODEL_FOLDER_OPEN_FAILED');
    try {
      let stat = await ctx.fs.lstat(directory).catch(error => {
        if (error?.code === 'ENOENT') return null;
        if (error?.code === 'ENOTDIR') throw localModelError('LOCAL_MODEL_FOLDER_NOT_FOUND');
        throw error;
      });
      if (!stat && kind === 'models' && models.origin === 'default' && !state.readOnly) {
        // First use can create the managed default. A pinned or selected path
        // can refer to a disconnected volume and must not be recreated here.
        const boundary = { stopAt: ctx.paths.storageCacheRoot, platform, lstat: ctx.fs.lstat };
        await assertNoSymlinkComponents(directory, boundary);
        await ctx.fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await assertNoSymlinkComponents(directory, boundary);
        stat = await ctx.fs.lstat(directory);
        if (stat.isDirectory()) await ctx.refreshDirectoryFacts();
      }
      if (!stat?.isDirectory()) throw localModelError('LOCAL_MODEL_FOLDER_NOT_FOUND');
      if (kind === 'models' && !samePath(directory, ctx.modelsDirectory(), { platform })) {
        throw localModelError('LOCAL_MODEL_REVISION_CONFLICT');
      }
      ctx.guards.supported();
      if (await ctx.openPath(directory)) throw localModelError('LOCAL_MODEL_FOLDER_OPEN_FAILED');
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('LOCAL_MODEL_')) throw error;
      throw localModelError('LOCAL_MODEL_FOLDER_OPEN_FAILED');
    }
  }

  return {
    pickImport, pickImportMmproj, confirmImport, relocate, verify,
    previewModelsDirectory, applyModelsDirectory, deleteModelsDirectoryResidue, openFolder,
  };
}
