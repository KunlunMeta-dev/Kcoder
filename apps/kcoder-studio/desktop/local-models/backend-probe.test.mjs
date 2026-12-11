import assert from 'node:assert/strict';
import { constants as fsConstants } from 'node:fs';
import test from 'node:test';
import {
  gfxFromTargetVersion, hipSdkVersionFromPath, normalizeGfx, parseAmdSmiVersion, parseHipDllName, parseHipInfo,
  parseHipLibraryName, parseKfdNodeProperties, parseRocminfo, parseRocmVersionFile, parseVulkaninfoSummary,
  probeLinuxRocm, probeVulkan, probeWindowsRocm, safePosixRoot, safeWindowsRoot,
} from './backend-probe.mjs';

const ROCMINFO = `ROCk module version 6.10.5 is loaded
=====================
HSA System Attributes
=====================
Runtime Version:         1.14
==========
HSA Agents
==========
*******
Agent 1
*******
  Name:                    AMD Ryzen 9 7950X 16-Core Processor
  Marketing Name:          AMD Ryzen 9 7950X 16-Core Processor
  Device Type:             CPU
*******
Agent 2
*******
  Name:                    gfx1100
  Uuid:                    GPU-1234
  Marketing Name:          AMD Radeon RX 7900 XTX
  Vendor Name:             AMD
  Device Type:             GPU
  ISA Info:
    ISA 1
      Name:                    amdgcn-amd-amdhsa--gfx1100
*******
Agent 3
*******
  Name:                    gfx1036
  Marketing Name:          AMD Radeon Graphics
  Device Type:             GPU
*** Done ***
`;

const HIPINFO = `--------------------------------------------------------------------------------
device#                           0
Name:                             AMD Radeon RX 7900 XTX
pciBusID:                         3
gcnArchName:                      gfx1100
--------------------------------------------------------------------------------
device#                           1
Name:                             AMD Radeon(TM) Graphics
gcnArchName:                      gfx90c:xnack-
`;

const VULKANINFO = `==========
VULKANINFO
==========

Vulkan Instance Version: 1.3.275

Devices:
========
GPU0:
	apiVersion         = 1.3.278
	driverVersion      = 24.0.5
	vendorID           = 0x1002
	deviceID           = 0x744c
	deviceType         = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU
	deviceName         = AMD Radeon RX 7900 XTX (RADV NAVI31)
	driverID           = DRIVER_ID_MESA_RADV
	driverName         = radv
GPU1:
	apiVersion         = 1.3.278
	deviceType         = PHYSICAL_DEVICE_TYPE_CPU
	deviceName         = llvmpipe (LLVM 17.0.6, 256 bits)
	driverName         = llvmpipe
`;

function fakeRun(table) {
  const calls = [];
  const run = async (file, args, options) => {
    calls.push({ file, args, options });
    const key = `${file} ${args.join(' ')}`.trim();
    for (const [pattern, stdout] of table) if (pattern.test(key)) return { ok: true, missing: false, stdout };
    return { ok: false, missing: true, stdout: '' };
  };
  return { run, calls };
}

function fakeFs({ files = {}, dirs = {}, access = {} } = {}) {
  return {
    read: async file => (Object.hasOwn(files, file) ? files[file] : null),
    list: async dir => (Object.hasOwn(dirs, dir) ? dirs[dir] : null),
    access: async (file, mode) => {
      const entry = access[file];
      if (entry === undefined) return Object.hasOwn(files, file) || Object.hasOwn(dirs, file) ? 'ok' : 'missing';
      return typeof entry === 'function' ? entry(mode) : entry;
    },
  };
}

test('version files, amd-smi and gfx names are parsed strictly', () => {
  assert.equal(parseRocmVersionFile('6.4.1-120\n'), '6.4.1');
  assert.equal(parseRocmVersionFile('7.0\n'), '7.0');
  assert.equal(parseRocmVersionFile('garbage'), null);
  assert.equal(parseAmdSmiVersion('AMDSMI Tool: 25.4.2+aca1101 | AMDSMI Library version: 25.4.0 | ROCm version: 6.4.1 | amdgpu version: 6.12.12'), '6.4.1');
  assert.equal(parseAmdSmiVersion('AMDSMI Tool: 1 | ROCm version: N/A'), null);
  assert.equal(normalizeGfx('gfx90a:sramecc+:xnack-'), 'gfx90a');
  assert.equal(normalizeGfx('GFX1100'), 'gfx1100');
  assert.equal(normalizeGfx('amdgcn-amd-amdhsa--gfx1100'), null);
  assert.equal(normalizeGfx('AMD Ryzen 9'), null);
});

