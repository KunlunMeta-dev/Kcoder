// Backend recommendation (design §8.3) and post-install cross checks.
//
// `options` are runtime options for the current platform/arch as returned by
// catalog.mjs `runtimeOptionsFor` / `selectRuntimeOptions` (each with `backend`,
// `experimental`, `minCudaVersion`, ROCm `gpuTargets`). Experimental backends (ROCm,
// macOS x64 Metal) are never recommended unless they are the only option (Q4: AMD
// defaults to Vulkan even when ROCm looks ready).
//
// Host driver facts inform runtime recommendations and readiness labels. The
// installed runtime's `--list-devices` result is authoritative for readiness.

/** Compare dotted numeric versions ("12.4" vs "12.10"); null when either is unparseable. */
export function compareVersions(a, b) {
  const parse = value => (typeof value === 'string' && /^\d+(\.\d+)*$/.test(value) ? value.split('.').map(Number) : null);
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

function gpusOf(host) {
  return Array.isArray(host?.gpus) ? host.gpus : [];
}

function byBackend(options, backend) {
  return options.find(option => option.backend === backend) ?? null;
}

function stable(options, backend) {
  const option = byBackend(options, backend);
  return option && !option.experimental ? option : null;
}

function fallback(options, reason) {
  if (stable(options, 'vulkan')) return { backend: 'vulkan', reason };
  if (stable(options, 'cpu')) return { backend: 'cpu', reason: `${reason}-cpu` };
  return { backend: null, reason: 'no-runtime' };
}

/**
 * Recommend one backend for this host.
 * @returns {{ backend: string|null, reason: string }} non-localized reason key.
 */
export function recommendBackend({ platform, arch, host, options } = {}) {
  const list = Array.isArray(options) ? options : [];
  if (list.length === 0) return { backend: null, reason: 'unsupported' };

  if (platform === 'darwin') {
    const metal = byBackend(list, 'metal');
    if (metal) return { backend: 'metal', reason: metal.experimental ? 'apple-metal-experimental' : 'apple-metal' };
    return stable(list, 'cpu') ? { backend: 'cpu', reason: 'no-gpu' } : { backend: null, reason: 'unsupported' };
  }

  if (!host) return stable(list, 'cpu') ? { backend: 'cpu', reason: 'host-unknown' } : { backend: null, reason: 'unsupported' };
  const gpus = gpusOf(host);

  if (gpus.some(gpu => gpu.vendor === 'nvidia')) {
    const driverCuda = host.nvidia?.maxCudaVersion ?? null;
    if (!driverCuda) return fallback(list, 'nvidia-no-cuda-info');
    const candidates = list
      .filter(option => option.backend.startsWith('cuda-') && !option.experimental && option.minCudaVersion)
      .filter(option => compareVersions(option.minCudaVersion, driverCuda) !== null && compareVersions(option.minCudaVersion, driverCuda) <= 0)
      .sort((a, b) => compareVersions(b.minCudaVersion, a.minCudaVersion));
    if (candidates.length > 0) return { backend: candidates[0].backend, reason: 'nvidia-cuda' };
    return fallback(list, 'nvidia-driver-too-old');
  }
  if (gpus.some(gpu => gpu.vendor === 'amd')) return fallback(list, 'amd-vulkan');
  if (gpus.length > 0) return fallback(list, 'gpu-vulkan');
  if (stable(list, 'cpu')) return { backend: 'cpu', reason: 'no-gpu' };
  return fallback(list, 'no-gpu');
}

/** Mark the recommended option (LocalModelRuntimeOption.recommended). */
export function withRecommendation(options, recommendation) {
  return options.map(option => ({ ...option, recommended: option.backend === recommendation?.backend }));
}

function hasAmdGpu(host) {
  return gpusOf(host).some(gpu => gpu.vendor === 'amd') || (Array.isArray(host?.rocm?.gfx) && host.rocm.gfx.length > 0);
}

/** Support of one gfx target by a ROCm build; 'unconfirmed' without a target list. */
export function gfxSupport(gfx, gpuTargets) {
  if (!Array.isArray(gpuTargets) || gpuTargets.length === 0 || typeof gfx !== 'string') return 'unconfirmed';
  return gpuTargets.includes(gfx.toLowerCase()) ? 'supported' : 'unsupported';
}

/**
 * Annotate probed ROCm facts with per-gfx support for `gpuTargets` (the pinned
 * build's compiled targets; no alias or HSA_OVERRIDE_GFX_VERSION mapping) and the
 * first blocking reason. `reason` null means the hints look ready.
 */
export function classifyRocm(rocm, { gpuTargets = null, amdGpu = true } = {}) {
  if (!rocm || typeof rocm !== 'object') return null;
  const gfx = (Array.isArray(rocm.gfx) ? rocm.gfx : []).map(item => ({ ...item, support: gfxSupport(item.name, gpuTargets) }));
  const supported = gfx.filter(item => item.support === 'supported').length;
  let support = 'unconfirmed';
  if (gfx.length > 0 && gfx.every(item => item.support !== 'unconfirmed')) {
    support = supported === gfx.length ? 'supported' : supported === 0 ? 'unsupported' : 'partial';
  }
  let reason = null;
  if (rocm.status === 'not-applicable') reason = 'not-applicable';
  else if (!amdGpu && gfx.length === 0) reason = 'no-amd-gpu';
  else if (rocm.status !== 'detected') reason = 'runtime-missing';
  else if (rocm.kfd === 'missing') reason = 'kfd-missing';
  else if (rocm.kfd === 'no-permission') reason = 'no-permission';
  else if (support === 'unsupported') reason = 'gfx-unsupported';
  else if (support === 'unconfirmed') reason = 'gfx-unconfirmed';
  return { ...rocm, gfx, support, reason };
}

function rocmOptionOf(options) {
  return (Array.isArray(options) ? options : []).find(option => option.backend?.startsWith('rocm-')) ?? null;
}

/** Host facts with `rocm` classified against this platform's ROCm runtime option. */
export function annotateHost(host, options) {
  if (!host?.rocm) return host;
  return { ...host, rocm: classifyRocm(host.rocm, { gpuTargets: rocmOptionOf(options)?.gpuTargets ?? null, amdGpu: hasAmdGpu(host) }) };
}

const ROCM_WARNINGS = new Set(['runtime-missing', 'kfd-missing', 'no-permission', 'gfx-unsupported']);

function hintReason(host, backend, option) {
  if (!host) return null;
  if (backend.startsWith('cuda-')) {
    if (!gpusOf(host).some(gpu => gpu.vendor === 'nvidia')) return 'cuda-no-nvidia-gpu';
    const supported = compareVersions(host.nvidia?.maxCudaVersion, option?.minCudaVersion);
    return supported === null ? 'cuda-version-unconfirmed' : supported < 0 ? 'cuda-driver-too-old' : null;
  }
  if (backend.startsWith('rocm-')) {
    const rocm = classifyRocm(host.rocm, { gpuTargets: option?.gpuTargets ?? null, amdGpu: hasAmdGpu(host) });
    return rocm?.reason ? `rocm-${rocm.reason}` : rocm?.support === 'partial' ? 'rocm-gfx-partial' : null;
  }
  if (backend === 'vulkan') {
    if (host.vulkan?.status === 'missing') return 'vulkan-loader-missing';
    if (host.vulkan?.reason === 'no-gpu-device') return 'vulkan-no-gpu-device';
  }
  return null;
}

/**
 * Readiness of one CUDA, ROCm or Vulkan runtime option. `install` is the registry install (its
 * `devices` come from `--list-devices` and override every probe hint).
 * @returns {{ state: 'ready'|'not-ready'|'unconfirmed', reason: string|null, verified: boolean } | null}
 */
export function backendReadiness({ host, option, install = null } = {}) {
  const backend = option?.backend;
  if (typeof backend !== 'string') return null;
  const cuda = backend.startsWith('cuda-');
  if (!(cuda || backend.startsWith('rocm-') || backend === 'vulkan')) return null;
  const hint = host ? hintReason(host, backend, option) : 'host-unknown';
  if (Array.isArray(install?.devices)) {
    return install.devices.length > 0
      ? { state: 'ready', reason: null, verified: true }
      : { state: 'not-ready', reason: hint && !['host-unknown', 'rocm-gfx-partial', 'cuda-version-unconfirmed'].includes(hint) ? hint : 'no-devices', verified: true };
  }
  if (!host) return { state: 'unconfirmed', reason: 'host-unknown', verified: false };
  if (cuda) {
    return { state: hint === 'cuda-version-unconfirmed' ? 'unconfirmed' : hint ? 'not-ready' : 'ready', reason: hint, verified: false };
  }
  if (backend === 'vulkan') {
    if (!host.vulkan || host.vulkan.status === 'not-applicable') return { state: 'unconfirmed', reason: null, verified: false };
    return hint ? { state: 'not-ready', reason: hint, verified: false } : { state: 'ready', reason: null, verified: false };
  }
  if (!host.rocm) return { state: 'unconfirmed', reason: 'host-unknown', verified: false };
  if (hint === 'rocm-gfx-unconfirmed') return { state: 'unconfirmed', reason: hint, verified: false };
  if (hint === null || hint === 'rocm-gfx-partial') return { state: 'ready', reason: hint, verified: false };
  return { state: 'not-ready', reason: hint, verified: false };
}

/**
 * Cross-check an installed/selected backend against detected GPUs, ROCm/Vulkan
 * hints and the runtime's `--list-devices` result (`devices` null when not yet
 * probed). A non-empty device list is authoritative and suppresses every hint; an
 * empty one reports the most specific known cause instead of 'no-devices'.
 * @returns {{ code: 'vendor-mismatch'|'no-devices'|'gpu-unused'|'rocm-runtime-missing'|'rocm-kfd-missing'
 *   |'rocm-no-permission'|'rocm-gfx-unsupported'|'vulkan-loader-missing', backend: string } | null}
 */
export function crossCheck({ host, backend, devices = null, option = null } = {}) {
  if (!backend) return null;
  const gpus = gpusOf(host);
  if (backend.startsWith('cuda-') && host && !gpus.some(gpu => gpu.vendor === 'nvidia')) return { code: 'vendor-mismatch', backend };
  if (backend.startsWith('rocm-') && host && !gpus.some(gpu => gpu.vendor === 'amd')) return { code: 'vendor-mismatch', backend };
  if (backend !== 'cpu') {
    const hint = hintReason(host, backend, option);
    const warning = hint === 'vulkan-loader-missing' || (hint?.startsWith('rocm-') && ROCM_WARNINGS.has(hint.slice(5))) ? hint : null;
    if (Array.isArray(devices)) return devices.length === 0 ? { code: warning ?? 'no-devices', backend } : null;
    return warning ? { code: warning, backend } : null;
  }
  if (gpus.some(gpu => gpu.integrated === false || gpu.vendor === 'nvidia')) return { code: 'gpu-unused', backend };
  return null;
}
