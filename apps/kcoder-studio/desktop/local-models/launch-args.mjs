// Builds the llama-server command line from a fixed allowlist. Nothing here accepts
// free-form user strings: every value is validated and emitted under a known flag.
// The per-launch internal key travels only in the environment (LLAMA_API_KEY), never argv.
import { posix, win32 } from 'node:path';
import { localModelError } from './process-errors.mjs';

export const MODEL_ID_PATTERN = /^[A-Za-z0-9._-]{1,96}$/;
export const MIN_CONTEXT_TOKENS = 1024;
export const MAX_CONTEXT_TOKENS = 1_048_576;
const INTERNAL_KEY_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const SPECULATIVE_DECODING_MODES = new Set(['none', 'ngram-simple', 'draft-mtp']);

/**
 * Environment keys copied from the host environment. Everything else is dropped because
 * Electron's environment may carry credentials and llama.cpp maps `LLAMA_ARG_*` variables
 * onto command-line flags (which would bypass this allowlist).
 * - PATH, SystemRoot, WINDIR, SystemDrive: loader and system DLL resolution.
 * - TEMP, TMP, TMPDIR, HOME, USERPROFILE, LOCALAPPDATA, APPDATA, XDG_RUNTIME_DIR: driver
 *   shader caches and temporary files used by GPU backends.
 * - LANG, LC_ALL: locale for log output.
 * - CUDA_PATH, HIP_PATH, ROCM_PATH: system CUDA/ROCm toolkit discovery for backends that
 *   rely on a system installation.
 * - VK_ICD_FILENAMES, VK_DRIVER_FILES: Vulkan loader driver selection configured by the user.
 */
export const LAUNCH_ENV_ALLOWLIST = Object.freeze([
  'PATH', 'SystemRoot', 'WINDIR', 'SystemDrive', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
  'LOCALAPPDATA', 'APPDATA', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR', 'CUDA_PATH', 'HIP_PATH',
  'ROCM_PATH', 'VK_ICD_FILENAMES', 'VK_DRIVER_FILES',
]);

/** Flags that must never appear in a launch (asserted by tests). */
export const FORBIDDEN_LAUNCH_FLAGS = Object.freeze([
  '--api-key', '--api-key-file', '--agent', '--tools', '--ui-mcp-proxy', '--ui-agent', '--props',
  '--log-prompts-dir', '-hf', '-hfr', '--hf-repo', '--hf-file', '-hff', '--hf-token', '-hft',
  '--model-url', '-mu', '--media-path', '--media-allow-private-urls', '--path', '--webui',
  '--slot-save-path', '--metrics', '--slots',
]);

const DROPPED_ENV_PREFIXES = ['LLAMA_', 'HF_', 'GGML_'];

function invalid(detail) {
  return localModelError('LOCAL_MODEL_INVALID_REQUEST', detail);
}

function pathModule(platform) {
  return platform === 'win32' ? win32 : posix;
}

function assertPlatform(platform) {
  if (!['win32', 'linux', 'darwin'].includes(platform)) throw invalid('unsupported platform');
}

export function assertSafeAbsolutePath(platform, value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 32 * 1024
      || /[\u0000\r\n]/.test(value) || !pathModule(platform).isAbsolute(value)) {
    throw invalid(`${label} must be an absolute path`);
  }
  if (platform === 'win32' && /^\\\\[?.]\\/.test(value)) throw invalid(`${label} must not be a device path`);
  return value;
}

function boundedInteger(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(`${label} is out of range`);
  return value;
}

function validGpuLayers(value) {
  return value === 'auto' || value === 'all' || (Number.isSafeInteger(value) && value >= 0 && value <= 4096);
}

/** User overrides for the placement plan. A null field follows the plan or runtime default. */
export function validateLaunchOptions(value) {
  const keys = ['threads', 'gpuLayers', 'fit', 'nCpuMoe', 'flashAttn', 'speculativeDecoding'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw invalid('launchOptions');
  }
  const { threads = null, gpuLayers = null, fit = null, nCpuMoe = null, flashAttn = null, speculativeDecoding } = value;
  if (threads !== null) boundedInteger(threads, 1, 1024, 'threads');
  if (gpuLayers !== null && !validGpuLayers(gpuLayers)) throw invalid('gpuLayers');
  if (fit !== null && !['on', 'off'].includes(fit)) throw invalid('fit');
  if (nCpuMoe !== null) boundedInteger(nCpuMoe, 0, 4096, 'nCpuMoe');
  if (flashAttn !== null && !['auto', 'on', 'off'].includes(flashAttn)) throw invalid('flashAttn');
  if (speculativeDecoding !== undefined && !SPECULATIVE_DECODING_MODES.has(speculativeDecoding)) throw invalid('speculativeDecoding');
  return { threads, gpuLayers, fit, nCpuMoe, flashAttn, ...(speculativeDecoding === undefined ? {} : { speculativeDecoding }) };
}

export function assertModelId(modelId) {
  if (typeof modelId !== 'string' || !MODEL_ID_PATTERN.test(modelId)) throw invalid('invalid model id');
  return modelId;
}

/**
 * Filters `baseEnv` through LAUNCH_ENV_ALLOWLIST. On Windows the match is
 * case-insensitive (keys keep their original spelling, duplicates are rejected by the
 * supervisor so only the first spelling is kept); elsewhere it is exact.
 */
