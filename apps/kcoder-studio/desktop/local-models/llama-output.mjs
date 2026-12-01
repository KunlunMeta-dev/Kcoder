// Parsing and classification of llama-server output (b12774). All functions are pure;
// inputs are bounded before regex matching.
import { boundedDetail } from './process-errors.mjs';

export const MAX_LINE_LENGTH = 2048;
const MAX_DEVICE_TEXT = 256 * 1024;
const MAX_CLASSIFIED_LINES = 2000;
const MIB = 1024 * 1024;

// Windows NTSTATUS for a missing DLL at process start (STATUS_DLL_NOT_FOUND).
const STATUS_DLL_NOT_FOUND = 0xC0000135;
const STATUS_ENTRYPOINT_NOT_FOUND = 0xC0000139;

/**
 * Parses `llama-server --list-devices` output:
 *   Available devices:
 *     CUDA0: NVIDIA GeForce RTX 4090 (24563 MiB, 23008 MiB free)
 *     (none)
 * Returns `[{ name, description, totalBytes, freeBytes }]`.
 */
export function parseListDevices(stdoutText) {
  const text = String(stdoutText ?? '').slice(0, MAX_DEVICE_TEXT);
  const lines = text.split(/\r?\n/);
  const headerIndex = lines.findIndex(line => /^\s*Available devices:\s*$/i.test(line));
  const body = headerIndex >= 0 ? lines.slice(headerIndex + 1) : lines;
  const devices = [];
  for (const raw of body) {
    const line = raw.slice(0, MAX_LINE_LENGTH);
    if (/^\s*\(none\)\s*$/i.test(line)) continue;
    const match = /^\s+([A-Za-z][A-Za-z0-9_.-]{0,63}):\s+(.{1,512}?)\s+\((\d{1,9})\s+MiB,\s+(\d{1,9})\s+MiB free\)\s*$/.exec(line);
    if (!match) {
      // Stop at the first non-indented line after the header (end of the device block).
      if (headerIndex >= 0 && line.trim() && !/^\s/.test(line)) break;
      continue;
    }
    devices.push({
      name: match[1],
      description: match[2].trim(),
      totalBytes: Number(match[3]) * MIB,
      freeBytes: Number(match[4]) * MIB,
    });
    if (devices.length >= 64) break;
  }
  return devices;
}

