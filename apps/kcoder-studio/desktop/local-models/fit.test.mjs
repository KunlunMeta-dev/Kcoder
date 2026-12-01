import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCatalog } from './catalog.mjs';
import {
  ESTIMATED_KV_BYTES_PER_TOKEN, FIT_RESERVE_BYTES, GIB, agentSuitable, defaultContextTokens, estimateFit,
  estimatedKvBytesPerToken, memoryLimitTokens, parseParameterBillions, unifiedMemoryVramEstimate,
} from './fit.mjs';

function host({ vram = null, vramConfidence = 'known', gpuVendor = 'nvidia', ramTotal = 64 * GIB, ramAvailable = 48 * GIB, memoryConfidence = 'known', gpus } = {}) {
  return {
    platform: 'win32', arch: 'x64', osLabel: 'Windows 11',
    memory: { totalBytes: ramTotal, availableBytes: ramAvailable, confidence: memoryConfidence },
    gpus: gpus ?? (gpuVendor === null ? [] : [{
      name: 'GPU', vendor: gpuVendor, integrated: false, vramBytes: vram, freeBytes: null,
      confidence: vram == null ? 'unknown' : vramConfidence, source: 'nvidia-smi',
    }]),
    nvidia: null, probedAt: '2026-11-27T00:00:00.000Z',
  };
}

async function entry(id) {
  return (await loadCatalog()).entries.find(item => item.id === id);
}

test('estimated KV constants follow architecture and size', () => {
  assert.equal(parseParameterBillions('35B-A3B'), 35);
  assert.equal(parseParameterBillions('4B'), 4);
  assert.equal(parseParameterBillions(null), null);
  assert.equal(estimatedKvBytesPerToken({ architecture: 'moe', parameterBillions: 35 }), ESTIMATED_KV_BYTES_PER_TOKEN.moe);
  assert.equal(estimatedKvBytesPerToken({ architecture: 'dense', parameterBillions: 8 }), ESTIMATED_KV_BYTES_PER_TOKEN.smallDense);
  assert.equal(estimatedKvBytesPerToken({ architecture: 'dense', parameterBillions: 27 }), ESTIMATED_KV_BYTES_PER_TOKEN.largeDense);
  assert.equal(estimatedKvBytesPerToken({ architecture: null, totalBytes: 3 * GIB }), ESTIMATED_KV_BYTES_PER_TOKEN.smallDense);
});

test('MoE 35B fit tiers across hosts', async () => {
  const qwen = await entry('qwen3.6-35b-a3b-q4_k_m');
  assert.equal(estimateFit({ entry: qwen, host: host({ vram: 32 * GIB }) }).level, 'full');
  assert.equal(estimateFit({ entry: qwen, host: host({ vram: 18 * GIB }) }).level, 'unlikely');
  assert.equal(estimateFit({ entry: qwen, host: host({ vram: 8 * GIB, ramTotal: 16 * GIB, ramAvailable: 8 * GIB }) }).level, 'unlikely');
  assert.equal(estimateFit({ entry: qwen, host: host({ gpuVendor: null }) }).level, 'cpu');
  assert.equal(estimateFit({ entry: qwen, host: host({ gpuVendor: null, ramTotal: 16 * GIB }) }).level, 'unlikely');
  assert.equal(estimateFit({ entry: qwen, host: null }).level, 'unknown');
});

test('a GPU fit uses just its selected budget and retains the catalog disk requirement', async () => {
  const qwen = await entry('qwen3.6-35b-a3b-q4_k_m');
  const fit = estimateFit({ entry: qwen, host: host({ vram: 24 * GIB }), freeDiskBytes: 10 * GIB });
  const need = qwen.files.reduce((sum, file) => sum + file.size, 0) + qwen.defaults.contextTokens * qwen.layout.kvBytesPerToken;
  assert.deepEqual(fit.ram, { requiredBytes: 0, actualBytes: null, met: null });
  assert.deepEqual(fit.vram, { requiredBytes: need, actualBytes: 22 * GIB, met: true });
  assert.deepEqual(fit.disk, { requiredBytes: 22 * GIB, actualBytes: 10 * GIB, met: false });
  const unknown = estimateFit({ entry: qwen, host: null });
  assert.deepEqual(unknown.ram, { requiredBytes: 0, actualBytes: null, met: null });
  assert.equal(unknown.vram.met, null);
  assert.equal(unknown.disk.met, null);
  assert.equal(unknown.confidence, 'low');
  // Unknown VRAM is never reported as zero.
  const noVram = estimateFit({ entry: qwen, host: host({ vram: null, gpuVendor: 'amd' }) });
  assert.equal(noVram.vram.actualBytes, null);
  assert.equal(noVram.vram.met, null);
  assert.equal(noVram.level, 'unknown');
  assert.equal(noVram.confidence, 'low');
});

