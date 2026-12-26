import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCatalog } from './catalog.mjs';
import { entryPlacementInput } from './manager-views.mjs';
import { memoryTopology, placementMemoryBudget, ramBudget } from './fit.mjs';
import {
  CONTEXT_STEPS, launchPlacement, placementInput, planPlacement, recommendModels, suggestContextTokens,
} from './placement.mjs';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const Q36 = 'qwen3.6-35b-a3b-q4_k_m';
const CODER = 'qwen3-coder-30b-a3b-instruct-q4_k_m';
const Q4B = 'qwen3.5-4b-q4_k_m';
const Q27 = 'qwen3.8-27b-q4_k_m';

const memory = totalGiB => ({ totalBytes: totalGiB * GIB, availableBytes: totalGiB * GIB * 0.5, confidence: 'known' });
const nvidia = (vramGiB, extra = {}) => ({
  name: 'NVIDIA GeForce RTX', vendor: 'nvidia', integrated: false, vramBytes: vramGiB * GIB, freeBytes: null, confidence: 'known', source: 'nvidia-smi', ...extra,
});
const apple = totalGiB => ({
  name: 'Apple M3', vendor: 'apple', integrated: true, vramBytes: Math.floor(totalGiB * GIB * 0.75), freeBytes: null, confidence: 'estimated', source: 'unified-memory',
});
const host = (ramGiB, gpus, extra = {}) => ({
  platform: 'linux', arch: 'x64', osLabel: 'Test', memory: memory(ramGiB), gpus,
  rocm: { gfx: [] }, vulkan: { devices: null }, ...extra,
});

async function catalogPlans(hostFacts, { backend = 'cuda-12.4', platform = 'linux', allowOffload = false } = {}) {
  const catalog = await loadCatalog();
  const topology = memoryTopology(hostFacts, { backend });
  const rows = catalog.entries.map(entry => ({
    id: entry.id, qualityRank: entry.qualityRank,
    plan: planPlacement(entryPlacementInput(entry), topology, { entryContextTokens: entry.defaults.contextTokens, platform, allowOffload }),
  }));
  const recommendation = recommendModels(rows, { hostKnown: placementMemoryBudget(topology)?.usableBytes != null });
  return { topology, rows, plan: id => rows.find(row => row.id === id).plan, ...recommendation };
}

function assertSingleRecommendation(result) {
  const recommended = [...result.badges.values()].filter(badge => badge === 'recommended');
  assert.equal(recommended.length, result.modelId ? 1 : 0);
}

test('the shipped catalog carries measured layouts and a strict quality order', async () => {
  const catalog = await loadCatalog();
  const ranks = catalog.entries.map(entry => entry.qualityRank);
  assert.equal(new Set(ranks).size, ranks.length);
  for (const entry of catalog.entries) {
    assert.ok(entry.layout, entry.id);
    const model = entry.files.find(file => file.role === 'model');
    // Tensor bytes stay below the file size by the header size only (< 16 MiB).
    const tensors = entry.layout.expertBytes + entry.layout.nonExpertBytes;
    assert.ok(model.size - tensors > 0 && model.size - tensors < 16 * MIB, entry.id);
    assert.equal(entry.layout.expertCount > 0, entry.architecture === 'moe', entry.id);
  }
  const q36 = catalog.entries.find(entry => entry.id === Q36).layout;
  assert.deepEqual([q36.blockCount, q36.expertCount, q36.expertUsedCount, q36.kvBytesPerToken], [40, 256, 8, 20_480]);
});

