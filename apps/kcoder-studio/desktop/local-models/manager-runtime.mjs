// Runtime operations of the LocalModelManager: install/cancel/remove/select a
// llama.cpp runtime, probe its devices once after install, and prepare each
// llama-server launch. prepareLaunch is the Q15 launch boundary: full runtime
// verification (installer.verify) plus a stat-only identity check of the model
// files. It never hashes a GGUF file and does no other I/O, except one bounded GGUF
// header read for models without a recorded layout (cached per file identity).
// Placement (-ngl / --n-cpu-moe / --fit) comes from placement.mjs, the same plan the
// card's recommendation shows, re-planned for the selected backend and current
// host facts (including `--list-devices` free memory).

import { ggufLayout } from './gguf.mjs';
import { selectRuntimeOptions } from './catalog.mjs';
import { filterLaunchEnvironment } from './launch-args.mjs';
import { parseListDevices } from './llama-output.mjs';
import * as views from './manager-views.mjs';
import { launchPlacement, planPlacement } from './placement.mjs';
import { assertNoSymlinkComponents, resolveOwnedPath, samePath } from './paths.mjs';
import { errorView, isAbortError, localModelError } from './process-errors.mjs';
import { fileIdentity, sameIdentity } from './registry-store.mjs';
import { resolveStableRuntime } from './runtime-updates.mjs';

const LIST_DEVICES_TIMEOUT_MS = 30_000;
const LIST_DEVICES_MAX_OUTPUT = 64 * 1024;
const LOADED_STATES = new Set(['starting', 'ready', 'stopping']);
const REQUIRED_UPDATE_FLAGS = ['--host', '--port', '--no-ui', '--ctx-size', '--gpu-layers', '--fit', '--flash-attn',
  '--jinja', '--mmproj', '--spec-type', '--spec-ngram-simple-size-n', '--spec-ngram-simple-size-m', 'ngram-simple', 'draft-mtp'];

function runtimeKey(install) {
  return `${install.build}-${install.backend}`;
}