test('confidence follows the selected budget and the KV estimate', async () => {
  const small = await entry('qwen3.5-4b-q4_k_m');
  assert.equal(estimateFit({ entry: small, host: host({ vram: 12 * GIB }) }).confidence, 'high');
  const totalBytes = small.files.reduce((sum, file) => sum + file.size, 0);
  const known = estimateFit({ model: { totalBytes, architecture: 'dense', contextTokens: 32768, kvBytesPerToken: 147_456 }, host: host({ vram: 12 * GIB }) });
  assert.equal(known.level, 'full');
  assert.equal(known.confidence, 'high');
  const need = totalBytes + 32768 * 147_456;
  assert.equal(known.vram.requiredBytes, need);
  assert.equal(estimateFit({ model: { totalBytes, architecture: 'dense', contextTokens: 32768, kvBytesPerToken: 147_456 }, host: host({ vram: 12 * GIB, vramConfidence: 'estimated' }) }).confidence, 'low');
  assert.equal(estimateFit({ model: { totalBytes, architecture: 'dense', contextTokens: 32768, kvBytesPerToken: 147_456 }, host: host({ vram: 12 * GIB, memoryConfidence: 'estimated' }) }).confidence, 'high');
});

test('unified memory on macOS is an estimate', async () => {
  assert.equal(unifiedMemoryVramEstimate(8 * GIB), Math.floor(8 * GIB * 0.67));
  assert.equal(unifiedMemoryVramEstimate(32 * GIB), 24 * GIB);
  assert.equal(unifiedMemoryVramEstimate(null), null);
  const qwen = await entry('qwen3.6-35b-a3b-q4_k_m');
  const mac = total => host({
    ramTotal: total, ramAvailable: total / 2, memoryConfidence: 'estimated',
    gpus: [{ name: 'Apple GPU', vendor: 'apple', integrated: true, vramBytes: unifiedMemoryVramEstimate(total), freeBytes: null, confidence: 'estimated', source: 'unified-memory' }],
  });
  const big = estimateFit({ entry: qwen, host: mac(64 * GIB) });
  assert.equal(big.level, 'full');
  assert.equal(big.confidence, 'low');
  assert.equal(estimateFit({ entry: qwen, host: mac(16 * GIB) }).level, 'unlikely');
});

test('default context is the minimum of the inputs with a 16384 floor', () => {
  assert.equal(defaultContextTokens({ entryDefault: 32768, ggufContextLength: 262144 }), 32768);
  assert.equal(defaultContextTokens({ entryDefault: 32768, ggufContextLength: 8192 }), 8192);
  assert.equal(defaultContextTokens({ entryDefault: 32768, memoryLimitTokens: 10_000 }), 16384);
  assert.equal(defaultContextTokens({ entryDefault: 32768, ggufContextLength: 40960, memoryLimitTokens: 20_000 }), 20_000);
  assert.equal(defaultContextTokens({}), 16384);
  assert.equal(agentSuitable(16384), true);
  assert.equal(agentSuitable(16383), false);
});

test('memory limit tokens subtract weights and reserve', () => {
  const limit = memoryLimitTokens({ totalBytes: 4 * GIB, kvBytesPerToken: 1024 * 1024, host: host({ vram: 8 * GIB, ramAvailable: 0 }) });
  assert.equal(limit, Math.floor((8 * GIB - 4 * GIB - FIT_RESERVE_BYTES) / (1024 * 1024)));
  assert.equal(memoryLimitTokens({ totalBytes: 4 * GIB, kvBytesPerToken: null, host: host() }), null);
});
