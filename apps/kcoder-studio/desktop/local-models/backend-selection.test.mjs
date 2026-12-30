import assert from 'node:assert/strict';
import test from 'node:test';
import {
  annotateHost, backendReadiness, classifyRocm, compareVersions, crossCheck, gfxSupport, recommendBackend, withRecommendation,
} from './backend-selection.mjs';
import { loadRuntimeManifest, selectRuntimeOptions } from './catalog.mjs';

const GIB = 1024 ** 3;
const nvidia = { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', integrated: false, vramBytes: 24 * GIB, freeBytes: null, confidence: 'known', source: 'nvidia-smi' };
const amd = { name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', integrated: false, vramBytes: 24 * GIB, freeBytes: null, confidence: 'known', source: 'registry' };
const intel = { name: 'Intel(R) UHD Graphics 770', vendor: 'intel', integrated: true, vramBytes: null, freeBytes: null, confidence: 'unknown', source: 'registry' };
const apple = { name: 'Apple GPU', vendor: 'apple', integrated: true, vramBytes: 24 * GIB, freeBytes: null, confidence: 'estimated', source: 'unified-memory' };

function host(gpus, cuda = null) {
  return { platform: 'win32', arch: 'x64', osLabel: 'Windows 11', memory: { totalBytes: 64 * GIB, availableBytes: 48 * GIB, confidence: 'known' }, gpus, nvidia: cuda ? { driverVersion: '560.94', maxCudaVersion: cuda } : null, probedAt: '2026-11-27T00:00:00.000Z' };
}

async function options(platform, arch) {
  return selectRuntimeOptions(await loadRuntimeManifest(), { platform, arch });
}

test('version comparison is numeric', () => {
  assert.equal(compareVersions('12.10', '12.4'), 1);
  assert.equal(compareVersions('12.4', '12.4.0'), 0);
  assert.equal(compareVersions('13.5', '12.8'), 1);
  assert.equal(compareVersions('x', '12.8'), null);
});

test('NVIDIA on Windows picks the highest CUDA build the driver supports', async () => {
  const win = await options('win32', 'x64');
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: host([nvidia], '13.6'), options: win }), { backend: 'cuda-13.5', reason: 'nvidia-cuda' });
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: host([nvidia], '13.5'), options: win }), { backend: 'cuda-13.5', reason: 'nvidia-cuda' });
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: host([nvidia], '12.8'), options: win }), { backend: 'cuda-12.4', reason: 'nvidia-cuda' });
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: host([nvidia], '12.2'), options: win }), { backend: 'vulkan', reason: 'nvidia-driver-too-old' });
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: host([nvidia]), options: win }), { backend: 'vulkan', reason: 'nvidia-no-cuda-info' });
});

test('NVIDIA on Linux needs a driver supporting CUDA 12.8', async () => {
  const linux = await options('linux', 'x64');
  assert.equal(recommendBackend({ platform: 'linux', arch: 'x64', host: host([nvidia], '12.8'), options: linux }).backend, 'cuda-12.8');
  assert.equal(recommendBackend({ platform: 'linux', arch: 'x64', host: host([nvidia], '13.0'), options: linux }).backend, 'cuda-12.8');
  assert.deepEqual(recommendBackend({ platform: 'linux', arch: 'x64', host: host([nvidia], '12.6'), options: linux }), { backend: 'vulkan', reason: 'nvidia-driver-too-old' });
});

test('CUDA options report version compatibility and prefer the installed runtime device result', async () => {
  const win = await options('win32', 'x64');
  const cuda = win.find(option => option.backend === 'cuda-12.4');
  const readiness = facts => backendReadiness({ host: facts, option: cuda });
  assert.deepEqual(readiness(host([nvidia], '13.2')), { state: 'ready', reason: null, verified: false });
  assert.deepEqual(readiness(host([nvidia], '12.2')), { state: 'not-ready', reason: 'cuda-driver-too-old', verified: false });
  assert.deepEqual(readiness(host([nvidia])), { state: 'unconfirmed', reason: 'cuda-version-unconfirmed', verified: false });
  assert.deepEqual(readiness(host([intel])), { state: 'not-ready', reason: 'cuda-no-nvidia-gpu', verified: false });
  assert.deepEqual(backendReadiness({ host: host([nvidia]), option: cuda, install: { devices: [{ name: 'CUDA0' }] } }),
    { state: 'ready', reason: null, verified: true });
});

