// Memory topology, placement plans and catalog recommendations (design §8.4).
//
// Fit and recommendations use the selected device's memory budget. An explicit
// launch can use the existing offload plans when a model cannot fit entirely.
//
// Topology: `discrete` (dGPU VRAM + system RAM), `unified` (GPU memory comes from
// system RAM: Apple silicon, AMD APUs such as Strix Point/Halo, other iGPUs) or `cpu`
// (no usable GPU, or the CPU runtime is selected).
//
// Plans, in order of expected speed:
//   full-gpu       all weights + KV in GPU memory              (-ngl auto --fit on; Metal: -ngl all --fit off)
//   moe-offload    non-expert weights + KV on the GPU, the
//                  experts of the first N blocks in RAM         (-ngl all --n-cpu-moe N --fit off)
//   layer-offload  the last L layers on the GPU, the rest on CPU (-ngl L --fit off)
//   cpu            everything in system RAM                    (-ngl 0 --fit off, or auto/on when VRAM is unknown)
//
// Every constant below is an UNCALIBRATED estimate; speed classes are coarse labels,
// never tokens/s figures.

import { AGENT_MIN_CONTEXT_TOKENS, GIB, estimatedKvBytesPerToken, parseParameterBillions, placementMemoryBudget, worstConfidence } from './fit.mjs';
import { MAX_CONTEXT_TOKENS, MIN_CONTEXT_TOKENS } from './launch-args.mjs';

/** Planned contexts, largest first; the agent minimum is the floor. */
export const CONTEXT_STEPS = Object.freeze([32_768, 24_576, AGENT_MIN_CONTEXT_TOKENS]);
const KV_BUDGET_FRACTION = 0.9;
const CONTEXT_GRANULARITY = 4_096;
/** CPU bytes read per token that still count as "good" for MoE expert offload. */
export const MOE_GOOD_CPU_ACTIVE_BYTES = 1.5 * GIB;
const DISCRETE_FAST_ACTIVE_BYTES = 8 * GIB;
const UNIFIED_FAST_ACTIVE_BYTES = 2 * GIB;
/** Active bytes per token on unified memory that still count as "good". */
export const UNIFIED_GOOD_ACTIVE_BYTES = 8 * GIB;
/** CPU bytes read per token below which CPU/offloaded runs are "slow" rather than "very slow". */
export const CPU_SLOW_ACTIVE_BYTES = 4 * GIB;
/** Active expert share assumed for MoE models whose header was not read. */
const ESTIMATED_ACTIVE_EXPERT_SHARE = 1 / 16;
const ESTIMATED_BLOCK_COUNT = 48;

export const SPEED_ORDER = Object.freeze(['fast', 'good', 'slow', 'very-slow']);

function moeParameterCounts(label) {
  const match = typeof label === 'string'
    ? /(?:^|[^\da-z])(\d+(?:\.\d+)?)\s*B?[-_. ]*A\s*(\d+(?:\.\d+)?)\s*B(?=$|[^\da-z])/i.exec(label)
    : null;
  if (!match) return null;
  const total = Number(match[1]);
  const active = Number(match[2]);
  return Number.isFinite(total) && active > 0 && active < total ? { total, active } : null;
}

/**
 * Normalized placement input of a model. `layout` is the catalog/registry layout
 * (validateLayout shape) or null; then a conservative estimate is used and the plan
 * confidence is lowered.
 */