function basename(value) {
  const cleaned = String(value).replace(/^['"`]+|['"`,:;]+$/g, '');
  const parts = cleaned.split(/[\\/]/);
  return boundedDetail(parts[parts.length - 1] || cleaned);
}

// Ordered rules: the first rule matching any line wins, so more specific causes
// (missing library, driver, architecture) take priority over generic load failures.
const RULES = [
  {
    code: 'LOCAL_MODEL_MISSING_LIBRARY',
    patterns: [
      /(\S+\.dll) was not found/i,
      /error while loading shared libraries: (\S+?): cannot open shared object file/i,
      /Library not loaded: (\S+)/i,
      /(\S+\.(?:so(?:\.\d+)*|dylib)): cannot open shared object file/i,
    ],
    detail: match => basename(match[1]),
  },
  { code: 'LOCAL_MODEL_DRIVER_TOO_OLD', patterns: [/CUDA driver version is insufficient/i, /cudaErrorInsufficientDriver/i] },
  {
    code: 'LOCAL_MODEL_UNSUPPORTED_ARCHITECTURE',
    patterns: [/unknown model architecture:?\s*'?([^'\s]*)'?/i, /unsupported model architecture:?\s*'?([^'\s]*)'?/i],
    detail: match => boundedDetail(match[1] || null),
  },
  {
    code: 'LOCAL_MODEL_GPU_OOM',
    patterns: [
      /ErrorOutOfDeviceMemory/,
      /cuda_error_out_of_memory/i,
      /CUDA error: out of memory/i,
      /cudaMalloc failed: out of memory/i,
      /hipErrorOutOfMemory/i,
      /ggml_vulkan: Device memory allocation .* failed/i,
      /kIOGPUCommandBufferCallbackErrorOutOfMemory/i,
      /(?:failed|unable) to allocate (?!CPU)(?:CUDA|ROCm|HIP|Vulkan|Metal|MTL|SYCL|CANN|OpenCL)[A-Za-z0-9_]* buffer/i,
    ],
  },
  {
    code: 'LOCAL_MODEL_RAM_OOM',
    patterns: [
      /std::bad_alloc/,
      /mmap failed/i,
      /(?:failed|unable) to allocate CPU[A-Za-z0-9_]* buffer/i,
      /failed to allocate (?:buffer|memory)/i,
      /cannot allocate memory/i,
    ],
  },
  { code: 'LOCAL_MODEL_MTP_UNAVAILABLE', patterns: [/failed to create MTP context/i] },
  {
    code: 'LOCAL_MODEL_CRASHED',
    patterns: [/ErrorDeviceLost/, /device lost/i, /cudaErrorLaunchFailure/i, /GGML_ASSERT/],
    detail: (_match, line) => line,
  },
  {
    code: 'LOCAL_MODEL_FILE_MISSING',
    patterns: [/failed to open .*No such file or directory/i, /gguf_init_from_file.*failed to open/i],
    detail: (_match, line) => line,
  },
  {
    code: 'LOCAL_MODEL_START_FAILED',
    patterns: [/failed to open/i, /error loading model/i, /failed to load model/i],
    detail: (_match, line) => line,
  },
];

/**
 * Classifies a failed launch from its (redacted) output lines and optional exit code.
 * Returns `{ code, detail }` or null when nothing is recognized (show the log tail).
 */
export function classifyLlamaFailure(lines, { exitCode = null } = {}) {
  const list = (Array.isArray(lines) ? lines : String(lines ?? '').split(/\r?\n/))
    .slice(-MAX_CLASSIFIED_LINES)
    .map(line => String(line).slice(0, MAX_LINE_LENGTH));
  for (const rule of RULES) {
    for (const line of list) {
      for (const pattern of rule.patterns) {
        const match = pattern.exec(line);
        if (match) return { code: rule.code, detail: rule.detail ? rule.detail(match, boundedDetail(line)) : null };
      }
    }
  }
  const unsigned = Number.isSafeInteger(exitCode) ? exitCode >>> 0 : null;
  if (unsigned === STATUS_DLL_NOT_FOUND || unsigned === STATUS_ENTRYPOINT_NOT_FOUND) {
    return { code: 'LOCAL_MODEL_MISSING_LIBRARY', detail: null };
  }
  return null;
}

/** Candidate counts from the latest request in the pinned server's bounded log tail. */
export function parseDraftAcceptance(lines) {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = /\bslot\s+print_timings?: id\s+\d+ \| task\s+-?\d+ \|\s+draft acceptance = [\d.]+ \(\s*(\d{1,10}) accepted \/\s*(\d{1,10}) generated\)/.exec(lines[index]);
    if (!match) continue;
    const accepted = Number(match[1]);
    const generated = Number(match[2]);
    if (generated > 0 && accepted <= generated) return { accepted, generated };
  }
  return null;
}

/** True when llama-server could not bind its port (TOCTOU after listen(0)+close). */
export function isBindFailure(lines) {
  return (Array.isArray(lines) ? lines : [String(lines ?? '')]).some(line =>
    /couldn't bind|could not bind|address already in use|EADDRINUSE|failed to bind/i.test(String(line).slice(0, MAX_LINE_LENGTH)));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redacts one output line: the internal key, Authorization headers, bearer tokens and
 * (when `home` is given) the user's home directory prefix → `~`. Strips ANSI escapes and
 * control characters and bounds the length to 2 KiB.
 */
export function redactLine(line, { home = null } = {}) {
  let text = String(line ?? '');
  if (text.length > MAX_LINE_LENGTH * 2) text = text.slice(0, MAX_LINE_LENGTH * 2);
  text = text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/LLAMA_API_KEY\s*[=:]\s*\S*/gi, 'LLAMA_API_KEY=[redacted]')
    .replace(/(authorization["']?\s*[:=]\s*)("[^"]*"|'[^']*'|.*)$/gi, '$1[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/(["']?api[_-]?key["']?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1[redacted]');
  if (typeof home === 'string' && home.length > 1) {
    const variants = new Set([home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\')]);
    for (const variant of variants) {
      const trimmed = variant.replace(/[\\/]+$/, '');
      if (trimmed.length > 1) text = text.replace(new RegExp(`${escapeRegExp(trimmed)}(?=[\\\\/]|$|\\s|['"])`, 'g'), '~');
    }
  }
  return text.length > MAX_LINE_LENGTH ? `${text.slice(0, MAX_LINE_LENGTH)}…` : text;
}

/**
 * Splits a byte stream into lines with a bounded partial buffer. `push(chunk)` returns
 * complete lines; `flush()` returns the remainder. Over-long lines are cut at 2 KiB.
 */
export function createLineSplitter({ maxLineLength = MAX_LINE_LENGTH } = {}) {
  let partial = '';
  let decoder = new TextDecoder('utf-8');
  return {
    push(chunk) {
      partial += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      const parts = partial.split(/\r?\n/);
      partial = parts.pop() ?? '';
      if (partial.length > maxLineLength) {
        parts.push(partial.slice(0, maxLineLength));
        partial = '';
      }
      return parts.map(part => part.length > maxLineLength ? part.slice(0, maxLineLength) : part);
    },
    flush() {
      const rest = partial + decoder.decode();
      partial = '';
      decoder = new TextDecoder('utf-8');
      return rest ? [rest.slice(0, maxLineLength)] : [];
    },
  };
}