test('KFD topology gfx_target_version maps to gfx names and skips CPU nodes', () => {
  assert.equal(gfxFromTargetVersion(110000), 'gfx1100');
  assert.equal(gfxFromTargetVersion(90010), 'gfx90a');
  assert.equal(gfxFromTargetVersion(90012), 'gfx90c');
  assert.equal(gfxFromTargetVersion(90402), 'gfx942');
  assert.equal(gfxFromTargetVersion(110501), 'gfx1151');
  assert.equal(gfxFromTargetVersion(120001), 'gfx1201');
  assert.equal(gfxFromTargetVersion(0), null);
  assert.equal(gfxFromTargetVersion('x'), null);
  assert.deepEqual(parseKfdNodeProperties('cpu_cores_count 16\nsimd_count 192\ngfx_target_version 110000\nvendor_id 4098\ndevice_id 29772\n'),
    { gfx: 'gfx1100', vendorId: 4098, deviceId: 29772 });
  assert.equal(parseKfdNodeProperties('cpu_cores_count 16\ngfx_target_version 0\n'), null);
});

test('rocminfo agents keep GPU names and ignore CPU agents and ISA lines', () => {
  assert.deepEqual(parseRocminfo(ROCMINFO), [
    { gfx: 'gfx1100', marketingName: 'AMD Radeon RX 7900 XTX' },
    { gfx: 'gfx1036', marketingName: 'AMD Radeon Graphics' },
  ]);
  assert.deepEqual(parseRocminfo(''), []);
});

test('hipInfo devices and Windows/Linux HIP runtime file names', () => {
  assert.deepEqual(parseHipInfo(HIPINFO), [
    { gfx: 'gfx1100', marketingName: 'AMD Radeon RX 7900 XTX' },
    { gfx: 'gfx90c', marketingName: 'AMD Radeon(TM) Graphics' },
  ]);
  assert.deepEqual(parseHipDllName('amdhip64_6.dll'), { major: 6 });
  assert.deepEqual(parseHipDllName('AMDHIP64_7.DLL'), { major: 7 });
  assert.deepEqual(parseHipDllName('amdhip64.dll'), { major: null });
  assert.equal(parseHipDllName('amdhip64_6.dll.bak'), null);
  assert.equal(parseHipDllName('amdihk64.dll'), null);
  assert.deepEqual(parseHipLibraryName('libamdhip64.so.6.4.60401'), { major: 6 });
  assert.deepEqual(parseHipLibraryName('libamdhip64.so'), { major: null });
  assert.equal(parseHipLibraryName('libamdhip64.so.6.bak'), null);
});

test('vulkaninfo summary devices', () => {
  assert.deepEqual(parseVulkaninfoSummary(VULKANINFO), [
    { name: 'AMD Radeon RX 7900 XTX (RADV NAVI31)', type: 'discrete', driver: 'radv', apiVersion: '1.3.278' },
    { name: 'llvmpipe (LLVM 17.0.6, 256 bits)', type: 'cpu', driver: 'llvmpipe', apiVersion: '1.3.278' },
  ]);
  assert.deepEqual(parseVulkaninfoSummary('ERROR: vkCreateInstance failed'), []);
});

test('environment roots must be absolute and free of traversal', () => {
  assert.equal(safePosixRoot('/opt/rocm-6.4.1/'), '/opt/rocm-6.4.1');
  assert.equal(safePosixRoot('opt/rocm'), null);
  assert.equal(safePosixRoot('/opt/../etc'), null);
  assert.equal(safeWindowsRoot('C:\\Program Files\\AMD\\ROCm\\6.2\\'), 'C:\\Program Files\\AMD\\ROCm\\6.2');
  assert.equal(safeWindowsRoot('\\\\server\\share\\ROCm'), null);
  assert.equal(safeWindowsRoot('\\\\?\\C:\\ROCm'), null);
  assert.equal(safeWindowsRoot('C:\\ROCm\\..\\Windows'), null);
  assert.equal(safeWindowsRoot('relative\\ROCm'), null);
  assert.equal(hipSdkVersionFromPath('C:\\Program Files\\AMD\\ROCm\\6.2'), '6.2');
  assert.equal(hipSdkVersionFromPath('D:\\hip'), null);
});

