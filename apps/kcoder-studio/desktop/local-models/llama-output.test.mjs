import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyLlamaFailure, createLineSplitter, isBindFailure, parseDraftAcceptance, parseListDevices, redactLine } from './llama-output.mjs';

const MiB = 1024 * 1024;

test('parses multi-GPU list-devices output', () => {
  const output = [
    'ggml_cuda_init: found 2 CUDA devices:',
    'Available devices:',
    '  CUDA0: NVIDIA GeForce RTX 4090 (24563 MiB, 23008 MiB free)',
    '  CUDA1: NVIDIA GeForce RTX 3060 (12288 MiB, 11000 MiB free)',
    '  Vulkan0: AMD Radeon RX 7900 XTX (RADV NAVI31) (24560 MiB, 24000 MiB free)',
    '',
  ].join('\n');
  assert.deepEqual(parseListDevices(output), [
    { name: 'CUDA0', description: 'NVIDIA GeForce RTX 4090', totalBytes: 24563 * MiB, freeBytes: 23008 * MiB },
    { name: 'CUDA1', description: 'NVIDIA GeForce RTX 3060', totalBytes: 12288 * MiB, freeBytes: 11000 * MiB },
    { name: 'Vulkan0', description: 'AMD Radeon RX 7900 XTX (RADV NAVI31)', totalBytes: 24560 * MiB, freeBytes: 24000 * MiB },
  ]);
});

test('parses (none) and Metal output', () => {
  assert.deepEqual(parseListDevices('Available devices:\n  (none)\n'), []);
  assert.deepEqual(parseListDevices('Available devices:\r\n  Metal: Apple M3 Max (49152 MiB, 49152 MiB free)\r\n'), [
    { name: 'Metal', description: 'Apple M3 Max', totalBytes: 49152 * MiB, freeBytes: 49152 * MiB },
  ]);
  assert.deepEqual(parseListDevices(''), []);
  assert.deepEqual(parseListDevices('garbage line\n  not a device\n'), []);
});

test('classifies GPU and host memory failures', () => {
  const gpu = [
    ['ggml_vulkan: Device memory allocation of size 123 failed.'],
    ['vk::Device::allocateMemory: ErrorOutOfDeviceMemory'],
    ['CUDA error: out of memory'],
    ['ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9000.00 MiB on device 0: cudaMalloc failed: out of memory'],
    ['ggml_gallocr_reserve_n: failed to allocate CUDA0 buffer of size 1234'],
    ['llama_model_load: error loading model: unable to allocate Vulkan0 buffer'],
    ['error: cuda_error_out_of_memory'],
  ];
  for (const lines of gpu) assert.equal(classifyLlamaFailure(lines)?.code, 'LOCAL_MODEL_GPU_OOM', lines[0]);
  for (const lines of [['terminate called after throwing an instance of \'std::bad_alloc\''], ['llama_mmap: mmap failed: Cannot allocate memory'], ['ggml_backend_cpu_buffer_type_alloc_buffer: failed to allocate buffer of size 9']]) {
    assert.equal(classifyLlamaFailure(lines)?.code, 'LOCAL_MODEL_RAM_OOM', lines[0]);
  }
  assert.equal(classifyLlamaFailure(['failed to allocate CPU buffer of size 1024'])?.code, 'LOCAL_MODEL_RAM_OOM');
});

test('extracts missing library basenames', () => {
  assert.deepEqual(classifyLlamaFailure(['The code execution cannot proceed because cudart64_12.dll was not found.']), { code: 'LOCAL_MODEL_MISSING_LIBRARY', detail: 'cudart64_12.dll' });
  assert.deepEqual(classifyLlamaFailure(['./llama-server: error while loading shared libraries: libcudart.so.12: cannot open shared object file: No such file or directory']), { code: 'LOCAL_MODEL_MISSING_LIBRARY', detail: 'libcudart.so.12' });
  assert.deepEqual(classifyLlamaFailure(['dyld[123]: Library not loaded: @rpath/libggml-metal.dylib']), { code: 'LOCAL_MODEL_MISSING_LIBRARY', detail: 'libggml-metal.dylib' });
  assert.deepEqual(classifyLlamaFailure([], { exitCode: 3221225781 }), { code: 'LOCAL_MODEL_MISSING_LIBRARY', detail: null });
});