test('topology: NVIDIA is discrete, Apple and AMD APUs are unified, no GPU is cpu', () => {
  assert.equal(memoryTopology(host(32, [nvidia(8)])).kind, 'discrete');
  assert.equal(memoryTopology(host(32, [])).kind, 'cpu');
  const mac = memoryTopology({ ...host(32, [apple(32)]), platform: 'darwin' }, { backend: 'metal' });
  assert.equal(mac.kind, 'unified');
  assert.equal(mac.gpu.limit, 'metal-working-set');
  assert.equal(mac.gpu.totalBytes, 24 * GIB);
  // Strix Halo: a small carve-out reads as "not integrated" by size, but the name / gfx tell.
  const halo = { name: 'AMD Radeon 8060S Graphics', vendor: 'amd', integrated: false, vramBytes: 512 * MIB, freeBytes: null, confidence: 'known', source: 'sysfs', sharedBytes: 48 * GIB };
  const haloTopology = memoryTopology(host(64, [halo]), { backend: 'vulkan' });
  assert.equal(haloTopology.kind, 'unified');
  assert.deepEqual(haloTopology.notes, ['gtt']);
  assert.equal(haloTopology.gpu.totalBytes, 48 * GIB + 512 * MIB);
  const byGfx = { ...halo, name: 'AMD GPU card0', vramBytes: 64 * GIB, sharedBytes: undefined };
  const gfxTopology = memoryTopology(host(64, [byGfx], { rocm: { gfx: [{ name: 'gfx1151' }] } }), { backend: 'vulkan' });
  assert.equal(gfxTopology.kind, 'unified');
  // A large carve-out counts in full; shared memory is estimated at half of RAM.
  assert.equal(gfxTopology.gpu.totalBytes, 64 * GIB + 32 * GIB);
  assert.equal(gfxTopology.pool.totalBytes, 128 * GIB);
  assert.deepEqual(gfxTopology.notes, ['shared-estimate']);
  const byVulkan = { ...byGfx, name: 'AMD GPU card0', vramBytes: 2 * GIB };
  assert.equal(memoryTopology(host(32, [byVulkan], { vulkan: { devices: [{ name: 'AMD Radeon Graphics (RADV PHOENIX)', type: 'integrated' }] } })).kind, 'unified');
  const intel = { name: 'Intel UHD Graphics', vendor: 'intel', integrated: true, vramBytes: null, freeBytes: null, confidence: 'unknown', source: 'gpu-info' };
  assert.equal(memoryTopology(host(16, [intel]), { backend: 'vulkan' }).kind, 'unified');
  // A laptop with an iGPU and a dGPU plans for the dGPU.
  const hybrid = memoryTopology(host(32, [intel, nvidia(8)]));
  assert.equal(hybrid.kind, 'discrete');
  assert.deepEqual(hybrid.gpu.names, ['NVIDIA GeForce RTX']);
});

test('budgets: VRAM minus reserve, --list-devices free preferred, RAM total minus max(4 GiB, 25%)', () => {
  assert.equal(memoryTopology(host(32, [nvidia(8)])).gpu.usableBytes, 6 * GIB);
  const measured = memoryTopology(host(32, [nvidia(8, { freeBytes: 7 * GIB, source: 'list-devices' })]));
  assert.equal(measured.gpu.usableBytes, 5.5 * GIB);
  assert.deepEqual(measured.notes, ['vram-free']);
  assert.equal(memoryTopology(host(32, [nvidia(12), nvidia(12)])).gpu.usableBytes, 20 * GIB);
  assert.deepEqual(ramBudget(memory(16)), { totalBytes: 16 * GIB, usableBytes: 12 * GIB, confidence: 'known' });
  assert.equal(ramBudget(memory(64)).usableBytes, 48 * GIB);
  assert.equal(ramBudget({ totalBytes: null, availableBytes: null, confidence: 'unknown' }).usableBytes, null);
  // The selected CPU runtime ignores the GPU.
  const cpu = memoryTopology(host(32, [nvidia(24)]), { backend: 'cpu' });
  assert.equal(cpu.kind, 'cpu');
  assert.deepEqual(cpu.notes, ['cpu-backend']);
});