test('AMD, Intel, multi-GPU and GPU-less hosts', async () => {
  const win = await options('win32', 'x64');
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: host([amd]), options: win }), { backend: 'vulkan', reason: 'amd-vulkan' });
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: host([intel]), options: win }), { backend: 'vulkan', reason: 'gpu-vulkan' });
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: host([]), options: win }), { backend: 'cpu', reason: 'no-gpu' });
  assert.equal(recommendBackend({ platform: 'win32', arch: 'x64', host: host([intel, nvidia], '13.6'), options: win }).backend, 'cuda-13.5');
  assert.equal(recommendBackend({ platform: 'win32', arch: 'x64', host: host([amd, nvidia], '12.4'), options: win }).backend, 'cuda-12.4');
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: null, options: win }), { backend: 'cpu', reason: 'host-unknown' });
  // Without a Vulkan build the fallback is CPU.
  const cpuOnly = win.filter(option => option.backend === 'cpu');
  assert.deepEqual(recommendBackend({ platform: 'win32', arch: 'x64', host: host([amd]), options: cpuOnly }), { backend: 'cpu', reason: 'amd-vulkan-cpu' });
});

test('macOS uses Metal and unsupported platforms recommend nothing', async () => {
  assert.deepEqual(recommendBackend({ platform: 'darwin', arch: 'arm64', host: host([apple]), options: await options('darwin', 'arm64') }), { backend: 'metal', reason: 'apple-metal' });
  assert.deepEqual(recommendBackend({ platform: 'darwin', arch: 'x64', host: host([]), options: await options('darwin', 'x64') }), { backend: 'metal', reason: 'apple-metal-experimental' });
  assert.deepEqual(recommendBackend({ platform: 'linux', arch: 'arm64', host: host([]), options: await options('linux', 'arm64') }), { backend: null, reason: 'unsupported' });
});

test('withRecommendation marks exactly the recommended option', async () => {
  const marked = withRecommendation(await options('win32', 'x64'), { backend: 'vulkan' });
  assert.deepEqual(marked.filter(option => option.recommended).map(option => option.backend), ['vulkan']);
});

test('crossCheck warns about unused GPUs, vendor mismatches and missing devices', () => {
  assert.deepEqual(crossCheck({ host: host([nvidia]), backend: 'cpu', devices: null }), { code: 'gpu-unused', backend: 'cpu' });
  assert.deepEqual(crossCheck({ host: host([amd]), backend: 'cpu', devices: [] }), { code: 'gpu-unused', backend: 'cpu' });
  assert.equal(crossCheck({ host: host([intel]), backend: 'cpu', devices: null }), null);
  assert.deepEqual(crossCheck({ host: host([amd]), backend: 'cuda-12.4', devices: null }), { code: 'vendor-mismatch', backend: 'cuda-12.4' });
  assert.deepEqual(crossCheck({ host: host([nvidia]), backend: 'rocm-10.0', devices: null }), { code: 'vendor-mismatch', backend: 'rocm-10.0' });
  assert.deepEqual(crossCheck({ host: host([amd]), backend: 'vulkan', devices: [] }), { code: 'no-devices', backend: 'vulkan' });
  assert.equal(crossCheck({ host: host([amd]), backend: 'vulkan', devices: [{ name: 'Vulkan0', description: 'AMD Radeon RX 7900 XTX', totalBytes: 1, freeBytes: 1 }] }), null);
  assert.deepEqual(crossCheck({ host: host([apple]), backend: 'metal', devices: [] }), { code: 'no-devices', backend: 'metal' });
  assert.equal(crossCheck({ host: host([nvidia]), backend: 'cuda-12.4', devices: null }), null);
  assert.equal(crossCheck({ host: null, backend: null }), null);
});

function rocmFacts(overrides = {}) {
  return { status: 'detected', version: '6.4.1', source: 'version-file', hipMajor: 6, root: '/opt/rocm', kfd: 'ok', gfx: [{ name: 'gfx1100', marketingName: 'AMD Radeon RX 7900 XTX', support: 'unconfirmed' }], gfxSource: 'kfd-topology', support: 'unconfirmed', reason: null, ...overrides };
}
const vulkanOk = { status: 'detected', loader: '/usr/lib/x86_64-linux-gnu/libvulkan.so.1', icds: ['radeon_icd.x86_64.json'], devices: null, reason: null };
const vulkanMissing = { status: 'missing', loader: null, icds: [], devices: null, reason: 'loader-missing' };
const linuxHost = (rocm, vulkan = vulkanOk, gpus = [amd]) => ({ ...host(gpus), platform: 'linux', rocm, vulkan });

