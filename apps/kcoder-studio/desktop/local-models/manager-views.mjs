// Pure projections from the local model manager's in-memory state to the IPC
// contract (contract.d.ts). Nothing here touches the filesystem, the network or a
// clock other than the injected `now`; snapshot() and every pushed event are built
// from these functions, so polling never stats, hashes or reads model files.
//
// Projection input (`state`), all fields optional unless noted:
//   platform, arch, paths            localModelPaths() result (required)
//   catalog, manifest                shipped catalog / runtime manifest (frozen)
//   runtimeOptions                   selectRuntimeOptions() for this platform/arch
//   settings, registry               store documents (null when unreadable/absent)
//   readOnly                         { reason } when a store is unreadable
//   directoryLocked                  another instance holds `.kcoder-models.lock`
//   directoryFacts                   { path, writable, freeBytes } from the last boundary check
//   host                             merged LocalModelHostFacts (OS probe + --list-devices)
//   probedHost                       OS probe only (for backend cross checks)
//   downloads                        Map<modelId, model-downloader update payload>
//   scheduler                        Map<modelId, scheduler status>
//   flags                            Map<modelId, { fileState, missing:Set, error, verifying }>
//   transient                        Map<modelId, { model }> (imports being hashed)
//   runtimeActivity, runtimeError    current runtime install progress / last failure
//   runtimeMissing                   Set of `${build}-${backend}` found missing at launch
//   installingBackends               Set of backends with an install in progress
//   endpoint                         { state, port, error }

import { backendReadiness, crossCheck, recommendBackend, withRecommendation } from './backend-selection.mjs';
import { agentSuitable, defaultContextTokens, estimateFit, memoryTopology, placementMemoryBudget } from './fit.mjs';
import { fitLevelOf, placementInput, planPlacement, recommendModels, suggestContextTokens } from './placement.mjs';
import { checkWindowsPathLength, isInside, ownedModelRelativePath, pathModuleFor, resolveOwnedPath } from './paths.mjs';

export const LOCAL_PROVIDER_ID = 'kcoder-local';
const SUPPORTED_TARGETS = new Set(['win32/x64', 'linux/x64', 'darwin/arm64']);
const LOADED_STATES = new Set(['starting', 'ready', 'stopping']);
const EMPTY_REGISTRATION = Object.freeze({ recorded: false, endpoint: null, recordedAt: null });

/** `http://127.0.0.1:<port>/v1`, the exact string the renderer registers. */
export function endpointUrl(port) {
  return `http://127.0.0.1:${port}/v1`;
}

/**
 * Supported hosts: win32/x64, linux/x64, darwin/arm64, plus darwin/x64 when the
 * manifest still carries (experimental) entries for it. `options` null = not loaded yet.
 */
export function platformSupport({ platform, arch, options = null }) {
  if (!['win32', 'linux', 'darwin'].includes(platform)) return { supported: false, unsupportedReason: 'platform' };
  const known = SUPPORTED_TARGETS.has(`${platform}/${arch}`);
  if (options === null) return known || (platform === 'darwin' && arch === 'x64')
    ? { supported: true, unsupportedReason: null } : { supported: false, unsupportedReason: 'arch' };
  if ((known || (platform === 'darwin' && arch === 'x64')) && options.length > 0) return { supported: true, unsupportedReason: null };
  return { supported: false, unsupportedReason: 'arch' };
}

/** The source whose repository names the owned directory: Hugging Face first. */
export function primarySource(file) {
  return file.sources.find(source => source.kind === 'huggingface') ?? file.sources[0];
}

/** model-downloader `files` for a catalog-shaped entry (catalog or custom). */
export function entryDownloadFiles(entry) {
  return entry.files.map(file => {
    const [owner, repo] = primarySource(file).repo.split('/');
    return {
      role: file.role,
      name: file.name.split('/').pop(),
      relativePath: ownedModelRelativePath({ owner, repo, file: file.name }),
      size: file.size,
      sha256: file.sha256,
      sources: file.sources.map(source => ({ kind: source.kind, repo: source.repo, revision: source.revision, path: file.name })),
    };
  });
}

