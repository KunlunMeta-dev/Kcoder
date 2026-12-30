// Host hardware probe (design §8.1). Every side effect is injected:
// `{ platform, arch, os, readFile, readdir, access, execFile, getGPUInfo, env, now }`.
// ROCm/HIP and Vulkan availability hints come from backend-probe.mjs; they are
// labels for the runtime picker, never an authorization or a launch decision.
//
// External commands run without a shell, hidden, with a 5 s timeout and a 64 KiB
// output cap, by absolute path (Windows) or fixed command name (Linux). A missing
// binary is "not present", never an error. Unknown values are reported as null with
// confidence 'unknown' — never as 0. WMI AdapterRAM is never used (32-bit truncation).

import { execFile as nodeExecFile } from 'node:child_process';
import * as nodeOs from 'node:os';
import { access as nodeAccess, open, readdir as nodeReaddir } from 'node:fs/promises';
import nodePath from 'node:path';
import { notApplicableRocm, probeLinuxRocm, probeVulkan, probeWindowsRocm } from './backend-probe.mjs';
import { classifyRocm } from './backend-selection.mjs';
import { GIB, isAmdIntegratedGpuName, memoryTopology, unifiedMemoryVramEstimate } from './fit.mjs';
import { filterLaunchEnvironment } from './launch-args.mjs';

const MIB = 1024 ** 2;
export const COMMAND_TIMEOUT_MS = 5_000;
export const COMMAND_MAX_OUTPUT = 64 * 1024;
const MAX_FILE_READ = 64 * 1024;
const PROBE_THROTTLE_MS = 10_000;
const DISPLAY_CLASS_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';

const VENDOR_IDS = new Map([[0x10de, 'nvidia'], [0x1002, 'amd'], [0x1022, 'amd'], [0x8086, 'intel'], [0x106b, 'apple']]);

export function vendorFromId(id) {
  return VENDOR_IDS.get(Number(id)) ?? 'other';
}

export function vendorFromName(name) {
  const value = String(name ?? '');
  if (/nvidia|geforce|quadro|tesla|\brtx\b/i.test(value)) return 'nvidia';
  if (/\bamd\b|radeon|\bati\b|instinct/i.test(value)) return 'amd';
  if (/intel|\barc\b|iris|\buhd\b/i.test(value)) return 'intel';
  if (/apple|\bm[1-9]\b/i.test(value)) return 'apple';
  return 'other';
}

/** Integrated vs discrete heuristic; null when it cannot be told. */
export function integratedFor(vendor, name, vramBytes) {
  if (vendor === 'nvidia') return false;
  if (vendor === 'apple') return true;
  if (vendor === 'intel') {
    const label = String(name ?? '');
    if (!/\barc\b/i.test(label)) return true;
    if (/\barc(?:\(tm\))?\s+(?:graphics\b|1[234]0[vth]\b|[bB][34]90\b)/i.test(label)) return true;
    return false;
  }
  if (vendor === 'amd') {
    if (isAmdIntegratedGpuName(name)) return true;
    return vramBytes == null ? null : vramBytes < GIB;
  }
  return null;
}

function defaultExecFile(file, args, options) {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

async function defaultReadFile(file, { maxBytes = MAX_FILE_READ } = {}) {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** Parse `nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader,nounits`. */
export function parseNvidiaSmiQuery(stdout) {
  const result = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const parts = line.split(',').map(part => part.trim());
    if (parts.length < 3 || !parts[0]) continue;
    const driverVersion = parts.at(-1);
    const memory = Number(parts.at(-2));
    const name = parts.slice(0, -2).join(', ');
    result.push({
      name,
      vramBytes: Number.isFinite(memory) && memory > 0 ? Math.round(memory * MIB) : null,
      driverVersion: /^\d+(\.\d+)*$/.test(driverVersion) ? driverVersion : null,
    });
  }
  return result;
}

/** Parse the plain `nvidia-smi` banner for the driver's maximum CUDA version. */
export function parseNvidiaSmiHeader(stdout) {
  const text = String(stdout ?? '');
  return {
    maxCudaVersion: /\bCUDA(?:\s+UMD)?\s+Version\s*:\s*(\d+(?:\.\d+)+)/i.exec(text)?.[1] ?? null,
    driverVersion: /\b(?:Driver|KMD)\s+Version\s*:\s*(\d+(?:\.\d+)*)/i.exec(text)?.[1] ?? null,
  };
}

/** Parse `reg.exe query <key> /s /v <name>` output into Map<subkey, { type, data }>. */
export function parseRegQuery(stdout) {
  const values = new Map();
  let current = null;
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    if (/^HKEY_/i.test(raw)) { current = raw.trim(); continue; }
    const match = /^\s+(\S+)\s+(REG_[A-Z_]+)\s*(.*)$/.exec(raw);
    if (current && match) values.set(current, { name: match[1], type: match[2], data: match[3].trim() });
  }
  return values;
}