test('gfx targets of the pinned ROCm builds come from the manifest without aliases', async () => {
  const linux = (await options('linux', 'x64')).find(option => option.backend === 'rocm-10.0');
  const win = (await options('win32', 'x64')).find(option => option.backend === 'rocm-10.0');
  assert.ok(linux.gpuTargets.includes('gfx90a') && linux.gpuTargets.includes('gfx1100'));
  assert.ok(!win.gpuTargets.includes('gfx90a') && win.gpuTargets.includes('gfx1153'));
  assert.equal(gfxSupport('gfx1100', linux.gpuTargets), 'supported');
  assert.equal(gfxSupport('gfx90c', linux.gpuTargets), 'unsupported');
  assert.equal(gfxSupport('gfx1153', linux.gpuTargets), 'unsupported', 'gfx1153 is only in the Windows build');
  assert.equal(gfxSupport('gfx11-generic', win.gpuTargets), 'unsupported');
  assert.equal(gfxSupport('gfx1100', null), 'unconfirmed');
});

test('classifyRocm reports support and the first blocking reason', async () => {
  const targets = (await options('linux', 'x64')).find(option => option.backend === 'rocm-10.0').gpuTargets;
  const ready = classifyRocm(rocmFacts(), { gpuTargets: targets });
  assert.deepEqual([ready.support, ready.reason, ready.gfx[0].support], ['supported', null, 'supported']);
  const apu = classifyRocm(rocmFacts({ gfx: [{ name: 'gfx90c', marketingName: null, support: 'unconfirmed' }] }), { gpuTargets: targets });
  assert.deepEqual([apu.support, apu.reason], ['unsupported', 'gfx-unsupported']);
  const mixed = classifyRocm(rocmFacts({ gfx: [{ name: 'gfx1100', marketingName: null }, { name: 'gfx90c', marketingName: null }] }), { gpuTargets: targets });
  assert.deepEqual([mixed.support, mixed.reason], ['partial', null]);
  assert.equal(classifyRocm(rocmFacts({ status: 'missing' }), { gpuTargets: targets }).reason, 'runtime-missing');
  assert.equal(classifyRocm(rocmFacts({ kfd: 'missing' }), { gpuTargets: targets }).reason, 'kfd-missing');
  assert.equal(classifyRocm(rocmFacts({ kfd: 'no-permission' }), { gpuTargets: targets }).reason, 'no-permission');
  assert.equal(classifyRocm(rocmFacts({ gfx: [] }), { gpuTargets: targets }).reason, 'gfx-unconfirmed');
  assert.equal(classifyRocm(rocmFacts({ gfx: [], status: 'missing' }), { gpuTargets: targets, amdGpu: false }).reason, 'no-amd-gpu');
  assert.equal(classifyRocm(rocmFacts(), { gpuTargets: null }).reason, 'gfx-unconfirmed');
  assert.equal(classifyRocm({ ...rocmFacts(), status: 'not-applicable', gfx: [] }).reason, 'not-applicable');
  assert.equal(classifyRocm(null), null);
});

test('annotateHost classifies against the platform ROCm option', async () => {
  const linux = await options('linux', 'x64');
  const annotated = annotateHost(linuxHost(rocmFacts()), linux);
  assert.equal(annotated.rocm.gfx[0].support, 'supported');
  assert.equal(annotated.rocm.support, 'supported');
  const plain = host([amd]);
  assert.equal(annotateHost(plain, linux), plain, 'hosts without ROCm facts are unchanged');
});

test('AMD stays on Vulkan even when ROCm is ready (Q4)', async () => {
  const linux = await options('linux', 'x64');
  assert.deepEqual(recommendBackend({ platform: 'linux', arch: 'x64', host: linuxHost(rocmFacts()), options: linux }), { backend: 'vulkan', reason: 'amd-vulkan' });
  assert.deepEqual(recommendBackend({ platform: 'linux', arch: 'x64', host: linuxHost(rocmFacts(), vulkanMissing), options: linux }), { backend: 'vulkan', reason: 'amd-vulkan' });
});