/** Owned relative paths an entry would occupy; unsafe entries contribute nothing. */
export function entryRelativePaths(entry) {
  try { return entryDownloadFiles(entry).map(file => file.relativePath); } catch { return []; }
}

/**
 * Context a not yet downloaded entry will be registered with: custom entries keep the
 * user's explicit choice; catalog entries use the placement plan's context (the same
 * value the recommendation shows), else defaultContextTokens().
 */
export function entryContextTokens(entry, { custom = false, state = null } = {}) {
  if (custom && Number.isSafeInteger(entry?.defaults?.contextTokens)) return entry.defaults.contextTokens;
  const fallback = defaultContextTokens({ entryDefault: entry?.defaults?.contextTokens ?? null });
  if (!state || !entry) return fallback;
  const plan = planPlacement(entryPlacementInput(entry), planningTopology(state), {
    entryContextTokens: entry.defaults?.contextTokens ?? null, platform: state.platform,
  });
  return plan.placement !== 'none' && Number.isSafeInteger(plan.contextTokens) ? plan.contextTokens : fallback;
}

/** Memory topology for the backend a launch would use (re-planned when it changes). */
export function planningTopology(state) {
  return memoryTopology(state.host ?? null, { backend: launchBackend(state) });
}

/** Placement input of a catalog-shaped entry (files not on disk yet). */
export function entryPlacementInput(entry) {
  const modelFiles = entry.files.filter(file => file.role === 'model');
  const weightsBytes = sum(modelFiles);
  const mmprojBytes = entry.files.filter(file => file.role === 'mmproj').reduce((total, file) => total + file.size, 0);
  return placementInput({ weightsBytes, mmprojBytes, architecture: entry.architecture ?? null, layout: entry.layout ?? null,
    parameters: entry.parameters ?? entry.displayName, modelName: modelFiles[0]?.name });
}

/** Placement input of a registered model: catalog layout first, then the import-time layout. */
export function modelPlacementInput(model, entry = null, { meta = null } = {}) {
  const modelFiles = model.files.filter(file => file.role === 'model');
  const weightsBytes = sum(modelFiles);
  const mmprojBytes = model.files.filter(file => file.role === 'mmproj').reduce((total, file) => total + file.size, 0);
  return placementInput({
    weightsBytes, mmprojBytes, architecture: model.architecture ?? entry?.architecture ?? null,
    layout: entry?.layout ?? model.layout ?? null, parameters: entry?.parameters ?? model.displayName,
    modelName: modelFiles[0]?.name, meta,
  });
}

/** Old records did not mark the 32K/8K defaults as automatic. */
export function modelUsesAutomaticContext(model) {
  return model.automaticContext ?? (model.contextTokens === 32_768 && model.maxOutputTokens === 8_192);
}

function rowPlacementInput(row) {
  const { entry, model } = row;
  return model ? modelPlacementInput(model, row.origin === 'catalog' || model.source === 'catalog' ? entry : null) : entryPlacementInput(entry);
}

function rowPlan(state, row, topology) {
  const { entry, model } = row;
  const custom = row.origin !== 'catalog';
  const fixed = model?.contextTokens ?? (custom && Number.isSafeInteger(entry?.defaults?.contextTokens) ? entry.defaults.contextTokens : null);
  return planPlacement(rowPlacementInput(row), topology, { contextTokens: fixed, entryContextTokens: entry?.defaults?.contextTokens ?? null, platform: state.platform });
}

/**
 * Plans for every row plus the single recommendation (catalog rows only). Pure and
 * cheap: a handful of arithmetic evaluations per row, recomputed per projection.
 */
export function planning(state) {
  const topology = planningTopology(state);
  const rows = modelSources(state);
  const plans = new Map(rows.map(row => [row.id, rowPlan(state, row, topology)]));
  const ranked = rows.map(row => ({
    id: row.id,
    qualityRank: row.origin === 'catalog' && Number.isSafeInteger(row.entry?.qualityRank) ? row.entry.qualityRank : null,
    plan: plans.get(row.id),
  }));
  const { modelId, badges } = recommendModels(ranked, { hostKnown: placementMemoryBudget(topology)?.usableBytes != null });
  return { topology, plans, badges, modelId, ranked };
}