/** QWORD (`0x…`) or little-endian REG_BINARY hex to a safe integer; null otherwise. */
export function parseRegistryQword(value) {
  if (!value) return null;
  let big = null;
  if (value.type === 'REG_QWORD' && /^0x[0-9a-f]{1,16}$/i.test(value.data)) big = BigInt(value.data);
  else if (value.type === 'REG_BINARY' && /^[0-9a-f]{16}$/i.test(value.data)) {
    const bytes = value.data.match(/../g).reverse().join('');
    big = BigInt(`0x${bytes}`);
  }
  if (big === null || big <= 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(big);
}

/** Pair DriverDesc and HardwareInformation.qwMemorySize by adapter subkey. */
export function parseWindowsDisplayAdapters(descriptionOutput, memoryOutput) {
  const descriptions = parseRegQuery(descriptionOutput);
  const memories = parseRegQuery(memoryOutput);
  const adapters = [];
  for (const [key, value] of descriptions) {
    if (value.type !== 'REG_SZ' || !value.data) continue;
    if (/^Microsoft (Basic|Remote|Hyper-V)/i.test(value.data)) continue;
    adapters.push({ key, name: value.data.slice(0, 128), vramBytes: parseRegistryQword(memories.get(key)) });
  }
  return adapters;
}

function parseOsRelease(text) {
  const fields = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (match) fields[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
  return fields.PRETTY_NAME || [fields.NAME, fields.VERSION_ID].filter(Boolean).join(' ') || null;
}

/** Parse /proc/meminfo MemTotal and MemAvailable (kB) to bytes. */
export function parseMeminfo(text) {
  const read = key => {
    const match = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(String(text ?? ''));
    return match ? Number(match[1]) * 1024 : null;
  };
  return { totalBytes: read('MemTotal'), availableBytes: read('MemAvailable') };
}

/** Windows 11 starts at build 22000. */
export function windowsLabel(release) {
  const build = Number(String(release ?? '').split('.')[2]);
  if (!Number.isInteger(build)) return 'Windows';
  return build >= 22000 ? 'Windows 11' : 'Windows 10';
}

/**
 * Darwin kernel major → macOS major: Darwin 20–24 are macOS 11–15; Apple then
 * jumped to year-based numbering, so Darwin 25 is macOS 26, Darwin 26 is macOS 27.
 * Darwin 19 and older are macOS 10.(major − 4).
 */
export function darwinToMacosVersion(release) {
  const [major, minor] = String(release ?? '').split('.').map(Number);
  if (!Number.isInteger(major)) return null;
  const macMajor = major >= 25 ? major + 1 : major >= 20 ? major - 9 : null;
  if (macMajor === null) return major >= 4 ? `10.${major - 4}` : null;
  return Number.isInteger(minor) && minor > 0 ? `${macMajor}.${minor}` : `${macMajor}`;
}

function parseProductVersion(plist) {
  return /<key>ProductVersion<\/key>\s*<string>([0-9.]{1,16})<\/string>/.exec(String(plist ?? ''))?.[1] ?? null;
}

function gpu({ name, vendor, vramBytes = null, freeBytes = null, sharedBytes, confidence, source, integrated }) {
  const item = {
    name: String(name).slice(0, 128),
    vendor,
    integrated: integrated !== undefined ? integrated : integratedFor(vendor, name, vramBytes),
    vramBytes,
    freeBytes,
    confidence: vramBytes == null ? 'unknown' : confidence,
    source,
  };
  // GTT/shared system memory the GPU may map (amdgpu `mem_info_gtt_total`); only set when read.
  if (sharedBytes !== undefined) item.sharedBytes = sharedBytes;
  return item;
}

export function createHardwareProbe({
  platform = process.platform,
  arch = process.arch,
  os = nodeOs,
  readFile = defaultReadFile,
  readdir = nodeReaddir,
  access = nodeAccess,
  execFile = defaultExecFile,
  getGPUInfo = null,
  env = process.env,
  now = () => new Date(),
} = {}) {
  let cached = null;
  let cachedAt = 0;
  let inflight = null;
  const sysfsDeviceIds = new WeakMap();

  async function run(file, args, { env: childEnv } = {}) {
    try {
      const options = { timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_OUTPUT, windowsHide: true, shell: false, encoding: 'utf8' };
      const { stdout } = await execFile(file, args, childEnv ? { ...options, env: childEnv } : options);
      return { ok: true, stdout: String(stdout ?? '') };
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'EACCES') return { ok: false, missing: true, stdout: '' };
      // reg.exe exits non-zero when some subkeys are unreadable but still prints matches.
      return { ok: false, missing: false, stdout: typeof error?.stdout === 'string' ? error.stdout.slice(0, COMMAND_MAX_OUTPUT) : '' };
    }
  }

  async function read(file) {
    try { return await readFile(file, { maxBytes: MAX_FILE_READ }); } catch { return null; }
  }

  /** fs.access without opening the file: 'ok' | 'missing' | 'denied' | 'error'. */
  async function check(file, mode) {
    try {
      await access(file, mode);
      return 'ok';
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing';
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return 'denied';
      return 'error';
    }
  }

  async function list(dir) {
    try { return (await readdir(dir)).map(String); } catch { return null; }
  }

  /** Probe child environment: the launch allowlist (what llama-server sees), C locale on Linux. */
  function commandEnv() {
    const result = filterLaunchEnvironment(env, platform);
    if (platform === 'linux') Object.assign(result, { LC_ALL: 'C', LANG: 'C' });
    return result;
  }

  function windowsDirectory(name, fallback) {
    const key = Object.keys(env).find(item => item.toLowerCase() === name.toLowerCase());
    const value = key === undefined ? null : env[key];
    return typeof value === 'string' && /^[A-Z]:[\\/]/i.test(value) ? value : fallback;
  }

  const systemRoot = () => windowsDirectory('SystemRoot', 'C:\\Windows');

  async function* nvidiaCandidates() {
    if (platform === 'win32') {
      const win = nodePath.win32;
      const system32 = win.join(systemRoot(), 'System32');
      const programFiles = windowsDirectory('ProgramFiles', 'C:\\Program Files');
      yield win.join(system32, 'nvidia-smi.exe');
      yield win.join(programFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe');
      const store = win.join(system32, 'DriverStore', 'FileRepository');
      const driverFolders = (await list(store) ?? [])
        .filter(name => /^nv[a-z0-9_-]*\.inf_amd64_[0-9a-f]+$/i.test(name)).sort().slice(0, 16);
      for (const name of driverFolders) {
        const candidate = win.join(store, name, 'nvidia-smi.exe');
        if (await check(candidate) === 'ok') yield candidate;
      }
    }
    if (platform === 'linux') yield 'nvidia-smi';
  }

  async function probeNvidia() {
    for await (const binary of nvidiaCandidates()) {
      const query = await run(binary, ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits']);
      if (query.missing) continue;
      const gpus = parseNvidiaSmiQuery(query.stdout);
      if (gpus.length === 0) continue;
      const banner = await run(binary, []);
      const header = parseNvidiaSmiHeader(banner.stdout);
      const detail = header.maxCudaVersion ? header : parseNvidiaSmiHeader((await run(binary, ['-q'])).stdout);
      return {
        gpus: gpus.map(item => gpu({ name: item.name, vendor: 'nvidia', vramBytes: item.vramBytes, confidence: 'known', source: 'nvidia-smi', integrated: false })),
        info: { driverVersion: detail.driverVersion ?? header.driverVersion ?? gpus[0].driverVersion, maxCudaVersion: detail.maxCudaVersion },
      };
    }
    return { gpus: [], info: null };
  }

  async function probeWindowsRegistry() {
    const reg = nodePath.win32.join(systemRoot(), 'System32', 'reg.exe');
    const [descriptions, memory] = await Promise.all([
      run(reg, ['query', DISPLAY_CLASS_KEY, '/s', '/v', 'DriverDesc']),
      run(reg, ['query', DISPLAY_CLASS_KEY, '/s', '/v', 'HardwareInformation.qwMemorySize']),
    ]);
    if (descriptions.missing || !descriptions.stdout) return [];
    return parseWindowsDisplayAdapters(descriptions.stdout, memory.stdout).map(adapter => gpu({
      name: adapter.name, vendor: vendorFromName(adapter.name), vramBytes: adapter.vramBytes, confidence: 'known', source: 'registry',
    }));
  }

  async function probeLinuxSysfs(gpuInfoDevices) {
    let entries;
    try { entries = await readdir('/sys/class/drm'); } catch { return []; }
    const result = [];
    for (const entry of entries.map(String).filter(name => /^card\d+$/.test(name)).sort().slice(0, 16)) {
      const base = `/sys/class/drm/${entry}/device`;
      const vendorId = Number.parseInt((await read(`${base}/vendor`))?.trim() ?? '', 16);
      if (!Number.isFinite(vendorId)) continue;
      const vendor = vendorFromId(vendorId);
      const [device, vramTotal, gttTotal, productName] = await Promise.all([
        read(`${base}/device`),
        read(`${base}/mem_info_vram_total`),
        vendor === 'amd' ? read(`${base}/mem_info_gtt_total`) : null,
        read(`${base}/product_name`),
      ]);
      const deviceId = Number.parseInt(device?.trim() ?? '', 16);
      const vramText = vramTotal?.trim();
      const vram = vramText && /^\d+$/.test(vramText) ? Number(vramText) : null;
      const gttText = gttTotal?.trim();
      const gtt = gttText && /^\d+$/.test(gttText) && Number(gttText) > 0 ? Number(gttText) : null;
      const product = productName?.trim();
      const info = gpuInfoDevices.find(device => Number(device.vendorId) === vendorId && Number(device.deviceId) === deviceId);
      const name = product || info?.deviceString || `${vendor === 'other' ? 'GPU' : vendor.toUpperCase()} ${entry}`;
      const item = gpu({
        name, vendor, vramBytes: vram && vram > 0 ? vram : null, confidence: 'known', source: 'sysfs',
        ...(vendor === 'amd' ? { sharedBytes: gtt } : {}),
      });
      // The PCI device id names KFD topology nodes; it is not part of the contract.
      sysfsDeviceIds.set(item, Number.isFinite(deviceId) ? deviceId : null);
      result.push(item);
    }
    return result;
  }

  async function probeBackends(gpus) {
    const amdGpus = gpus.filter(item => item.vendor === 'amd').map(item => ({ name: item.name, deviceId: sysfsDeviceIds.get(item) ?? null }));
    const helpers = { run, read, access: check, list, env, commandEnv: commandEnv(), amdGpus, systemRoot: systemRoot() };
    const [rocm, vulkan] = await Promise.all([
      platform === 'linux' ? probeLinuxRocm(helpers) : platform === 'win32' ? probeWindowsRocm(helpers) : notApplicableRocm(),
      probeVulkan({ ...helpers, platform, runDeviceQuery: gpus.length > 0 }),
    ]);
    // Classified without a target list here; the manager re-classifies against the manifest.
    return { rocm: classifyRocm(rocm, { gpuTargets: null, amdGpu: amdGpus.length > 0 }), vulkan };
  }

  async function gpuInfoDevices() {
    if (typeof getGPUInfo !== 'function') return [];
    try {
      const info = await getGPUInfo('basic');
      return Array.isArray(info?.gpuDevice) ? info.gpuDevice.slice(0, 16) : [];
    } catch {
      return [];
    }
  }

  function probeCpu() {
    try {
      const processors = os.cpus?.();
      if (!Array.isArray(processors) || processors.length === 0) return null;
      const named = processors.find(processor => typeof processor?.model === 'string' && processor.model.trim());
      return { model: named?.model.trim().slice(0, 128) ?? null, logicalProcessors: processors.length };
    } catch {
      return null;
    }
  }

  async function probeMemory() {
    const total = Number(os.totalmem?.()) || null;
    const free = Number(os.freemem?.()) || null;
    if (platform === 'linux') {
      const meminfo = parseMeminfo(await read('/proc/meminfo'));
      if (meminfo.totalBytes && meminfo.availableBytes) return { ...meminfo, confidence: 'known' };
    }
    if (platform === 'darwin') return { totalBytes: total, availableBytes: free, confidence: total ? 'estimated' : 'unknown' };
    if (platform === 'linux') return { totalBytes: total, availableBytes: free, confidence: total ? 'estimated' : 'unknown' };
    return { totalBytes: total, availableBytes: free, confidence: total && free ? 'known' : total ? 'estimated' : 'unknown' };
  }

  async function probeOsLabel() {
    const release = os.release?.() ?? '';
    if (platform === 'win32') return windowsLabel(release);
    if (platform === 'linux') return parseOsRelease(await read('/etc/os-release') ?? await read('/usr/lib/os-release')) ?? `Linux ${release}`.trim();
    if (platform === 'darwin') {
      const version = parseProductVersion(await read('/System/Library/CoreServices/SystemVersion.plist')) ?? darwinToMacosVersion(release);
      return version ? `macOS ${version}` : 'macOS';
    }
    return String(platform);
  }

  async function probeNow() {
    const cpu = probeCpu();
    const graphicsInfo = gpuInfoDevices();
    const otherGpus = platform === 'win32' ? probeWindowsRegistry()
      : platform === 'linux' ? graphicsInfo.then(probeLinuxSysfs) : [];
    const [osLabel, memory, infoDevices, nvidia, others] = await Promise.all([
      probeOsLabel(),
      probeMemory(),
      graphicsInfo,
      probeNvidia(),
      otherGpus,
    ]);
    const gpus = [...nvidia.gpus];
    for (const item of others) {
      if (item.vendor === 'nvidia' && nvidia.gpus.length > 0) continue;
      gpus.push(item);
    }
    if (platform === 'darwin' && arch === 'arm64') {
      const apple = infoDevices.find(device => vendorFromId(device.vendorId) === 'apple');
      const estimate = unifiedMemoryVramEstimate(memory.totalBytes);
      gpus.push(gpu({
        name: apple?.deviceString || 'Apple GPU', vendor: 'apple', vramBytes: estimate, confidence: 'estimated', source: 'unified-memory', integrated: true,
      }));
    }
    // Electron's basic GPU info fills vendors no authoritative source reported.
    for (const device of infoDevices) {
      const vendor = vendorFromId(device.vendorId);
      if (Number(device.vendorId) === 0x1414 || Number(device.vendorId) === 0 || gpus.some(item => item.vendor === vendor)) continue;
      if (vendor === 'other' && !device.deviceString) continue;
      gpus.push(gpu({ name: device.deviceString || `${vendor} GPU`, vendor, confidence: 'unknown', source: 'gpu-info' }));
    }
    const backends = await probeBackends(gpus);
    const host = {
      platform,
      arch,
      osLabel,
      cpu,
      memory,
      gpus,
      nvidia: nvidia.info,
      rocm: backends.rocm,
      vulkan: backends.vulkan,
      probedAt: now().toISOString(),
    };
    const topology = memoryTopology(host);
    return { ...host, memoryArchitecture: topology.kind, unifiedMemoryTotalBytes: topology.pool?.totalBytes ?? null };
  }

  /** Probe once per process; `force` re-probes at most every 10 s. */
  function probe({ force = false } = {}) {
    if (inflight) return inflight;
    const age = now().getTime() - cachedAt;
    if (cached && (!force || age < PROBE_THROTTLE_MS)) return Promise.resolve(cached);
    inflight = probeNow()
      .then(result => { cached = result; cachedAt = now().getTime(); return result; })
      .finally(() => { inflight = null; });
    return inflight;
  }

  return { probe, cached: () => cached };
}

function normalizeName(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function namesMatch(gpuName, device) {
  const name = normalizeName(gpuName);
  if (name.length < 4) return false;
  return [device.description, device.name].some(candidate => {
    const value = normalizeName(candidate);
    return value.length >= 4 && (value.includes(name) || name.includes(value));
  });
}

function isAcceleratorDevice(device) {
  return !/^(cpu|blas|rpc)/i.test(String(device?.name ?? '')) && !/\bcpu\b/i.test(String(device?.description ?? ''));
}

/**
 * Overlay authoritative `llama-server --list-devices` results (E2 parser shape
 * [{ name, description, totalBytes, freeBytes }]) onto probed host facts. Devices
 * are matched by name (never by index), then by a unique vendor pairing. AMD
 * Vulkan totals may include shared UMA memory: a unique match keeps the dedicated
 * sysfs/registry value; otherwise the ggml value is kept and marked 'estimated'.
 */
export function mergeListDevices(host, devices) {
  if (!host || !Array.isArray(devices)) return host;
  const accelerators = devices.filter(isAcceleratorDevice);
  const gpus = host.gpus.map(item => ({ ...item }));
  const matchesOf = gpus.map(item => accelerators.filter(device => namesMatch(item.name, device)));
  const claims = new Map();
  for (const list of matchesOf) for (const device of list) claims.set(device, (claims.get(device) ?? 0) + 1);
  const assigned = new Set();
  gpus.forEach((_, index) => {
    const list = matchesOf[index];
    if (list.length === 0) return;
    for (const device of list) assigned.add(device);
    applyDevice(gpus, index, list[0], list.length === 1 && claims.get(list[0]) === 1);
  });
  // Unique vendor pairing for still-unmatched entries (e.g. "Apple GPU" vs "Metal").
  const unmatchedDevices = accelerators.filter(device => !assigned.has(device));
  const unmatchedGpus = gpus.map((item, index) => index).filter(index => matchesOf[index].length === 0);
  for (const vendor of ['nvidia', 'amd', 'intel', 'apple']) {
    const hostSide = unmatchedGpus.filter(index => gpus[index].vendor === vendor);
    const deviceSide = unmatchedDevices.filter(device => vendorFromName(`${device.description} ${device.name}`) === vendor
      || (vendor === 'apple' && /^(metal|mtl)/i.test(String(device.name))));
    if (hostSide.length === 1 && deviceSide.length === 1) {
      applyDevice(gpus, hostSide[0], deviceSide[0], true);
      assigned.add(deviceSide[0]);
    }
  }
  for (const device of accelerators) {
    if (assigned.has(device)) continue;
    const name = device.description || device.name;
    const vendor = vendorFromName(`${device.description} ${device.name}`);
    gpus.push({
      name: String(name).slice(0, 128),
      vendor,
      integrated: vendor === 'apple' ? true : null,
      vramBytes: device.totalBytes ?? null,
      freeBytes: device.freeBytes ?? null,
      confidence: device.totalBytes == null ? 'unknown' : vendor === 'amd' ? 'estimated' : 'known',
      source: 'list-devices',
    });
  }
  return { ...host, gpus };
}

function applyDevice(gpus, index, device, unique) {
  const item = gpus[index];
  const dedicated = (item.source === 'sysfs' || item.source === 'registry') && item.vramBytes != null;
  if (item.vendor === 'amd') {
    if (unique && dedicated) {
      gpus[index] = {
        ...item,
        freeBytes: device.freeBytes == null ? item.freeBytes : Math.min(device.freeBytes, item.vramBytes),
        confidence: 'known',
      };
      return;
    }
    if (device.totalBytes != null) {
      gpus[index] = { ...item, vramBytes: device.totalBytes, freeBytes: device.freeBytes ?? null, confidence: 'estimated', source: 'list-devices' };
    }
    return;
  }
  if (device.totalBytes == null) return;
  if (unique) {
    // The runtime inventory is persisted at installation. NVIDIA's live probe owns current free memory.
    const free = item.source === 'nvidia-smi' && item.freeBytes != null ? item.freeBytes : device.freeBytes;
    gpus[index] = {
      ...item,
      vramBytes: device.totalBytes,
      freeBytes: free == null ? null : Math.min(free, device.totalBytes),
      confidence: 'known',
      source: 'list-devices',
      integrated: item.integrated ?? integratedFor(item.vendor, item.name, device.totalBytes),
    };
  } else if (item.vramBytes == null) {
    gpus[index] = { ...item, vramBytes: device.totalBytes, freeBytes: device.freeBytes ?? null, confidence: 'estimated', source: 'list-devices' };
  }
}
