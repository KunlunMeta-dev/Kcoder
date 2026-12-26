import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GGUF_TYPE as T, ggufLayout, kvBytesPerToken, parseGguf, parseGgufBuffer, readGgufMetadata } from './gguf.mjs';

function u32(value) { const buffer = Buffer.alloc(4); buffer.writeUInt32LE(value); return buffer; }
function u64(value) { const buffer = Buffer.alloc(8); buffer.writeBigUInt64LE(BigInt(value)); return buffer; }
function str(value) { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([u64(bytes.length), bytes]); }
function bool(value) { return Buffer.from([value ? 1 : 0]); }
function kv(key, type, value) { return Buffer.concat([str(key), u32(type), value]); }
function stringArray(values) { return Buffer.concat([u32(T.STRING), u64(values.length), ...values.map(str)]); }
function int32Array(count) { return Buffer.concat([u32(T.INT32), u64(count), Buffer.alloc(count * 4)]); }

function gguf(entries, { version = 3, tensorCount = 291, magic = 'GGUF' } = {}) {
  return Buffer.concat([Buffer.from(magic, 'ascii'), u32(version), u64(tensorCount), u64(entries.length), ...entries]);
}

const TEMPLATE = '{%- if tools %}<|im_start|>system\n# Tools\n{{ tools | tojson }}{%- endif %}';

function qwenEntries() {
  return [
    kv('general.architecture', T.STRING, str('qwen3')),
    kv('general.name', T.STRING, str('Qwen3 8B')),
    kv('general.file_type', T.UINT32, u32(15)),
    kv('qwen3.context_length', T.UINT32, u32(40960)),
    kv('qwen3.block_count', T.UINT32, u32(36)),
    kv('qwen3.embedding_length', T.UINT32, u32(4096)),
    kv('qwen3.attention.head_count', T.UINT32, u32(32)),
    kv('qwen3.attention.head_count_kv', T.UINT32, u32(8)),
    kv('qwen3.attention.key_length', T.UINT32, u32(128)),
    kv('tokenizer.ggml.tokens', T.ARRAY, stringArray(Array.from({ length: 2000 }, (_, index) => `tok${index}`))),
    kv('tokenizer.ggml.add_bos_token', T.BOOL, bool(false)),
    kv('tokenizer.chat_template', T.STRING, str(TEMPLATE)),
  ];
}

test('parses a v3 header with architecture, context and a tools-aware chat template', async () => {
  const meta = await parseGgufBuffer(gguf(qwenEntries()));
  assert.equal(meta.version, 3);
  assert.equal(meta.tensorCount, 291);
  assert.equal(meta.kvCount, 12);
  assert.equal(meta.architecture, 'qwen3');
  assert.equal(meta.name, 'Qwen3 8B');
  assert.equal(meta.contextLength, 40960);
  assert.equal(meta.blockCount, 36);
  assert.equal(meta.headCountKv, 8);
  assert.equal(meta.keyLength, 128);
  assert.equal(meta.nextnPredictLayers, null);
  assert.equal(meta.valueLength, null);
  assert.equal(meta.hasChatTemplate, true);
  assert.equal(meta.toolsSuggested, true);
  assert.equal(meta.isMmproj, false);
  assert.equal(meta.visionCapable, false);
  assert.equal(meta.architectureKind, 'dense');
  assert.equal(meta.fileType, 15);
  assert.equal(meta.quantization, 'Q4_K_M');
  assert.equal(kvBytesPerToken(meta), 36 * 8 * (128 + 128) * 2);
});

test('reads only the main architecture metadata for an embedded MTP head', async () => {
  const meta = await parseGgufBuffer(gguf([
    kv('general.architecture', T.STRING, str('qwen35')),
    kv('qwen35.nextn_predict_layers', T.UINT32, u32(1)),
    kv('qwen35moe.nextn_predict_layers', T.UINT32, u32(4)),
  ]));
  assert.equal(meta.nextnPredictLayers, 1);
});

