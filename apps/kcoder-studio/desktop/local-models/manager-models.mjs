// Model operations of the LocalModelManager: download preview/confirm and job
// control, custom URL entries, model start/stop/update/diagnostics, registration
// records and two-step deletion. Only files recorded as owned in the registry are
// ever deleted; partial downloads are deleted by their downloader job (cancel).

import { createHash } from 'node:crypto';
import { resolveCustomSource as defaultResolveCustomSource, customDownloadFiles } from './custom-sources.mjs';
import { defaultContextTokens } from './fit.mjs';
import { ggufLayout } from './gguf.mjs';
import { suggestContextTokens } from './placement.mjs';
import { MAX_CONTEXT_TOKENS, MIN_CONTEXT_TOKENS, validateLaunchOptions } from './launch-args.mjs';
import { parseDraftAcceptance } from './llama-output.mjs';
import * as views from './manager-views.mjs';
import { assertNoSymlinkComponents, checkWindowsPathLength, resolveOwnedPath, samePath } from './paths.mjs';
import { errorView, localModelError } from './process-errors.mjs';
import { searchModelMarket } from './model-market.mjs';

const GIB = 1024 ** 3;
const CUSTOM_FALLBACK_CONTEXT_TOKENS = 32_768;
const MODEL_ID_PATTERN = /^[A-Za-z0-9._-]{1,96}$/;
const ENDPOINT_PATTERN = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/v1$/;
const CAPABILITY_KEYS = ['text', 'tools', 'vision', 'reasoning', 'structured_output'];
const LOADED_STATES = new Set(['starting', 'ready', 'stopping']);
const QUANTIZATION_PATTERN = /(?:^|[-_.])((?:IQ|Q)[0-9][A-Z0-9_]*|BF16|F16|F32)(?=[-_.]|$)/i;
const MARKET_CAPABILITIES = { text: true, tools: false, vision: false, reasoning: false, structured_output: false };
const MARKET_MAX_OUTPUT_TOKENS = 8192;

function invalid(detail) {
  return localModelError('LOCAL_MODEL_INVALID_REQUEST', detail);
}

function sum(files) {
  return files.reduce((total, file) => total + file.size, 0);
}

/** Exact five boolean capability flags. */
export function validateCapabilities(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('capabilities');
  const keys = Object.keys(value);
  if (keys.length !== CAPABILITY_KEYS.length || CAPABILITY_KEYS.some(key => typeof value[key] !== 'boolean')) throw invalid('capabilities');
  return Object.fromEntries(CAPABILITY_KEYS.map(key => [key, value[key]]));
}

/** Context ≥ 1024 (launch minimum) and maxOutputTokens in 1..contextTokens-1. */
export function validateLimits(contextTokens, maxOutputTokens) {
  if (!Number.isSafeInteger(contextTokens) || contextTokens < MIN_CONTEXT_TOKENS || contextTokens > MAX_CONTEXT_TOKENS) throw invalid('contextTokens');
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens >= contextTokens) throw invalid('maxOutputTokens');
}

export function quantizationFromName(name) {
  const match = QUANTIZATION_PATTERN.exec(String(name ?? '').replace(/\.gguf$/i, ''));
  return match ? match[1].toUpperCase().slice(0, 32) : null;
}