export function placementInput({ weightsBytes, mmprojBytes = 0, architecture = null, layout = null, parameters = null, modelName = null, contextLength = null, meta = null }) {
  const weights = Math.max(1, Math.floor(weightsBytes));
  const measured = layout && Number.isSafeInteger(layout.blockCount) && Number.isSafeInteger(layout.nonExpertBytes);
  const declared = moeParameterCounts(parameters) ?? moeParameterCounts(meta?.name) ?? moeParameterCounts(modelName);
  const measuredMoe = measured && layout.expertCount > 0 && layout.expertBytes > 0;
  const moe = Boolean(measuredMoe || declared || architecture === 'moe' || meta?.expertCount > 1);
  const blockCount = measured ? layout.blockCount : (Number.isSafeInteger(meta?.blockCount) && meta.blockCount > 0 ? meta.blockCount : ESTIMATED_BLOCK_COUNT);
  // File bytes slightly exceed tensor bytes (header); the excess counts as non-expert.
  const expertBytes = moe ? Math.min(weights, measuredMoe ? layout.expertBytes : Math.floor(weights * 0.9)) : 0;
  const usedShare = moe
    ? (measuredMoe ? layout.expertUsedCount / layout.expertCount : ESTIMATED_ACTIVE_EXPERT_SHARE)
    : 0;
  const kvKnown = Number.isSafeInteger(layout?.kvBytesPerToken) && layout.kvBytesPerToken > 0;
  const kvBytesPerToken = kvKnown ? layout.kvBytesPerToken
    : estimatedKvBytesPerToken({ architecture: moe ? 'moe' : 'dense', parameterBillions: declared?.total ?? parseParameterBillions(parameters), totalBytes: weights });
  const declaredContext = contextLength ?? layout?.contextLength ?? meta?.contextLength;
  return {
    weightsBytes: weights,
    mmprojBytes: Math.max(0, Math.floor(mmprojBytes || 0)),
    moe,
    blockCount,
    expertBytes,
    nonExpertBytes: weights - expertBytes,
    // The active weight estimate ranks speed. The full weights always occupy memory.
    activeBytes: Math.ceil(declared ? weights * declared.active / declared.total : weights - expertBytes + expertBytes * usedShare),
    usedShare,
    kvBytesPerToken,
    contextLength: Number.isSafeInteger(declaredContext) && declaredContext > 0 ? declaredContext : null,
    layoutSource: measured && kvKnown ? 'measured' : 'estimated',
  };
}

/** Full accelerator fit with a measured KV cost and an additional 10% headroom. */
export function suggestContextTokens(input, topology) {
  const budget = placementMemoryBudget(topology)?.usableBytes;
  if (topology?.kind === 'cpu' || !Number.isFinite(budget) || input.layoutSource !== 'measured' || input.contextLength === null) return null;
  const remaining = budget - input.weightsBytes - input.mmprojBytes;
  const fit = Math.floor(remaining * KV_BUDGET_FRACTION / input.kvBytesPerToken);
  const limit = Math.min(fit, input.contextLength, MAX_CONTEXT_TOKENS);
  if (limit < MIN_CONTEXT_TOKENS) return null;
  const step = limit < CONTEXT_GRANULARITY ? MIN_CONTEXT_TOKENS : CONTEXT_GRANULARITY;
  return Math.floor(limit / step) * step;
}

function contextCandidates(input, topology, { contextTokens, entryContextTokens }) {
  if (Number.isSafeInteger(contextTokens) && contextTokens > 0) return [contextTokens];
  const base = suggestContextTokens(input, topology)
    ?? Math.min(entryContextTokens ?? CONTEXT_STEPS[0], input.contextLength ?? MAX_CONTEXT_TOKENS);
  if (base <= AGENT_MIN_CONTEXT_TOKENS) return [base];
  return [...new Set([base, ...CONTEXT_STEPS.filter(step => step < base)])];
}

function cpuSpeed(activeBytes) {
  return activeBytes <= CPU_SLOW_ACTIVE_BYTES ? 'slow' : 'very-slow';
}

function gpuSpeed(activeBytes, unified) {
  if (!unified) return activeBytes <= DISCRETE_FAST_ACTIVE_BYTES ? 'fast' : 'good';
  if (activeBytes <= UNIFIED_FAST_ACTIVE_BYTES) return 'fast';
  return activeBytes <= UNIFIED_GOOD_ACTIVE_BYTES ? 'good' : 'slow';
}