function planView(plan, badge) {
  return {
    badge,
    placement: plan.placement,
    speed: plan.speed,
    contextTokens: plan.contextTokens,
    gpuBytes: plan.gpuBytes,
    ramBytes: plan.ramBytes,
    gpuLayers: plan.gpuLayers,
    nCpuMoe: plan.nCpuMoe,
    shortfallBytes: plan.shortfallBytes,
    confidence: plan.confidence,
    layoutSource: plan.layoutSource,
  };
}

/** Requirement line and download acknowledgement use the same input as the row. */
export function placementFit(input, plan, topology, { contextTokens, requirements, freeDiskBytes }) {
  const fit = estimateFit({ topology, freeDiskBytes, model: {
    totalBytes: input.weightsBytes + input.mmprojBytes,
    contextTokens, kvBytesPerToken: input.kvBytesPerToken, requirements,
  } });
  return {
    ...fit,
    level: plan ? fitLevelOf(plan, topology) : fit.level,
    confidence: input.layoutSource === 'measured' && (!plan || plan.confidence === 'known') ? fit.confidence : 'low',
  };
}

/** Snapshot-level recommendation summary (host facts line). */
export function recommendationView(state, plan = planning(state)) {
  const { topology } = plan;
  if (!topology) return null;
  let smallest = null;
  if (!plan.modelId) {
    const catalogRows = plan.ranked.filter(row => row.qualityRank !== null);
    if (catalogRows.every(row => row.plan.placement === 'none')) {
      const sized = catalogRows.map(row => ({ row, entry: catalogEntryById(state, row.id) })).filter(item => item.entry)
        .sort((a, b) => sum(a.entry.files) - sum(b.entry.files));
      if (sized.length > 0) smallest = { modelId: sized[0].row.id, shortfallBytes: sized[0].row.plan.shortfallBytes ?? null };
    }
  }
  return {
    topology: {
      kind: topology.kind,
      backend: launchBackend(state) ?? null,
      gpuTotalBytes: topology.gpu?.totalBytes ?? null,
      gpuUsableBytes: topology.gpu ? placementMemoryBudget(topology)?.usableBytes ?? null : null,
      ramTotalBytes: topology.ram.totalBytes,
      ramUsableBytes: topology.ram.usableBytes,
      memoryTotalBytes: topology.pool?.totalBytes ?? null,
      confidence: topology.confidence,
      notes: [...topology.notes],
    },
    modelId: plan.modelId,
    smallest,
  };
}

export function effectiveModelsDirectory(state) {
  const settings = state.settings;
  if (settings?.modelsDirectory) return { path: settings.modelsDirectory.path, origin: settings.modelsDirectory.origin };
  return { path: state.paths.defaultModelsDir, origin: 'default' };
}

function catalogEntryById(state, id) {
  return state.catalog?.entries?.find(entry => entry.id === id) ?? null;
}

/**
 * Ordered row sources: catalog entries (downloaded or not), not yet downloaded custom
 * entries, downloaded custom and imported models, then transient imports.
 */
export function modelSources(state) {
  const registry = state.registry;
  const models = registry?.models ?? [];
  const byId = new Map(models.map(model => [model.id, model]));
  const rows = [];
  const seen = new Set();
  for (const entry of state.catalog?.entries ?? []) {
    const model = byId.get(entry.id);
    rows.push({ id: entry.id, entry, model: model?.source === 'catalog' ? model : null, origin: 'catalog' });
    seen.add(entry.id);
  }
  for (const entry of registry?.customEntries ?? []) {
    if (seen.has(entry.id)) continue;
    rows.push({ id: entry.id, entry, model: null, origin: 'custom' });
    seen.add(entry.id);
  }
  for (const model of models) {
    if (seen.has(model.id)) continue;
    rows.push({ id: model.id, entry: model.source === 'catalog' ? catalogEntryById(state, model.catalogId) : null, model, origin: model.source });
    seen.add(model.id);
  }
  for (const [id, item] of state.transient ?? []) {
    if (seen.has(id)) continue;
    rows.push({ id, entry: null, model: item.model, origin: 'imported', transient: true });
    seen.add(id);
  }
  return rows;
}

