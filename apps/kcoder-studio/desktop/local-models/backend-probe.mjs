// ROCm/HIP and Vulkan availability hints for the hardware probe (design §8.1).
//
// Everything here is a hint for the runtime picker, never an authorization: after a
// runtime is installed, `llama-server --list-devices` stays authoritative. The probe
// functions take the hardware probe's bounded helpers:
//   run(file, args, { env })  bounded execFile, no shell; resolves { ok, missing, stdout }
//   read(file)                bounded UTF-8 read; null when unreadable
//   access(file, mode)        'ok' | 'missing' | 'denied' | 'error' (fs.access, no open)
//   list(dir)                 directory entry names; null when unreadable
// Commands are absolute paths or fixed names looked up on PATH; their environment is
// the launch allowlist (same as llama-server sees) with a C locale on Linux.

import { constants as fsConstants } from 'node:fs';
import nodePath from 'node:path';

const MAX_GFX = 16;
const MAX_ICDS = 16;
const MAX_VULKAN_DEVICES = 16;
const MAX_NAME = 128;
const KFD_TOPOLOGY = '/sys/class/kfd/kfd/topology/nodes';
const AMD_PCI_VENDOR = 0x1002;

/** Standard Linux library directories searched for libvulkan.so.1 and libamdhip64.so*. */
export const LINUX_LIBRARY_DIRS = Object.freeze([
  '/usr/lib/x86_64-linux-gnu', '/lib/x86_64-linux-gnu', '/usr/lib64', '/lib64', '/usr/lib', '/usr/local/lib',
]);
export const LINUX_ICD_DIRS = Object.freeze(['/usr/share/vulkan/icd.d', '/etc/vulkan/icd.d']);
export const DEFAULT_ROCM_ROOT = '/opt/rocm';

function bounded(value, max = MAX_NAME) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

/** Lower-case `gfxNNNN` without target feature suffixes (`gfx90a:sramecc+:xnack-` → `gfx90a`). */
export function normalizeGfx(value) {
  const match = /^(gfx[0-9a-f]{3,4})(?::[a-z0-9+-]+)*$/i.exec(String(value ?? '').trim());
  return match ? match[1].toLowerCase() : null;
}

/** `/opt/rocm/.info/version` (e.g. "6.4.1-120") → "6.4.1"; null when unparseable. */
export function parseRocmVersionFile(text) {
  return /^\s*(\d{1,3}\.\d{1,3}(?:\.\d{1,5})?)/.exec(String(text ?? ''))?.[1] ?? null;
}

/** `amd-smi version` → the reported ROCm version, e.g. "ROCm version: 6.4.1". */
export function parseAmdSmiVersion(stdout) {
  return /ROCm version:\s*(\d{1,3}\.\d{1,3}(?:\.\d{1,5})?)/i.exec(String(stdout ?? ''))?.[1] ?? null;
}

/**
 * KFD topology `gfx_target_version` (major*10000 + minor*100 + stepping) → `gfxNNNN`.
 * 110000 → gfx1100, 90010 → gfx90a, 90012 → gfx90c; 0 (CPU node) → null.
 */
export function gfxFromTargetVersion(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const major = Math.floor(number / 10000);
  const minor = Math.floor(number / 100) % 100;
  const stepping = number % 100;
  if (major < 7 || major > 99 || minor > 15 || stepping > 15) return null;
  return `gfx${major}${minor.toString(16)}${stepping.toString(16)}`;
}

/** One KFD topology node `properties` file → { gfx, vendorId, deviceId } or null (CPU node). */
export function parseKfdNodeProperties(text) {
  const fields = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^([a-z_]+)\s+(\d+)\s*$/.exec(line.trim());
    if (match) fields.set(match[1], Number(match[2]));
  }
  const gfx = gfxFromTargetVersion(fields.get('gfx_target_version'));
  if (!gfx) return null;
  return { gfx, vendorId: fields.get('vendor_id') ?? null, deviceId: fields.get('device_id') ?? null };
}

/** `rocminfo` → GPU agents [{ gfx, marketingName }] (CPU agents and ISA names are ignored). */
export function parseRocminfo(stdout) {
  const agents = [];
  let current = null;
  const flush = () => {
    if (current?.gfx && current.type !== 'CPU') agents.push({ gfx: current.gfx, marketingName: current.marketingName });
    current = null;
  };
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (/^\s*Agent\s+\d+\s*$/.test(line)) { flush(); current = { gfx: null, marketingName: null, type: null, named: false }; continue; }
    if (!current) continue;
    const match = /^\s*(Name|Marketing Name|Device Type):\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    if (match[1] === 'Name' && !current.named) { current.named = true; current.gfx = normalizeGfx(match[2]); }
    else if (match[1] === 'Marketing Name' && current.marketingName === null) current.marketingName = bounded(match[2]);
    else if (match[1] === 'Device Type' && current.type === null) current.type = match[2].trim().toUpperCase();
  }
  flush();
  return agents.slice(0, MAX_GFX);
}