export function createModelOps(ctx) {
  const { state, platform } = ctx;
  const resolveCustomSource = ctx.resolveCustomSource ?? defaultResolveCustomSource;
  const deleting = new Set();

  const catalogEntry = id => state.catalog?.entries?.find(entry => entry.id === id) ?? null;
  const customEntry = id => state.registry?.customEntries?.find(entry => entry.id === id) ?? null;
  const entryFor = id => catalogEntry(id) ?? customEntry(id);

  function activeDownload(modelId) {
    const update = state.downloads.get(modelId);
    return update && update.phase !== 'completed' && update.phase !== 'cancelled' ? update : null;
  }

  function downloadById(downloadId) {
    for (const update of state.downloads.values()) if (update.downloadId === downloadId) return update;
    return null;
  }

  /** Ids used by registered models, custom entries, catalog entries or in-flight imports. */
  function idInUse(id) {
    return Boolean(ctx.registryModel(id) || customEntry(id) || catalogEntry(id) || state.transient.has(id));
  }

  function validateNewModelId(id) {
    if (typeof id !== 'string' || !MODEL_ID_PATTERN.test(id)) throw invalid('modelId');
    if (idInUse(id)) throw invalid('model-id-in-use');
  }

  function view(id) {
    return views.modelViewById(state, id, { now: ctx.now() });
  }

  function requireDownloader() {
    if (!ctx.downloader) throw localModelError('LOCAL_MODEL_SOURCE_UNAVAILABLE', 'network-unavailable');
  }

  /** Runtime that would have to be installed before the model can run. */
  function runtimeNeed() {
    const backend = views.launchBackend(state);
    if (!backend || views.readyInstall(state, backend)) return null;
    const option = ctx.runtimeOps.option(backend);
    return option ? { backend, totalBytes: option.totalBytes } : null;
  }

  // ---- download preview / confirm ---------------------------------------------

  async function previewDownload({ modelId }) {
    ctx.guards.writable();
    ctx.guards.directory();
    requireDownloader();
    const entry = entryFor(modelId);
    if (!entry) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
    if (ctx.registryModel(modelId)) throw invalid('already-downloaded');
    const existing = activeDownload(modelId);
    if (existing && existing.phase !== 'paused' && existing.phase !== 'failed') throw localModelError('LOCAL_MODEL_BUSY', 'download-active');
    const files = views.entryDownloadFiles(entry);
    const directory = ctx.modelsDirectory();
    const freeBytes = await ctx.dirOps.freeBytes(directory);
    state.directoryFacts = { path: directory, writable: state.directoryFacts?.path === directory ? state.directoryFacts.writable : null, freeBytes };
    const remaining = existing ? Math.max(0, existing.totalBytes - existing.receivedBytes) : sum(files);
    const requiredBytes = remaining + GIB;
    const planned = views.planning(state);
    const contextTokens = views.entryContextTokens(entry, { custom: !catalogEntry(modelId), state });
    const plan = planned.plans.get(modelId);
    const fit = views.placementFit(views.entryPlacementInput(entry), plan, planned.topology, {
      contextTokens, freeDiskBytes: freeBytes, requirements: entry.requirements,
    });
    const requirementsMet = (freeBytes === null || freeBytes >= requiredBytes) && fit.level !== 'unlikely';
    const pathTooLong = files.some(file => !checkWindowsPathLength(resolveOwnedPath(directory, file.relativePath, { platform }), { platform }));
    const runtimeNeeded = runtimeNeed();
    const token = ctx.tokens.issue('download', {
      modelId, directory, files, requirementsMet, runtimeNeeded, existingDownloadId: existing?.downloadId ?? null,
    });
    return {
      token, modelId, directory, freeBytes, requiredBytes,
      firstDownload: !state.settings?.modelsDirectory,
      fit, requirementsMet, pathTooLong, runtimeNeeded,
    };
  }

  function startRuntimeInParallel(backend) {
    if (views.readyInstall(state, backend) || state.installingBackends.has(backend)) return;
    ctx.runtimeOps.install({ backend }).catch(error => ctx.log({ event: 'local-models-runtime-install-failed', backend, code: error?.code ?? null }));
  }

  async function download({ token, acknowledgeRequirements }) {
    ctx.guards.writable();
    ctx.guards.directory();
    requireDownloader();
    const plan = ctx.tokens.peek(token, 'download');
    if (!plan.requirementsMet && acknowledgeRequirements !== true) throw invalid('requirements-not-acknowledged');
    ctx.tokens.take(token, 'download');
    if (ctx.registryModel(plan.modelId)) throw invalid('already-downloaded');
    if (!state.settings?.modelsDirectory) {
      // Q8: the default directory is pinned as an absolute path on first use.
      await ctx.commitSettings(ctx.settingsStore.pinDefault());
      ctx.emit.settings();
    }
    if (!samePath(ctx.modelsDirectory(), plan.directory, { platform })) throw localModelError('LOCAL_MODEL_REVISION_CONFLICT', 'directory-changed');
    const lock = await ctx.acquireDirectoryLock({ create: true });
    if (lock.locked) throw localModelError('LOCAL_MODEL_DIRECTORY_LOCKED');
    const existing = activeDownload(plan.modelId);
    let downloadId;
    if (existing && existing.downloadId === plan.existingDownloadId && (existing.phase === 'paused' || existing.phase === 'failed')) {
      await ctx.downloader.resume(existing.downloadId);
      downloadId = existing.downloadId;
    } else if (existing) {
      throw localModelError('LOCAL_MODEL_BUSY', 'download-active');
    } else {
      downloadId = await ctx.downloader.start({
        modelId: plan.modelId, directory: plan.directory, files: plan.files, sourcePreference: state.settings?.downloadSource ?? 'auto',
      });
    }
    // Runtime and model may download concurrently.
    if (plan.runtimeNeeded) startRuntimeInParallel(plan.runtimeNeeded.backend);
    return { downloadId };
  }

  function requireDownload(downloadId) {
    requireDownloader();
    const update = downloadById(downloadId);
    if (!update) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'download');
    return update;
  }

  async function pauseDownload({ downloadId }) {
    ctx.guards.supported();
    requireDownload(downloadId);
    await ctx.downloader.pause(downloadId);
  }

  async function resumeDownload({ downloadId }) {
    ctx.guards.writable();
    ctx.guards.directory();
    requireDownload(downloadId);
    const lock = await ctx.acquireDirectoryLock({ create: true });
    if (lock.locked) throw localModelError('LOCAL_MODEL_DIRECTORY_LOCKED');
    await ctx.downloader.resume(downloadId);
  }

  async function cancelDownload({ downloadId }) {
    ctx.guards.supported();
    const update = requireDownload(downloadId);
    await ctx.downloader.cancel(downloadId);
    if (state.downloads.get(update.modelId)?.downloadId === downloadId) state.downloads.delete(update.modelId);
    ctx.emit.model(update.modelId, { force: true });
  }

  /**
   * Placement layout of a just-verified custom download: one bounded header read of
   * the single model file at this boundary (multi-shard models stay estimated).
   */
  async function downloadedLayout(model) {
    const files = model.files.filter(file => file.role === 'model');
    if (files.length !== 1 || typeof ctx.readGguf !== 'function') return null;
    try {
      const absolute = resolveOwnedPath(ctx.modelsDirectory(), files[0].relativePath, { platform });
      return ggufLayout(await ctx.readGguf(absolute, { fs: ctx.fs }));
    } catch {
      return null;
    }
  }

  // ---- downloader events ------------------------------------------------------------

  async function complete(update) {
    const id = update.modelId;
    try {
      const entry = entryFor(id);
      if (!entry) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'entry-removed');
      const files = update.result?.files ?? [];
      const verifiedAt = new Date(ctx.now()).toISOString();
      const catalog = Boolean(catalogEntry(id));
      const first = entry.files[0];
      const source = first.sources.find(item => item.kind === update.source) ?? views.primarySource(first);
      if (catalog || entry.automaticContext) await ctx.initialHardware();
      let contextTokens = catalog ? ctx.runtimeOps.initialContextTokens(entry) : entry.defaults.contextTokens;
      const model = {
        id,
        source: catalog ? 'catalog' : 'custom',
        catalogId: catalog ? id : null,
        displayName: entry.displayName,
        ownership: 'owned',
        files: files.map(file => ({
          role: file.role, name: file.name, relativePath: file.relativePath, path: null, size: file.size, sha256: file.sha256,
          identity: { size: file.identity.size, mtimeNs: file.identity.mtimeNs, dev: file.identity.dev, ino: file.identity.ino },
          verifiedAt,
        })),
        origin: { kind: source.kind, repo: source.repo, revision: source.revision },
        capabilities: { ...entry.capabilities },
        architecture: entry.architecture ?? null,
        quantization: entry.quantization ?? null,
        license: entry.license ?? null,
        // The renderer registers the model with the target once and records it here.
        registration: { recorded: false, endpoint: null, recordedAt: null },
        createdAt: verifiedAt,
      };
      if (!catalog) model.layout = await downloadedLayout(model);
      if (entry.automaticContext) {
        const input = views.modelPlacementInput(model);
        contextTokens = suggestContextTokens(input, views.planningTopology(state))
          ?? Math.max(MIN_CONTEXT_TOKENS, defaultContextTokens({
            entryDefault: contextTokens, ggufContextLength: input.contextLength,
          }));
      }
      model.contextTokens = contextTokens;
      model.maxOutputTokens = Math.min(entry.defaults.maxOutputTokens, contextTokens - 1);
      model.automaticContext = catalog || entry.automaticContext === true;
      if (catalog) await ctx.commitRegistry(ctx.registryStore.upsertModel(model));
      else await ctx.commitRegistry(ctx.registryStore.promoteCustomEntry(id, model));
      if (state.downloads.get(id)?.downloadId === update.downloadId) state.downloads.delete(id);
    } catch (error) {
      ctx.log({ event: 'local-models-register-download-failed', modelId: id, code: error?.code ?? null });
      state.downloads.set(id, { ...update, phase: 'failed', error: errorView(error, 'LOCAL_MODEL_INVALID_REQUEST'), result: null });
    }
    ctx.emit.model(id, { force: true });
    await ctx.refreshDirectoryFacts();
  }

  function onDownloadUpdate(update) {
    if (!update || typeof update.modelId !== 'string') return;
    const id = update.modelId;
    if (update.phase === 'completed') {
      // Stay "verifying" until the registry record exists, so the row never flashes.
      state.downloads.set(id, { ...update, phase: 'verifying' });
      ctx.emit.model(id, { force: true });
      void complete(update);
      return;
    }
    if (update.phase === 'cancelled') {
      if (state.downloads.get(id)?.downloadId === update.downloadId) state.downloads.delete(id);
      ctx.emit.model(id, { force: true });
      void ctx.refreshDirectoryFacts();
      return;
    }
    const previous = state.downloads.get(id);
    state.downloads.set(id, update);
    ctx.emit.model(id, { force: previous?.phase !== update.phase });
    if (update.phase === 'failed') void ctx.refreshDirectoryFacts();
  }

  /** Load sidecars of interrupted downloads as paused jobs (start, after the lock). */
  async function rehydrateDownloads() {
    const lock = state.dirLock;
    if (!ctx.downloader || !lock || lock.locked || lock.missing) return;
    const { resumable, unknownEntries } = await ctx.downloader.inspectPartial(lock.directory);
    for (const item of resumable) {
      if (ctx.registryModel(item.modelId) || !entryFor(item.modelId)) continue;
      const update = ctx.downloader.getUpdate(item.downloadId) ?? {
        downloadId: item.downloadId, modelId: item.modelId, receivedBytes: item.receivedBytes, totalBytes: item.totalBytes,
        bytesPerSecond: null, source: null, error: null, result: null,
      };
      state.downloads.set(item.modelId, { ...update, phase: item.phase === 'failed' ? 'failed' : 'paused' });
    }
    if (unknownEntries.length > 0) ctx.log({ event: 'local-models-partial-unknown-entries', count: unknownEntries.length });
  }

  // ---- custom URL entries ------------------------------------------------------------

  async function searchMarket({ query, pageToken }) {
    ctx.guards.supported();
    if (!ctx.http) throw localModelError('LOCAL_MODEL_SOURCE_UNAVAILABLE', 'network-unavailable');
    const page = pageToken ? ctx.tokens.peek(pageToken, 'market-page') : null;
    const result = await searchModelMarket({ http: ctx.http, query, page, signal: ctx.signal });
    return {
      source: result.source,
      entries: result.entries,
      nextToken: result.next ? ctx.tokens.issue('market-page', result.next) : null,
    };
  }

  async function resolveCustom({ url }) {
    ctx.guards.writable();
    if (!ctx.http) throw localModelError('LOCAL_MODEL_SOURCE_UNAVAILABLE', 'network-unavailable');
    const resolution = await resolveCustomSource({ http: ctx.http, url, signal: ctx.signal });
    const token = ctx.tokens.issue('custom', resolution);
    return {
      token,
      source: resolution.source,
      repo: resolution.repo,
      revision: resolution.revision,
      license: resolution.license ?? null,
      candidates: resolution.candidates.map(({ name, size, sha256, role, shards }) => ({ name, size, sha256, role, shards })),
      selected: resolution.selected ?? null,
    };
  }

  async function addCustom({ token, file, mmproj, modelId, capabilities, contextTokens, maxOutputTokens }) {
    ctx.guards.writable();
    const resolution = ctx.tokens.peek(token, 'custom');
    const files = customDownloadFiles(resolution, { file, mmproj });
    const model = await saveCustomEntry(resolution, files, { file, mmproj, modelId, capabilities, contextTokens, maxOutputTokens });
    ctx.tokens.take(token, 'custom');
    return model;
  }

  async function saveCustomEntry(resolution, files, { file, mmproj, modelId, capabilities, contextTokens, maxOutputTokens, expectedRevision }) {
    validateNewModelId(modelId);
    const caps = validateCapabilities(capabilities);
    if (caps.vision && !mmproj) throw invalid('vision-requires-mmproj');
    const automaticContext = contextTokens === undefined;
    const fallbackContext = automaticContext ? CUSTOM_FALLBACK_CONTEXT_TOKENS : contextTokens;
    validateLimits(fallbackContext, maxOutputTokens);
    const entry = {
      id: modelId,
      displayName: file.split('/').pop().replace(/\.gguf$/i, '').slice(0, 128) || modelId,
      description: null,
      license: typeof resolution.license === 'string' ? resolution.license.slice(0, 64) : null,
      architecture: null,
      parameters: null,
      quantization: quantizationFromName(file.split('/').pop()),
      files: files.map(item => ({
        role: item.role,
        name: item.sources[0].path,
        size: item.size,
        sha256: item.sha256,
        sources: [{ kind: resolution.source, repo: resolution.repo, revision: resolution.revision }],
      })),
      requirements: null,
      defaults: { contextTokens: fallbackContext, maxOutputTokens },
      ...(automaticContext ? { automaticContext } : {}),
      capabilities: caps,
      toolsVerified: false,
    };
    await ctx.commitRegistry(ctx.registryStore.addCustomEntry(entry, { expectedRevision }));
    ctx.emit.model(modelId, { force: true });
    return view(modelId);
  }

  // All market files still belong to the ordinary model directory. Reuse an
  // identical bundle and refuse partial overlaps instead of sharing ownership.
  function existingMarketModel(files) {
    const pathKey = path => platform === 'linux' ? path : path.toLowerCase();
    const requested = new Map(files.map(file => [pathKey(file.relativePath), file]));
    const known = [
      ...state.registry.models.filter(model => model.ownership === 'owned'),
      ...[...(state.catalog?.entries ?? []), ...state.registry.customEntries].map(entry => ({
        id: entry.id, files: views.entryDownloadFiles(entry),
      })),
    ];
    const match = known.find(model => model.files.length === files.length && model.files.every(file => {
      const expected = requested.get(pathKey(file.relativePath));
      return expected?.sha256 === file.sha256 && expected.size === file.size && expected.role === file.role;
    }));
    if (match) return match.id;

    const directory = ctx.modelsDirectory();
    const linked = state.registry.models.filter(model => model.ownership !== 'owned');
    const linkedPaths = linked.flatMap(model => model.files.map(file => file.path).filter(Boolean));
    if (known.some(model => model.files.some(file => requested.has(pathKey(file.relativePath))))
      || linkedPaths.some(link => files.some(file => samePath(link, resolveOwnedPath(directory, file.relativePath, { platform }), { platform })))) {
      throw localModelError('LOCAL_MODEL_MARKET_FILE_CONFLICT');
    }
    return null;
  }

  async function prepareMarketDownload({ token, file, mmproj }) {
    ctx.guards.writable();
    ctx.guards.directory();
    requireDownloader();
    const resolution = ctx.tokens.peek(token, 'custom');
    const files = customDownloadFiles(resolution, { file, mmproj });
    const expectedRevision = state.registry.revision;
    let modelId = existingMarketModel(files);
    let model;
    if (!modelId) {
      const stem = file.split('/').pop().replace(/\.gguf$/i, '').slice(0, 64);
      const identity = files.map(({ relativePath, sha256 }) => [relativePath, sha256]);
      const suffix = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16);
      modelId = `market-${stem}-${suffix}`;
      model = await saveCustomEntry(resolution, files, {
        file, mmproj, modelId, capabilities: { ...MARKET_CAPABILITIES, vision: Boolean(mmproj) },
        maxOutputTokens: MARKET_MAX_OUTPUT_TOKENS, expectedRevision,
      });
    } else {
      model = view(modelId);
    }
    if (ctx.registryModel(modelId)) return { kind: 'installed', model };
    const existing = activeDownload(modelId);
    if (existing && existing.phase !== 'paused' && existing.phase !== 'failed') return { kind: 'downloading', model };
    const preview = await previewDownload({ modelId });
    return { kind: 'preview', model, preview };
  }

  // ---- run control ----------------------------------------------------------------

  function requireModel(modelId) {
    const model = ctx.registryModel(modelId);
    if (!model) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
    return model;
  }

  async function startModel({ modelId }) {
    ctx.guards.supported();
    requireModel(modelId);
    if (deleting.has(modelId) || state.flags.get(modelId)?.verifying) throw localModelError('LOCAL_MODEL_BUSY', 'model-busy');
    const status = state.scheduler.get(modelId);
    // An explicit start is the user's retry after a failure or crash loop.
    if (status?.state === 'failed' || status?.blocked) ctx.scheduler.resetFailures(modelId);
    await ctx.scheduler.start(modelId);
  }

  async function stopModel({ modelId }) {
    ctx.guards.supported();
    requireModel(modelId);
    const result = await ctx.scheduler.stop(modelId);
    if (!result?.confirmed) throw localModelError('LOCAL_MODEL_STOP_UNCONFIRMED', null, { action: 'view-log' });
  }

  async function updateModel(request) {
    ctx.guards.writable();
    const model = requireModel(request.modelId);
    if (Object.keys(request).every(key => key === 'modelId')) throw invalid('empty-update');
    if (request.automaticContext !== undefined && typeof request.automaticContext !== 'boolean') throw invalid('automaticContext');
    const launchOptions = request.launchOptions === undefined ? undefined : validateLaunchOptions(request.launchOptions);
    await ctx.commitRegistry(ctx.registryStore.update(doc => {
      const target = doc.models.find(item => item.id === model.id);
      if (!target) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
      const contextTokens = request.contextTokens ?? target.contextTokens;
      const maxOutputTokens = request.maxOutputTokens ?? target.maxOutputTokens;
      validateLimits(contextTokens, maxOutputTokens);
      const capabilities = request.capabilities === undefined ? target.capabilities : validateCapabilities(request.capabilities);
      if (capabilities.vision && !target.files.some(file => file.role === 'mmproj')) throw invalid('vision-requires-mmproj');
      target.contextTokens = contextTokens;
      target.maxOutputTokens = maxOutputTokens;
      target.capabilities = capabilities;
      if (request.automaticContext !== undefined) target.automaticContext = request.automaticContext;
      else if (request.contextTokens !== undefined) target.automaticContext = false;
      if (launchOptions !== undefined) target.launchOptions = launchOptions;
      return doc;
    }));
    if (request.automaticContext) {
      await ctx.initialHardware();
      await reconcileAutomaticContexts();
    }
    // A running instance keeps its context; the view's run.contextTokens shows it until restart.
    ctx.emit.model(model.id, { force: true });
    return view(model.id);
  }

  /** Reconcile saved automatic values after hardware probing, or before the owned launch. */
  async function reconcileAutomaticContexts({ modelId, layout } = {}) {
    if (ctx.disposed || state.readOnly || !state.registry || !state.host) return;
    const topology = views.planningTopology(state);
    const suggestion = model => {
      if (modelId && model.id !== modelId || deleting.has(model.id) || !views.modelUsesAutomaticContext(model)) return null;
      if (!modelId && LOADED_STATES.has(state.scheduler.get(model.id)?.state)) return null;
      const entry = model.source === 'catalog' ? catalogEntry(model.catalogId) : null;
      const input = views.modelPlacementInput(layout ? { ...model, layout } : model, entry);
      return suggestContextTokens(input, topology);
    };
    if (!state.registry.models.some(model => {
      const next = suggestion(model);
      return next !== null && next !== model.contextTokens;
    })) return;
    await ctx.commitRegistry(ctx.registryStore.update(doc => {
      let changed = false;
      for (const model of doc.models) {
        const next = suggestion(model);
        if (next === null || next === model.contextTokens) continue;
        model.contextTokens = next;
        model.maxOutputTokens = Math.min(model.maxOutputTokens, next - 1);
        model.automaticContext = true;
        if (layout && model.source !== 'catalog') model.layout = layout;
        changed = true;
      }
      return changed ? doc : undefined;
    }));
    ctx.emit.invalidate();
  }

  async function diagnostics({ modelId }) {
    ctx.guards.supported();
    if (!ctx.registryModel(modelId) && !state.scheduler.has(modelId)) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
    const result = ctx.scheduler.diagnostics(modelId);
    const backend = state.scheduler.get(modelId)?.backend ?? views.launchBackend(state);
    const install = backend ? ctx.runtimeOps.installFor(backend) : null;
    const lastExit = result.lastExit;
    const logTail = (Array.isArray(result.logTail) ? result.logTail : []).slice(-200).map(line => String(line).slice(0, 2048));
    return {
      modelId,
      launchArgs: Array.isArray(result.launchArgs) ? result.launchArgs.map(String) : null,
      logTail,
      draftAcceptance: parseDraftAcceptance(logTail),
      devices: install?.devices ? install.devices.map(device => ({ ...device })) : null,
      lastExit: lastExit ? {
        code: Number.isSafeInteger(lastExit.code) ? lastExit.code : null,
        signal: typeof lastExit.signal === 'string' ? lastExit.signal : null,
        at: typeof lastExit.at === 'string' ? lastExit.at : new Date(ctx.now()).toISOString(),
      } : null,
    };
  }

  async function recordRegistration({ modelId, state: registrationState, endpoint }) {
    ctx.guards.writable();
    const model = requireModel(modelId);
    if (typeof endpoint !== 'string' || !ENDPOINT_PATTERN.test(endpoint) || Number(ENDPOINT_PATTERN.exec(endpoint)[1]) > 65_535) throw invalid('endpoint');
    if (registrationState !== 'registered' && registrationState !== 'removed') throw invalid('state');
    const recorded = registrationState === 'registered';
    // Idempotent: the renderer may record the same outcome repeatedly.
    if (model.registration.recorded === recorded && model.registration.endpoint === endpoint) return;
    await ctx.commitRegistry(ctx.registryStore.setRegistration(modelId, { recorded, endpoint }));
    ctx.emit.model(modelId, { force: true });
  }

  // ---- deletion ----------------------------------------------------------------------

  function fileKeys(model) {
    return model.files.map(file => file.relativePath ?? file.path);
  }

  async function previewDelete({ modelId }) {
    ctx.guards.writable();
    const model = ctx.registryModel(modelId);
    const custom = customEntry(modelId);
    const download = activeDownload(modelId);
    if (!model && !custom && !download) {
      throw entryFor(modelId) ? invalid('nothing-to-delete') : localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
    }
    if (model?.ownership === 'owned') ctx.guards.directory();
    const files = model?.ownership === 'owned'
      ? model.files.map(file => ({ path: views.recordedFilePath(state, model, file), size: file.size }))
      : [];
    const token = ctx.tokens.issue('delete', { modelId, ownership: model?.ownership ?? null, files: model ? fileKeys(model) : [] });
    return {
      token, modelId,
      ownership: model?.ownership ?? null,
      files,
      totalBytes: sum(files),
      running: LOADED_STATES.has(state.scheduler.get(modelId)?.state),
    };
  }

  /** Unlink exactly the recorded owned files, then prune now-empty owner/repo dirs. */
  async function deleteOwnedFiles(model) {
    const directory = ctx.modelsDirectory();
    const parents = new Set();
    for (const file of model.files) {
      const absolute = resolveOwnedPath(directory, file.relativePath, { platform });
      await assertNoSymlinkComponents(absolute, { stopAt: directory, platform, lstat: ctx.fs.lstat });
      let stat;
      try {
        stat = await ctx.fs.lstat(absolute);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
        throw error;
      }
      if (!stat.isFile()) {
        ctx.log({ event: 'local-models-delete-skipped', modelId: model.id, reason: 'not-a-regular-file' });
        continue;
      }
      await ctx.fs.unlink(absolute);
      const parts = file.relativePath.split('/');
      for (let depth = parts.length - 1; depth >= 1; depth -= 1) parents.add(parts.slice(0, depth).join('/'));
    }
    const ordered = [...parents].sort((a, b) => b.split('/').length - a.split('/').length);
    for (const relative of ordered) {
      // rmdir never removes a non-empty directory (unknown siblings stay).
      await ctx.fs.rmdir(ctx.path.join(directory, ...relative.split('/'))).catch(() => {});
    }
  }

  async function deleteModel({ token }) {
    ctx.guards.writable();
    const plan = ctx.tokens.take(token, 'delete');
    const id = plan.modelId;
    const model = ctx.registryModel(id);
    if (model && (model.ownership !== plan.ownership || JSON.stringify(fileKeys(model)) !== JSON.stringify(plan.files))) {
      throw localModelError('LOCAL_MODEL_REVISION_CONFLICT', 'model-changed');
    }
    if (!model && plan.ownership !== null) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
    if (model?.ownership === 'owned') ctx.guards.directory();
    if (deleting.has(id)) throw localModelError('LOCAL_MODEL_BUSY', 'deleting');
    deleting.add(id);
    try {
      const stopped = await ctx.scheduler.stop(id);
      if (!stopped?.confirmed) throw localModelError('LOCAL_MODEL_STOP_UNCONFIRMED', null, { action: 'view-log' });
      const download = activeDownload(id);
      if (download && ctx.downloader) {
        // Cancelling deletes only that job's own partial files and sidecar.
        await ctx.downloader.cancel(download.downloadId).catch(error => { if (error?.code !== 'LOCAL_MODEL_NOT_FOUND') throw error; });
        state.downloads.delete(id);
      }
      if (model?.ownership === 'owned') await deleteOwnedFiles(model);
      if (model) await ctx.commitRegistry(ctx.registryStore.removeModel(id));
      else if (customEntry(id)) await ctx.commitRegistry(ctx.registryStore.removeCustomEntry(id));
      ctx.scheduler.forget(id);
      state.scheduler.delete(id);
      state.flags.delete(id);
    } finally {
      deleting.delete(id);
    }
    // Catalog rows reappear as not-downloaded; others are removed.
    ctx.emit.model(id, { force: true });
    await ctx.refreshDirectoryFacts();
  }

  return {
    previewDownload, download, pauseDownload, resumeDownload, cancelDownload, onDownloadUpdate, rehydrateDownloads,
    searchMarket, prepareMarketDownload, resolveCustom, addCustom, startModel, stopModel, updateModel, reconcileAutomaticContexts, diagnostics, recordRegistration,
    previewDelete, deleteModel,
    isDeleting: id => deleting.has(id),
    hasPendingDownloads: () => [...state.downloads.values()].some(update => update.phase !== 'completed' && update.phase !== 'cancelled'),
    idInUse, validateNewModelId,
  };
}