function sum(files) {
  return files.reduce((total, file) => total + file.size, 0);
}

/** Absolute path of a recorded registry file; null when it cannot be resolved. */
export function recordedFilePath(state, model, file) {
  if (model.ownership === 'referenced') return file.path;
  try {
    return resolveOwnedPath(effectiveModelsDirectory(state).path, file.relativePath, { platform: state.platform });
  } catch {
    return null;
  }
}

function fileKey(file) {
  return file.relativePath ?? file.path;
}

function errorOf(value) {
  if (!value) return null;
  return { code: value.code, detail: value.detail ?? null, action: value.action ?? null };
}

function downloadView(update) {
  const phase = update.phase === 'failed' ? 'paused' : update.phase;
  if (!['probing', 'downloading', 'paused', 'verifying'].includes(phase)) return null;
  return {
    downloadId: update.downloadId,
    receivedBytes: update.receivedBytes,
    totalBytes: update.totalBytes,
    bytesPerSecond: update.phase === 'downloading' ? update.bytesPerSecond ?? null : null,
    source: update.source === 'huggingface' || update.source === 'modelscope' ? update.source : null,
    phase,
  };
}

/** Scheduler failures as contract errors; stop-unconfirmed gets its own code. */
export function schedulerErrorView(status) {
  const error = status?.error;
  if (status?.stopUnconfirmed || error?.detail === 'stop-unconfirmed') {
    return { code: 'LOCAL_MODEL_STOP_UNCONFIRMED', detail: null, action: 'view-log' };
  }
  if (!error) return null;
  const view = errorOf(error);
  // Classified start failures and context mismatches always offer the log.
  if (!view.action && (view.code === 'LOCAL_MODEL_CONTEXT_MISMATCH' || view.code === 'LOCAL_MODEL_START_FAILED')) view.action = 'view-log';
  return view;
}

export function runtimeBuild(state, backend) {
  return state.runtimeOptions?.find(option => option.backend === backend)?.build ?? state.manifest?.build;
}

export function runtimeInstall(state, backend) {
  const build = runtimeBuild(state, backend);
  return state.registry?.runtimes?.find(item => item.backend === backend && item.build === build) ?? null;
}

/** Ready runtime install for the selected build of a backend, else null. */
export function readyInstall(state, backend) {
  if (!backend) return null;
  const install = runtimeInstall(state, backend);
  if (!install || install.state !== 'ready' || state.runtimeMissing?.has(`${install.build}-${install.backend}`)) return null;
  return install;
}

export function recommendation(state) {
  return recommendBackend({ platform: state.platform, arch: state.arch, host: state.probedHost ?? state.host ?? null, options: state.runtimeOptions ?? [] });
}

/** Backend a launch would use: the explicit selection, else the recommendation. */
export function launchBackend(state) {
  return state.registry?.selectedBackend ?? recommendation(state).backend;
}

function statusOf(state, row, download, scheduler, flags) {
  if (row.transient) {
    return { status: 'verifying', error: null };
  }
  if (download && download.phase !== 'completed' && download.phase !== 'cancelled') {
    if (download.phase === 'failed') return { status: 'failed', error: errorOf(download.error) };
    if (download.phase === 'paused') return { status: 'paused', error: errorOf(download.error) };
    if (download.phase === 'verifying') return { status: 'verifying', error: null };
    return { status: 'downloading', error: null };
  }
  if (!row.model) return { status: 'not-downloaded', error: null };
  if (flags?.verifying) return { status: 'verifying', error: null };
  if (flags?.fileState === 'missing') return { status: 'missing', error: errorOf(flags.error) ?? { code: 'LOCAL_MODEL_FILE_MISSING', detail: null, action: 'relocate' } };
  if (flags?.fileState === 'file-changed') return { status: 'file-changed', error: errorOf(flags.error) ?? { code: 'LOCAL_MODEL_FILE_CHANGED', detail: null, action: 'verify' } };
  switch (scheduler?.state) {
    case 'starting': return { status: 'starting', error: null };
    case 'ready': return { status: 'running', error: null };
    case 'stopping': return { status: 'stopping', error: null };
    case 'failed': return { status: 'failed', error: schedulerErrorView(scheduler) };
    default: break;
  }
  if (flags?.error) return { status: 'failed', error: errorOf(flags.error) };
  const backend = launchBackend(state);
  if (backend && !readyInstall(state, backend) && state.installingBackends?.has(backend)) return { status: 'waiting-runtime', error: null };
  return { status: 'downloaded', error: null };
}