test('Linux ROCm: version file, topology gfx named by PCI id, kfd permission and rocminfo', async () => {
  const topology = '/sys/class/kfd/kfd/topology/nodes';
  const fs = fakeFs({
    files: {
      '/opt/rocm/.info/version': '6.4.1-120\n',
      [`${topology}/0/properties`]: 'cpu_cores_count 16\ngfx_target_version 0\n',
      [`${topology}/1/properties`]: 'gfx_target_version 110000\nvendor_id 4098\ndevice_id 29772\n',
    },
    dirs: { [topology]: ['0', '1'], '/opt/rocm/lib': ['libamdhip64.so', 'libamdhip64.so.6', 'libamdhip64.so.6.4.60401'], '/opt/rocm': [] },
    access: { '/dev/kfd': 'ok', '/opt/rocm/bin/rocminfo': 'ok' },
  });
  const { run, calls } = fakeRun([[/^\/opt\/rocm\/bin\/rocminfo$/, ROCMINFO]]);
  const rocm = await probeLinuxRocm({ ...fs, run, env: {}, commandEnv: { PATH: '/usr/bin', LC_ALL: 'C' }, amdGpus: [{ name: 'AMD Radeon RX 7900 XTX', deviceId: 29772 }] });
  assert.equal(rocm.status, 'detected');
  assert.equal(rocm.version, '6.4.1');
  assert.equal(rocm.source, 'version-file');
  assert.equal(rocm.root, '/opt/rocm');
  assert.equal(rocm.hipMajor, 6);
  assert.equal(rocm.kfd, 'ok');
  assert.equal(rocm.gfxSource, 'kfd-topology');
  assert.deepEqual(rocm.gfx, [
    { name: 'gfx1100', marketingName: 'AMD Radeon RX 7900 XTX', support: 'unconfirmed' },
    { name: 'gfx1036', marketingName: 'AMD Radeon Graphics', support: 'unconfirmed' },
  ]);
  assert.deepEqual(calls.map(call => call.file), ['/opt/rocm/bin/rocminfo'], 'amd-smi is skipped when the version file exists');
  assert.deepEqual(calls[0].options, { env: { PATH: '/usr/bin', LC_ALL: 'C' } });
});

test('Linux ROCm: /dev/kfd without permission is distinct and skips commands', async () => {
  const fs = fakeFs({ files: { '/opt/rocm/.info/version': '6.2.0\n' }, access: { '/dev/kfd': 'denied' } });
  const { run, calls } = fakeRun([]);
  const rocm = await probeLinuxRocm({ ...fs, run, amdGpus: [{ name: 'AMD', deviceId: null }] });
  assert.equal(rocm.kfd, 'no-permission');
  assert.equal(calls.length, 0);
  const checked = [];
  await probeLinuxRocm({ ...fakeFs({ access: { '/dev/kfd': mode => { checked.push(mode); return 'missing'; } } }), run, amdGpus: [] });
  assert.deepEqual(checked, [fsConstants.R_OK | fsConstants.W_OK]);
});

test('Linux ROCm: distro libamdhip64 and amd-smi fill a missing version file; ROCM_PATH is preferred', async () => {
  const fs = fakeFs({
    dirs: { '/usr/lib/x86_64-linux-gnu': ['libc.so.6', 'libamdhip64.so.5', 'libamdhip64.so.5.7.1'] },
    access: { '/dev/kfd': 'ok' },
  });
  const { run, calls } = fakeRun([[/^rocminfo$/, ROCMINFO], [/^amd-smi version$/, 'ROCm version: 5.7.1']]);
  const rocm = await probeLinuxRocm({ ...fs, run, env: { ROCM_PATH: 'relative/rocm' }, amdGpus: [{ name: 'AMD', deviceId: null }] });
  assert.equal(rocm.status, 'detected');
  assert.equal(rocm.source, 'library');
  assert.equal(rocm.hipMajor, 5);
  assert.equal(rocm.version, '5.7.1');
  assert.equal(rocm.gfxSource, 'rocminfo');
  assert.deepEqual(calls.map(call => call.file), ['rocminfo', 'amd-smi'], 'fixed names via PATH; relative ROCM_PATH ignored');

  const preferred = await probeLinuxRocm({
    ...fakeFs({ files: { '/opt/rocm-7.1.0/.info/version': '7.1.0', '/opt/rocm/.info/version': '6.0.0' } }), run: fakeRun([]).run,
    env: { ROCM_PATH: '/opt/rocm-7.1.0' },
  });
  assert.equal(preferred.version, '7.1.0');
  assert.equal(preferred.root, '/opt/rocm-7.1.0');

  const none = await probeLinuxRocm({ ...fakeFs(), run: fakeRun([]).run });
  assert.equal(none.status, 'missing');
  assert.equal(none.kfd, 'missing');
});

