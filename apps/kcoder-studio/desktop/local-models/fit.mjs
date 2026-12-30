// Requirement and fit estimation (design §8.4).
//
// All numbers here are ESTIMATES to be calibrated on real hardware:
// - weights = sum of the model's file sizes (GGUF weights are mapped as-is);
// - KV cache = contextTokens × kvBytesPerToken, where kvBytesPerToken comes from
//   GGUF metadata when known (gguf.mjs kvBytesPerToken) and otherwise from the
//   conservative per-token constants below;
// - the selected memory budget already subtracts OS and runtime reserves.
// Any estimated or unknown input lowers the confidence to 'low'.

export const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
export const FIT_RESERVE_BYTES = 2 * GIB;
export const AGENT_MIN_CONTEXT_TOKENS = 16_384;

/** Conservative f16 KV estimates per token when GGUF metadata is unavailable. */
export const ESTIMATED_KV_BYTES_PER_TOKEN = Object.freeze({
  smallDense: 0.12 * MIB, // ≤ 8B parameters
  largeDense: 0.25 * MIB,
  moe: 0.1 * MIB,
});

/** Approximate parameter count in billions from labels like "4B", "35B-A3B". */
export function parseParameterBillions(label) {
  const match = typeof label === 'string' ? /^(\d+(?:\.\d+)?)B/i.exec(label) : null;
  return match ? Number(match[1]) : null;
}

/** Estimated KV bytes/token from architecture and size when metadata is unknown. */
export function estimatedKvBytesPerToken({ architecture, parameterBillions = null, totalBytes = null }) {
  if (architecture === 'moe') return ESTIMATED_KV_BYTES_PER_TOKEN.moe;
  // Q4_K_M stores roughly 0.6 bytes per parameter; 8B ≈ 5 GiB of weights.
  const small = parameterBillions != null ? parameterBillions <= 8 : totalBytes != null && totalBytes <= 5.5 * GIB;
  return small ? ESTIMATED_KV_BYTES_PER_TOKEN.smallDense : ESTIMATED_KV_BYTES_PER_TOKEN.largeDense;
}

/** Unified-memory GPU budget estimate on Apple silicon. */
export function unifiedMemoryVramEstimate(totalBytes) {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  return Math.floor(totalBytes * (totalBytes < 16 * GIB ? 0.67 : 0.75));
}

/** AMD integrated graphics names such as Radeon 890M, Radeon 8060S and Vega 8 Graphics. */
export function isAmdIntegratedGpuName(name) {
  return /radeon(?:\(tm\))?\s*(?:\d{3,4}[ms]\b|graphics\b|vega\s*\d+\s*graphics)|\bvega\s*\d+\s*graphics/i.test(name ?? '');
}

/** Discrete GPU reserve (driver, compute buffers, desktop) when only the total is known. */
export const GPU_RESERVE_FROM_TOTAL_BYTES = FIT_RESERVE_BYTES;
/** Reserve when `--list-devices` reported free memory (compute buffers + llama.cpp's 1 GiB fit margin). */
export const GPU_RESERVE_FROM_FREE_BYTES = 1.5 * GIB;
/** Unified GPU reserve (compute buffers) inside the shared pool. */
export const UNIFIED_GPU_RESERVE_BYTES = GIB;
/** System RAM kept for the OS and other applications: max(4 GiB, 25% of total). */
export const RAM_RESERVE_MIN_BYTES = 4 * GIB;
export const RAM_RESERVE_FRACTION = 0.25;
/** Shared GPU memory limit when no GTT size is known (Windows shared GPU memory default). */
export const SHARED_GPU_FRACTION = 0.5;

const CONFIDENCE_ORDER = ['known', 'estimated', 'unknown'];

/** AMD APU graphics targets (iGPU memory is carved out of / shared with system RAM). */
const APU_GFX_TARGETS = new Set(['gfx902', 'gfx909', 'gfx90c', 'gfx1033', 'gfx1035', 'gfx1036', 'gfx1037', 'gfx1103', 'gfx1150', 'gfx1151', 'gfx1152']);