test('backendReadiness labels ROCm and Vulkan options; --list-devices is authoritative', async () => {
  const linux = await options('linux', 'x64');
  const rocm = linux.find(option => option.backend === 'rocm-10.0');
  const vulkan = linux.find(option => option.backend === 'vulkan');
  const cpu = linux.find(option => option.backend === 'cpu');
  const ready = { state: 'ready', reason: null, verified: false };
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts()), option: rocm }), ready);
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts({ status: 'missing' })), option: rocm }), { state: 'not-ready', reason: 'rocm-runtime-missing', verified: false });
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts({ kfd: 'no-permission' })), option: rocm }), { state: 'not-ready', reason: 'rocm-no-permission', verified: false });
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts({ gfx: [{ name: 'gfx90c', marketingName: null }] })), option: rocm }), { state: 'not-ready', reason: 'rocm-gfx-unsupported', verified: false });
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts({ gfx: [] })), option: rocm }), { state: 'unconfirmed', reason: 'rocm-gfx-unconfirmed', verified: false });
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts({ gfx: [{ name: 'gfx1100' }, { name: 'gfx90c' }] })), option: rocm }), { state: 'ready', reason: 'rocm-gfx-partial', verified: false });
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts({ status: 'missing', gfx: [] }), vulkanOk, [intel]), option: rocm }), { state: 'not-ready', reason: 'rocm-no-amd-gpu', verified: false });
  assert.deepEqual(backendReadiness({ host: null, option: rocm }), { state: 'unconfirmed', reason: 'host-unknown', verified: false });
  // After install the device list wins over every hint, in both directions.
  const devices = [{ name: 'ROCm0', description: 'AMD Radeon RX 7900 XTX', totalBytes: 1, freeBytes: 1 }];
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts({ gfx: [{ name: 'gfx90c' }] })), option: rocm, install: { devices } }), { state: 'ready', reason: null, verified: true });
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts({ kfd: 'no-permission' })), option: rocm, install: { devices: [] } }), { state: 'not-ready', reason: 'rocm-no-permission', verified: true });
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts()), option: rocm, install: { devices: [] } }), { state: 'not-ready', reason: 'no-devices', verified: true });

  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts()), option: vulkan }), ready);
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts(), vulkanMissing), option: vulkan }), { state: 'not-ready', reason: 'vulkan-loader-missing', verified: false });
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts(), { ...vulkanOk, reason: 'no-gpu-device' }), option: vulkan }), { state: 'not-ready', reason: 'vulkan-no-gpu-device', verified: false });
  assert.deepEqual(backendReadiness({ host: linuxHost(rocmFacts(), vulkanMissing), option: vulkan, install: { devices } }), { state: 'ready', reason: null, verified: true });
  assert.deepEqual(backendReadiness({ host: host([amd]), option: vulkan }), { state: 'unconfirmed', reason: null, verified: false });
  assert.equal(backendReadiness({ host: linuxHost(rocmFacts()), option: cpu }), null);
});

test('crossCheck reports ROCm and Vulkan hint warnings until --list-devices answers', async () => {
  const linux = await options('linux', 'x64');
  const rocm = linux.find(option => option.backend === 'rocm-10.0');
  const devices = [{ name: 'ROCm0', description: 'AMD Radeon RX 7900 XTX', totalBytes: 1, freeBytes: 1 }];
  const check = (rocmOverrides, extra = {}) => crossCheck({ host: linuxHost(rocmFacts(rocmOverrides), extra.vulkan), backend: extra.backend ?? 'rocm-10.0', devices: extra.devices ?? null, option: extra.backend === 'vulkan' ? null : rocm });
  assert.deepEqual(check({ status: 'missing' }), { code: 'rocm-runtime-missing', backend: 'rocm-10.0' });
  assert.deepEqual(check({ kfd: 'missing' }), { code: 'rocm-kfd-missing', backend: 'rocm-10.0' });
  assert.deepEqual(check({ kfd: 'no-permission' }), { code: 'rocm-no-permission', backend: 'rocm-10.0' });
  assert.deepEqual(check({ gfx: [{ name: 'gfx90c' }] }), { code: 'rocm-gfx-unsupported', backend: 'rocm-10.0' });
  assert.equal(check({ gfx: [] }), null, 'an unconfirmed gfx is not a warning');
  assert.equal(check({}), null);
  assert.equal(check({ gfx: [{ name: 'gfx90c' }] }, { devices }), null, 'a non-empty device list suppresses hints');
  assert.deepEqual(check({ gfx: [{ name: 'gfx90c' }] }, { devices: [] }), { code: 'rocm-gfx-unsupported', backend: 'rocm-10.0' });
  assert.deepEqual(check({}, { devices: [] }), { code: 'no-devices', backend: 'rocm-10.0' });
  assert.deepEqual(check({}, { backend: 'vulkan', vulkan: vulkanMissing }), { code: 'vulkan-loader-missing', backend: 'vulkan' });
  assert.equal(check({}, { backend: 'vulkan', vulkan: vulkanMissing, devices }), null);
  assert.deepEqual(check({}, { backend: 'vulkan', vulkan: vulkanMissing, devices: [] }), { code: 'vulkan-loader-missing', backend: 'vulkan' });
  assert.deepEqual(crossCheck({ host: linuxHost(rocmFacts(), vulkanOk, [nvidia]), backend: 'rocm-10.0', option: rocm }), { code: 'vendor-mismatch', backend: 'rocm-10.0' });
});