test('Windows ROCm: driver amdhip64 DLL, validated HIP_PATH and hipInfo by absolute path', async () => {
  const fs = fakeFs({
    dirs: { 'C:\\Windows\\System32': ['kernel32.dll', 'amdhip64.dll', 'amdhip64_6.dll', 'amdhip64_7.dll'], 'C:\\Program Files\\AMD\\ROCm\\6.2': [] },
    access: { 'C:\\Program Files\\AMD\\ROCm\\6.2\\bin\\hipInfo.exe': 'ok' },
  });
  const { run, calls } = fakeRun([[/hipInfo\.exe$/, HIPINFO]]);
  const rocm = await probeWindowsRocm({
    ...fs, run, systemRoot: 'C:\\Windows', env: { HIP_PATH: 'C:\\Program Files\\AMD\\ROCm\\6.2\\' }, commandEnv: { SystemRoot: 'C:\\Windows' },
    amdGpus: [{ name: 'AMD Radeon RX 7900 XTX', deviceId: null }],
  });
  assert.equal(rocm.status, 'detected');
  assert.equal(rocm.source, 'driver-dll');
  assert.equal(rocm.hipMajor, 7);
  assert.equal(rocm.version, '6.2');
  assert.equal(rocm.kfd, null);
  assert.equal(rocm.gfxSource, 'hipinfo');
  assert.deepEqual(rocm.gfx.map(item => item.name), ['gfx1100', 'gfx90c']);
  assert.deepEqual(calls.map(call => call.file), ['C:\\Program Files\\AMD\\ROCm\\6.2\\bin\\hipInfo.exe']);

  const driverOnly = await probeWindowsRocm({
    ...fakeFs({ dirs: { 'C:\\Windows\\System32': ['amdhip64_6.dll'] } }), run, systemRoot: 'C:\\Windows',
    env: { HIP_PATH: '\\\\server\\share\\hip' }, amdGpus: [{ name: 'AMD', deviceId: null }],
  });
  assert.deepEqual([driverOnly.status, driverOnly.hipMajor, driverOnly.gfx, driverOnly.root], ['detected', 6, [], null]);
  const missing = await probeWindowsRocm({ ...fakeFs(), run, systemRoot: 'C:\\Windows', env: {} });
  assert.equal(missing.status, 'missing');
});

test('Vulkan: Linux loader, ICD manifests and vulkaninfo; Windows vulkan-1.dll; macOS not applicable', async () => {
  const linuxFs = fakeFs({
    dirs: { '/usr/share/vulkan/icd.d': ['radeon_icd.x86_64.json', 'lvp_icd.x86_64.json', 'README'], '/etc/vulkan/icd.d': ['radeon_icd.x86_64.json'] },
    access: { '/usr/lib64/libvulkan.so.1': 'ok' },
  });
  const { run, calls } = fakeRun([[/^vulkaninfo --summary$/, VULKANINFO]]);
  const linux = await probeVulkan({ ...linuxFs, platform: 'linux', run, commandEnv: { LC_ALL: 'C' } });
  assert.equal(linux.status, 'detected');
  assert.equal(linux.loader, '/usr/lib64/libvulkan.so.1');
  assert.deepEqual(linux.icds, ['lvp_icd.x86_64.json', 'radeon_icd.x86_64.json']);
  assert.equal(linux.devices.length, 2);
  assert.equal(linux.reason, null);
  assert.deepEqual(calls[0].options, { env: { LC_ALL: 'C' } });

  const cpuOnly = await probeVulkan({ ...linuxFs, platform: 'linux', run: fakeRun([[/vulkaninfo/, VULKANINFO.split('GPU1:')[0].replace('DISCRETE_GPU', 'CPU')]]).run });
  assert.equal(cpuOnly.reason, 'no-gpu-device');

  const noLoader = await probeVulkan({ ...fakeFs(), platform: 'linux', run: fakeRun([]).run });
  assert.deepEqual([noLoader.status, noLoader.reason, noLoader.devices], ['missing', 'loader-missing', null]);

  const noTool = await probeVulkan({ ...linuxFs, platform: 'linux', run: fakeRun([]).run });
  assert.deepEqual([noTool.status, noTool.devices], ['detected', null]);

  const winCalls = fakeRun([[/vulkaninfo\.exe --summary$/, VULKANINFO]]);
  const windows = await probeVulkan({
    ...fakeFs({ access: { 'C:\\Windows\\System32\\vulkan-1.dll': 'ok', 'C:\\Windows\\System32\\vulkaninfo.exe': 'ok' } }),
    platform: 'win32', run: winCalls.run, systemRoot: 'C:\\Windows',
  });
  assert.equal(windows.loader, 'C:\\Windows\\System32\\vulkan-1.dll');
  assert.deepEqual(winCalls.calls.map(call => call.file), ['C:\\Windows\\System32\\vulkaninfo.exe']);
  const skipped = await probeVulkan({
    ...fakeFs({ access: { 'C:\\Windows\\System32\\vulkan-1.dll': 'ok', 'C:\\Windows\\System32\\vulkaninfo.exe': 'ok' } }),
    platform: 'win32', run: winCalls.run, systemRoot: 'C:\\Windows', runDeviceQuery: false,
  });
  assert.equal(skipped.devices, null);
  assert.equal(winCalls.calls.length, 1);

  const mac = await probeVulkan({ ...fakeFs(), platform: 'darwin', run: fakeRun([]).run });
  assert.deepEqual([mac.status, mac.reason], ['not-applicable', 'not-applicable']);
});