function runView(state, scheduler, model, now) {
  if (!scheduler || !LOADED_STATES.has(scheduler.state)) return null;
  const backend = scheduler.backend ?? launchBackend(state);
  if (!backend) return null;
  const since = scheduler.loadingSince ? Date.parse(scheduler.loadingSince) : NaN;
  return {
    backend,
    contextTokens: scheduler.contextTokens ?? model.contextTokens,
    startedAt: scheduler.startedAt ?? null,
    ...(scheduler.speculativeDecoding ? { speculativeDecoding: scheduler.speculativeDecoding } : {}),
    loadingSinceMs: scheduler.state === 'starting' && Number.isFinite(since) ? Math.max(0, now - since) : null,
    inFlight: scheduler.inFlight ?? 0,
  };
}

/** One LocalModelView for a row from modelSources(). */
export function modelView(state, row, { now = Date.now(), plans = null } = {}) {
  const { entry, model } = row;
  const id = row.id;
  const flags = state.flags?.get(id) ?? null;
  const download = state.downloads?.get(id) ?? null;
  const scheduler = state.scheduler?.get(id) ?? null;
  const files = model
    ? model.files.map(file => {
      const path = row.transient ? file.path : recordedFilePath(state, model, file);
      return { role: file.role, name: file.name, size: file.size, path, present: !row.transient && path !== null && !flags?.missing?.has(fileKey(file)) };
    })
    : entry.files.map(file => ({ role: file.role, name: file.name.split('/').pop(), size: file.size, path: null, present: false }));
  const totalBytes = sum(files);
  const source = model?.source ?? (row.origin === 'catalog' ? 'catalog' : 'custom');
  const planned = plans ?? planning(state);
  const plan = planned.plans.get(id) ?? rowPlan(state, row, planned.topology);
  const contextTokens = model?.contextTokens
    ?? (row.origin === 'catalog' && plan.placement !== 'none' && Number.isSafeInteger(plan.contextTokens)
      ? plan.contextTokens : entryContextTokens(entry, { custom: row.origin !== 'catalog' }));
  const maxOutputTokens = model?.maxOutputTokens ?? Math.max(1, Math.min(entry.defaults.maxOutputTokens, contextTokens - 1));
  const input = rowPlacementInput(row);
  const architecture = input.moe ? 'moe' : model?.architecture ?? entry?.architecture ?? null;
  const freeDiskBytes = state.directoryFacts?.path === effectiveModelsDirectory(state).path ? state.directoryFacts.freeBytes ?? null : null;
  const fit = placementFit(input, plan, planned.topology, { contextTokens, freeDiskBytes, requirements: entry?.requirements });
  const { status, error } = statusOf(state, row, download, scheduler, flags);
  let downloadState = download ? downloadView(download) : null;
  // Import/relocate/verify hashing reports its progress like a verifying download.
  const progress = row.transient ? state.transient.get(id)?.progress ?? null : flags?.verifying ?? null;
  if (status === 'verifying' && progress) {
    downloadState = { downloadId: `verify-${progress.id}`, receivedBytes: progress.receivedBytes, totalBytes: progress.totalBytes, bytesPerSecond: null, source: null, phase: 'verifying' };
  }
  const origin = entry ? primarySource(entry.files[0]).repo : model?.origin?.repo ?? null;
  return {
    id,
    source,
    catalogId: model?.catalogId ?? (source === 'catalog' ? id : null),
    displayName: model?.displayName ?? entry.displayName,
    description: source === 'catalog' && entry?.description ? { 'zh-CN': entry.description['zh-CN'], en: entry.description.en } : null,
    license: model?.license ?? entry?.license ?? null,
    architecture,
    quantization: model?.quantization ?? entry?.quantization ?? null,
    origin,
    ownership: row.transient ? 'referenced' : model?.ownership ?? null,
    files,
    totalBytes,
    requirements: entry?.requirements ? { ...entry.requirements } : null,
    fit,
    plan: planView(plan, planned.badges.get(id) ?? 'unknown'),
    capabilities: { ...(model?.capabilities ?? entry.capabilities) },
    ...(source === 'catalog' && entry ? { catalogSupportsTools: entry.capabilities.tools } : {}),
    toolsVerified: source === 'catalog' && entry ? entry.toolsVerified === true : false,
    agentSuitable: agentSuitable(contextTokens),
    contextTokens,
    ...(model ? { automaticContext: modelUsesAutomaticContext(model), launchOptions: model.launchOptions } : {}),
    suggestedContextTokens: model ? suggestContextTokens(input, planned.topology) : null,
    maxOutputTokens,
    status,
    download: downloadState,
    run: model && !row.transient ? runView(state, scheduler, model, now) : null,
    error,
    registration: model?.registration ? { ...model.registration } : { ...EMPTY_REGISTRATION },
  };
}

