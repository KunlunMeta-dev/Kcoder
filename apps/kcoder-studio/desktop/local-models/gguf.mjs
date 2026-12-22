// Bounded GGUF (v2/v3, little-endian) header and metadata reader.
//
// Reads only the header and metadata KV section through positional reads on a
// FileHandle (never the whole file), with a 64 MiB metadata cap and per-string /
// per-array caps. Large arrays (tokenizer tokens, merges, scores) are skipped
// without materializing them. Any malformed or truncated input throws
// LOCAL_MODEL_NOT_GGUF.

import * as nodeFs from 'node:fs/promises';
import { localModelError } from './paths.mjs';

export const GGUF_MAGIC = 0x46554747; // "GGUF" read as little-endian uint32
export const MAX_METADATA_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const MAX_KV_COUNT = 65_536;
const MAX_KEY_BYTES = 65_535;
const MAX_KEPT_STRING_BYTES = 64 * 1024;
const MAX_TEMPLATE_BYTES = 1024 * 1024;
const MAX_KEPT_ARRAY_ITEMS = 4096;
const MAX_ARRAY_DEPTH = 3;

const TYPE = Object.freeze({ UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5, FLOAT32: 6, BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12 });
export const GGUF_TYPE = TYPE;
const FIXED_SIZE = new Map([[0, 1], [1, 1], [2, 2], [3, 2], [4, 4], [5, 4], [6, 4], [7, 1], [10, 8], [11, 8], [12, 8]]);
const INTEGER_TYPES = new Set([0, 1, 2, 3, 4, 5, 10, 11]);
const SKIPPED = Symbol('skipped');

/** llama_ftype → label for the common quantizations (general.file_type). */
const FILE_TYPES = new Map([
  [0, 'F32'], [1, 'F16'], [2, 'Q4_0'], [3, 'Q4_1'], [7, 'Q8_0'], [8, 'Q5_0'], [9, 'Q5_1'], [10, 'Q2_K'],
  [11, 'Q3_K_S'], [12, 'Q3_K_M'], [13, 'Q3_K_L'], [14, 'Q4_K_S'], [15, 'Q4_K_M'], [16, 'Q5_K_S'], [17, 'Q5_K_M'],
  [18, 'Q6_K'], [19, 'IQ2_XXS'], [20, 'IQ2_XS'], [21, 'Q2_K_S'], [22, 'IQ3_XS'], [23, 'IQ3_XXS'], [24, 'IQ1_S'],
  [25, 'IQ4_NL'], [26, 'IQ3_S'], [27, 'IQ3_M'], [28, 'IQ2_S'], [29, 'IQ2_M'], [30, 'IQ4_XS'], [31, 'IQ1_M'],
  [32, 'BF16'], [36, 'TQ1_0'], [37, 'TQ2_0'], [38, 'MXFP4_MOE'],
]);

const ARCH_SUFFIXES = ['context_length', 'block_count', 'embedding_length', 'expert_count', 'expert_used_count',
  'full_attention_interval', 'nextn_predict_layers', 'attention.head_count', 'attention.head_count_kv', 'attention.key_length', 'attention.value_length'];
const MAX_TENSORS = 65_536;
const MAX_TENSOR_NAME_BYTES = 1024;
const MAX_TENSOR_DIMS = 8;
// Same expert tensor pattern as llama.cpp `LLM_FFN_EXPS_REGEX` (common/common.h, b12774),
// i.e. exactly the tensors `--n-cpu-moe` keeps in system memory.
const EXPERT_TENSOR = /\.ffn_(up|down|gate|gate_up)_(ch|)exps/;
const ATTENTION_KEY_TENSOR = /^blk\.(\d+)\.attn_k\.weight$/;

function notGguf(detail) {
  return localModelError('LOCAL_MODEL_NOT_GGUF', detail);
}

class BoundedReader {
  constructor(source, limit) {
    this.source = source;
    this.limit = limit;
    this.offset = 0;
    this.buffer = Buffer.alloc(0);
    this.bufferStart = 0;
  }

  async ensure(length) {
    if (this.offset + length > this.limit) throw notGguf('metadata-too-large');
    const end = this.bufferStart + this.buffer.length;
    if (this.offset >= this.bufferStart && this.offset + length <= end) return;
    const size = Math.min(Math.max(length, CHUNK_BYTES), this.limit - this.offset);
    const chunk = await this.source.read(this.offset, size);
    this.buffer = chunk;
    this.bufferStart = this.offset;
    if (chunk.length < length) throw notGguf('truncated');
  }

  async take(length) {
    await this.ensure(length);
    const start = this.offset - this.bufferStart;
    this.offset += length;
    return this.buffer.subarray(start, start + length);
  }