test('accepts v2 and detects MoE and per-layer head arrays', async () => {
  const meta = await parseGgufBuffer(gguf([
    kv('general.architecture', T.STRING, str('qwen3moe')),
    kv('qwen3moe.expert_count', T.UINT32, u32(128)),
    kv('qwen3moe.block_count', T.UINT32, u32(4)),
    kv('qwen3moe.attention.head_count_kv', T.ARRAY, Buffer.concat([u32(T.UINT32), u64(4), u32(0), u32(4), u32(0), u32(4)])),
    kv('qwen3moe.attention.head_count', T.UINT32, u32(32)),
    kv('qwen3moe.embedding_length', T.UINT32, u32(2048)),
  ], { version: 2 }));
  assert.equal(meta.version, 2);
  assert.equal(meta.architectureKind, 'moe');
  assert.equal(meta.headCountKv, 4);
  assert.equal(meta.hasChatTemplate, false);
  assert.equal(meta.toolsSuggested, false);
  assert.equal(kvBytesPerToken(meta), 4 * 4 * (64 + 64) * 2);
});

test('recognizes mmproj (CLIP) files as vision projectors', async () => {
  const meta = await parseGgufBuffer(gguf([
    kv('general.architecture', T.STRING, str('clip')),
    kv('general.type', T.STRING, str('mmproj')),
    kv('clip.has_vision_encoder', T.BOOL, bool(true)),
    kv('clip.vision.image_size', T.UINT32, u32(768)),
  ]));
  assert.equal(meta.isMmproj, true);
  assert.equal(meta.visionCapable, true);
  assert.equal(meta.architectureKind, null);
  assert.equal(kvBytesPerToken(meta), null);
});

test('rejects bad magic, unsupported versions and truncation', async () => {
  await assert.rejects(parseGgufBuffer(gguf(qwenEntries(), { magic: 'GGML' })), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'bad-magic' });
  await assert.rejects(parseGgufBuffer(gguf(qwenEntries(), { version: 1 })), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'unsupported-version' });
  await assert.rejects(parseGgufBuffer(Buffer.from('GG')), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'truncated' });
  const full = gguf(qwenEntries());
  // Cut inside the trailing chat template string (a kept value).
  await assert.rejects(parseGgufBuffer(full.subarray(0, full.length - 10)), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'truncated' });
  // Cut inside a skipped fixed-size array: detected from the known source size.
  const skipped = gguf([kv('general.architecture', T.STRING, str('llama')), kv('big', T.ARRAY, int32Array(1000))]);
  await assert.rejects(parseGgufBuffer(skipped.subarray(0, skipped.length - 100)), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'truncated' });
  await assert.rejects(parseGgufBuffer(gguf([kv('x', 99, u32(0))])), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'invalid-type' });
});

test('large arrays are skipped without reading them', async () => {
  const buffer = gguf([
    kv('general.architecture', T.STRING, str('llama')),
    kv('tokenizer.ggml.scores', T.ARRAY, int32Array(2_000_000)),
    kv('llama.context_length', T.UINT32, u32(8192)),
  ]);
  let requested = 0;
  const meta = await parseGguf({
    size: buffer.length,
    read: async (position, length) => { requested += Math.min(length, buffer.length - position); return buffer.subarray(position, position + length); },
  });
  assert.equal(meta.contextLength, 8192);
  assert.ok(requested < buffer.length / 2, `read ${requested} of ${buffer.length} bytes`);
});

test('declared sizes beyond the metadata cap are rejected without allocation', async () => {
  const header = gguf([kv('general.architecture', T.STRING, str('llama')), kv('huge', T.ARRAY, Buffer.concat([u32(T.UINT8), u64(200 * 1024 * 1024)]))]);
  await assert.rejects(parseGgufBuffer(header), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'metadata-too-large' });
  const strings = gguf([kv('tokens', T.ARRAY, Buffer.concat([u32(T.STRING), u64(2 ** 40)]))]);
  await assert.rejects(parseGgufBuffer(strings), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'metadata-too-large' });
  await assert.rejects(parseGgufBuffer(gguf(qwenEntries()), { maxMetadataBytes: 256 }), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'metadata-too-large' });
  const keyTooLong = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(1), u64(1_000_000)]);
  await assert.rejects(parseGgufBuffer(keyTooLong), { code: 'LOCAL_MODEL_NOT_GGUF', detail: 'invalid-key' });
});