/** View of one model id, or null when no row exists (removed). */
export function modelViewById(state, id, options) {
  const row = modelSources(state).find(item => item.id === id);
  return row ? modelView(state, row, options) : null;
}

export function modelViews(state, options = {}) {
  const plans = options.plans ?? planning(state);
  return modelSources(state).map(row => modelView(state, row, { ...options, plans }));
}

export function runtimeView(state) {
  const options = state.runtimeOptions ?? [];
  const recommended = recommendation(state);
  const registry = state.registry;
  const selected = registry?.selectedBackend ?? null;
  const selectedInstall = selected ? runtimeInstall(state, selected) : null;
  const selectedOption = selected ? options.find(option => option.backend === selected) ?? null : null;
  const warning = selected
    ? crossCheck({ host: state.probedHost ?? null, backend: selected, devices: selectedInstall?.devices ?? null, option: selectedOption })
    : null;
  const activity = state.runtimeActivity;
  return {
    build: runtimeBuild(state, selected ?? recommended.backend) ?? '',
    semver: selectedInstall?.release?.semver ?? state.manifest?.semver ?? '',
    update: state.runtimeUpdate ? {
      backend: state.runtimeUpdate.backend, build: state.runtimeUpdate.release.build, semver: state.runtimeUpdate.release.semver,
      available: state.runtimeUpdate.release.build !== runtimeBuild(state, state.runtimeUpdate.backend),
      totalBytes: state.runtimeUpdate.release.runtimes[0].assets.reduce((total, item) => total + item.size, 0),
    } : null,
    options: withRecommendation(options, recommended).map(option => ({
      backend: option.backend,
      build: option.build ?? state.manifest?.build ?? '',
      label: option.label,
      assets: option.assets.map(asset => ({ name: asset.name, size: asset.size })),
      totalBytes: option.totalBytes,
      recommended: option.recommended,
      experimental: option.experimental,
      requirement: option.requirement ?? null,
      gpuTargets: option.gpuTargets ? [...option.gpuTargets] : null,
      readiness: backendReadiness({ host: state.probedHost ?? null, option, install: readyInstall(state, option.backend) }),
    })),
    selectedBackend: selected,
    recommendedBackend: recommended.backend,
    installs: (registry?.runtimes ?? []).map(install => ({
      backend: install.backend,
      build: install.build,
      selectable: install.build === state.manifest?.build || Boolean(install.release?.runtimes.some(row => row.platform === state.platform && row.arch === state.arch && row.backend === install.backend)),
      directory: install.directory,
      bytes: install.bytes,
      installedAt: install.installedAt,
      state: state.runtimeMissing?.has(`${install.build}-${install.backend}`) ? 'missing' : install.state,
      devices: install.devices ? install.devices.map(device => ({ ...device })) : null,
    })),
    activity: activity ? {
      backend: activity.backend,
      phase: activity.phase,
      receivedBytes: activity.receivedBytes,
      totalBytes: activity.totalBytes,
      bytesPerSecond: activity.bytesPerSecond ?? null,
      source: activity.source ?? null,
    } : null,
    warning: warning ? { code: warning.code, backend: warning.backend } : null,
    error: errorOf(state.runtimeError),
  };
}