test('8 GB VRAM gates accelerator fit with RAM available for an explicit launch', async () => {
  const result = await catalogPlans(host(32, [nvidia(8)]));
  assertSingleRecommendation(result);
  assert.equal(result.modelId, Q4B);
  const manual = await catalogPlans(host(32, [nvidia(8)]), { allowOffload: true });
  const q36 = manual.plan(Q36);
  assert.equal(q36.placement, 'moe-offload');
  assert.equal(q36.speed, 'good');
  assert.equal(q36.contextTokens, 32_768);
  assert.equal(q36.nCpuMoe, 34);
  assert.ok(q36.gpuBytes <= 6 * GIB && q36.ramBytes <= 24 * GIB);
  assert.deepEqual(launchPlacement(q36), { gpuLayers: 'all', fit: 'off', nCpuMoe: 34 });
  assert.equal(result.plan(Q4B).placement, 'full-gpu');
  assert.equal(result.badges.get(Q4B), 'recommended');
  assert.equal(result.badges.get(Q36), 'insufficient');
  assert.equal(result.plan(Q36).placement, 'none');
  assert.ok(result.plan(Q36).shortfallBytes > 0);
  const dense = manual.plan(Q27);
  assert.equal(dense.placement, 'layer-offload');
  assert.equal(dense.speed, 'very-slow');
  assert.equal(result.badges.get(Q27), 'insufficient');
  assert.ok(Number.isSafeInteger(dense.gpuLayers) && dense.gpuLayers > 0 && dense.gpuLayers < 64);
  assert.deepEqual(launchPlacement(dense), { gpuLayers: dense.gpuLayers, fit: 'off', nCpuMoe: null });
});

test('12 GB VRAM keeps more experts on the GPU', async () => {
  const result = await catalogPlans(host(32, [nvidia(12)]), { allowOffload: true });
  assert.equal(result.modelId, Q4B);
  assert.equal(result.plan(Q36).nCpuMoe, 25);
  assert.equal(result.plan(CODER).placement, 'moe-offload');
});

test('24 GB VRAM: the dense 27B fits fully and wins on quality', async () => {
  const result = await catalogPlans(host(32, [nvidia(24)]));
  assertSingleRecommendation(result);
  assert.equal(result.modelId, Q27);
  for (const row of result.rows) assert.equal(row.plan.placement, 'full-gpu', row.id);
  assert.deepEqual(launchPlacement(result.plan(Q27)), { gpuLayers: 'auto', fit: 'on', nCpuMoe: null });
  assert.equal(result.plan(Q27).speed, 'good');
});

test('16 GB unified memory: only the 4B fits the Metal working set', async () => {
  const result = await catalogPlans({ ...host(16, [apple(16)]), platform: 'darwin' }, { backend: 'metal', platform: 'darwin' });
  assertSingleRecommendation(result);
  assert.equal(result.modelId, Q4B);
  assert.equal(result.plan(Q4B).placement, 'full-gpu');
  assert.deepEqual(launchPlacement(result.plan(Q4B), { platform: 'darwin' }), { gpuLayers: 'all', fit: 'off', nCpuMoe: null });
  for (const id of [Q36, CODER, Q27]) {
    assert.equal(result.badges.get(id), 'insufficient', id);
    assert.ok(result.plan(id).shortfallBytes > 0, id);
  }
});

test('32 and 64 GB unified memory: the MoE model is recommended, the dense 27B is marked slow', async () => {
  for (const total of [32, 64]) {
    const result = await catalogPlans({ ...host(total, [apple(total)]), platform: 'darwin' }, { backend: 'metal', platform: 'darwin' });
    assertSingleRecommendation(result);
    assert.equal(result.modelId, Q36, `${total} GB`);
    assert.equal(result.plan(Q36).speed, 'fast');
    assert.equal(result.plan(Q27).placement, 'full-gpu');
    assert.equal(result.badges.get(Q27), 'slow');
    assert.equal(result.plan(Q36).confidence, 'estimated');
  }
});

test('CPU only: 16 GB runs the 4B, 32 GB runs the MoE model slowly', async () => {
  const small = await catalogPlans(host(16, []), { backend: 'cpu' });
  assertSingleRecommendation(small);
  assert.equal(small.modelId, null);
  assert.equal(small.plan(Q4B).placement, 'cpu');
  assert.equal(small.plan(Q4B).speed, 'slow');
  assert.deepEqual(launchPlacement(small.plan(Q4B)), { gpuLayers: 0, fit: 'off', nCpuMoe: null });
  const large = await catalogPlans(host(32, []), { backend: 'cpu' });
  assertSingleRecommendation(large);
  assert.equal(large.modelId, null);
  assert.equal(large.plan(Q27).speed, 'very-slow');
});