test('classifies driver, architecture, device loss and model load failures', () => {
  assert.equal(classifyLlamaFailure(['CUDA error: CUDA driver version is insufficient for CUDA runtime version'])?.code, 'LOCAL_MODEL_DRIVER_TOO_OLD');
  assert.deepEqual(classifyLlamaFailure(['llama_model_load: error loading model: unknown model architecture: \'qwen9\'']), { code: 'LOCAL_MODEL_UNSUPPORTED_ARCHITECTURE', detail: 'qwen9' });
  assert.equal(classifyLlamaFailure(['ggml_vulkan: vk::Queue::submit: ErrorDeviceLost'])?.code, 'LOCAL_MODEL_CRASHED');
  assert.equal(classifyLlamaFailure(['gguf_init_from_file: failed to open GGUF file \'/m.gguf\' (No such file or directory)'])?.code, 'LOCAL_MODEL_FILE_MISSING');
  const load = classifyLlamaFailure(['llama_model_load: error loading model: corrupted tensor data']);
  assert.equal(load.code, 'LOCAL_MODEL_START_FAILED');
  assert.match(load.detail, /corrupted tensor/);
  assert.equal(classifyLlamaFailure(['main: loading model', 'srv  load_model: ok']), null);
});

test('detects bind failures', () => {
  assert.ok(isBindFailure(['couldn\'t bind HTTP server socket, hostname: 127.0.0.1, port: 8080']));
  assert.ok(!isBindFailure(['main: server is listening']));
});

test('reports the last recorded draft acceptance from a real server timing line', () => {
  const line = (accepted, generated) =>
    `slot print_timing: id  0 | task 4 | draft acceptance = 0.50000 (  ${accepted} accepted /   ${generated} generated), mean len =  2.00`;
  assert.deepEqual(parseDraftAcceptance([line(2, 4), line(10, 20), line(8, 5)]), { accepted: 10, generated: 20 });
  assert.deepEqual(parseDraftAcceptance([line(0, 5)]), { accepted: 0, generated: 5 });
  assert.equal(parseDraftAcceptance(['draft acceptance = 1.00000 (1 accepted / 1 generated)', line(0, 0)]), null);
});

test('redacts keys, authorization, bearer tokens and the home prefix with bounded length', () => {
  assert.equal(redactLine('env LLAMA_API_KEY=abc123 started'), 'env LLAMA_API_KEY=[redacted] started');
  assert.equal(redactLine('Authorization: Bearer secret-token'), 'Authorization: [redacted]');
  assert.equal(redactLine('sending bearer abc.def-ghi now'), 'sending Bearer [redacted] now');
  assert.equal(redactLine('loading /home/alice/models/a.gguf', { home: '/home/alice' }), 'loading ~/models/a.gguf');
  assert.equal(redactLine('loading C:\\Users\\alice\\m.gguf', { home: 'C:\\Users\\alice' }), 'loading ~\\m.gguf');
  assert.equal(redactLine('/home/alicex/file', { home: '/home/alice' }), '/home/alicex/file');
  assert.equal(redactLine('\u001b[31mred\u001b[0m'), 'red');
  assert.ok(redactLine('x'.repeat(10_000)).length <= 2049);
});

test('line splitter handles chunk boundaries and bounds partial lines', () => {
  const splitter = createLineSplitter({ maxLineLength: 8 });
  assert.deepEqual(splitter.push(Buffer.from('ab')), []);
  assert.deepEqual(splitter.push(Buffer.from('c\r\nde')), ['abc']);
  assert.deepEqual(splitter.push('fghijklmn'), ['defghijk']);
  assert.deepEqual(splitter.flush(), []);
  assert.deepEqual(splitter.push('tail'), []);
  assert.deepEqual(splitter.flush(), ['tail']);
});