const DEFAULT_SETTINGS = Object.freeze({ revision: 0, downloadSource: 'auto', idleUnloadMinutes: 30, runtimeMirrors: [], modelsDirectoryResidue: null });

export function settingsView(state) {
  const settings = state.settings ?? DEFAULT_SETTINGS;
  const registry = state.registry;
  const platform = state.platform;
  const directory = effectiveModelsDirectory(state);
  const owned = [];
  for (const model of registry?.models ?? []) {
    if (model.ownership !== 'owned') continue;
    for (const file of model.files) if (file.relativePath) owned.push(file);
  }
  const candidates = [...owned.map(file => file.relativePath)];
  for (const entry of state.catalog?.entries ?? []) candidates.push(...entryRelativePaths(entry));
  for (const entry of registry?.customEntries ?? []) candidates.push(...entryRelativePaths(entry));
  const pathTooLong = candidates.some(relative => {
    try { return !checkWindowsPathLength(resolveOwnedPath(directory.path, relative, { platform }), { platform }); } catch { return false; }
  });
  const facts = state.directoryFacts?.path === directory.path ? state.directoryFacts : null;
  const residue = settings.modelsDirectoryResidue;
  return {
    revision: settings.revision,
    modelsDirectory: {
      path: directory.path,
      origin: directory.origin,
      outsideDefault: directory.origin !== 'default'
        && !isInside(state.paths.storageCacheRoot, directory.path, { platform, allowEqual: true }),
      writable: facts ? facts.writable ?? null : null,
      freeBytes: facts ? facts.freeBytes ?? null : null,
      usedBytes: sum(owned),
      pathTooLong,
      locked: Boolean(state.directoryLocked),
      residue: residue ? { path: residue.path, bytes: residue.bytes } : null,
    },
    runtimeCacheBytes: (registry?.runtimes ?? []).reduce((total, install) => total + install.bytes, 0),
    downloadSource: settings.downloadSource,
    idleUnloadMinutes: settings.idleUnloadMinutes,
    maxLoadedModels: 1,
    runtimeMirrors: [...settings.runtimeMirrors],
  };
}

export function endpointView(state) {
  const endpoint = state.endpoint ?? { state: 'starting', port: null, error: null };
  const listening = endpoint.state === 'listening' && Number.isSafeInteger(endpoint.port);
  return {
    providerId: LOCAL_PROVIDER_ID,
    url: listening ? endpointUrl(endpoint.port) : null,
    port: endpoint.port ?? null,
    state: endpoint.state,
    error: errorOf(endpoint.error),
  };
}

export function snapshotView(state, { seq = 0, now = Date.now() } = {}) {
  const support = platformSupport({ platform: state.platform, arch: state.arch, options: state.runtimeOptions ?? null });
  const plans = support.supported ? planning(state) : null;
  return {
    version: 1,
    seq,
    catalogVersion: state.catalog?.catalogVersion ?? '',
    supported: support.supported,
    unsupportedReason: support.unsupportedReason,
    host: state.host ?? null,
    runtime: runtimeView(state),
    settings: settingsView(state),
    endpoint: endpointView(state),
    recommendation: plans ? recommendationView(state, plans) : null,
    models: support.supported ? modelViews(state, { now, plans }) : [],
  };
}

/** Path module for the state's platform (helpers in other manager files reuse it). */
export function statePath(state) {
  return pathModuleFor(state.platform);
}