/** `hipInfo.exe` → devices [{ gfx, marketingName }] from `Name:` and `gcnArchName:` lines. */
export function parseHipInfo(stdout) {
  const devices = [];
  let current = null;
  const flush = () => { if (current?.gfx) devices.push(current); current = null; };
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (/^\s*device#\s*\d+/i.test(line)) { flush(); current = { gfx: null, marketingName: null }; continue; }
    const match = /^\s*(Name|gcnArchName):\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    current ??= { gfx: null, marketingName: null };
    if (match[1] === 'Name' && current.marketingName === null) current.marketingName = bounded(match[2]);
    else if (match[1] === 'gcnArchName' && current.gfx === null) current.gfx = normalizeGfx(match[2]);
  }
  flush();
  return devices.slice(0, MAX_GFX);
}

/** Driver HIP runtime DLL name → { major } (`amdhip64_6.dll` → 6, `amdhip64.dll` → null major). */
export function parseHipDllName(name) {
  const match = /^amdhip64(?:_(\d{1,2}))?\.dll$/i.exec(String(name ?? ''));
  if (!match) return null;
  return { major: match[1] === undefined ? null : Number(match[1]) };
}

/** `libamdhip64.so.6.4.60401` → { major: 6 }; bare `libamdhip64.so` → { major: null }. */
export function parseHipLibraryName(name) {
  const match = /^libamdhip64\.so(?:\.(\d{1,2})(?:\.\d+)*)?$/.exec(String(name ?? ''));
  if (!match) return null;
  return { major: match[1] === undefined ? null : Number(match[1]) };
}

const VULKAN_TYPES = new Map([
  ['PHYSICAL_DEVICE_TYPE_DISCRETE_GPU', 'discrete'],
  ['PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU', 'integrated'],
  ['PHYSICAL_DEVICE_TYPE_VIRTUAL_GPU', 'virtual'],
  ['PHYSICAL_DEVICE_TYPE_CPU', 'cpu'],
]);

/** `vulkaninfo --summary` → devices [{ name, type, driver, apiVersion }]. */
export function parseVulkaninfoSummary(stdout) {
  const devices = [];
  let current = null;
  const flush = () => { if (current?.name) devices.push(current); current = null; };
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (/^GPU\d+:\s*$/.test(line.trim())) { flush(); current = { name: null, type: 'other', driver: null, apiVersion: null }; continue; }
    if (!current) continue;
    const match = /^\s*([A-Za-z]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    if (key === 'deviceName') current.name = bounded(value);
    else if (key === 'deviceType') current.type = VULKAN_TYPES.get(value) ?? 'other';
    else if (key === 'driverName') current.driver = bounded(value, 64);
    else if (key === 'apiVersion') current.apiVersion = /^\d+\.\d+(?:\.\d+)?/.exec(value)?.[0] ?? null;
  }
  flush();
  return devices.slice(0, MAX_VULKAN_DEVICES);
}

/** Absolute, normalized POSIX directory from an environment value; null otherwise. */
export function safePosixRoot(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024 || /[\u0000-\u001f]/.test(value)) return null;
  if (!nodePath.posix.isAbsolute(value) || value.split('/').includes('..')) return null;
  const normalized = nodePath.posix.normalize(value).replace(/\/+$/, '');
  return normalized || null;
}