test('reads metadata from a file with positional reads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kcoder-gguf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'model.gguf');
  // Header followed by fake tensor data that must not be read.
  await writeFile(file, Buffer.concat([gguf(qwenEntries()), Buffer.alloc(3 * 1024 * 1024)]));
  const meta = await readGgufMetadata(file);
  assert.equal(meta.architecture, 'qwen3');
  assert.ok(meta.metadataBytes < 64 * 1024);
  await writeFile(join(dir, 'bad.gguf'), 'not a gguf file at all');
  await assert.rejects(readGgufMetadata(join(dir, 'bad.gguf')), { code: 'LOCAL_MODEL_NOT_GGUF' });
  await assert.rejects(readGgufMetadata(dir), { code: 'LOCAL_MODEL_NOT_GGUF' });
});

function tensorInfo(name, offset) {
  return Buffer.concat([str(name), u32(1), u64(16), u32(12), u64(offset)]);
}

test('tensor table: expert vs non-expert bytes from data offsets, KV over full-attention layers only', async () => {
  const entries = [
    kv('general.architecture', T.STRING, str('qwen35moe')),
    kv('general.alignment', T.UINT32, u32(32)),
    kv('qwen35moe.block_count', T.UINT32, u32(2)),
    kv('qwen35moe.expert_count', T.UINT32, u32(256)),
    kv('qwen35moe.expert_used_count', T.UINT32, u32(8)),
    kv('qwen35moe.full_attention_interval', T.UINT32, u32(2)),
    kv('qwen35moe.attention.head_count', T.UINT32, u32(16)),
    kv('qwen35moe.attention.head_count_kv', T.UINT32, u32(2)),
    kv('qwen35moe.attention.key_length', T.UINT32, u32(256)),
    kv('qwen35moe.attention.value_length', T.UINT32, u32(256)),
  ];
  // Offsets are relative to the aligned data start; the last tensor runs to the end of the file.
  const tensors = [
    tensorInfo('token_embd.weight', 0),
    tensorInfo('blk.0.ssm_out.weight', 1000),
    tensorInfo('blk.0.ffn_up_exps.weight', 1500),
    tensorInfo('blk.1.attn_k.weight', 5500),
    tensorInfo('blk.1.ffn_gate_up_exps.weight', 6000),
    tensorInfo('blk.1.ffn_down_shexp.weight', 9000),
  ];
  const header = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(entries.length), ...entries, ...tensors]);
  const dataStart = Math.ceil(header.length / 32) * 32;
  const file = Buffer.concat([header, Buffer.alloc(dataStart - header.length), Buffer.alloc(9500)]);
  const meta = await parseGgufBuffer(file);
  assert.equal(meta.expertBytes, 4000 + 3000);
  assert.equal(meta.nonExpertBytes, 1000 + 500 + 500 + 500);
  assert.equal(meta.attentionLayers, 1);
  assert.equal(kvBytesPerToken(meta), 1 * 2 * 512 * 2);
  assert.deepEqual(ggufLayout(meta), {
    blockCount: 2, expertCount: 256, expertUsedCount: 8, expertBytes: 7000, nonExpertBytes: 2500, kvBytesPerToken: 2048, provenance: 'local-gguf-header',
  });
  // A header without a readable tensor table still parses; the layout is then unknown.
  const truncated = await parseGgufBuffer(header.subarray(0, header.length - 20));
  assert.equal(truncated.expertBytes, null);
  assert.equal(ggufLayout(truncated), null);
});