function finitePositive(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function reportedFreeBytes(gpu) {
  return Number.isFinite(gpu.freeBytes) && gpu.freeBytes >= 0 ? gpu.freeBytes : null;
}

export function worstConfidence(...values) {
  return values.reduce((worst, value) => (CONFIDENCE_ORDER.indexOf(value) > CONFIDENCE_ORDER.indexOf(worst) ? value : worst), 'known');
}

/** Planning RAM budget from the total (stable across polls): total − max(4 GiB, 25%). */
export function ramBudget(memory) {
  const total = finitePositive(memory?.totalBytes);
  if (!total) return { totalBytes: null, usableBytes: null, confidence: 'unknown' };
  const usable = Math.max(0, Math.floor(total - Math.max(RAM_RESERVE_MIN_BYTES, total * RAM_RESERVE_FRACTION)));
  return { totalBytes: total, usableBytes: usable, confidence: memory?.confidence === 'unknown' ? 'estimated' : 'known' };
}

function isApuAmd(gpu, host) {
  if (gpu.vendor !== 'amd') return false;
  if (gpu.integrated === true || isAmdIntegratedGpuName(gpu.name)) return true;
  const amd = (host?.gpus ?? []).filter(item => item.vendor === 'amd');
  const gfx = (host?.rocm?.gfx ?? []).map(item => item.name);
  if (amd.length === 1 && gfx.length > 0 && gfx.every(name => APU_GFX_TARGETS.has(name))) return true;
  const vulkan = (host?.vulkan?.devices ?? []).filter(device => /amd|radeon/i.test(device.name));
  return amd.length === 1 && vulkan.some(device => device.type === 'integrated') && !vulkan.some(device => device.type === 'discrete');
}

function isUnifiedGpu(gpu, host) {
  return gpu.vendor === 'apple' || isApuAmd(gpu, host) || (gpu.vendor !== 'nvidia' && gpu.integrated === true);
}

function isDiscreteGpu(gpu, host) {
  if (gpu.vendor === 'nvidia') return true;
  if (gpu.vendor === 'apple' || isUnifiedGpu(gpu, host)) return false;
  // integrated === null (unknown) is planned as a discrete GPU with unknown VRAM.
  return gpu.integrated !== true && (gpu.vendor === 'amd' || gpu.vendor === 'intel' || gpu.integrated === false);
}

function discreteBudget(gpus) {
  let total = 0;
  let usable = 0;
  let confidence = 'known';
  let fromFree = false;
  for (const gpu of gpus) {
    const vram = finitePositive(gpu.vramBytes);
    if (!vram || gpu.confidence === 'unknown') return { totalBytes: null, usableBytes: null, confidence: 'unknown', fromFree: false };
    const free = reportedFreeBytes(gpu);
    total += vram;
    // Prefer measured free memory (`--list-devices` after a runtime install).
    usable += free !== null ? Math.max(0, Math.min(free, vram) - GPU_RESERVE_FROM_FREE_BYTES) : Math.max(0, vram - GPU_RESERVE_FROM_TOTAL_BYTES);
    fromFree ||= free !== null;
    confidence = worstConfidence(confidence, gpu.confidence === 'known' ? 'known' : 'estimated');
  }
  return { totalBytes: total, usableBytes: Math.floor(usable), confidence, fromFree };
}

function unifiedGpuUsableBytes(gpu, workingSet) {
  if (workingSet === null) return null;
  const free = reportedFreeBytes(gpu);
  return Math.max(0, Math.floor(Math.min(workingSet, free ?? workingSet) - UNIFIED_GPU_RESERVE_BYTES));
}

function unifiedBudget(gpu, ram) {
  const ramTotal = ram.totalBytes;
  if (gpu.vendor === 'apple') {
    // Metal's recommendedMaxWorkingSetSize (from --list-devices) or the 67%/75% estimate.
    const workingSet = finitePositive(gpu.vramBytes) ?? unifiedMemoryVramEstimate(ramTotal);
    const known = gpu.source === 'list-devices' && gpu.confidence === 'known';
    return {
      totalBytes: workingSet ?? null,
      usableBytes: unifiedGpuUsableBytes(gpu, workingSet ?? null),
      memoryTotalBytes: ramTotal,
      poolUsableBytes: ram.usableBytes,
      confidence: workingSet ? (known ? 'known' : 'estimated') : 'unknown',
      limit: 'metal-working-set',
    };
  }
  // APU / iGPU: a BIOS carve-out (dedicated, outside the OS total) plus GTT/shared
  // system memory. Vulkan reports the UMA heap, which already includes shared memory.
  const carve = (gpu.source === 'sysfs' || gpu.source === 'registry') ? finitePositive(gpu.vramBytes) ?? 0 : 0;
  const shared = finitePositive(gpu.sharedBytes) ?? (ramTotal ? Math.floor(ramTotal * SHARED_GPU_FRACTION) : null);
  const reported = gpu.source === 'list-devices' ? finitePositive(gpu.vramBytes) : null;
  const gpuTotal = reported ?? (shared !== null ? carve + shared : null);
  const pool = ram.usableBytes !== null ? ram.usableBytes + carve : null;
  const capped = gpuTotal !== null && pool !== null ? Math.min(gpuTotal, pool) : gpuTotal;
  return {
    totalBytes: gpuTotal,
    usableBytes: unifiedGpuUsableBytes(gpu, capped),
    memoryTotalBytes: ramTotal !== null ? ramTotal + carve : null,
    poolUsableBytes: pool,
    confidence: capped !== null ? 'estimated' : 'unknown',
    limit: finitePositive(gpu.sharedBytes) ? 'gtt' : 'shared-estimate',
  };
}

/**
 * Classify the host memory topology for the selected backend.
 * @returns {null | {
 *   kind: 'discrete'|'unified'|'cpu',
 *   gpu: null | { totalBytes, usableBytes, confidence, names: string[], limit?: string },
 *   ram: { totalBytes, usableBytes, confidence },
 *   pool: null | { totalBytes, usableBytes },   // unified only: the shared memory pool
 *   confidence: 'known'|'estimated'|'unknown',
 *   notes: string[],                            // 'cpu-backend' | 'vram-unknown' | 'metal-working-set' | 'gtt' | 'shared-estimate' | 'vram-free'
 * }}
 */
export function memoryTopology(host, { backend = null } = {}) {
  if (!host) return null;
  const ram = ramBudget(host.memory);
  const detected = Array.isArray(host.gpus) ? host.gpus : [];
  const vendor = backend?.startsWith('cuda-') ? 'nvidia' : backend?.startsWith('rocm-') ? 'amd' : null;
  const gpus = vendor ? detected.filter(gpu => gpu.vendor === vendor) : detected;
  const base = { ram, pool: null, gpu: null };
  if (backend === 'cpu') {
    return { ...base, kind: 'cpu', confidence: ram.confidence, notes: gpus.length > 0 ? ['cpu-backend'] : [] };
  }
  const discrete = gpus.filter(gpu => isDiscreteGpu(gpu, host));
  if (discrete.length > 0) {
    const budget = discreteBudget(discrete);
    const notes = budget.usableBytes === null ? ['vram-unknown'] : budget.fromFree ? ['vram-free'] : [];
    return {
      ...base,
      kind: 'discrete',
      gpu: { totalBytes: budget.totalBytes, usableBytes: budget.usableBytes, confidence: budget.confidence, names: discrete.map(gpu => gpu.name) },
      confidence: budget.confidence,
      notes,
    };
  }
  const unified = gpus.find(gpu => isUnifiedGpu(gpu, host));
  if (unified) {
    const budget = unifiedBudget(unified, ram);
    return {
      ...base,
      kind: 'unified',
      gpu: { totalBytes: budget.totalBytes, usableBytes: budget.usableBytes, confidence: budget.confidence, names: [unified.name], limit: budget.limit },
      pool: { totalBytes: budget.memoryTotalBytes, usableBytes: budget.poolUsableBytes },
      confidence: worstConfidence(budget.confidence, ram.confidence),
      notes: budget.usableBytes === null ? ['vram-unknown', budget.limit] : [budget.limit],
    };
  }
  return { ...base, kind: 'cpu', confidence: ram.confidence, notes: [] };
}

/** One budget for fit, recommendations and automatic accelerator context. */
export function placementMemoryBudget(topology) {
  if (!topology || topology.kind === 'cpu') return topology?.ram ?? null;
  const { gpu, pool } = topology;
  if (topology.kind !== 'unified' || gpu?.usableBytes == null || pool?.usableBytes == null) return gpu;
  return { ...gpu, usableBytes: Math.min(gpu.usableBytes, pool.usableBytes), confidence: topology.confidence };
}

function requirement(requiredBytes, actualBytes) {
  return { requiredBytes, actualBytes: actualBytes ?? null, met: actualBytes == null ? null : actualBytes >= requiredBytes };
}

function describeTarget({ entry, model }) {
  if (entry) {
    return {
      totalBytes: entry.files.reduce((sum, file) => sum + file.size, 0),
      architecture: entry.architecture ?? null,
      contextTokens: entry.defaults?.contextTokens ?? 32_768,
      parameterBillions: parseParameterBillions(entry.parameters),
      kvBytesPerToken: entry.layout?.kvBytesPerToken ?? null,
      requirements: entry.requirements ?? null,
    };
  }
  return {
    totalBytes: model.totalBytes,
    architecture: model.architecture ?? null,
    contextTokens: model.contextTokens ?? 32_768,
    parameterBillions: model.parameterBillions ?? null,
    kvBytesPerToken: model.kvBytesPerToken ?? null,
    requirements: model.requirements ?? null,
  };
}

/**
 * @param {object} input
 * @param {object} [input.entry] catalog entry (files, architecture, defaults, requirements).
 * @param {object} [input.model] { totalBytes, architecture, contextTokens, kvBytesPerToken?, requirements? }.
 * @param {object|null} input.host LocalModelHostFacts.
 * @param {object|null} [input.topology] Memory topology for the selected backend, if already resolved.
 * @param {number|null} [input.freeDiskBytes] free space of the models directory volume.
 * @param {number} [input.contextTokens] override of the planned context.
 * @returns {import('./contract').LocalModelFit}
 */
export function estimateFit({ entry, model, host, topology = memoryTopology(host), freeDiskBytes = null, contextTokens } = {}) {
  const target = describeTarget({ entry, model });
  const context = contextTokens ?? target.contextTokens;
  const kvKnown = Number.isFinite(target.kvBytesPerToken) && target.kvBytesPerToken > 0;
  const kvPerToken = kvKnown ? target.kvBytesPerToken : estimatedKvBytesPerToken(target);
  const needBytes = Math.ceil(target.totalBytes + context * kvPerToken);
  const budget = placementMemoryBudget(topology);
  const memoryKind = topology?.kind ?? null;
  const cpu = memoryKind === 'cpu';
  const available = budget?.usableBytes ?? null;
  const level = available === null ? 'unknown' : available < needBytes ? 'unlikely' : cpu ? 'cpu' : 'full';
  const req = target.requirements;
  return {
    level,
    memoryKind,
    confidence: kvKnown && budget?.confidence === 'known' ? 'high' : 'low',
    ram: requirement(cpu ? needBytes : 0, cpu ? available : null),
    vram: requirement(memoryKind && !cpu ? needBytes : 0, memoryKind && !cpu ? available : null),
    disk: requirement(req ? Math.ceil(req.minDiskGiB * GIB) : target.totalBytes, freeDiskBytes),
  };
}

/** Largest context the best memory budget can hold after weights and reserve; null if unknown. */
export function memoryLimitTokens({ totalBytes, kvBytesPerToken, host, topology = memoryTopology(host) }) {
  if (!Number.isFinite(kvBytesPerToken) || kvBytesPerToken <= 0) return null;
  const budget = placementMemoryBudget(topology)?.usableBytes ?? null;
  if (budget === null) return null;
  const free = budget - totalBytes;
  return free > 0 ? Math.floor(free / kvBytesPerToken) : 0;
}

/**
 * Default context: min(entry default, GGUF context_length, memory limit), floored at
 * 16384 unless the model's own context_length is lower.
 */
export function defaultContextTokens({ entryDefault = null, ggufContextLength = null, memoryLimitTokens: limit = null } = {}) {
  const valid = value => Number.isSafeInteger(value) && value > 0;
  const candidates = [entryDefault, ggufContextLength, limit].filter(valid);
  const floor = valid(ggufContextLength) ? Math.min(AGENT_MIN_CONTEXT_TOKENS, ggufContextLength) : AGENT_MIN_CONTEXT_TOKENS;
  if (candidates.length === 0) return floor;
  return Math.max(Math.min(...candidates), floor);
}

/** Agent use is discouraged below 16384 context tokens. */
export function agentSuitable(contextTokens) {
  return Number.isFinite(contextTokens) && contextTokens >= AGENT_MIN_CONTEXT_TOKENS;
}
