import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FORBIDDEN_LAUNCH_FLAGS, LAUNCH_ENV_ALLOWLIST, buildLlamaServerLaunch, filterLaunchEnvironment, validateLaunchOptions,
} from './launch-args.mjs';
import { launchPlacement } from './placement.mjs';

const KEY = 'k'.repeat(43);

function base(overrides = {}) {
  return {
    platform: 'linux', binaryPath: '/opt/rt/llama-server', runtimeDirectory: '/opt/rt', modelId: 'qwen3.6-35b-a3b-q4_k_m',
    modelPath: '/models/ggml-org/Qwen/model.gguf', mmprojPath: null, contextTokens: 32768, gpuLayers: 'auto', fit: 'on',
    flashAttn: 'auto', port: 43123, internalKey: KEY,
    baseEnv: {
      PATH: '/usr/bin', HOME: '/home/u', LANG: 'C.UTF-8', OPENAI_API_KEY: 'sk-secret', AWS_SECRET_ACCESS_KEY: 'x',
      LLAMA_ARG_HOST: '0.0.0.0', LLAMA_ARG_API_KEY: 'leak', LLAMA_API_KEY: 'outer', HF_TOKEN: 'hf_secret',
      GGML_VK_VISIBLE_DEVICES: '1', LD_LIBRARY_PATH: '/usr/local/cuda/lib64', KCODER_STUDIO_TOKEN: 'tok',
    },
    ...overrides,
  };
}

test('argv is built only from allowlisted flags and binds 127.0.0.1', () => {
  const launch = buildLlamaServerLaunch(base());
  assert.equal(launch.command, '/opt/rt/llama-server');
  assert.equal(launch.cwd, '/opt/rt');
  assert.deepEqual(launch.args, [
    '-m', '/models/ggml-org/Qwen/model.gguf', '--alias', 'qwen3.6-35b-a3b-q4_k_m', '--host', '127.0.0.1',
    '--port', '43123', '-c', '32768', '-np', '1', '--jinja', '-ngl', 'auto', '--fit', 'on', '--flash-attn', 'auto', '--no-ui',
  ]);
  for (const forbidden of FORBIDDEN_LAUNCH_FLAGS) assert.ok(!launch.args.includes(forbidden), forbidden);
  assert.ok(!launch.args.some(arg => arg.includes(KEY)), 'key never in argv');
  const hostIndex = launch.args.indexOf('--host');
  assert.equal(launch.args[hostIndex + 1], '127.0.0.1');
  assert.equal(launch.args.filter(arg => arg === '--host').length, 1);
});

test('optional mmproj, MoE and thread flags are appended with validated values', () => {
  const launch = buildLlamaServerLaunch(base({ mmprojPath: '/models/mmproj.gguf', nCpuMoe: 12, threads: 8, gpuLayers: 'all', fit: 'off', parallel: 2 }));
  assert.deepEqual(launch.args.slice(-6), ['--mmproj', '/models/mmproj.gguf', '--n-cpu-moe', '12', '--threads', '8']);
  assert.ok(launch.args.includes('all'));
  assert.equal(launch.args[launch.args.indexOf('-np') + 1], '2');
  assert.ok(!buildLlamaServerLaunch(base({ nCpuMoe: 0 })).args.includes('--n-cpu-moe'));
});

test('speculative decoding is opt-in and uses only the pinned runtime flags', () => {
  const { args: off } = buildLlamaServerLaunch(base({ speculativeDecoding: 'none' }));
  assert.ok(!off.includes('--spec-type'));
  const { args: ngram } = buildLlamaServerLaunch(base({ speculativeDecoding: 'ngram-simple' }));
  assert.deepEqual(ngram.slice(-6), ['--spec-type', 'ngram-simple', '--spec-ngram-simple-size-n', '8', '--spec-ngram-simple-size-m', '8']);
  const { args: mtp } = buildLlamaServerLaunch(base({ speculativeDecoding: 'draft-mtp' }));
  assert.deepEqual(mtp.slice(-2), ['--spec-type', 'draft-mtp']);
  assert.ok(!mtp.includes('--spec-draft-model'));
  assert.equal(validateLaunchOptions({ speculativeDecoding: 'draft-mtp' }).speculativeDecoding, 'draft-mtp');
  assert.throws(() => validateLaunchOptions({ speculativeDecoding: 'ngram-simple,draft-mtp' }), /LOCAL_MODEL_INVALID_REQUEST/);
  assert.throws(() => buildLlamaServerLaunch(base({ speculativeDecoding: '--agent' })), /LOCAL_MODEL_INVALID_REQUEST/);
});