  skip(length) {
    if (!Number.isSafeInteger(length) || length < 0 || this.offset + length > this.limit) throw notGguf('metadata-too-large');
    this.offset += length;
  }

  async u8() { return (await this.take(1)).readUInt8(0); }
  async u32() { return (await this.take(4)).readUInt32LE(0); }

  async u64() {
    const value = (await this.take(8)).readBigUInt64LE(0);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw notGguf('length-out-of-range');
    return Number(value);
  }

  async scalar(type) {
    const bytes = await this.take(FIXED_SIZE.get(type));
    switch (type) {
      case TYPE.UINT8: return bytes.readUInt8(0);
      case TYPE.INT8: return bytes.readInt8(0);
      case TYPE.UINT16: return bytes.readUInt16LE(0);
      case TYPE.INT16: return bytes.readInt16LE(0);
      case TYPE.UINT32: return bytes.readUInt32LE(0);
      case TYPE.INT32: return bytes.readInt32LE(0);
      case TYPE.FLOAT32: return bytes.readFloatLE(0);
      case TYPE.BOOL: {
        const value = bytes.readUInt8(0);
        if (value > 1) throw notGguf('invalid-bool');
        return value === 1;
      }
      case TYPE.UINT64: { const big = bytes.readBigUInt64LE(0); return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : null; }
      case TYPE.INT64: { const big = bytes.readBigInt64LE(0); return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(big) : null; }
      case TYPE.FLOAT64: return bytes.readDoubleLE(0);
      default: throw notGguf('invalid-type');
    }
  }

  async string(maxKeep) {
    const length = await this.u64();
    if (length > maxKeep) {
      this.skip(length);
      return SKIPPED;
    }
    return (await this.take(length)).toString('utf8');
  }
}

async function skipArray(reader, depth) {
  if (depth > MAX_ARRAY_DEPTH) throw notGguf('array-too-deep');
  const type = await reader.u32();
  const count = await reader.u64();
  if (FIXED_SIZE.has(type)) {
    reader.skip(count * FIXED_SIZE.get(type));
    return;
  }
  if (type === TYPE.STRING) {
    // Each element carries an 8-byte length; reject counts that cannot fit the cap.
    if (count * 8 > reader.limit - reader.offset) throw notGguf('metadata-too-large');
    for (let index = 0; index < count; index += 1) reader.skip(await reader.u64());
    return;
  }
  if (type === TYPE.ARRAY) {
    if (count * 12 > reader.limit - reader.offset) throw notGguf('metadata-too-large');
    for (let index = 0; index < count; index += 1) await skipArray(reader, depth + 1);
    return;
  }
  throw notGguf('invalid-type');
}

async function readValue(reader, type, { keep, maxString }) {
  if (FIXED_SIZE.has(type)) return reader.scalar(type);
  if (type === TYPE.STRING) return reader.string(keep ? maxString : 0);
  if (type !== TYPE.ARRAY) throw notGguf('invalid-type');
  if (!keep) { await skipArray(reader, 1); return SKIPPED; }
  const start = reader.offset;
  const elementType = await reader.u32();
  const count = await reader.u64();
  if (INTEGER_TYPES.has(elementType) && count <= MAX_KEPT_ARRAY_ITEMS) {
    const values = [];
    for (let index = 0; index < count; index += 1) values.push(await reader.scalar(elementType));
    return values;
  }
  reader.offset = start;
  await skipArray(reader, 1);
  return SKIPPED;
}

function wantedKey(key) {
  if (key === 'general.architecture' || key === 'general.type' || key === 'general.name' || key === 'general.file_type'
      || key === 'general.alignment') {
    return { keep: true, maxString: MAX_KEPT_STRING_BYTES };
  }
  if (key === 'tokenizer.chat_template' || key.startsWith('tokenizer.chat_template.')) return { keep: true, maxString: MAX_TEMPLATE_BYTES };
  if (key.startsWith('clip.')) return { keep: true, maxString: 256 };
  if (ARCH_SUFFIXES.some(suffix => key.endsWith(`.${suffix}`))) return { keep: true, maxString: 0 };
  return { keep: false, maxString: 0 };
}