test('unknown VRAM leaves the accelerator fit unknown and delegates explicit launch to --fit', async () => {
  const gpu = { name: 'AMD Radeon RX', vendor: 'amd', integrated: null, vramBytes: null, freeBytes: null, confidence: 'unknown', source: 'gpu-info' };
  const result = await catalogPlans(host(32, [gpu]), { backend: 'vulkan' });
  assert.deepEqual(result.topology.notes, ['vram-unknown']);
  assert.equal(result.modelId, null);
  assert.equal(result.plan(Q36).placement, 'none');
  assert.equal(result.badges.get(Q36), 'unknown');
  const manual = await catalogPlans(host(32, [gpu]), { backend: 'vulkan', allowOffload: true });
  const plan = manual.plan(Q36);
  assert.equal(plan.placement, 'cpu');
  assert.equal(plan.confidence, 'unknown');
  assert.deepEqual(launchPlacement(plan), { gpuLayers: 'auto', fit: 'on', nCpuMoe: null });
});

test('context shrinks before a faster placement is given up, never below the agent minimum', () => {
  const input = placementInput({ weightsBytes: 3 * GIB, architecture: 'dense', layout: {
    blockCount: 32, expertCount: 0, expertUsedCount: 0, expertBytes: 0, nonExpertBytes: 3 * GIB, kvBytesPerToken: 64 * 1024, provenance: 'test',
  } });
  // 4.5 GiB usable: 32K needs 5 GiB, 24K needs 4.5 GiB.
  const topology = memoryTopology(host(32, [nvidia(6.5)]));
  const plan = planPlacement(input, topology, { entryContextTokens: 32_768 });
  assert.equal(plan.placement, 'full-gpu');
  assert.equal(plan.contextTokens, 24_576);
  assert.deepEqual(CONTEXT_STEPS, [32_768, 24_576, 16_384]);
  // A fixed (registered) context is never changed.
  const fixed = planPlacement(input, topology, { contextTokens: 32_768 });
  assert.equal(fixed.contextTokens, 32_768);
  assert.equal(fixed.placement, 'none');
});

test('a measured context takes 90% of the remaining accelerator memory and rounds down', () => {
  const layout = { blockCount: 32, expertCount: 0, expertUsedCount: 0, expertBytes: 0,
    nonExpertBytes: 4 * GIB, kvBytesPerToken: 32_768, contextLength: 262_144, provenance: 'test' };
  const input = placementInput({ weightsBytes: 4 * GIB, layout });
  const discrete = memoryTopology(host(64, [nvidia(8)]));
  assert.equal(suggestContextTokens(input, discrete), 57_344);
  assert.equal(planPlacement(input, discrete, { entryContextTokens: 32_768 }).contextTokens, 57_344);
  const vision = placementInput({ weightsBytes: 4 * GIB, mmprojBytes: GIB / 2, layout });
  assert.equal(suggestContextTokens(vision, discrete), 40_960);
  assert.equal(suggestContextTokens(input, memoryTopology(host(64, [nvidia(8, { freeBytes: 0 })]))), null);
  assert.equal(suggestContextTokens(input, memoryTopology(host(64, []))), null);
  assert.equal(suggestContextTokens(input, memoryTopology(host(64, [nvidia(48)]))), 262_144);
  const shared = memoryTopology({ ...host(32, [{ ...apple(32), freeBytes: 6 * GIB }]), platform: 'darwin' }, { backend: 'metal' });
  assert.equal(suggestContextTokens(input, shared), 28_672);
  assert.equal(suggestContextTokens(placementInput({ weightsBytes: 4 * GIB }), discrete), null);
});

test('the shipped 4B model sizes its context using free VRAM on a 16 GiB card', async () => {
  const { entries } = await loadCatalog();
  const entry = entries.find(model => model.id === Q4B);
  const input = entryPlacementInput(entry);
  for (const [freeGiB, expectedContext] of [[6, 36_864], [10, 155_648], [14, 262_144]]) {
    const topology = memoryTopology(host(32, [nvidia(16, { freeBytes: freeGiB * GIB })]), { backend: 'cuda-12.4' });
    const plan = planPlacement(input, topology, { entryContextTokens: entry.defaults.contextTokens });
    assert.equal(plan.placement, 'full-gpu');
    assert.equal(plan.contextTokens, expectedContext);
  }
});

