// One resumable HTTP transfer attempt into an owned `.part` file handle.
// The caller owns retry/failover policy; this module classifies each failure:
//   kind 'retryable'    transient network/protocol failure (retry, possibly other source)
//   kind 'unavailable'  this source cannot serve the file (404, rejected redirect, ...)
//   kind 'unauthorized' this source requires credentials (401/403 at the origin)
//   kind 'changed'      the source advertises different bytes (size/etag mismatch)
//   kind 'fatal'        local failure (disk full, unwritable, hasher failure)
// Bytes are written only after the response passed all header checks, and the
// shared `state.offset` advances only after a chunk was fully written and hashed.
import { abortError, localModelError, toLocalModelError, writeAll } from "./download-common.mjs";

export class TransferError extends Error {
  constructor(kind, code, detail, cause) {
    super(`${code}: ${detail}`);
    this.kind = kind;
    this.code = code;
    this.detail = String(detail).slice(0, 300);
    if (cause) this.cause = cause;
  }
}

const UNAVAILABLE_HTTP_CODES = new Set([
  "HTTP_URL_REJECTED",
  "HTTP_REDIRECT_REJECTED",
  "HTTP_REDIRECT_INVALID",
  "HTTP_TOO_MANY_REDIRECTS",
  "HTTP_HEADERS_TOO_LARGE",
]);

export function classifyRequestError(error, signal) {
  if (signal?.aborted || error?.name === "AbortError") return abortError();
  if (error instanceof TransferError) return error;
  if (UNAVAILABLE_HTTP_CODES.has(error?.code)) {
    return new TransferError("unavailable", "LOCAL_MODEL_SOURCE_UNAVAILABLE", error.code, error);
  }
  return new TransferError("retryable", "LOCAL_MODEL_SOURCE_UNAVAILABLE", error?.code ?? "network", error);
}

function parseContentRange(value) {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(value ?? "").trim());
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === "*" ? null : Number(match[3]),
  };
}

/** Validates status and range headers for a transfer starting at `offset`. */
export function checkRangeResponse(response, { offset, size }) {
  const { status } = response;
  if (status === 404 || status === 410) {
    throw new TransferError("unavailable", "LOCAL_MODEL_SOURCE_UNAVAILABLE", `http-${status}`);
  }
  if ((status === 401 || status === 403) && response.redirects.length === 0) {
    throw new TransferError("unauthorized", "LOCAL_MODEL_SOURCE_UNAUTHORIZED", `http-${status}`);
  }
  if (status === 200) {
    if (offset !== 0) throw new TransferError("retryable", "LOCAL_MODEL_SOURCE_UNAVAILABLE", "range-ignored");
    const length = response.headers["content-length"];
    if (length != null && length !== "" && Number(length) !== size) {
      throw new TransferError("changed", "LOCAL_MODEL_SOURCE_CHANGED", "content-length");
    }
    return;
  }
  if (status === 206) {
    const range = parseContentRange(response.headers["content-range"]);
    if (!range || range.start !== offset || range.end < range.start) {
      throw new TransferError("retryable", "LOCAL_MODEL_SOURCE_UNAVAILABLE", "content-range");
    }
    if ((range.total !== null && range.total !== size) || range.end >= size) {
      throw new TransferError("changed", "LOCAL_MODEL_SOURCE_CHANGED", "content-range-total");
    }
    return;
  }
  throw new TransferError("retryable", "LOCAL_MODEL_SOURCE_UNAVAILABLE", `http-${status}`);
}

/**
 * Performs one request from `state.offset` to the end of the file.
 * @param {object} options
 * @param {object} options.http          client from createHttpClient
 * @param {string} options.url           resolve URL (re-requested on every attempt)
 * @param {Function} options.allowRedirect
 * @param {object} options.handle        writable FileHandle of the owned .part file
 * @param {object} options.hasher        incremental hasher whose state equals bytes [0, offset)
 * @param {{offset:number}} options.state shared progress; advanced per written chunk
 * @param {number} options.size          expected total size
 * @param {Function} [options.checkHeaders] (headers) → void for every redirect hop (before it
 *                    is followed) and the final response; may throw TransferError
 * @param {Function} [options.onChunk]   async (length) → void after each chunk
 */
export async function transferRange({
  http,
  url,
  allowRedirect,
  handle,
  hasher,
  state,
  size,
  signal,
  timeoutMs = 30_000,
  idleTimeoutMs = 60_000,
  checkHeaders,
  onChunk,
}) {
  if (state.offset >= size) return;
  const headers = state.offset > 0 ? { range: `bytes=${state.offset}-` } : {};
  let response;
  try {
    response = await http.fetchFollowing(url, {
      headers,
      allowRedirect,
      inspectRedirect: checkHeaders ? (hop) => checkHeaders(hop.headers) : undefined,
      timeoutMs,
      idleTimeoutMs,
      signal,
    });
  } catch (error) {
    throw classifyRequestError(error, signal);
  }
  try {
    checkHeaders?.(response.headers);
    checkRangeResponse(response, { offset: state.offset, size });
    try {
      for await (const chunk of response.body) {
        if (signal?.aborted) throw abortError();
        if (chunk.length === 0) continue;
        if (chunk.length > size - state.offset) {
          throw new TransferError("changed", "LOCAL_MODEL_SOURCE_CHANGED", "overlong-body");
        }
        try {
          await writeAll(handle, chunk, state.offset);
          await hasher.update(chunk);
        } catch (error) {
          if (signal?.aborted || error?.name === "AbortError") throw abortError();
          const coded = toLocalModelError(error, "LOCAL_MODEL_DIRECTORY_UNWRITABLE");
          throw new TransferError("fatal", coded.code, coded.detail ?? "write", error);
        }
        state.offset += chunk.length;
        await onChunk?.(chunk.length);
      }
    } catch (error) {
      throw classifyRequestError(error, signal);
    }
    if (state.offset < size) {
      throw new TransferError("retryable", "LOCAL_MODEL_SOURCE_UNAVAILABLE", "short-body");
    }
  } finally {
    response.abort();
  }
}

/**
 * Hugging Face identity check for one header map (a redirect hop or the final response):
 * X-Linked-Etag (quotes stripped) must equal sha256, X-Linked-Size must equal size, and
 * X-Repo-Commit must equal a pinned 40-hex revision when both are present.
 */
export function huggingfaceHeaderCheck({ sha256, size, revision }) {
  const pinnedCommit = /^[0-9a-f]{40}$/.test(revision ?? "") ? revision : null;
  return (headers) => {
    const etag = String(headers["x-linked-etag"] ?? "").trim().replace(/^W\//, "").replace(/^"|"$/g, "").toLowerCase();
    if (etag && etag !== sha256) {
      throw new TransferError("changed", "LOCAL_MODEL_SOURCE_CHANGED", "x-linked-etag");
    }
    const linkedSize = headers["x-linked-size"];
    if (linkedSize != null && linkedSize !== "" && Number(linkedSize) !== size) {
      throw new TransferError("changed", "LOCAL_MODEL_SOURCE_CHANGED", "x-linked-size");
    }
    const commit = headers["x-repo-commit"]?.trim().toLowerCase();
    if (pinnedCommit && commit && commit !== pinnedCommit) {
      throw new TransferError("changed", "LOCAL_MODEL_SOURCE_CHANGED", "x-repo-commit");
    }
  };
}

export function transferErrorToLocal(error) {
  if (error instanceof TransferError) return localModelError(error.code, error.detail);
  return toLocalModelError(error);
}
