import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createHardwareProbe, darwinToMacosVersion, integratedFor, mergeListDevices, parseMeminfo, parseNvidiaSmiHeader,
  parseNvidiaSmiQuery, parseRegQuery, parseRegistryQword, parseWindowsDisplayAdapters, windowsLabel,
} from './hardware-probe.mjs';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const NVIDIA_QUERY = 'NVIDIA GeForce RTX 4090, 24564, 560.94\r\n';
const NVIDIA_BANNER = `+-----------------------------------------------------------------------------------------+
| NVIDIA-SMI 560.94                 Driver Version: 560.94         CUDA Version: 12.6     |
|-----------------------------------------+------------------------+----------------------+`;
const CLASS = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';
const REG_DESC = `\r\n${CLASS}\\0000\r\n    DriverDesc    REG_SZ    NVIDIA GeForce RTX 4090\r\n\r\n${CLASS}\\0001\r\n    DriverDesc    REG_SZ    Intel(R) UHD Graphics 770\r\n\r\n${CLASS}\\0002\r\n    DriverDesc    REG_SZ    Microsoft Basic Display Adapter\r\n\r\nEnd of search: 3 match(es) found.\r\n`;
const REG_MEM = `\r\n${CLASS}\\0000\r\n    HardwareInformation.qwMemorySize    REG_QWORD    0x5ff000000\r\n\r\n${CLASS}\\0001\r\n    HardwareInformation.qwMemorySize    REG_QWORD    0x80000000\r\n\r\nEnd of search: 2 match(es) found.\r\n`;
const REG_AMD_DESC = `${CLASS}\\0000\r\n    DriverDesc    REG_SZ    AMD Radeon RX 7900 XTX\r\n`;
const REG_AMD_MEM = `${CLASS}\\0000\r\n    HardwareInformation.qwMemorySize    REG_QWORD    0x600000000\r\n`;

function enoent() {
  return Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
}

function fakeExec(table) {
  const calls = [];
  const execFile = async (file, args, options) => {
    calls.push({ file, args, options });
    const key = `${file} ${args.join(' ')}`.trim();
    for (const [pattern, result] of table) {
      if (pattern.test(key)) {
        if (result instanceof Error) throw result;
        return { stdout: result, stderr: '' };
      }
    }
    throw enoent();
  };
  return { execFile, calls };
}