function positiveInteger(value) {
  if (Array.isArray(value)) {
    const numbers = value.filter(item => Number.isSafeInteger(item) && item > 0);
    return numbers.length ? Math.max(...numbers) : null;
  }
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Reads the tensor-info table that follows the metadata and sums tensor bytes by
 * role. Tensor sizes are the distance between consecutive data offsets (the last one
 * runs to the end of the file), so no ggml type table is needed. Returns null when the
 * table cannot be read within the caps or the file size is unknown; the metadata
 * result stays valid without it.
 */
async function readTensorLayout(reader, { tensorCount, sourceSize, alignment }) {
  if (!Number.isSafeInteger(sourceSize) || tensorCount < 1 || tensorCount > MAX_TENSORS) return null;
  try {
    const tensors = [];
    for (let index = 0; index < tensorCount; index += 1) {
      const nameLength = await reader.u64();
      if (nameLength === 0 || nameLength > MAX_TENSOR_NAME_BYTES) return null;
      const name = (await reader.take(nameLength)).toString('utf8');
      const dims = await reader.u32();
      if (dims > MAX_TENSOR_DIMS) return null;
      reader.skip(dims * 8);
      await reader.u32(); // ggml type; sizes come from offsets
      const offset = await reader.u64();
      tensors.push({ name, offset });
    }
    const align = Number.isSafeInteger(alignment) && alignment > 0 && alignment <= 65_536 ? alignment : 32;
    const dataStart = Math.ceil(reader.offset / align) * align;
    const dataBytes = sourceSize - dataStart;
    const ordered = [...tensors].sort((a, b) => a.offset - b.offset);
    let expertBytes = 0;
    let totalBytes = 0;
    const attentionBlocks = new Set();
    for (let index = 0; index < ordered.length; index += 1) {
      const end = index + 1 < ordered.length ? ordered[index + 1].offset : dataBytes;
      const bytes = end - ordered[index].offset;
      if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
      totalBytes += bytes;
      if (EXPERT_TENSOR.test(ordered[index].name)) expertBytes += bytes;
      const attention = ATTENTION_KEY_TENSOR.exec(ordered[index].name);
      if (attention) attentionBlocks.add(Number(attention[1]));
    }
    if (totalBytes <= 0 || totalBytes > dataBytes) return null;
    return { expertBytes, nonExpertBytes: totalBytes - expertBytes, attentionLayers: attentionBlocks.size || null };
  } catch {
    return null;
  }
}

/**
 * Parse GGUF metadata from a positional source `{ read(position, length) → Promise<Buffer>|Buffer }`.
 */
export async function parseGguf(source, { maxMetadataBytes = MAX_METADATA_BYTES } = {}) {
  const reader = new BoundedReader({ read: async (position, length) => source.read(position, length) }, maxMetadataBytes);
  if (await reader.u32() !== GGUF_MAGIC) throw notGguf('bad-magic');
  const version = await reader.u32();
  if (version !== 2 && version !== 3) throw notGguf('unsupported-version');
  const tensorCount = await reader.u64();
  const kvCount = await reader.u64();
  if (kvCount > MAX_KV_COUNT) throw notGguf('too-many-keys');
  const metadata = new Map();
  let hasChatTemplate = false;
  let toolsSuggested = false;
  let hasClipKeys = false;
  for (let index = 0; index < kvCount; index += 1) {
    const keyLength = await reader.u64();
    if (keyLength === 0 || keyLength > MAX_KEY_BYTES) throw notGguf('invalid-key');
    const key = (await reader.take(keyLength)).toString('utf8');
    const type = await reader.u32();
    const wanted = wantedKey(key);
    const value = await readValue(reader, type, wanted);
    if (key === 'tokenizer.chat_template') hasChatTemplate = true;
    if (key.startsWith('tokenizer.chat_template')) {
      if (key === 'tokenizer.chat_template.tool_use') toolsSuggested = true;
      if (typeof value === 'string' && /\btools\b/.test(value)) toolsSuggested = true;
    }
    if (key.startsWith('clip.')) hasClipKeys = true;
    if (wanted.keep && value !== SKIPPED) metadata.set(key, value);
  }
  // Skipped values advance the offset without reading; a known source size catches
  // metadata that was cut short inside a skipped array or string.
  if (Number.isSafeInteger(source.size) && reader.offset > source.size) throw notGguf('truncated');
  const metadataBytes = reader.offset;
  const tensorLayout = await readTensorLayout(reader, {
    tensorCount, sourceSize: source.size, alignment: metadata.get('general.alignment'),
  });
  const architecture = typeof metadata.get('general.architecture') === 'string' ? metadata.get('general.architecture').slice(0, 64) : null;
  const archValue = suffix => (architecture ? positiveInteger(metadata.get(`${architecture}.${suffix}`)) : null);
  const generalType = typeof metadata.get('general.type') === 'string' ? metadata.get('general.type') : null;
  const fileType = Number.isSafeInteger(metadata.get('general.file_type')) ? metadata.get('general.file_type') : null;
  const isMmproj = generalType === 'mmproj' || architecture === 'clip' || hasClipKeys;
  const expertCount = archValue('expert_count');
  const blockCount = archValue('block_count');
  const interval = archValue('full_attention_interval');
  // Hybrid models (e.g. qwen35) keep a KV cache only in their full-attention layers.
  const attentionLayers = tensorLayout?.attentionLayers
    ?? (blockCount && interval && interval > 1 ? Math.ceil(blockCount / interval) : null);
  return {
    version,
    tensorCount,
    kvCount,
    metadataBytes,
    architecture,
    name: typeof metadata.get('general.name') === 'string' ? metadata.get('general.name').slice(0, 256) : null,
    type: generalType,
    contextLength: archValue('context_length'),
    nextnPredictLayers: archValue('nextn_predict_layers'),
    blockCount,
    attentionLayers,
    embeddingLength: archValue('embedding_length'),
    headCount: archValue('attention.head_count'),
    headCountKv: archValue('attention.head_count_kv'),
    keyLength: archValue('attention.key_length'),
    valueLength: archValue('attention.value_length'),
    expertCount,
    expertUsedCount: archValue('expert_used_count'),
    expertBytes: tensorLayout?.expertBytes ?? null,
    nonExpertBytes: tensorLayout?.nonExpertBytes ?? null,
    architectureKind: isMmproj || !architecture ? null : expertCount && expertCount > 1 ? 'moe' : 'dense',
    hasChatTemplate,
    toolsSuggested,
    isMmproj,
    visionCapable: isMmproj && metadata.get('clip.has_vision_encoder') !== false,
    fileType,
    quantization: fileType === null ? null : FILE_TYPES.get(fileType) ?? null,
  };
}

/** Read GGUF metadata from a file with positional reads on one FileHandle. */
export async function readGgufMetadata(path, { fs = nodeFs, maxMetadataBytes = MAX_METADATA_BYTES } = {}) {
  let handle;
  try {
    handle = await fs.open(path, 'r');
  } catch (error) {
    if (error?.code === 'EISDIR') throw notGguf('not-a-file');
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw notGguf('not-a-file');
    return await parseGguf({
      size: Number(stat.size),
      read: async (position, length) => {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, position);
        return buffer.subarray(0, bytesRead);
      },
    }, { maxMetadataBytes });
  } finally {
    await handle.close();
  }
}