test('an unread layout is estimated and lowers the confidence', () => {
  const input = placementInput({ weightsBytes: 18 * GIB, architecture: 'moe', parameters: '30B-A3B' });
  assert.equal(input.layoutSource, 'estimated');
  assert.equal(input.expertBytes, Math.floor(18 * GIB * 0.9));
  const plan = planPlacement(input, memoryTopology(host(32, [nvidia(8)])), { entryContextTokens: 32_768 });
  assert.equal(plan.placement, 'none');
  assert.equal(plan.confidence, 'estimated');
});

test('a named 24B-A2B MoE uses its active weights for speed and its full weights for fit', () => {
  const moe = placementInput({ weightsBytes: 14 * GIB, modelName: 'Model-24B-A2B-Q4_K_M.gguf' });
  const compactName = placementInput({ weightsBytes: 14 * GIB, parameters: '24A2B' });
  const dense = placementInput({ weightsBytes: 3 * GIB, architecture: 'dense', parameters: '4B' });
  assert.equal(moe.moe, true);
  assert.equal(moe.activeBytes, compactName.activeBytes);
  assert.ok(moe.activeBytes < dense.activeBytes);
  const unified = memoryTopology({ ...host(32, [apple(32)]), platform: 'darwin' }, { backend: 'metal' });
  const moePlan = planPlacement(moe, unified, { contextTokens: 16_384 });
  const densePlan = planPlacement(dense, unified, { contextTokens: 16_384 });
  assert.equal(moePlan.placement, 'full-gpu');
  assert.equal(moePlan.speed, 'fast');
  assert.equal(densePlan.speed, 'good');
  assert.ok(moePlan.gpuBytes >= moe.weightsBytes);
  const dedicated = memoryTopology(host(128, [nvidia(8)]), { backend: 'cuda-12.4' });
  assert.equal(planPlacement(moe, dedicated, { contextTokens: 16_384 }).placement, 'none');
});

test('recommendation ranks full fits and skips CPU or partially offloaded plans', () => {
  const plan = (speed, contextTokens = 32_768) => ({ placement: speed ? 'full-gpu' : 'none', speed, contextTokens });
  const good = recommendModels([
    { id: 'a', qualityRank: 1, plan: plan('slow') },
    { id: 'b', qualityRank: 2, plan: plan('good') },
    { id: 'c', qualityRank: 3, plan: plan('fast') },
    { id: 'custom', qualityRank: null, plan: plan('fast') },
    { id: 'hybrid', qualityRank: 0, plan: { ...plan('good'), placement: 'moe-offload' } },
    { id: 'cpu', qualityRank: 0, plan: { ...plan('slow'), placement: 'cpu' } },
  ]);
  assert.equal(good.modelId, 'b');
  assert.deepEqual([...good.badges], [['a', 'slow'], ['b', 'recommended'], ['c', 'runnable'],
    ['custom', 'runnable'], ['hybrid', 'insufficient'], ['cpu', 'slow']]);
  const slowOnly = recommendModels([
    { id: 'a', qualityRank: 1, plan: plan('very-slow') },
    { id: 'b', qualityRank: 2, plan: plan('slow') },
    { id: 'c', qualityRank: 3, plan: plan(null) },
    { id: 'd', qualityRank: 4, plan: plan('slow', 8_192) },
  ]);
  assert.equal(slowOnly.modelId, 'b');
  assert.equal(slowOnly.badges.get('c'), 'insufficient');
  const none = recommendModels([{ id: 'a', qualityRank: 1, plan: plan(null) }]);
  assert.equal(none.modelId, null);
  const unknown = recommendModels([{ id: 'a', qualityRank: 1, plan: plan('fast') }], { hostKnown: false });
  assert.equal(unknown.modelId, null);
  assert.equal(unknown.badges.get('a'), 'unknown');
});

test('CUDA recommendations do not count VRAM on a second GPU that only Vulkan can use', async () => {
  const amd = { name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', integrated: false, vramBytes: 24 * GIB,
    freeBytes: null, confidence: 'known', source: 'sysfs' };
  const result = await catalogPlans(host(32, [nvidia(8), amd]));
  assert.deepEqual(result.topology.gpu.names, ['NVIDIA GeForce RTX']);
  assert.equal(result.topology.gpu.totalBytes, 8 * GIB);
  assert.equal(result.modelId, Q4B);
});
