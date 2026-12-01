// LocalModelManager: the single main-process owner of the local models feature.
// It wires stores, catalog, downloader, runtime installer, scheduler and endpoint
// proxy, keeps an in-memory projection state and publishes seq-numbered events
// (contract.d.ts LocalModelsEvent). Electron APIs are injected as small functions
// (showOpenDialog/openPath/showItemInFolder); nothing here imports 'electron'.
//
// Verification boundaries: runtime files are fully verified at install and at each
// llama-server launch (prepareLaunch); model files are hashed only at download,
// import, relocate and explicit verify. snapshot(), events and proxy lookups are
// pure in-memory projections (manager-views.mjs).

import { execFile as nodeExecFile } from 'node:child_process';
import { randomUUID as nodeRandomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import nodeOs from 'node:os';
import { promisify } from 'node:util';
import { loadCatalog, loadRuntimeManifest, selectRuntimeOptions } from './catalog.mjs';
import { effectiveRuntimeOptions } from './runtime-updates.mjs';
import { resolveEndpointPort } from './endpoint-port.mjs';
import { createEndpointProxy } from './endpoint-proxy.mjs';
import { readGgufMetadata } from './gguf.mjs';
import { createHardwareProbe, mergeListDevices } from './hardware-probe.mjs';
import { annotateHost } from './backend-selection.mjs';
import defaultHashing from './hashing.mjs';
import { startLlamaInstance } from './llama-instance.mjs';
import { createFileOps } from './manager-files.mjs';
import { createModelOps } from './manager-models.mjs';
import { createRuntimeOps } from './manager-runtime.mjs';
import * as views from './manager-views.mjs';
import { createModelDownloader } from './model-downloader.mjs';
import { createModelsDirectoryOps } from './models-directory.mjs';
import { reapOrphans } from './orphan-records.mjs';
import { pathModuleFor, samePath } from './paths.mjs';
import { errorView, localModelError } from './process-errors.mjs';
import { createRegistryStore } from './registry-store.mjs';
import { createRuntimeInstaller } from './runtime-installer.mjs';
import { createModelScheduler } from './scheduler.mjs';
import { createSettingsStore } from './settings-store.mjs';

export const TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_TOKENS = 32;
const PROGRESS_INTERVAL_MS = 250;
const defaultExecFile = promisify(nodeExecFile);

/** One-time preview tokens bound to a kind, a TTL and a bounded table. */
export function createTokenStore({ now = Date.now, randomUUID = nodeRandomUUID, ttlMs = TOKEN_TTL_MS } = {}) {
  const tokens = new Map();
  const prune = () => {
    for (const [token, item] of tokens) if (item.expiresAt <= now()) tokens.delete(token);
    while (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value);
  };
  const lookup = (token, kind) => {
    const item = typeof token === 'string' ? tokens.get(token) : undefined;
    if (!item || item.kind !== kind || item.expiresAt <= now()) {
      if (item && item.expiresAt <= now()) tokens.delete(token);
      throw localModelError('LOCAL_MODEL_TOKEN_EXPIRED');
    }
    return item;
  };
  return {
    issue(kind, data) {
      prune();
      const token = randomUUID();
      tokens.set(token, { kind, data, expiresAt: now() + ttlMs });
      return token;
    },
    /** Read without consuming (e.g. attaching an mmproj to an import preview). */
    peek: (token, kind) => lookup(token, kind).data,
    take(token, kind) {
      const { data } = lookup(token, kind);
      tokens.delete(token);
      return data;
    },
    clear: () => tokens.clear(),
  };
}

export function createLocalModelManager({
  paths,
  platform = paths?.platform ?? process.platform,
  arch = process.arch,
  kcoderBin = null,
  supervisorBin = null,
  allowUnsupervisedForDevelopment = false,
  http = null,
  os = nodeOs,
  readFile,
  execFile = defaultExecFile,
  getGPUInfo = null,
  statfs = nodeFs.statfs,
  fs = nodeFs,
  homeDir = os.homedir?.() ?? null,
  gatewayPortFile = null,
  log = () => {},
  now = Date.now,
  timers = globalThis,
  env = process.env,
  hashing = defaultHashing,
  randomUUID = nodeRandomUUID,
  showOpenDialog = null,
  openPath = null,
  showItemInFolder = null,
  // Factories, injectable for tests.
  loadCatalogDocument = loadCatalog,
  loadManifestDocument = loadRuntimeManifest,
  createSettings = createSettingsStore,
  createRegistry = createRegistryStore,
  createDirectoryOps = createModelsDirectoryOps,
  createProbe = createHardwareProbe,
  createDownloader = createModelDownloader,
  createInstaller = createRuntimeInstaller,
  createScheduler = createModelScheduler,
  startInstance = startLlamaInstance,
  reap = reapOrphans,
  resolvePort = resolveEndpointPort,
  createProxy = createEndpointProxy,
  readGguf = readGgufMetadata,
  resolveCustomSource = undefined,
} = {}) {
  if (!paths?.root) throw new TypeError('createLocalModelManager requires localModelPaths()');
  const path = pathModuleFor(platform);
  const logEvent = entry => { try { log(entry); } catch { /* diagnostics must not break the owner */ } };
  const disposeController = new AbortController();

  /** Projection state; see manager-views.mjs for the field contract. */
  const state = {
    platform, arch, paths,
    catalog: null, manifest: null, runtimeOptions: null, runtimeUpdate: null,
    settings: null, registry: null, readOnly: null,
    directoryLocked: false, directoryFacts: null, dirLock: null,
    host: null, probedHost: null,
    downloads: new Map(), scheduler: new Map(), flags: new Map(), transient: new Map(),
    runtimeActivity: null, runtimeError: null, runtimeMissing: new Set(), installingBackends: new Set(),
    endpoint: { state: 'starting', port: null, error: null },
    started: false,
  };
  let registryIndex = new Map();
  let seq = 0;
  let disposed = false;
  let startPromise = null;
  let initialHardware = null;
  let disposePromise = null;
  let proxy = null;
  const listeners = new Set();
  const throttles = new Map();
  const emittedStatus = new Map();

  // ---- events --------------------------------------------------------------

  function publish(event) {
    seq += 1;
    const full = { seq, ...event };
    for (const listener of [...listeners]) {
      try { listener(full); } catch (error) { logEvent({ event: 'local-models-listener-failed', message: String(error?.message ?? error).slice(0, 200) }); }
    }
  }

  function supportedNow() {
    return views.platformSupport({ platform, arch, options: state.runtimeOptions }).supported;
  }

  /** Coalesces progress to ≤ 4 events/s per key; `force` (state changes) sends now. */
  function throttled(key, send, force) {
    let entry = throttles.get(key);
    if (!entry) { entry = { last: Number.NEGATIVE_INFINITY, timer: null }; throttles.set(key, entry); }
    entry.send = send;
    const elapsed = now() - entry.last;
    if (force || elapsed >= PROGRESS_INTERVAL_MS) {
      if (entry.timer) { timers.clearTimeout(entry.timer); entry.timer = null; }
      entry.last = now();
      send();
      return;
    }
    if (entry.timer) return;
    entry.timer = timers.setTimeout(() => {
      entry.timer = null;
      entry.last = now();
      if (!disposed) entry.send();
    }, PROGRESS_INTERVAL_MS - elapsed);
    entry.timer?.unref?.();
  }

  function emitModel(id, { force = false } = {}) {
    if (!state.started || !supportedNow()) return;
    const current = views.modelViewById(state, id, { now: now() });
    const changed = force || !emittedStatus.has(id) || emittedStatus.get(id) !== (current?.status ?? null);
    throttled(`model:${id}`, () => {
      const view = views.modelViewById(state, id, { now: now() });
      const previous = emittedStatus.has(id) ? emittedStatus.get(id) : undefined;
      if (!view) {
        if (previous === null) return;
        emittedStatus.set(id, null);
        publish({ kind: 'model-removed', modelId: id });
        return;
      }
      emittedStatus.set(id, view.status);
      publish({ kind: 'model', model: view });
    }, changed);
  }

  const emit = {
    model: emitModel,
    runtime: ({ force = true } = {}) => throttled('runtime', () => publish({ kind: 'runtime', runtime: views.runtimeView(state) }), force),
    settings: () => publish({ kind: 'settings', settings: views.settingsView(state) }),
    host: () => { if (state.host) publish({ kind: 'host', host: state.host }); },
    endpoint: () => publish({ kind: 'endpoint', endpoint: views.endpointView(state) }),
    invalidate: () => {
      for (const view of views.modelViews(state, { now: now() })) emittedStatus.set(view.id, view.status);
      publish({ kind: 'invalidate' });
    },
  };

  // ---- store commits -------------------------------------------------------

  function setRegistry(doc) {
    state.registry = doc;
    if (state.manifest) state.runtimeOptions = effectiveRuntimeOptions(state.manifest, doc, { platform, arch });
    registryIndex = new Map((doc?.models ?? []).map(model => [model.id, model]));
    return doc;
  }
  async function commitRegistry(promise) {
    return setRegistry(await promise);
  }
  async function commitSettings(promise) {
    state.settings = await promise;
    return state.settings;
  }
  const registryModel = id => registryIndex.get(id) ?? null;
  const modelsDirectory = () => views.effectiveModelsDirectory(state).path;

  // ---- collaborators -------------------------------------------------------

  let settingsStore = null;
  let registryStore = null;
  let dirOps = null;
  const tokens = createTokenStore({ now, randomUUID });
  const probe = createProbe({
    platform, arch, os, getGPUInfo, env,
    ...(readFile ? { readFile } : {}),
    ...(execFile !== defaultExecFile ? { execFile } : {}),
  });

  const ctx = {
    state, platform, arch, path, paths, fs, statfs, hashing, http, env, execFile, now, timers, randomUUID, log: logEvent,
    kcoderBin, readGguf, resolveCustomSource, showOpenDialog, openPath, showItemInFolder,
    signal: disposeController.signal, tokens, emit,
    registryModel, modelsDirectory, commitRegistry, commitSettings, setRegistry,
    get settingsStore() { return settingsStore; },
    get registryStore() { return registryStore; },
    get dirOps() { return dirOps; },
    get scheduler() { return scheduler; },
    get downloader() { return downloader; },
    get installer() { return installer; },
    get disposed() { return disposed; },
    guards: {
      supported() {
        if (!supportedNow()) throw localModelError('LOCAL_MODEL_UNSUPPORTED_PLATFORM', `${platform}/${arch}`);
        if (disposed) throw localModelError('LOCAL_MODEL_BUSY', 'disposed');
      },
      writable() {
        ctx.guards.supported();
        if (state.readOnly) throw localModelError('LOCAL_MODEL_BUSY', `store-unreadable:${state.readOnly.reason}`);
      },
      directory() {
        if (state.directoryLocked) throw localModelError('LOCAL_MODEL_DIRECTORY_LOCKED');
      },
    },
    acquireDirectoryLock,
    refreshDirectoryFacts,
    applyHost,
    refreshHost,
    initialHardware: () => initialHardware,
  };

  const runtimeOps = createRuntimeOps(ctx);
  const modelOps = createModelOps(ctx);
  const fileOps = createFileOps(ctx);
  ctx.runtimeOps = runtimeOps;
  ctx.modelOps = modelOps;
  ctx.fileOps = fileOps;

  const scheduler = createScheduler({
    maxLoadedModels: 1,
    idleUnloadMinutes: 30,
    prepareLaunch: modelId => runtimeOps.prepareLaunch(modelId),
    startInstance: options => startInstance({
      ...options,
      logsDir: paths.logsDir,
      runDir: paths.runDir,
      home: homeDir,
      spawnOptions: { platform, supervisorBin, statusDir: path.join(paths.runDir, 'supervisor'), allowUnsupervisedForDevelopment },
    }),
    onState: (modelId, status) => {
      state.scheduler.set(modelId, status);
      emitModel(modelId);
    },
    now, timers, log: logEvent,
  });

  // The default factories need an HTTP client; injected factories (tests) do not.
  const downloader = http || createDownloader !== createModelDownloader ? createDownloader({
    http, hashing, statfs, fs, now, timers, platform,
    onUpdate: update => modelOps.onDownloadUpdate(update),
  }) : null;

  const installer = http || createInstaller !== createRuntimeInstaller ? createInstaller({
    http, hashing, statfs, fs, kcoderBin, platform, now, timers,
    runtimesDir: paths.runtimesDir,
    downloadsDir: paths.downloadsDir,
    onUpdate: update => runtimeOps.onInstallerUpdate(update),
  }) : null;

  // ---- directory lock and facts -------------------------------------------

  async function acquireDirectoryLock({ create = false } = {}) {
    const directory = modelsDirectory();
    const current = state.dirLock;
    if (current && !current.locked && !current.missing && samePath(current.directory, directory, { platform })) return current;
    const lock = await dirOps.acquireInstanceLock(directory, { create });
    state.dirLock = lock;
    const wasLocked = state.directoryLocked;
    state.directoryLocked = lock.locked;
    if (current && current !== lock && !current.locked && !current.missing) await current.release().catch(() => {});
    if (wasLocked !== lock.locked) emit.settings();
    return lock;
  }

  /** Boundary refresh of free space/writability (download, delete, move, start). */
  async function refreshDirectoryFacts() {
    const directory = modelsDirectory();
    try {
      const described = await dirOps.describe({ settings: state.settings, registry: state.registry, locked: state.directoryLocked });
      state.directoryFacts = { path: directory, writable: described.writable, freeBytes: described.freeBytes };
    } catch {
      state.directoryFacts = { path: directory, writable: null, freeBytes: null };
    }
    emit.settings();
  }

  // ---- host facts ----------------------------------------------------------

  /** Merge authoritative `--list-devices` results of the selected runtime into host facts. */
  function applyHost() {
    if (!state.probedHost) return;
    const selected = state.registry?.selectedBackend ?? null;
    const install = selected ? views.runtimeInstall(state, selected) : null;
    const merged = install?.devices ? mergeListDevices(state.probedHost, install.devices) : state.probedHost;
    // ROCm gfx support is classified against the pinned manifest's compiled targets.
    state.host = annotateHost(merged, state.runtimeOptions);
    emit.host();
    emit.runtime();
    if (state.started) emit.invalidate();
  }

  async function refreshHost({ force = false } = {}) {
    const host = await probe.probe({ force });
    if (disposed) return state.host;
    state.probedHost = host;
    applyHost();
    await modelOps.reconcileAutomaticContexts();
    return state.host;
  }

  // ---- endpoint proxy ------------------------------------------------------

  function unavailable(code, detail = null, action = null) {
    return { state: 'unavailable', error: { code, detail, action } };
  }

  /** Synchronous in-memory lookup used by the proxy for every request. */
  function resolveModel(modelId) {
    const model = registryModel(modelId);
    if (!model) return { state: 'unknown' };
    if (modelOps.isDeleting(modelId)) return unavailable('LOCAL_MODEL_BUSY', 'deleting');
    const flags = state.flags.get(modelId);
    if (flags?.fileState === 'missing') return unavailable('LOCAL_MODEL_FILE_MISSING', null, 'relocate');
    if (flags?.fileState === 'file-changed') return unavailable('LOCAL_MODEL_FILE_CHANGED', null, 'verify');
    const backend = views.launchBackend(state);
    const install = backend ? views.runtimeInstall(state, backend) : null;
    if (!install || state.runtimeMissing.has(`${install.build}-${install.backend}`)) return unavailable('LOCAL_MODEL_RUNTIME_MISSING', backend, 'reinstall-runtime');
    if (install.state === 'corrupt') return unavailable('LOCAL_MODEL_RUNTIME_CORRUPT', backend, 'reinstall-runtime');
    if (state.scheduler.get(modelId)?.blocked) return unavailable('LOCAL_MODEL_CRASH_LOOP', null, 'retry');
    return { state: 'ok' };
  }

  function listModels() {
    return (state.registry?.models ?? []).map(model => ({ id: model.id, contextTokens: model.contextTokens, capabilities: { ...model.capabilities } }));
  }

  async function startEndpoint() {
    state.endpoint = { state: 'starting', port: null, error: null };
    emit.endpoint();
    try {
      const resolved = await resolvePort({ portFile: paths.endpointPortFile, excludePortFiles: gatewayPortFile ? [gatewayPortFile] : [], fs });
      if (disposed) return;
      const created = createProxy({ port: resolved.port, scheduler, resolveModel, listModels, log: logEvent });
      const { port } = await created.start();
      proxy = created;
      if (disposed) return;
      state.endpoint = { state: 'listening', port, error: null };
      if (resolved.changed) logEvent({ event: 'local-models-endpoint-port-changed', previous: resolved.previous, port });
    } catch (error) {
      state.endpoint = { state: 'failed', port: null, error: errorView(error, 'LOCAL_MODEL_ENDPOINT_UNAVAILABLE') };
    }
    emit.endpoint();
  }

  // ---- lifecycle -----------------------------------------------------------

  async function doStart() {
    if (!views.platformSupport({ platform, arch }).supported) {
      state.started = true;
      emit.invalidate();
      return;
    }
    try {
      await reap({ runDir: paths.runDir, platform, log: logEvent });
    } catch (error) {
      logEvent({ event: 'local-models-orphan-reap-failed', code: error?.code ?? null });
    }
    try {
      const [catalog, manifest] = await Promise.all([loadCatalogDocument(), loadManifestDocument()]);
      state.catalog = catalog;
      state.manifest = manifest;
      state.runtimeOptions = selectRuntimeOptions(manifest, { platform, arch });
      if (!supportedNow()) { state.started = true; emit.invalidate(); return; }
      settingsStore = createSettings({ paths, fs });
      registryStore = createRegistry({ paths, catalogIds: catalog.entries.map(entry => entry.id), fs, clock: () => new Date(now()) });
      const [settingsRead, registryRead] = await Promise.all([settingsStore.read(), registryStore.read()]);
      if (settingsRead.state === 'unreadable') state.readOnly = { reason: `settings-${settingsRead.reason}` };
      if (registryRead.state === 'unreadable') state.readOnly = { reason: `registry-${registryRead.reason}` };
      state.settings = settingsRead.settings;
      setRegistry(registryRead.registry);
      scheduler.setIdleUnloadMinutes(state.settings?.idleUnloadMinutes ?? 30);
      dirOps = createDirectoryOps({
        paths, settingsStore, registryStore, hashing, statfs, fs, platform, now, randomUUID,
        clock: () => new Date(now()),
        blockLaunches: () => scheduler.blockLaunches(),
        stopAllUsers: async () => {
          const result = await scheduler.stopAll();
          if (!result.confirmed) throw localModelError('LOCAL_MODEL_STOP_UNCONFIRMED');
        },
      });
      try { await acquireDirectoryLock({ create: false }); } catch (error) {
        logEvent({ event: 'local-models-directory-lock-failed', code: error?.code ?? null });
      }
      await modelOps.rehydrateDownloads().catch(error => logEvent({ event: 'local-models-rehydrate-failed', code: error?.code ?? null }));
      await refreshDirectoryFacts();
    } catch (error) {
      state.readOnly ??= { reason: `start-${error?.code ?? 'failed'}` };
      logEvent({ event: 'local-models-start-failed', code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) });
    }
    if (!disposed) await startEndpoint();
    state.started = true;
    // Hardware probing may take seconds; no model is loaded at startup.
    initialHardware = refreshHost().catch(error => logEvent({ event: 'local-models-probe-failed', code: error?.code ?? null }));
    emit.invalidate();
  }

  function start() {
    startPromise ??= doStart();
    return startPromise;
  }

  async function ready() {
    await start();
    ctx.guards.supported();
  }

  async function doDispose() {
    disposed = true;
    disposeController.abort();
    await startPromise?.catch(() => {});
    if (proxy) await proxy.stop({ drainMs: 3_000 }).catch(() => ({ confirmed: false }));
    const stopped = await scheduler.dispose({ graceMs: 5_000 }).catch(() => ({ confirmed: false }));
    // Partial downloads and verified archives stay for a later resume.
    await downloader?.dispose().catch(() => {});
    await runtimeOps.cancelAll().catch(() => {});
    const lock = state.dirLock;
    if (lock && !lock.locked && !lock.missing) await lock.release().catch(() => {});
    for (const entry of throttles.values()) if (entry.timer) timers.clearTimeout(entry.timer);
    throttles.clear();
    listeners.clear();
    tokens.clear();
    return { confirmed: stopped?.confirmed === true };
  }

  // ---- public API ----------------------------------------------------------

  const wrap = fn => async (request = {}, context = {}) => {
    await ready();
    return fn(request, context);
  };

  return {
    start,
    snapshot: () => views.snapshotView(state, { seq, now: now() }),
    subscribe(listener) {
      if (typeof listener !== 'function') throw new TypeError('listener must be a function');
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refreshHardware: wrap(async () => refreshHost({ force: true })),
    updateSettings: wrap(async request => {
      ctx.guards.writable();
      const { expectedRevision, ...patch } = request;
      const doc = await commitSettings(settingsStore.update(patch, { expectedRevision }));
      scheduler.setIdleUnloadMinutes(doc.idleUnloadMinutes);
      emit.settings();
      return views.settingsView(state);
    }),
    installRuntime: wrap(request => runtimeOps.install(request)),
    checkRuntimeUpdate: wrap(request => runtimeOps.checkUpdate(request)),
    cancelRuntimeInstall: wrap(request => runtimeOps.cancelInstall(request)),
    removeRuntime: wrap(request => runtimeOps.remove(request)),
    selectRuntime: wrap(request => runtimeOps.select(request)),
    selectRuntimeVersion: wrap(request => runtimeOps.selectVersion(request)),
    previewDownload: wrap(request => modelOps.previewDownload(request)),
    download: wrap(request => modelOps.download(request)),
    pauseDownload: wrap(request => modelOps.pauseDownload(request)),
    resumeDownload: wrap(request => modelOps.resumeDownload(request)),
    cancelDownload: wrap(request => modelOps.cancelDownload(request)),
    searchMarket: wrap(request => modelOps.searchMarket(request)),
    prepareMarketDownload: wrap(request => modelOps.prepareMarketDownload(request)),
    resolveCustom: wrap(request => modelOps.resolveCustom(request)),
    addCustom: wrap(request => modelOps.addCustom(request)),
    pickImport: wrap((request, context) => fileOps.pickImport(request, context)),
    pickImportMmproj: wrap((request, context) => fileOps.pickImportMmproj(request, context)),
    confirmImport: wrap(request => fileOps.confirmImport(request)),
    relocate: wrap((request, context) => fileOps.relocate(request, context)),
    verify: wrap(request => fileOps.verify(request)),
    // The bridge method `start({ modelId })` maps here; `start()` is the owner lifecycle.
    startModel: wrap(request => modelOps.startModel(request)),
    stop: wrap(request => modelOps.stopModel(request)),
    updateModel: wrap(request => modelOps.updateModel(request)),
    diagnostics: wrap(request => modelOps.diagnostics(request)),
    previewDelete: wrap(request => modelOps.previewDelete(request)),
    delete: wrap(request => modelOps.deleteModel(request)),
    previewModelsDirectory: wrap((request, context) => fileOps.previewModelsDirectory(request, context)),
    applyModelsDirectory: wrap(request => fileOps.applyModelsDirectory(request)),
    deleteModelsDirectoryResidue: wrap(request => fileOps.deleteModelsDirectoryResidue(request)),
    openFolder: wrap(request => fileOps.openFolder(request)),
    recordRegistration: wrap(request => modelOps.recordRegistration(request)),
    onResume() {
      if (disposed) return Promise.resolve();
      return scheduler.onResume().catch(() => {});
    },
    dispose() {
      disposePromise ??= doDispose();
      return disposePromise;
    },
    // Internal hooks (tests and diagnostics); not part of the IPC surface.
    prepareLaunch: modelId => runtimeOps.prepareLaunch(modelId),
    resolveModel,
    listModels,
  };
}