test('environment keeps only allowlisted keys and the internal key', () => {
  const { env } = buildLlamaServerLaunch(base());
  assert.equal(env.LLAMA_API_KEY, KEY);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/u');
  assert.equal(env.LD_LIBRARY_PATH, '/opt/rt:/usr/local/cuda/lib64');
  for (const dropped of ['OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'LLAMA_ARG_HOST', 'LLAMA_ARG_API_KEY', 'HF_TOKEN', 'GGML_VK_VISIBLE_DEVICES', 'KCODER_STUDIO_TOKEN']) {
    assert.equal(env[dropped], undefined, dropped);
  }
  const allowed = new Set([...LAUNCH_ENV_ALLOWLIST, 'LD_LIBRARY_PATH', 'LLAMA_API_KEY']);
  for (const name of Object.keys(env)) assert.ok(allowed.has(name), name);
  assert.ok(!Object.keys(env).some(name => name.startsWith('LLAMA_ARG_')));
});

test('Windows env matching is case-insensitive and keeps one spelling per key', () => {
  const env = filterLaunchEnvironment({ Path: 'C:\\Windows', PATH: 'dup', SystemRoot: 'C:\\Windows', llama_arg_port: '1', Llama_Api_Key: 'x', userprofile: 'C:\\Users\\u' }, 'win32');
  assert.deepEqual(Object.keys(env).sort(), ['Path', 'SystemRoot', 'userprofile']);
  const launch = buildLlamaServerLaunch(base({
    platform: 'win32', binaryPath: 'C:\\rt\\llama-server.exe', runtimeDirectory: 'C:\\rt', modelPath: 'D:\\models\\m.gguf',
    baseEnv: { Path: 'C:\\Windows', llama_api_key: 'outer' },
  }));
  assert.equal(launch.cwd, 'C:\\rt');
  assert.equal(launch.env.LLAMA_API_KEY, KEY);
  assert.equal(Object.keys(launch.env).filter(name => name.toUpperCase() === 'LLAMA_API_KEY').length, 1);
  assert.equal(launch.env.LD_LIBRARY_PATH, undefined);
});

test('invalid inputs are rejected instead of being passed through', () => {
  const cases = [
    { modelId: 'bad id' }, { modelId: '../x' }, { modelId: 'a'.repeat(97) },
    { modelPath: 'relative.gguf' }, { modelPath: '/models/a\nb.gguf' }, { modelPath: '/models/a\u0000.gguf' },
    { mmprojPath: 'mmproj.gguf' }, { contextTokens: 512 }, { contextTokens: 2_000_000 }, { contextTokens: 4096.5 },
    { gpuLayers: '99; --agent' }, { fit: 'auto' }, { flashAttn: 'fast' }, { port: 0 }, { internalKey: 'short' },
    { threads: 0 }, { parallel: 99 }, { platform: 'freebsd' }, { binaryPath: 'llama-server' },
  ];
  for (const overrides of cases) {
    assert.throws(() => buildLlamaServerLaunch(base(overrides)), /LOCAL_MODEL_INVALID_REQUEST/, JSON.stringify(overrides));
  }
});

// Every placement flag the planner can emit; names verified in llama.cpp b12774 common/arg.cpp
// ({"-ngl", "--gpu-layers", "--n-gpu-layers"}, {"-fit", "--fit"}, {"-ncmoe", "--n-cpu-moe"}).
const PLACEMENT_FLAGS = new Set(['-ngl', '--fit', '--n-cpu-moe']);
const FIXED_FLAGS = new Set(['-m', '--alias', '--host', '--port', '-c', '-np', '--jinja', '--flash-attn', '--no-ui', '--mmproj', '--threads']);

test('planner placements map onto the allowlisted -ngl / --fit / --n-cpu-moe flags', () => {
  const cases = [
    [{ placement: 'full-gpu', gpuLayers: 'auto', fit: 'on', nCpuMoe: null }, ['-ngl', 'auto', '--fit', 'on'], null],
    [{ placement: 'moe-offload', gpuLayers: 'all', fit: 'off', nCpuMoe: 34 }, ['-ngl', 'all', '--fit', 'off'], '34'],
    [{ placement: 'layer-offload', gpuLayers: 17, fit: 'off', nCpuMoe: null }, ['-ngl', '17', '--fit', 'off'], null],
    [{ placement: 'cpu', gpuLayers: 0, fit: 'off', nCpuMoe: null }, ['-ngl', '0', '--fit', 'off'], null],
    [{ placement: 'none', topology: 'discrete' }, ['-ngl', 'auto', '--fit', 'on'], null],
  ];
  for (const [plan, expected, nCpuMoe] of cases) {
    const { args } = buildLlamaServerLaunch(base(launchPlacement(plan)));
    const ngl = args.indexOf('-ngl');
    assert.deepEqual(args.slice(ngl, ngl + 4), expected, plan.placement);
    assert.equal(args.includes('--n-cpu-moe') ? args[args.indexOf('--n-cpu-moe') + 1] : null, nCpuMoe, plan.placement);
    for (const arg of args.filter(value => value.startsWith('-'))) {
      assert.ok(PLACEMENT_FLAGS.has(arg) || FIXED_FLAGS.has(arg), `unexpected flag ${arg}`);
    }
  }
  // macOS: an unplaceable model keeps the Metal policy (all layers, fit off).
  assert.deepEqual(launchPlacement({ placement: 'none', topology: 'unified' }, { platform: 'darwin' }), { gpuLayers: 'all', fit: 'off', nCpuMoe: null });
});