/** Drive-absolute Windows directory (no UNC/device paths, no `..`); null otherwise. */
export function safeWindowsRoot(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 240 || /[\u0000-\u001f"<>|?*]/.test(value)) return null;
  if (!/^[A-Za-z]:[\\/]/.test(value) || value.split(/[\\/]/).includes('..')) return null;
  return nodePath.win32.normalize(value).replace(/[\\/]+$/, '');
}

/** HIP SDK version from its install directory, e.g. `C:\Program Files\AMD\ROCm\6.2` → "6.2". */
export function hipSdkVersionFromPath(root) {
  return /[\\/]ROCm[\\/](\d{1,3}\.\d{1,3})$/i.exec(String(root ?? ''))?.[1] ?? null;
}

function mergeGfx(primary, secondary) {
  const result = primary.map(item => ({ ...item }));
  for (const item of secondary) {
    const same = result.find(entry => entry.name === item.name && entry.marketingName === null);
    if (same) same.marketingName = item.marketingName;
    else if (!result.some(entry => entry.name === item.name && entry.marketingName === item.marketingName)) result.push({ ...item });
  }
  return result.slice(0, MAX_GFX);
}

function emptyRocm(status, reason) {
  return { status, version: null, source: null, hipMajor: null, root: null, kfd: null, gfx: [], gfxSource: null, support: 'unconfirmed', reason };
}

function emptyVulkan(status, reason) {
  return { status, loader: null, icds: [], devices: null, reason };
}

async function firstExisting(access, candidates, mode = fsConstants.F_OK) {
  for (const candidate of candidates) if (await access(candidate, mode) === 'ok') return candidate;
  return null;
}

async function linuxHipLibrary(list, root) {
  const dirs = [...(root ? [`${root}/lib`] : []), ...LINUX_LIBRARY_DIRS];
  for (const dir of dirs) {
    const names = await list(dir);
    if (!names) continue;
    const majors = names.map(parseHipLibraryName).filter(Boolean).map(item => item.major).filter(major => major !== null);
    if (names.some(name => parseHipLibraryName(name))) return { dir, major: majors.length ? Math.max(...majors) : null };
  }
  return null;
}

async function kfdTopology(list, read) {
  const nodes = (await list(KFD_TOPOLOGY)) ?? [];
  const result = [];
  for (const node of nodes.filter(name => /^\d{1,3}$/.test(name)).sort((a, b) => Number(a) - Number(b)).slice(0, 32)) {
    const parsed = parseKfdNodeProperties(await read(`${KFD_TOPOLOGY}/${node}/properties`));
    if (parsed && (parsed.vendorId === null || parsed.vendorId === AMD_PCI_VENDOR)) result.push(parsed);
  }
  return result;
}

/**
 * Linux ROCm hints: version file (ROCM_PATH, then /opt/rocm), libamdhip64.so* in the
 * ROCm root or standard library dirs, /dev/kfd read/write access (access(), no open),
 * KFD topology gfx targets, and — only with an AMD GPU and an accessible /dev/kfd —
 * `rocminfo` for marketing names plus `amd-smi version` when no version file exists.
 * `amdGpus` are sysfs AMD entries [{ name, deviceId }] used to name topology nodes.
 */
export async function probeLinuxRocm({ run, read, access, list, env = {}, commandEnv = {}, amdGpus = [] }) {
  const roots = [...new Set([safePosixRoot(env.ROCM_PATH), DEFAULT_ROCM_ROOT].filter(Boolean))];
  const rocm = emptyRocm('missing', null);
  for (const root of roots) {
    const version = parseRocmVersionFile(await read(`${root}/.info/version`));
    if (version) { Object.assign(rocm, { status: 'detected', version, source: 'version-file', root }); break; }
  }
  const library = await linuxHipLibrary(list, rocm.root ?? (await firstExisting(access, roots)));
  if (library) {
    rocm.hipMajor = library.major;
    if (rocm.status !== 'detected') Object.assign(rocm, { status: 'detected', source: 'library' });
    if (!rocm.root && library.dir.endsWith('/lib') && roots.includes(library.dir.slice(0, -4))) rocm.root = library.dir.slice(0, -4);
  }
  const kfd = await access('/dev/kfd', fsConstants.R_OK | fsConstants.W_OK);
  rocm.kfd = kfd === 'ok' ? 'ok' : kfd === 'denied' ? 'no-permission' : 'missing';

  const topology = await kfdTopology(list, read);
  if (topology.length > 0) {
    rocm.gfxSource = 'kfd-topology';
    rocm.gfx = topology.slice(0, MAX_GFX).map(node => ({
      name: node.gfx,
      marketingName: amdGpus.find(gpu => gpu.deviceId !== null && gpu.deviceId === node.deviceId)?.name ?? null,
      support: 'unconfirmed',
    }));
  }

  if (amdGpus.length > 0 && rocm.kfd === 'ok') {
    const binDirs = roots.map(root => `${root}/bin`);
    const rocminfo = await firstExisting(access, binDirs.map(dir => `${dir}/rocminfo`), fsConstants.X_OK) ?? 'rocminfo';
    const result = await run(rocminfo, [], { env: commandEnv });
    const agents = parseRocminfo(result.stdout);
    if (agents.length > 0) {
      const named = agents.map(agent => ({ name: agent.gfx, marketingName: agent.marketingName, support: 'unconfirmed' }));
      rocm.gfx = rocm.gfx.length > 0 ? mergeGfx(rocm.gfx, named) : named;
      rocm.gfxSource ??= 'rocminfo';
      if (rocm.status !== 'detected') Object.assign(rocm, { status: 'detected', source: 'rocminfo' });
    }
    if (!rocm.version && rocm.status === 'detected') {
      const amdSmi = await firstExisting(access, binDirs.map(dir => `${dir}/amd-smi`), fsConstants.X_OK) ?? 'amd-smi';
      const version = parseAmdSmiVersion((await run(amdSmi, ['version'], { env: commandEnv })).stdout);
      if (version) rocm.version = version;
    }
  }
  return rocm;
}

/**
 * Windows HIP hints: the driver-provided `%SystemRoot%\System32\amdhip64*.dll`
 * (major version from the file name), an absolute validated HIP_PATH (HIP SDK) and —
 * only with an AMD GPU — `HIP_PATH\bin\hipInfo.exe` for gfx names. Without hipInfo the
 * gfx target stays unconfirmed; it is never guessed from the marketing name.
 */
export async function probeWindowsRocm({ run, access, list, env = {}, commandEnv = {}, systemRoot, amdGpus = [] }) {
  const win = nodePath.win32;
  const rocm = emptyRocm('missing', null);
  const system32 = win.join(systemRoot, 'System32');
  const dlls = ((await list(system32)) ?? []).map(parseHipDllName).filter(Boolean);
  if (dlls.length > 0) {
    const majors = dlls.map(item => item.major).filter(major => major !== null);
    Object.assign(rocm, { status: 'detected', source: 'driver-dll', hipMajor: majors.length ? Math.max(...majors) : null });
  }
  const hipPath = safeWindowsRoot(env.HIP_PATH);
  if (hipPath && await access(hipPath, fsConstants.F_OK) === 'ok') {
    rocm.root = hipPath;
    rocm.version = hipSdkVersionFromPath(hipPath);
    if (rocm.status !== 'detected') Object.assign(rocm, { status: 'detected', source: 'hip-sdk' });
    const hipInfo = win.join(hipPath, 'bin', 'hipInfo.exe');
    if (amdGpus.length > 0 && await access(hipInfo, fsConstants.F_OK) === 'ok') {
      const devices = parseHipInfo((await run(hipInfo, [], { env: commandEnv })).stdout);
      if (devices.length > 0) {
        rocm.gfx = devices.map(device => ({ name: device.gfx, marketingName: device.marketingName, support: 'unconfirmed' }));
        rocm.gfxSource = 'hipinfo';
      }
    }
  }
  return rocm;
}

/**
 * Vulkan loader hints. Linux: libvulkan.so.1 in the standard library dirs plus ICD
 * manifests under /usr/share/vulkan/icd.d and /etc/vulkan/icd.d; Windows:
 * `%SystemRoot%\System32\vulkan-1.dll`. With a loader, `vulkaninfo --summary` (fixed
 * name on Linux, System32 on Windows) lists devices when it is installed.
 */
export async function probeVulkan({ platform, run, access, list, commandEnv = {}, systemRoot, runDeviceQuery = true }) {
  if (platform === 'darwin') return emptyVulkan('not-applicable', 'not-applicable');
  const vulkan = emptyVulkan('missing', 'loader-missing');
  let vulkaninfo = null;
  if (platform === 'win32') {
    const system32 = nodePath.win32.join(systemRoot, 'System32');
    vulkan.loader = await firstExisting(access, [nodePath.win32.join(system32, 'vulkan-1.dll')]);
    if (vulkan.loader) vulkaninfo = await firstExisting(access, [nodePath.win32.join(system32, 'vulkaninfo.exe')]);
  } else if (platform === 'linux') {
    vulkan.loader = await firstExisting(access, LINUX_LIBRARY_DIRS.map(dir => `${dir}/libvulkan.so.1`));
    for (const dir of LINUX_ICD_DIRS) {
      for (const name of ((await list(dir)) ?? []).filter(item => /^[A-Za-z0-9._-]{1,96}\.json$/.test(item)).sort()) {
        if (vulkan.icds.length < MAX_ICDS && !vulkan.icds.includes(name)) vulkan.icds.push(name);
      }
    }
    if (vulkan.loader) vulkaninfo = 'vulkaninfo';
  } else {
    return emptyVulkan('not-applicable', 'not-applicable');
  }
  if (!vulkan.loader) return vulkan;
  Object.assign(vulkan, { status: 'detected', reason: null });
  if (vulkaninfo && runDeviceQuery) {
    const result = await run(vulkaninfo, ['--summary'], { env: commandEnv });
    if (!result.missing && result.stdout) {
      vulkan.devices = parseVulkaninfoSummary(result.stdout);
      if (!vulkan.devices.some(device => device.type !== 'cpu')) vulkan.reason = 'no-gpu-device';
    }
  }
  return vulkan;
}

/** Facts for platforms without ROCm (macOS) or before probing. */
export function notApplicableRocm() {
  return emptyRocm('not-applicable', 'not-applicable');
}