function evaluate(kind, input, topology, context, platformApple) {
  const kv = Math.ceil(context * input.kvBytesPerToken);
  const gpuUsable = topology.kind === 'cpu' ? null : placementMemoryBudget(topology)?.usableBytes ?? null;
  const unified = topology.kind === 'unified';
  const ramOk = (ramBytes, gpuBytes) => {
    if (unified) return topology.pool?.usableBytes != null && ramBytes + gpuBytes <= topology.pool.usableBytes;
    return topology.ram.usableBytes != null && ramBytes <= topology.ram.usableBytes;
  };
  const done = (fields) => (ramOk(fields.ramBytes, fields.gpuBytes) ? { placement: kind, contextTokens: context, nCpuMoe: null, ...fields } : null);
  switch (kind) {
    case 'full-gpu': {
      const gpuBytes = input.weightsBytes + input.mmprojBytes + kv;
      if (gpuUsable === null || topology.kind === 'cpu' || gpuBytes > gpuUsable) return null;
      return { placement: kind, contextTokens: context, nCpuMoe: null, gpuBytes, ramBytes: 0,
        speed: gpuSpeed(input.activeBytes, unified), gpuLayers: platformApple ? 'all' : 'auto', fit: platformApple ? 'off' : 'on' };
    }
    case 'moe-offload': {
      if (!input.moe || gpuUsable === null || topology.kind === 'cpu') return null;
      const fixed = input.nonExpertBytes + input.mmprojBytes + kv;
      const perBlock = input.expertBytes / input.blockCount;
      if (fixed > gpuUsable || !(perBlock > 0)) return null;
      const onGpu = Math.min(input.blockCount, Math.floor((gpuUsable - fixed) / perBlock));
      const cpuBlocks = input.blockCount - onGpu;
      if (cpuBlocks <= 0) return null; // full-gpu covers it
      const ramBytes = Math.ceil(cpuBlocks * perBlock);
      const speed = ramBytes * input.usedShare <= MOE_GOOD_CPU_ACTIVE_BYTES ? 'good' : 'slow';
      return done({ gpuBytes: Math.ceil(fixed + onGpu * perBlock), ramBytes, speed, gpuLayers: 'all', fit: 'off', nCpuMoe: cpuBlocks });
    }
    case 'layer-offload': {
      if (gpuUsable === null || topology.kind === 'cpu') return null;
      // `-ngl` counts the output layer as one more layer.
      const layers = input.blockCount + 1;
      const perLayer = input.weightsBytes / layers;
      const kvPerLayer = kv / input.blockCount;
      const onGpu = Math.min(input.blockCount, Math.floor((gpuUsable - input.mmprojBytes) / (perLayer + kvPerLayer)));
      if (onGpu < 1) return null;
      const cpuLayers = layers - onGpu;
      const gpuBytes = Math.ceil(input.mmprojBytes + onGpu * (perLayer + kvPerLayer));
      const ramBytes = Math.ceil(cpuLayers * perLayer + Math.max(0, input.blockCount - onGpu) * kvPerLayer);
      const cpuActive = input.activeBytes * (cpuLayers / layers);
      return done({ gpuBytes, ramBytes, speed: cpuSpeed(cpuActive), gpuLayers: onGpu, fit: 'off' });
    }
    case 'cpu': {
      const ramBytes = input.weightsBytes + input.mmprojBytes + kv;
      // With a GPU runtime but unknown VRAM, llama.cpp --fit decides at launch.
      const vramUnknown = topology.kind !== 'cpu' && gpuUsable === null;
      return done({ gpuBytes: 0, ramBytes, speed: cpuSpeed(input.activeBytes), gpuLayers: vramUnknown ? 'auto' : 0, fit: vramUnknown ? 'on' : 'off' });
    }
    default:
      return null;
  }
}

const PLACEMENTS = ['full-gpu', 'moe-offload', 'layer-offload', 'cpu'];

/**
 * Best placement for one model on this topology.
 * @param {object} input placementInput() result.
 * @param {object|null} topology memoryTopology() result.
 * @param {object} [options]
 * @param {number|null} [options.contextTokens] fixed (registered or user-chosen) context.
 * @param {number|null} [options.entryContextTokens] catalog default when a safe estimate is unavailable.
 * @param {string} [options.platform] 'darwin' selects the Metal launch policy.
 * @param {boolean} [options.allowOffload] Explicit launch may use a mixed placement.
 */