function safeBytes(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Bounded, registry-valid device records from `--list-devices` output. */
export function deviceRecords(text) {
  return parseListDevices(text).slice(0, 16).map(device => ({
    name: String(device.name).slice(0, 128),
    description: String(device.description ?? '').slice(0, 256),
    totalBytes: safeBytes(device.totalBytes),
    freeBytes: safeBytes(device.freeBytes),
  }));
}

export function createRuntimeOps(ctx) {
  const { state, platform, arch, path } = ctx;
  const ggufCache = new Map();

  const option = backend => (state.runtimeOptions ?? []).find(item => item.backend === backend) ?? null;
  const installFor = backend => views.runtimeInstall(state, backend);
  const optionFrom = release => selectRuntimeOptions(release, { platform, arch })[0] ?? null;

  function emitAllModels() {
    if (state.started) ctx.emit.invalidate();
  }

  // ---- installer progress --------------------------------------------------

  function onInstallerUpdate(update) {
    if (!update || !state.installingBackends.has(update.backend)) return;
    if (update.error) return; // final failure is reported by install()
    state.runtimeActivity = {
      backend: update.backend,
      phase: update.phase,
      receivedBytes: update.receivedBytes ?? 0,
      totalBytes: update.totalBytes ?? 0,
      bytesPerSecond: update.bytesPerSecond ?? null,
      source: typeof update.source === 'string' ? update.source.slice(0, 255) : null,
    };
    ctx.emit.runtime({ force: false });
  }

  // ---- device probe ---------------------------------------------------------

  /** `<binary> --list-devices` once after install: bounded, owned, no shell. */
  async function probeDevices(record, binaryPath) {
    const environment = filterLaunchEnvironment(ctx.env, platform);
    if (platform === 'linux') {
      const existing = typeof ctx.env?.LD_LIBRARY_PATH === 'string' ? ctx.env.LD_LIBRARY_PATH : '';
      environment.LD_LIBRARY_PATH = existing ? `${record.directory}:${existing}` : record.directory;
    }
    let output = '';
    try {
      const result = await ctx.execFile(binaryPath, ['--list-devices'], {
        cwd: path.dirname(binaryPath), env: environment, timeout: LIST_DEVICES_TIMEOUT_MS,
        maxBuffer: LIST_DEVICES_MAX_OUTPUT, windowsHide: true, shell: false, encoding: 'utf8',
      });
      output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
    } catch (error) {
      output = `${typeof error?.stdout === 'string' ? error.stdout : ''}\n${typeof error?.stderr === 'string' ? error.stderr : ''}`;
      if (!output.trim()) {
        ctx.log({ event: 'local-models-list-devices-failed', backend: record.backend, code: error?.code ?? null });
        return null;
      }
    }
    const devices = deviceRecords(output.slice(0, LIST_DEVICES_MAX_OUTPUT * 2));
    const current = installFor(record.backend);
    if (!current || current.directory !== record.directory) return devices;
    await ctx.commitRegistry(ctx.registryStore.upsertRuntime({ ...current, devices }));
    ctx.applyHost();
    return devices;
  }

  // ---- install / cancel / remove / select ------------------------------------

  function assertRuntimeIdle(backend) {
    if ([...state.scheduler.values()].some(status => LOADED_STATES.has(status.state) &&
      (status.backend === backend || (status.backend === null && state.registry?.selectedBackend === backend)))) {
      throw localModelError('LOCAL_MODEL_RUNTIME_IN_USE', backend);
    }
  }

  async function removeInstalled(record) {
    const unblock = ctx.scheduler.blockLaunches();
    try {
      assertRuntimeIdle(record.backend);
      await ctx.installer?.remove({ directory: record.directory });
      await ctx.commitRegistry(ctx.registryStore.removeRuntime(record.backend, { build: record.build }));
      state.runtimeMissing.delete(runtimeKey(record));
    } finally { unblock(); }
  }

  async function checkUpdate({ backend }) {
    ctx.guards.supported();
    if (!option(backend) || !ctx.http) throw localModelError('LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE', 'backend-or-network-unavailable');
    state.runtimeUpdate = null;
    ctx.emit.runtime();
    const release = await resolveStableRuntime({ http: ctx.http, bundled: state.manifest, backend, platform, arch, signal: ctx.signal });
    const reported = optionFrom(release);
    const current = option(backend);
    if (reported.build === current.build && reported.assets.some((asset, index) => {
      const owned = current.assets[index];
      return !owned || asset.name !== owned.name || asset.size !== owned.size || asset.sha256 !== owned.sha256;
    })) throw localModelError('LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE', 'release-identity-conflict');
    state.runtimeUpdate = { backend, release };
    ctx.emit.runtime();
    return views.runtimeView(state).update;
  }

  async function assertCompatibleRuntime(binaryPath, directory) {
    const env = filterLaunchEnvironment(ctx.env, platform);
    if (platform === 'linux') {
      const existing = typeof ctx.env?.LD_LIBRARY_PATH === 'string' ? ctx.env.LD_LIBRARY_PATH : '';
      env.LD_LIBRARY_PATH = existing ? `${directory}:${existing}` : directory;
    }
    const result = await ctx.execFile(binaryPath, ['--help'], {
      cwd: path.dirname(binaryPath), env, timeout: 20_000, maxBuffer: 256 * 1024, windowsHide: true, signal: ctx.signal,
    }).catch(error => {
      if (isAbortError(error)) throw error;
      throw localModelError('LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE', 'runtime-help-failed');
    });
    const help = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    if (REQUIRED_UPDATE_FLAGS.some(flag => !help.includes(flag))) {
      throw localModelError('LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE', 'runtime-flag-incompatible');
    }
  }

  async function install({ backend, build }) {
    ctx.guards.writable();
    const update = build !== undefined;
    const release = update ? state.runtimeUpdate?.release : installFor(backend)?.release;
    if (update && (state.runtimeUpdate?.backend !== backend || release?.build !== build)) {
      throw localModelError('LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE', 'check-update-required');
    }
    const selectedOption = update ? optionFrom(release) : option(backend);
    if (!selectedOption) throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'backend-unavailable');
    if (!ctx.installer) throw localModelError('LOCAL_MODEL_SOURCE_UNAVAILABLE', 'network-unavailable');
    if (state.installingBackends.has(backend) || ctx.installer.isInstalling(backend)) throw localModelError('LOCAL_MODEL_BUSY', backend);
    const existing = state.registry?.runtimes.find(item => item.backend === backend && item.build === selectedOption.build);
    if (existing && existing.state === 'ready' && !state.runtimeMissing.has(runtimeKey(existing))) {
      if (update && selectedOption.build !== views.runtimeBuild(state, backend)) await selectVersion({ backend, build });
      return;
    }
    state.installingBackends.add(backend);
    state.runtimeError = null;
    state.runtimeActivity = { backend, phase: 'downloading', receivedBytes: 0, totalBytes: selectedOption.totalBytes, bytesPerSecond: null, source: null };
    ctx.emit.runtime();
    emitAllModels();
    try {
      if (existing) {
        // Reinstall over a corrupt/missing runtime: remove only that owned directory.
        await removeInstalled(existing);
      }
      const result = await ctx.installer.install({
        option: selectedOption, build: selectedOption.build, mirrors: state.settings?.runtimeMirrors ?? [], signal: ctx.signal,
      });
      if (update) {
        try { await assertCompatibleRuntime(result.binaryPath, result.directory); }
        catch (error) { await ctx.installer.remove({ directory: result.directory }); throw error; }
      }
      const record = {
        backend, build: result.build, directory: result.directory, manifestSha256: result.manifestSha256,
        bytes: result.bytes, installedAt: new Date(ctx.now()).toISOString(), devices: null, state: 'ready',
        ...(release ? { release } : {}),
      };
      await ctx.commitRegistry(ctx.registryStore.upsertRuntime(record, { activate: update || existing?.active === true }));
      if (!state.registry.selectedBackend) await ctx.commitRegistry(ctx.registryStore.setSelectedBackend(backend));
      state.runtimeActivity = { backend, phase: 'probing', receivedBytes: record.bytes, totalBytes: record.bytes, bytesPerSecond: null, source: null };
      ctx.emit.runtime();
      ctx.emit.settings();
      // Device probing is advisory: a failure leaves devices unknown, not the install failed.
      if (!ctx.disposed) {
        await probeDevices(record, result.binaryPath).catch(error => ctx.log({ event: 'local-models-list-devices-failed', backend, code: error?.code ?? null }));
      }
    } catch (error) {
      if (isAbortError(error)) return;
      state.runtimeError = errorView(error, 'LOCAL_MODEL_RUNTIME_INSTALL_FAILED');
      throw error;
    } finally {
      state.installingBackends.delete(backend);
      state.runtimeActivity = null;
      ctx.emit.runtime();
      emitAllModels();
    }
  }

  async function cancelInstall({ backend }) {
    ctx.guards.supported();
    if (!state.installingBackends.has(backend)) return;
    await ctx.installer?.cancel(backend);
  }

  async function remove({ backend }) {
    ctx.guards.writable();
    if (state.installingBackends.has(backend)) throw localModelError('LOCAL_MODEL_BUSY', backend);
    const record = installFor(backend);
    if (!record) throw localModelError('LOCAL_MODEL_RUNTIME_MISSING', backend);
    await removeInstalled(record);
    ctx.applyHost();
    ctx.emit.runtime();
    ctx.emit.settings();
    emitAllModels();
  }

  async function select({ backend }) {
    ctx.guards.writable();
    if (!option(backend)) throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'backend-unavailable');
    if (!views.readyInstall(state, backend)) throw localModelError('LOCAL_MODEL_RUNTIME_MISSING', backend, { action: 'reinstall-runtime' });
    await ctx.commitRegistry(ctx.registryStore.setSelectedBackend(backend));
    // Running models keep their process; the next launch uses the new backend.
    ctx.applyHost();
    ctx.emit.runtime();
    emitAllModels();
  }

  async function selectVersion({ backend, build }) {
    ctx.guards.writable();
    if (state.installingBackends.has(backend)) throw localModelError('LOCAL_MODEL_BUSY', backend);
    const record = state.registry?.runtimes.find(item => item.backend === backend && item.build === build);
    const selected = record?.release ? optionFrom(record.release)
      : build === state.manifest.build ? selectRuntimeOptions(state.manifest, { platform, arch }).find(item => item.backend === backend) : null;
    if (!record || !selected || record.state !== 'ready') throw localModelError('LOCAL_MODEL_RUNTIME_MISSING', backend);
    await ctx.installer.verify({ directory: record.directory, manifestSha256: record.manifestSha256, binary: selected.binary, signal: ctx.signal });
    await ctx.commitRegistry(ctx.registryStore.selectRuntimeBuild(backend, build, record.manifestSha256));
    state.runtimeMissing.delete(runtimeKey(record));
    ctx.applyHost();
    ctx.emit.runtime();
    emitAllModels();
  }

  async function cancelAll() {
    await Promise.all([...state.installingBackends].map(backend => ctx.installer?.cancel(backend).catch(() => {})));
  }

  // ---- launch boundary --------------------------------------------------------

  function setFileFlag(modelId, fileState, key, error) {
    const flags = state.flags.get(modelId) ?? { fileState: null, missing: new Set(), error: null, verifying: null };
    flags.fileState = fileState;
    if (fileState === 'missing' && key) flags.missing.add(key);
    flags.error = error;
    state.flags.set(modelId, flags);
    ctx.emit.model(modelId, { force: true });
  }

  function clearFileFlags(modelId) {
    const flags = state.flags.get(modelId);
    if (!flags || (!flags.fileState && !flags.error && flags.missing.size === 0)) return;
    flags.fileState = null;
    flags.error = null;
    flags.missing.clear();
    if (!flags.verifying) state.flags.delete(modelId);
    ctx.emit.model(modelId, { force: true });
  }

  /** lstat-only identity check; returns the absolute path or throws a coded error. */
  async function checkFile(model, file, modelsDir) {
    const key = file.relativePath ?? file.path;
    const missing = () => {
      const action = model.ownership === 'referenced' ? 'relocate' : 'redownload';
      const error = localModelError('LOCAL_MODEL_FILE_MISSING', file.name, { action });
      setFileFlag(model.id, 'missing', key, { code: error.code, detail: error.detail, action });
      return error;
    };
    let absolute;
    if (model.ownership === 'owned') {
      absolute = resolveOwnedPath(modelsDir, file.relativePath, { platform });
      await assertNoSymlinkComponents(absolute, { stopAt: modelsDir, platform, lstat: ctx.fs.lstat });
    } else {
      absolute = file.path;
    }
    let stat;
    try {
      stat = await ctx.fs.lstat(absolute, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw missing();
      throw error;
    }
    if (model.ownership === 'referenced') {
      const real = await ctx.fs.realpath(absolute).catch(() => null);
      if (stat.isSymbolicLink() || !real || !samePath(real, absolute, { platform })) {
        const error = localModelError('LOCAL_MODEL_FILE_CHANGED', file.name, { action: 'relocate' });
        setFileFlag(model.id, 'file-changed', null, { code: error.code, detail: error.detail, action: 'relocate' });
        throw error;
      }
    }
    if (!stat.isFile() || !sameIdentity(fileIdentity(stat), file.identity)) {
      const error = localModelError('LOCAL_MODEL_FILE_CHANGED', file.name, { action: 'verify' });
      setFileFlag(model.id, 'file-changed', null, { code: error.code, detail: error.detail, action: 'verify' });
      throw error;
    }
    return absolute;
  }

  /** Reads GGUF metadata at launch when needed, reusing it only for the same file identity. */
  async function headerMetadata(modelPath, identity) {
    const key = `${modelPath}\0${identity.dev}:${identity.ino}:${identity.size}:${identity.mtimeNs}`;
    if (ggufCache.has(key)) return ggufCache.get(key);
    const metadata = await ctx.readGguf(modelPath, { fs: ctx.fs }).catch(() => null);
    if (ggufCache.size >= 32) ggufCache.clear();
    if (metadata !== null) ggufCache.set(key, metadata);
    return metadata;
  }

  /**
   * Scheduler hook: resolves `{ launch, expectedContextTokens, backend }` or throws
   * a coded error (RUNTIME_MISSING/RUNTIME_CORRUPT/FILE_MISSING/FILE_CHANGED/BUSY).
   */
  async function prepareLaunch(modelId) {
    const model = ctx.registryModel(modelId);
    if (!model) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
    if (ctx.modelOps.isDeleting(modelId) || state.flags.get(modelId)?.verifying) throw localModelError('LOCAL_MODEL_BUSY', 'model-busy');
    const backend = views.launchBackend(state);
    const selectedOption = backend ? option(backend) : null;
    const install = backend ? installFor(backend) : null;
    if (!backend || !selectedOption || !install || state.runtimeMissing.has(runtimeKey(install))) {
      throw localModelError('LOCAL_MODEL_RUNTIME_MISSING', backend, { action: 'reinstall-runtime' });
    }
    if (install.state !== 'ready') throw localModelError('LOCAL_MODEL_RUNTIME_CORRUPT', backend, { action: 'reinstall-runtime' });
    let binaryPath;
    try {
      ({ binaryPath } = await ctx.installer.verify({ directory: install.directory, manifestSha256: install.manifestSha256, binary: selectedOption.binary, signal: ctx.signal }));
    } catch (error) {
      if (error?.code === 'LOCAL_MODEL_RUNTIME_MISSING') {
        state.runtimeMissing.add(runtimeKey(install));
        ctx.emit.runtime();
      } else if (error?.code === 'LOCAL_MODEL_RUNTIME_CORRUPT') {
        await ctx.commitRegistry(ctx.registryStore.upsertRuntime({ ...install, state: 'corrupt' })).catch(() => {});
        ctx.emit.runtime();
      }
      throw error;
    }
    const modelsDir = ctx.modelsDirectory();
    const resolved = [];
    for (const file of model.files) resolved.push({ file, absolute: await checkFile(model, file, modelsDir) });
    clearFileFlags(modelId);
    const modelFiles = resolved.filter(item => item.file.role === 'model');
    const mmproj = resolved.find(item => item.file.role === 'mmproj') ?? null;
    const entry = model.source === 'catalog' ? (state.catalog?.entries ?? []).find(item => item.id === model.catalogId) ?? null : null;
    const recorded = entry?.layout ?? model.layout ?? null;
    const needsLayout = !recorded?.contextLength && backend !== 'cpu' && modelFiles.length === 1;
    const primary = modelFiles[0];
    const metadata = needsLayout ? await headerMetadata(primary.absolute, primary.file.identity) : null;
    const layout = (needsLayout ? ggufLayout(metadata) : null) ?? recorded;
    const input = views.modelPlacementInput({ ...model, layout }, entry ? { ...entry, layout } : null);
    if (views.modelUsesAutomaticContext(model)) {
      await ctx.initialHardware();
      await ctx.refreshHost({ force: true }).catch(error => ctx.log({ event: 'local-models-probe-failed', code: error?.code ?? null }));
      await ctx.modelOps.reconcileAutomaticContexts({ modelId, layout });
    }
    const configured = ctx.registryModel(modelId);
    if (!configured) throw localModelError('LOCAL_MODEL_NOT_FOUND', 'model');
    const { contextTokens, launchOptions = {} } = configured;
    const speculativeDecoding = launchOptions.speculativeDecoding ?? 'none';
    if (speculativeDecoding === 'draft-mtp') {
      const currentMetadata = needsLayout ? metadata : await headerMetadata(primary.absolute, primary.file.identity);
      if (!(currentMetadata?.nextnPredictLayers > 0)) throw localModelError('LOCAL_MODEL_MTP_UNAVAILABLE');
    }
    const plan = planPlacement(input, views.planningTopology(state), { contextTokens, platform, allowOffload: true });
    const placement = launchPlacement(plan, { platform });
    ctx.log({
      event: 'local-models-placement', modelId, backend, placement: plan.placement, gpuLayers: placement.gpuLayers,
      nCpuMoe: placement.nCpuMoe, fit: placement.fit, confidence: plan.confidence,
    });
    const launch = {
      platform, binaryPath, runtimeDirectory: install.directory, modelId,
      modelPath: primary.absolute, mmprojPath: mmproj?.absolute ?? null,
      contextTokens, gpuLayers: launchOptions.gpuLayers ?? placement.gpuLayers, fit: launchOptions.fit ?? placement.fit,
      flashAttn: launchOptions.flashAttn ?? 'auto', nCpuMoe: launchOptions.nCpuMoe ?? placement.nCpuMoe,
      threads: launchOptions.threads ?? null, speculativeDecoding,
      baseEnv: ctx.env,
    };
    return { launch, expectedContextTokens: contextTokens, backend };
  }

  /** Context for a newly registered catalog model: the planned context the row showed. */
  function initialContextTokens(entry) {
    return views.entryContextTokens(entry, { state });
  }

  return {
    install, checkUpdate, cancelInstall, remove, select, selectVersion, cancelAll, prepareLaunch, onInstallerUpdate, probeDevices,
    initialContextTokens, clearFileFlags, setFileFlag, installFor, option,
  };
}