export function filterLaunchEnvironment(baseEnv, platform) {
  const result = {};
  const seen = new Set();
  const allowed = new Map(LAUNCH_ENV_ALLOWLIST.map(name => [platform === 'win32' ? name.toUpperCase() : name, name]));
  for (const [name, value] of Object.entries(baseEnv ?? {})) {
    if (typeof value !== 'string' || value.includes('\u0000') || value.length > 32 * 1024) continue;
    const normalized = platform === 'win32' ? name.toUpperCase() : name;
    if (DROPPED_ENV_PREFIXES.some(prefix => normalized.toUpperCase().startsWith(prefix))) continue;
    if (!allowed.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    result[name] = value;
  }
  return result;
}

function findEnvKey(env, name, platform) {
  if (platform !== 'win32') return Object.hasOwn(env, name) ? name : null;
  return Object.keys(env).find(key => key.toUpperCase() === name.toUpperCase()) ?? null;
}

/**
 * Returns `{ command, args, env, cwd }` for one llama-server launch.
 * `gpuLayers` is 'auto' | 'all' | integer; `fit` is 'on' | 'off'.
 * Placement values come from placement.mjs launchPlacement(). Flag names were checked
 * against llama.cpp b12774 common/arg.cpp: `-ngl` (N | auto | all), `--fit` (on | off;
 * it only adjusts unset arguments, so an explicit -ngl or --n-cpu-moe goes with
 * `--fit off`) and `--n-cpu-moe N` (experts of the first N layers stay in RAM).
 */
export function buildLlamaServerLaunch({
  platform, binaryPath, runtimeDirectory, modelId, modelPath, mmprojPath = null,
  contextTokens, parallel = 1, threads = null, nCpuMoe = null, gpuLayers = 'auto', fit = 'on',
  flashAttn = 'auto', speculativeDecoding = 'none', port, internalKey, baseEnv = {},
} = {}) {
  assertPlatform(platform);
  assertSafeAbsolutePath(platform, binaryPath, 'binaryPath');
  assertSafeAbsolutePath(platform, runtimeDirectory, 'runtimeDirectory');
  assertModelId(modelId);
  assertSafeAbsolutePath(platform, modelPath, 'modelPath');
  if (mmprojPath !== null) assertSafeAbsolutePath(platform, mmprojPath, 'mmprojPath');
  boundedInteger(contextTokens, MIN_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS, 'contextTokens');
  boundedInteger(parallel, 1, 8, 'parallel');
  if (threads !== null) boundedInteger(threads, 1, 1024, 'threads');
  if (nCpuMoe !== null) boundedInteger(nCpuMoe, 0, 4096, 'nCpuMoe');
  if (!validGpuLayers(gpuLayers)) {
    throw invalid('gpuLayers must be auto, all or a layer count');
  }
  if (fit !== 'on' && fit !== 'off') throw invalid('fit must be on or off');
  if (!['auto', 'on', 'off'].includes(flashAttn)) throw invalid('flashAttn');
  if (!SPECULATIVE_DECODING_MODES.has(speculativeDecoding)) throw invalid('speculativeDecoding');
  boundedInteger(port, 1, 65_535, 'port');
  if (typeof internalKey !== 'string' || !INTERNAL_KEY_PATTERN.test(internalKey)) throw invalid('invalid internal key');

  const args = [
    '-m', modelPath,
    '--alias', modelId,
    '--host', '127.0.0.1',
    '--port', String(port),
    '-c', String(contextTokens),
    '-np', String(parallel),
    '--jinja',
    '-ngl', String(gpuLayers),
    '--fit', fit,
    '--flash-attn', flashAttn,
    '--no-ui',
  ];
  if (mmprojPath !== null) args.push('--mmproj', mmprojPath);
  if (nCpuMoe !== null && nCpuMoe > 0) args.push('--n-cpu-moe', String(nCpuMoe));
  if (threads !== null) args.push('--threads', String(threads));
  if (speculativeDecoding !== 'none') args.push('--spec-type', speculativeDecoding);
  // b12774 requires at least as many following tokens as the lookup length to draft.
  if (speculativeDecoding === 'ngram-simple') args.push('--spec-ngram-simple-size-n', '8', '--spec-ngram-simple-size-m', '8');

  const env = filterLaunchEnvironment(baseEnv, platform);
  if (platform === 'linux') {
    // Runtime archives ship their shared libraries beside llama-server; a pre-existing
    // LD_LIBRARY_PATH (system CUDA/ROCm) is kept after the runtime directory.
    const existing = typeof baseEnv?.LD_LIBRARY_PATH === 'string' && !baseEnv.LD_LIBRARY_PATH.includes('\u0000')
      ? baseEnv.LD_LIBRARY_PATH : '';
    env.LD_LIBRARY_PATH = existing ? `${runtimeDirectory}:${existing}` : runtimeDirectory;
  }
  const keyName = findEnvKey(env, 'LLAMA_API_KEY', platform);
  if (keyName) delete env[keyName];
  env.LLAMA_API_KEY = internalKey;

  return { command: binaryPath, args, env, cwd: pathModule(platform).dirname(binaryPath) };
}

/** Returns the launch argv with nothing secret in it (argv never holds the key; kept for clarity). */
export function describeLaunchArgs(launch) {
  return [launch.command, ...launch.args];
}