/** Parse an in-memory buffer (tests, small headers). */
export function parseGgufBuffer(buffer, options) {
  return parseGguf({ size: buffer.length, read: (position, length) => buffer.subarray(position, position + length) }, options);
}

/**
 * f16 KV cache bytes per token: layers × headCountKv × (keyLength + valueLength) × 2,
 * with head dimensions defaulting to embeddingLength / headCount. `layers` is the
 * number of full-attention layers when the header tells them apart (attn_k tensors or
 * `full_attention_interval`), else blockCount. The fixed-size recurrent state of
 * hybrid models is not per token and is covered by the planning reserve. Null when
 * the metadata is insufficient.
 */
export function kvBytesPerToken(meta) {
  if (!meta) return null;
  const { blockCount, headCountKv, headCount, embeddingLength } = meta;
  if (!blockCount || !headCountKv) return null;
  const layers = Number.isSafeInteger(meta.attentionLayers) && meta.attentionLayers > 0 && meta.attentionLayers <= blockCount
    ? meta.attentionLayers : blockCount;
  const headDim = meta.keyLength ?? (embeddingLength && headCount ? embeddingLength / headCount : null);
  const valueDim = meta.valueLength ?? headDim;
  if (!headDim || !valueDim) return null;
  return Math.round(layers * headCountKv * (headDim + valueDim) * 2);
}

/**
 * Placement layout (expert / non-expert tensor bytes, blocks, KV per token) from a
 * parsed header; null when the tensor table was not readable. Stored once at the
 * import boundary so launches and views never re-read the file.
 */
export function ggufLayout(meta) {
  if (!meta || meta.isMmproj || !Number.isSafeInteger(meta.blockCount) || meta.blockCount <= 0) return null;
  if (!Number.isSafeInteger(meta.expertBytes) || !Number.isSafeInteger(meta.nonExpertBytes) || meta.nonExpertBytes <= 0) return null;
  const moe = Number.isSafeInteger(meta.expertCount) && meta.expertCount > 1 && meta.expertBytes > 0;
  const used = Number.isSafeInteger(meta.expertUsedCount) && meta.expertUsedCount > 0 ? Math.min(meta.expertUsedCount, meta.expertCount) : null;
  if (meta.blockCount > 4096 || (moe && used === null)) return null;
  const kv = kvBytesPerToken(meta);
  return {
    blockCount: meta.blockCount,
    expertCount: moe ? meta.expertCount : 0,
    expertUsedCount: moe ? used : 0,
    expertBytes: moe ? meta.expertBytes : 0,
    nonExpertBytes: moe ? meta.nonExpertBytes : meta.nonExpertBytes + meta.expertBytes,
    kvBytesPerToken: kv ?? null,
    ...(Number.isSafeInteger(meta.contextLength) && meta.contextLength > 0 && { contextLength: meta.contextLength }),
    provenance: 'local-gguf-header',
  };
}