function fakeFiles(files) {
  return async file => {
    if (Object.hasOwn(files, file)) return files[file];
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
}

const fixedOs = (release, total = 64 * GIB, free = 40 * GIB) => ({ release: () => release, totalmem: () => total, freemem: () => free });

/** fs.access fake: listed paths exist (value 'EACCES' denies), everything else is ENOENT. */
function fakeAccess(paths = {}) {
  const calls = [];
  const access = async (file, mode) => {
    calls.push({ file, mode });
    if (!Object.hasOwn(paths, file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    if (paths[file] === 'EACCES') throw Object.assign(new Error('denied'), { code: 'EACCES' });
  };
  return { access, calls };
}

/** readdir fake keyed by directory; unknown directories are ENOENT. */
function fakeDirs(dirs) {
  return async dir => {
    if (Object.hasOwn(dirs, dir)) return dirs[dir];
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
}

const noAccess = fakeAccess().access;

test('parses nvidia-smi query and banner output', () => {
  assert.deepEqual(parseNvidiaSmiQuery(`${NVIDIA_QUERY}NVIDIA RTX A6000, 49140, 560.94\n[N/A], [N/A], [N/A]\n`), [
    { name: 'NVIDIA GeForce RTX 4090', vramBytes: 24564 * MIB, driverVersion: '560.94' },
    { name: 'NVIDIA RTX A6000', vramBytes: 49140 * MIB, driverVersion: '560.94' },
    { name: '[N/A]', vramBytes: null, driverVersion: null },
  ]);
  assert.deepEqual(parseNvidiaSmiHeader(NVIDIA_BANNER), { maxCudaVersion: '12.6', driverVersion: '560.94' });
  assert.deepEqual(parseNvidiaSmiHeader('KMD Version : 620.10\nCUDA UMD Version : 13.5'), { maxCudaVersion: '13.5', driverVersion: '620.10' });
  assert.deepEqual(parseNvidiaSmiHeader('garbage'), { maxCudaVersion: null, driverVersion: null });
});

test('parses registry QWORD memory sizes and pairs them with DriverDesc', () => {
  assert.equal(parseRegistryQword({ type: 'REG_QWORD', data: '0x400000000' }), 16 * GIB);
  assert.equal(parseRegistryQword({ type: 'REG_BINARY', data: '0000000004000000' }), 16 * GIB);
  assert.equal(parseRegistryQword({ type: 'REG_DWORD', data: '0xffffffff' }), null);
  assert.equal(parseRegistryQword(undefined), null);
  assert.equal(parseRegQuery(REG_DESC).size, 3);
  assert.deepEqual(parseWindowsDisplayAdapters(REG_DESC, REG_MEM).map(adapter => [adapter.name, adapter.vramBytes]), [
    ['NVIDIA GeForce RTX 4090', 0x5ff000000],
    ['Intel(R) UHD Graphics 770', 2 * GIB],
  ]);
});

test('OS labels for Windows and Darwin versions', () => {
  assert.equal(windowsLabel('10.0.22631'), 'Windows 11');
  assert.equal(windowsLabel('10.0.22000'), 'Windows 11');
  assert.equal(windowsLabel('10.0.19045'), 'Windows 10');
  assert.equal(windowsLabel('weird'), 'Windows');
  assert.equal(darwinToMacosVersion('24.6.0'), '15.6');
  assert.equal(darwinToMacosVersion('24.0.0'), '15');
  assert.equal(darwinToMacosVersion('25.1.0'), '26.1');
  assert.equal(darwinToMacosVersion('26.0.0'), '27');
  assert.equal(darwinToMacosVersion('20.6.0'), '11.6');
  assert.equal(darwinToMacosVersion('23.0.0'), '14');
  assert.equal(darwinToMacosVersion('19.6.0'), '10.15');
  assert.equal(darwinToMacosVersion(''), null);
});

test('integrated heuristics', () => {
  assert.equal(integratedFor('intel', 'Intel(R) UHD Graphics 770', null), true);
  assert.equal(integratedFor('intel', 'Intel(R) Arc(TM) A770 Graphics', null), false);
  assert.equal(integratedFor('amd', 'AMD Radeon(TM) Graphics', 512 * MIB), true);
  assert.equal(integratedFor('amd', 'AMD Radeon RX 7900 XTX', 24 * GIB), false);
  assert.equal(integratedFor('amd', 'AMD Radeon', null), null);
  assert.equal(integratedFor('nvidia', 'x', null), false);
});

test('Windows probe: NVIDIA via nvidia-smi by absolute path, other adapters via the registry', async () => {
  const { execFile, calls } = fakeExec([
    [/nvidia-smi\.exe --query-gpu/, NVIDIA_QUERY],
    [/nvidia-smi\.exe$/, NVIDIA_BANNER],
    [/reg\.exe query .* \/v DriverDesc$/, REG_DESC],
    [/reg\.exe query .* \/v HardwareInformation\.qwMemorySize$/, REG_MEM],
  ]);
  let releaseGpuInfo;
  let releaseRegistryDescriptions;
  const gpuInfo = new Promise(resolve => { releaseGpuInfo = resolve; });
  const registryDescriptions = new Promise(resolve => { releaseRegistryDescriptions = resolve; });
  const probe = createHardwareProbe({
    platform: 'win32', arch: 'x64', os: fixedOs('10.0.22631'), readFile: fakeFiles({}), readdir: async () => [], access: noAccess,
    execFile: async (file, args, options) => {
      const result = await execFile(file, args, options);
      if (args.includes('DriverDesc')) await registryDescriptions;
      return result;
    },
    env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' }, now: () => new Date('2026-11-27T00:00:00Z'),
    getGPUInfo: () => gpuInfo,
  });
  const pending = probe.probe();
  await new Promise(resolve => setImmediate(resolve));
  const started = calls.slice();
  releaseGpuInfo({ gpuDevice: [{ vendorId: 0x10de, deviceId: 0x2684, active: true }, { vendorId: 0x8086, deviceId: 0xa780, active: false }] });
  releaseRegistryDescriptions();
  const host = await pending;
  assert.ok(started.some(call => call.file === 'C:\\Windows\\System32\\nvidia-smi.exe'));
  assert.ok(started.some(call => call.file === 'C:\\Windows\\System32\\reg.exe' && call.args.includes('DriverDesc')));
  assert.ok(started.some(call => call.file === 'C:\\Windows\\System32\\reg.exe' && call.args.includes('HardwareInformation.qwMemorySize')));
  assert.equal(host.osLabel, 'Windows 11');
  assert.deepEqual(host.memory, { totalBytes: 64 * GIB, availableBytes: 40 * GIB, confidence: 'known' });
  assert.deepEqual(host.nvidia, { driverVersion: '560.94', maxCudaVersion: '12.6' });
  assert.deepEqual(host.gpus.map(gpu => [gpu.vendor, gpu.source, gpu.vramBytes, gpu.integrated, gpu.confidence]), [
    ['nvidia', 'nvidia-smi', 24564 * MIB, false, 'known'],
    ['intel', 'registry', 2 * GIB, true, 'known'],
  ]);
  assert.equal(host.probedAt, '2026-11-27T00:00:00.000Z');
  for (const call of calls) {
    assert.deepEqual(call.options, { timeout: 5000, maxBuffer: 65536, windowsHide: true, shell: false, encoding: 'utf8' });
    assert.ok(call.file.startsWith('C:\\'), call.file);
  }
  assert.ok(!calls.some(call => /wmic|powershell|AdapterRAM/i.test(`${call.file} ${call.args.join(' ')}`)));
});

test('Windows probe without nvidia-smi treats NVIDIA as absent and keeps registry output from non-zero exits', async () => {
  const partial = Object.assign(new Error('exit 1'), { code: 1, stdout: REG_AMD_DESC });
  const { execFile } = fakeExec([
    [/reg\.exe query .* \/v DriverDesc$/, partial],
    [/reg\.exe query .* \/v HardwareInformation\.qwMemorySize$/, REG_AMD_MEM],
  ]);
  const host = await createHardwareProbe({ platform: 'win32', arch: 'x64', os: fixedOs('10.0.19045'), execFile, env: {}, readdir: fakeDirs({}), access: noAccess }).probe();
  assert.equal(host.osLabel, 'Windows 10');
  assert.equal(host.nvidia, null);
  assert.deepEqual(host.gpus, [{ name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', integrated: false, vramBytes: 24 * GIB, freeBytes: null, confidence: 'known', source: 'registry' }]);
});

test('Windows retries NVSMI in the driver store and reads CUDA support from the detailed driver report', async () => {
  const store = 'C:\\Windows\\System32\\DriverStore\\FileRepository';
  const folder = 'nv_dispi.inf_amd64_abcdef12';
  const binary = `${store}\\${folder}\\nvidia-smi.exe`;
  const noDevices = Object.assign(new Error('stale NVSMI'), { code: 1, stdout: '' });
  const { execFile, calls } = fakeExec([
    [/System32\\nvidia-smi\.exe --query-gpu/, noDevices],
    [/nv_dispi\.inf_amd64_abcdef12\\nvidia-smi\.exe --query-gpu/, NVIDIA_QUERY],
    [/nv_dispi\.inf_amd64_abcdef12\\nvidia-smi\.exe -q$/, 'KMD Version : 620.10\nCUDA UMD Version : 13.5'],
    [/nv_dispi\.inf_amd64_abcdef12\\nvidia-smi\.exe$/, 'NVIDIA display driver'],
  ]);
  const host = await createHardwareProbe({ platform: 'win32', arch: 'x64', execFile, os: fixedOs('10.0.22631'),
    env: { systemroot: 'C:\\Windows' }, readdir: fakeDirs({ [store]: [folder, '..\\outside'] }),
    access: fakeAccess({ [binary]: true }).access }).probe();
  assert.deepEqual(host.nvidia, { driverVersion: '620.10', maxCudaVersion: '13.5' });
  assert.equal(host.memoryArchitecture, 'discrete');
  assert.ok(calls.some(call => call.file === binary));
  assert.ok(calls.every(call => !call.file.includes('outside')));
});

test('Windows probe reports the Ryzen CPU and integrated Radeon 8060S with a 96 GiB allocation', async () => {
  const model = 'AMD Ryzen AI MAX+ 395 w/ Radeon 8060S';
  const name = 'AMD Radeon(TM) 8060S Graphics';
  const { execFile } = fakeExec([
    [/reg\.exe query .* \/v DriverDesc$/, `${CLASS}\\0000\r\n    DriverDesc    REG_SZ    ${name}\r\n`],
    [/reg\.exe query .* \/v HardwareInformation\.qwMemorySize$/, `${CLASS}\\0000\r\n    HardwareInformation.qwMemorySize    REG_QWORD    0x1800000000\r\n`],
  ]);
  const host = await createHardwareProbe({
    platform: 'win32', arch: 'x64', execFile, env: {}, readdir: fakeDirs({}), access: noAccess,
    os: { ...fixedOs('10.0.22631'), cpus: () => Array.from({ length: 32 }, () => ({ model: ` ${model} ` })) },
  }).probe();
  assert.deepEqual(host.cpu, { model, logicalProcessors: 32 });
  assert.deepEqual(host.gpus, [{ name, vendor: 'amd', integrated: true, vramBytes: 96 * GIB, freeBytes: null, confidence: 'known', source: 'registry' }]);
});

test('CPU facts handle unavailable probes and bound the model text', async () => {
  const longModel = 'CPU model '.repeat(16);
  const variants = [
    [undefined, null],
    [() => [], null],
    [() => ({ length: 1 }), null],
    [() => { throw new Error('CPU details unavailable'); }, null],
    [() => [{ model: ' ' }, {}], { model: null, logicalProcessors: 2 }],
    [() => [{}, { model: `  ${longModel}  ` }], { model: longModel.slice(0, 128), logicalProcessors: 2 }],
  ];
  const { execFile, calls } = fakeExec([]);
  for (const [cpus, expected] of variants) {
    const host = await createHardwareProbe({
      platform: 'darwin', arch: 'x64', os: { ...fixedOs('24.6.0'), cpus }, execFile, readFile: fakeFiles({}),
    }).probe();
    assert.deepEqual(host.cpu, expected);
  }
  assert.equal(calls.length, 0);
});

test('Linux probe reads os-release, meminfo and bounded sysfs values', async () => {
  const { execFile } = fakeExec([]);
  const files = {
    '/etc/os-release': 'NAME="Ubuntu"\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n',
    '/proc/meminfo': 'MemTotal:       65536000 kB\nMemFree:  1000 kB\nMemAvailable:   32768000 kB\n',
    '/sys/class/drm/card0/device/vendor': '0x1002\n',
    '/sys/class/drm/card0/device/device': '0x744c\n',
    '/sys/class/drm/card0/device/mem_info_vram_total': '25753026560\n',
    '/sys/class/drm/card1/device/vendor': '0x8086\n',
    '/sys/class/drm/card1/device/device': '0xa780\n',
    '/sys/class/drm/card2/device/vendor': '0x1002\n',
    '/sys/class/drm/card2/device/mem_info_vram_total': '536870912\n',
    '/sys/class/drm/card2/device/product_name': 'AMD Radeon 780M\n',
    '/sys/class/drm/card2/device/mem_info_gtt_total': '16777216000\n',
  };
  const host = await createHardwareProbe({
    platform: 'linux', arch: 'x64', os: fixedOs('6.8.0'), execFile, readFile: fakeFiles(files),
    readdir: fakeDirs({ '/sys/class/drm': ['card0', 'card0-DP-1', 'card1', 'card2', 'renderD128', 'version'] }), access: noAccess,
    getGPUInfo: async () => ({ gpuDevice: [{ vendorId: 0x1002, deviceId: 0x744c, deviceString: 'AMD Radeon RX 7900 XTX' }] }),
  }).probe();
  assert.equal(host.osLabel, 'Ubuntu 24.04.1 LTS');
  assert.deepEqual(host.memory, { totalBytes: 65536000 * 1024, availableBytes: 32768000 * 1024, confidence: 'known' });
  assert.equal(host.nvidia, null);
  assert.deepEqual(host.gpus.map(gpu => [gpu.name, gpu.vendor, gpu.vramBytes, gpu.integrated, gpu.confidence, gpu.source]), [
    ['AMD Radeon RX 7900 XTX', 'amd', 25753026560, false, 'known', 'sysfs'],
    ['INTEL card1', 'intel', null, true, 'unknown', 'sysfs'],
    ['AMD Radeon 780M', 'amd', 512 * MIB, true, 'known', 'sysfs'],
  ]);
  // amdgpu GTT (shared system memory an APU may map) is read for AMD only.
  assert.deepEqual(host.gpus.map(gpu => gpu.sharedBytes), [null, undefined, 16_777_216_000]);
});

test('Linux NVIDIA uses nvidia-smi and ignores the sysfs duplicate', async () => {
  const { execFile, calls } = fakeExec([[/^nvidia-smi --query-gpu/, NVIDIA_QUERY], [/^nvidia-smi$/, NVIDIA_BANNER]]);
  const host = await createHardwareProbe({
    platform: 'linux', arch: 'x64', os: fixedOs('6.8.0'), execFile,
    readFile: fakeFiles({ '/sys/class/drm/card0/device/vendor': '0x10de\n' }), readdir: fakeDirs({ '/sys/class/drm': ['card0'] }), access: noAccess,
  }).probe();
  assert.equal(calls[0].file, 'nvidia-smi');
  assert.equal(host.gpus.length, 1);
  assert.equal(host.gpus[0].source, 'nvidia-smi');
  assert.equal(host.nvidia.maxCudaVersion, '12.6');
  assert.equal(host.memory.confidence, 'estimated');
});

test('macOS probe uses SystemVersion.plist and estimates unified memory', async () => {
  const plist = '<dict><key>ProductName</key><string>macOS</string><key>ProductVersion</key><string>15.7.1</string></dict>';
  const { execFile, calls } = fakeExec([]);
  const host = await createHardwareProbe({
    platform: 'darwin', arch: 'arm64', os: fixedOs('24.6.0', 32 * GIB, 4 * GIB), execFile,
    readFile: fakeFiles({ '/System/Library/CoreServices/SystemVersion.plist': plist }),
    getGPUInfo: async () => ({ gpuDevice: [{ vendorId: 0x106b, deviceId: 0, deviceString: 'Apple M2 Max' }] }),
  }).probe();
  assert.equal(calls.length, 0);
  assert.equal(host.rocm.status, 'not-applicable');
  assert.equal(host.vulkan.status, 'not-applicable');
  assert.equal(host.osLabel, 'macOS 15.7.1');
  assert.equal(host.memory.confidence, 'estimated');
  assert.deepEqual(host.gpus, [{ name: 'Apple M2 Max', vendor: 'apple', integrated: true, vramBytes: 24 * GIB, freeBytes: null, confidence: 'estimated', source: 'unified-memory' }]);
  const fallback = await createHardwareProbe({ platform: 'darwin', arch: 'arm64', os: fixedOs('25.0.0', 8 * GIB), execFile, readFile: fakeFiles({}) }).probe();
  assert.equal(fallback.osLabel, 'macOS 26');
  assert.equal(fallback.gpus[0].vramBytes, Math.floor(8 * GIB * 0.67));
});

test('probe results are cached and forced refreshes are throttled to 10 s', async () => {
  let runs = 0;
  let cpuReads = 0;
  let clock = Date.parse('2026-11-27T00:00:00Z');
  const os = {
    ...fixedOs('10.0.22631', GIB, GIB),
    release: () => { runs += 1; return '10.0.22631'; },
    cpus: () => { cpuReads += 1; return [{ model: 'CPU' }]; },
  };
  const probe = createHardwareProbe({ platform: 'win32', arch: 'x64', os, execFile: fakeExec([]).execFile, env: {}, readdir: fakeDirs({}), access: noAccess, now: () => new Date(clock) });
  const [a, b] = await Promise.all([probe.probe(), probe.probe()]);
  assert.equal(a, b);
  assert.equal(runs, 1);
  await probe.probe({ force: true });
  assert.equal(runs, 1);
  clock += 11_000;
  await probe.probe();
  assert.equal(runs, 1);
  assert.equal(cpuReads, 1);
  await probe.probe({ force: true });
  assert.equal(runs, 2);
  assert.equal(cpuReads, 2);
});

test('Linux AMD probe reports ROCm, /dev/kfd permission and Vulkan hints with bounded, limited-env commands', async () => {
  const topology = '/sys/class/kfd/kfd/topology/nodes';
  const files = {
    '/sys/class/drm/card0/device/vendor': '0x1002\n',
    '/sys/class/drm/card0/device/device': '0x744c\n',
    '/sys/class/drm/card0/device/mem_info_vram_total': '25753026560\n',
    '/sys/class/drm/card0/device/product_name': 'AMD Radeon RX 7900 XTX\n',
    '/opt/rocm/.info/version': '6.4.1-120\n',
    [`${topology}/1/properties`]: 'gfx_target_version 110000\nvendor_id 4098\ndevice_id 29772\n',
  };
  const { access, calls: accessCalls } = fakeAccess({ '/dev/kfd': 'EACCES', '/usr/lib/x86_64-linux-gnu/libvulkan.so.1': true });
  const { execFile, calls } = fakeExec([[/^vulkaninfo --summary$/, 'GPU0:\n\tdeviceType = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU\n\tdeviceName = AMD Radeon RX 7900 XTX (RADV NAVI31)\n\tdriverName = radv\n']]);
  const probe = createHardwareProbe({
    platform: 'linux', arch: 'x64', os: fixedOs('6.8.0'), execFile, readFile: fakeFiles(files), access,
    readdir: fakeDirs({ '/sys/class/drm': ['card0'], [topology]: ['0', '1'], '/usr/share/vulkan/icd.d': ['radeon_icd.x86_64.json'] }),
    env: { PATH: '/usr/bin:/bin', HOME: '/home/u', OPENAI_API_KEY: 'secret', LLAMA_ARG_HOST: '0.0.0.0', ROCM_PATH: '/opt/rocm' },
  });
  const host = await probe.probe();
  assert.deepEqual(
    [host.rocm.status, host.rocm.version, host.rocm.kfd, host.rocm.reason, host.rocm.gfx],
    ['detected', '6.4.1', 'no-permission', 'no-permission', [{ name: 'gfx1100', marketingName: 'AMD Radeon RX 7900 XTX', support: 'unconfirmed' }]],
  );
  assert.equal(host.vulkan.status, 'detected');
  assert.deepEqual(host.vulkan.icds, ['radeon_icd.x86_64.json']);
  assert.equal(host.vulkan.devices[0].driver, 'radv');
  // /dev/kfd is checked with access(R_OK|W_OK), never opened; rocminfo needs kfd so it is skipped.
  assert.ok(accessCalls.some(call => call.file === '/dev/kfd' && call.mode === 6));
  assert.ok(!calls.some(call => /rocminfo|amd-smi/.test(call.file)));
  const vulkaninfo = calls.find(call => call.file === 'vulkaninfo');
  assert.deepEqual(vulkaninfo.options, {
    timeout: 5000, maxBuffer: 65536, windowsHide: true, shell: false, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: '/home/u', ROCM_PATH: '/opt/rocm', LC_ALL: 'C', LANG: 'C' },
  });
  // Cached: polling and re-renders do not spawn again.
  const spawned = calls.length;
  await probe.probe();
  await probe.probe();
  assert.equal(calls.length, spawned);
});

test('Windows AMD probe reads the driver HIP DLL and the Vulkan loader from System32', async () => {
  const { execFile, calls } = fakeExec([
    [/reg\.exe query .* \/v DriverDesc$/, REG_AMD_DESC],
    [/reg\.exe query .* \/v HardwareInformation\.qwMemorySize$/, REG_AMD_MEM],
  ]);
  const { access } = fakeAccess({ 'C:\\Windows\\System32\\vulkan-1.dll': true });
  const host = await createHardwareProbe({
    platform: 'win32', arch: 'x64', os: fixedOs('10.0.22631'), execFile, access, env: { SystemRoot: 'C:\\Windows' },
    readdir: fakeDirs({ 'C:\\Windows\\System32': ['amdhip64_6.dll', 'vulkan-1.dll'] }),
  }).probe();
  assert.deepEqual([host.rocm.status, host.rocm.source, host.rocm.hipMajor, host.rocm.kfd, host.rocm.reason], ['detected', 'driver-dll', 6, null, 'gfx-unconfirmed']);
  assert.deepEqual([host.vulkan.status, host.vulkan.loader, host.vulkan.devices], ['detected', 'C:\\Windows\\System32\\vulkan-1.dll', null]);
  assert.ok(calls.every(call => call.file.startsWith('C:\\')), 'only absolute paths on Windows');
});

function hostWith(gpus) {
  return { platform: 'linux', arch: 'x64', osLabel: 'x', memory: { totalBytes: null, availableBytes: null, confidence: 'unknown' }, gpus, nvidia: null, probedAt: 'x' };
}

test('list-devices values overlay host GPUs by name, not index', () => {
  const host = hostWith([
    { name: 'Intel(R) UHD Graphics 770', vendor: 'intel', integrated: true, vramBytes: null, freeBytes: null, confidence: 'unknown', source: 'registry' },
    { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', integrated: false, vramBytes: 24564 * MIB, freeBytes: null, confidence: 'known', source: 'nvidia-smi' },
  ]);
  const merged = mergeListDevices(host, [
    { name: 'CUDA0', description: 'NVIDIA GeForce RTX 4090', totalBytes: 24210 * MIB, freeBytes: 22000 * MIB },
  ]);
  assert.equal(merged.gpus[0].source, 'registry');
  assert.deepEqual(merged.gpus[1], { ...host.gpus[1], vramBytes: 24210 * MIB, freeBytes: 22000 * MIB, source: 'list-devices', confidence: 'known' });
  assert.equal(host.gpus[1].source, 'nvidia-smi', 'input is not mutated');
});

test('AMD UMA overestimates keep dedicated memory when the match is unique', () => {
  const dedicated = { name: 'AMD card0', vendor: 'amd', integrated: false, vramBytes: 16 * GIB, freeBytes: null, confidence: 'known', source: 'sysfs' };
  const merged = mergeListDevices(hostWith([dedicated]), [
    { name: 'Vulkan0', description: 'AMD Radeon RX 7800 XT (RADV NAVI32)', totalBytes: 40 * GIB, freeBytes: 38 * GIB },
  ]);
  assert.deepEqual(merged.gpus, [{ ...dedicated, freeBytes: 16 * GIB }]);

  const twin = { ...dedicated, name: 'AMD Radeon RX 7900 XTX', vramBytes: 24 * GIB, source: 'registry' };
  const ambiguous = mergeListDevices(hostWith([twin, { ...twin }]), [
    { name: 'Vulkan0', description: 'AMD Radeon RX 7900 XTX', totalBytes: 48 * GIB, freeBytes: 47 * GIB },
    { name: 'Vulkan1', description: 'AMD Radeon RX 7900 XTX', totalBytes: 48 * GIB, freeBytes: 47 * GIB },
  ]);
  for (const gpu of ambiguous.gpus) {
    assert.equal(gpu.vramBytes, 48 * GIB);
    assert.equal(gpu.confidence, 'estimated');
    assert.equal(gpu.source, 'list-devices');
  }
});

test('Metal and unmatched devices', () => {
  const merged = mergeListDevices(hostWith([
    { name: 'Apple GPU', vendor: 'apple', integrated: true, vramBytes: 24 * GIB, freeBytes: null, confidence: 'estimated', source: 'unified-memory' },
  ]), [
    { name: 'MTL0', description: 'Apple M2 Max', totalBytes: 22 * GIB, freeBytes: 22 * GIB },
    { name: 'CPU', description: 'CPU', totalBytes: 64 * GIB, freeBytes: 60 * GIB },
  ]);
  assert.equal(merged.gpus.length, 1);
  assert.equal(merged.gpus[0].vramBytes, 22 * GIB);
  assert.equal(merged.gpus[0].confidence, 'known');
  const added = mergeListDevices(hostWith([]), [{ name: 'Vulkan0', description: 'AMD Radeon RX 6600', totalBytes: 8 * GIB, freeBytes: null }]);
  assert.deepEqual(added.gpus, [{ name: 'AMD Radeon RX 6600', vendor: 'amd', integrated: null, vramBytes: 8 * GIB, freeBytes: null, confidence: 'estimated', source: 'list-devices' }]);
});

test('integrated Arc graphics do not turn dedicated Arc adapters into shared memory', () => {
  for (const name of ['Intel(R) Arc(TM) Graphics', 'Intel Arc 140V GPU', 'Intel Arc 130T']) {
    assert.equal(integratedFor('intel', name, 128 * MIB), true, name);
  }
  assert.equal(integratedFor('intel', 'Intel Arc A770', 16 * GIB), false);
});