export function planPlacement(input, topology, { contextTokens = null, entryContextTokens = null, platform = null, allowOffload = false } = {}) {
  const empty = {
    placement: 'none', speed: null, contextTokens: Number.isSafeInteger(contextTokens) ? contextTokens : null,
    gpuBytes: 0, ramBytes: 0, gpuLayers: 'auto', nCpuMoe: null, fit: 'on', shortfallBytes: null,
    topology: topology?.kind ?? null, layoutSource: input.layoutSource, confidence: 'unknown',
  };
  if (!topology) return empty;
  const budget = placementMemoryBudget(topology);
  const apple = platform === 'darwin' && topology.kind === 'unified';
  const contexts = contextCandidates(input, topology, { contextTokens, entryContextTokens });
  const candidates = [];
  const placements = topology.kind === 'cpu' ? ['cpu'] : allowOffload ? PLACEMENTS : ['full-gpu'];
  for (const kind of placements) {
    for (const context of contexts) {
      const plan = evaluate(kind, input, topology, context, apple);
      if (plan) { candidates.push(plan); break; }
    }
  }
  // Keep a complete GPU fit when available. Speed and context rank the fallbacks.
  const best = candidates.find(plan => plan.placement === 'full-gpu')
    ?? candidates.sort((a, b) => SPEED_ORDER.indexOf(a.speed) - SPEED_ORDER.indexOf(b.speed) || b.contextTokens - a.contextTokens)[0];
  const usesGpu = best && best.gpuBytes > 0;
  const confidence = worstConfidence(
    best?.placement === 'cpu' ? topology.ram.confidence : budget?.confidence ?? 'unknown',
    usesGpu && best.ramBytes > 0 ? topology.ram.confidence : 'known',
    input.layoutSource === 'measured' ? 'known' : 'estimated',
    topology.notes.includes('vram-unknown') ? 'unknown' : 'known',
  );
  if (!best) {
    const smallest = contexts.at(-1);
    const need = input.weightsBytes + input.mmprojBytes + Math.ceil(smallest * input.kvBytesPerToken);
    const capacity = budget?.usableBytes ?? null;
    return { ...empty, contextTokens: smallest, shortfallBytes: capacity === null ? null : Math.max(0, need - capacity), confidence };
  }
  return { ...best, shortfallBytes: null, topology: topology.kind, layoutSource: input.layoutSource, confidence };
}

/**
 * `buildLlamaServerLaunch` placement fields of a plan. An unplaceable model is still
 * allowed to try (design §5.7): elsewhere `--fit on` may move layers to the CPU; on
 * macOS fit does not model Metal's mmap working set, so it stays all-on-GPU, fit off.
 */
export function launchPlacement(plan, { platform = null } = {}) {
  if (!plan || plan.placement === 'none') {
    return platform === 'darwin' && plan?.topology === 'unified'
      ? { gpuLayers: 'all', fit: 'off', nCpuMoe: null }
      : { gpuLayers: 'auto', fit: 'on', nCpuMoe: null };
  }
  return { gpuLayers: plan.gpuLayers, fit: plan.fit, nCpuMoe: plan.nCpuMoe ?? null };
}

/** LocalModelFit level of a plan (keeps the requirement line and the badges consistent). */
export function fitLevelOf(plan, topology) {
  if (!topology) return 'unknown';
  switch (plan?.placement) {
    case 'full-gpu': return 'full';
    case 'moe-offload':
    case 'layer-offload': return 'partial';
    case 'cpu': return 'cpu';
    case 'none': return placementMemoryBudget(topology)?.usableBytes == null ? 'unknown' : 'unlikely';
    default: return 'unknown';
  }
}

function runsWell(plan) {
  return plan.speed === 'fast' || plan.speed === 'good';
}

/**
 * Badge all rows and recommend at most one catalog model that fits fully in VRAM
 * or GPU-accessible unified memory at the minimum agent context or higher.
 * Prefer quality among good plans, otherwise choose the fastest full fit.
 * @param {Array<{ id: string, qualityRank: number|null, plan: object }>} rows
 * @returns {{ modelId: string|null, badges: Map<string, string> }}
 */
export function recommendModels(rows, { hostKnown = true } = {}) {
  const badges = new Map();
  const eligible = rows.filter(row => Number.isSafeInteger(row.qualityRank) && row.plan.placement === 'full-gpu'
    && row.plan.contextTokens >= AGENT_MIN_CONTEXT_TOKENS);
  const byQuality = (a, b) => a.qualityRank - b.qualityRank || a.id.localeCompare(b.id);
  let chosen = eligible.filter(row => runsWell(row.plan)).sort(byQuality)[0] ?? null;
  if (!chosen) {
    chosen = [...eligible].sort((a, b) => SPEED_ORDER.indexOf(a.plan.speed) - SPEED_ORDER.indexOf(b.plan.speed) || byQuality(a, b))[0] ?? null;
  }
  for (const row of rows) {
    let badge;
    if (!hostKnown) badge = 'unknown';
    else if (chosen && row.id === chosen.id) badge = 'recommended';
    else if (row.plan.placement !== 'full-gpu' && row.plan.placement !== 'cpu') badge = 'insufficient';
    else badge = runsWell(row.plan) ? 'runnable' : 'slow';
    badges.set(row.id, badge);
  }
  return { modelId: hostKnown ? chosen?.id ?? null : null, badges };
}
