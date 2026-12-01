// Credential-free HTTP client for model/runtime downloads and source metadata.
//
// createHttpClient({ transport }) → {
//   request(url, { method = 'GET', headers, signal, timeoutMs, idleTimeoutMs })
//     → Promise<{ status, headers /* lower-case map */, url, body: AsyncIterable<Buffer>, abort() }>
//     Never follows redirects. timeoutMs bounds time-to-headers; idleTimeoutMs bounds the
//     gap between body chunks. https only (plain http only for 127.0.0.1 when the node
//     transport is created with allowHttpLoopbackForTests). Rejects userinfo URLs, caps
//     response headers at 64 KiB and refuses Cookie/Authorization request headers.
//   fetchFollowing(url, { allowRedirect(fromUrl, toUrl) → boolean, inspectRedirect(hop)?, maxRedirects = 5, ...request })
//     → Promise<response & { redirects: [{ url, status, headers }], firstHop }>
//     inspectRedirect may throw to stop before the redirect target is requested.
//     Follows 301/302/303/307/308 only when allowRedirect approves; each hop's headers are
//     retained (Hugging Face puts X-Linked-Etag/X-Linked-Size/X-Repo-Commit on the 302).
// }
// Transports: electronNetTransport({ net, session }) for production (dedicated partition,
// no cookies, manual redirects, no cache) and nodeTransport({ allowHttpLoopbackForTests })
// for tests and non-Electron hosts. Errors carry `code`: HTTP_TIMEOUT, HTTP_IDLE_TIMEOUT,
// HTTP_NETWORK, HTTP_URL_REJECTED, HTTP_REDIRECT_REJECTED, HTTP_REDIRECT_INVALID,
// HTTP_TOO_MANY_REDIRECTS, HTTP_HEADERS_TOO_LARGE, HTTP_BODY_TOO_LARGE, or ABORT_ERR.
import http from "node:http";
import https from "node:https";

export const MAX_HEADER_BYTES = 64 * 1024;
const MAX_URL_LENGTH = 8192;
const MAX_HEADER_VALUE = 8192;
const USER_AGENT = "KCoder-LocalModels/1";
const FORBIDDEN_REQUEST_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "user-agent",
  "accept-encoding",
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PUSH_HIGH_WATER = 8 * 1024 * 1024;

export function httpError(code, message, extra = {}) {
  return Object.assign(new Error(`${code}: ${message}`), { code, ...extra });
}

function abortError() {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

export function isRetryableHttpError(error) {
  return ["HTTP_TIMEOUT", "HTTP_IDLE_TIMEOUT", "HTTP_NETWORK"].includes(error?.code);
}

/** Validates and normalizes a request URL; returns the href without fragment. */
export function validateRequestUrl(value, { allowHttpLoopback = false } = {}) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL_LENGTH) {
    throw httpError("HTTP_URL_REJECTED", "invalid url");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw httpError("HTTP_URL_REJECTED", "invalid url");
  }
  if (url.username || url.password) throw httpError("HTTP_URL_REJECTED", "credentials in url");
  const loopbackHttp = url.protocol === "http:" && allowHttpLoopback && url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !loopbackHttp) throw httpError("HTTP_URL_REJECTED", `protocol ${url.protocol}`);
  url.hash = "";
  return url.href;
}

function normalizeHeaders(raw) {
  const headers = Object.create(null);
  let size = 0;
  for (const [name, value] of Object.entries(raw ?? {})) {
    const key = name.toLowerCase();
    if (key === "set-cookie") continue;
    const text = Array.isArray(value) ? value.join(", ") : String(value ?? "");
    size += key.length + text.length + 4;
    headers[key] = text;
  }
  return { headers, size };
}

function validateRequestHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = String(name).toLowerCase();
    if (!/^[a-z0-9-]{1,64}$/.test(key) || FORBIDDEN_REQUEST_HEADERS.has(key)) {
      throw httpError("HTTP_URL_REJECTED", `request header ${key} not allowed`);
    }
    const text = String(value);
    if (text.length > MAX_HEADER_VALUE || /[\r\n\0]/.test(text)) throw httpError("HTTP_URL_REJECTED", `header ${key}`);
    out[key] = text;
  }
  return out;
}

const EMPTY_BODY = { async *[Symbol.asyncIterator]() {} };

/** Event-driven source → async iterable with pause/resume backpressure. */
function createPushBody({ pause, resume }) {
  const chunks = [];
  let queued = 0;
  let ended = false;
  let failure = null;
  let waiter = null;
  let paused = false;
  const wake = () => {
    const current = waiter;
    waiter = null;
    current?.();
  };
  return {
    push(chunk) {
      if (ended || failure) return;
      chunks.push(chunk);
      queued += chunk.length;
      if (queued > PUSH_HIGH_WATER && !paused) {
        paused = true;
        pause?.();
      }
      wake();
    },
    end() {
      ended = true;
      wake();
    },
    error(error) {
      if (ended || failure) return;
      failure = error;
      wake();
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (chunks.length) {
          const chunk = chunks.shift();
          queued -= chunk.length;
          if (paused && queued < PUSH_HIGH_WATER / 2) {
            paused = false;
            resume?.();
          }
          yield chunk;
          continue;
        }
        if (failure) throw failure;
        if (ended) return;
        await new Promise((resolve) => {
          waiter = resolve;
        });
      }
    },
  };
}

/** Production transport over Electron `net` on an isolated, cookie-less session partition. */
export function electronNetTransport({ net, session }) {
  if (!net?.request) throw new TypeError("electronNetTransport requires Electron net");
  return {
    allowHttpLoopback: false,
    request({ url, method, headers, signal }) {
      return new Promise((resolve, reject) => {
        let settled = false;
        let response = null;
        const request = net.request({
          url,
          method,
          session,
          useSessionCookies: false,
          credentials: "omit",
          redirect: "manual",
          cache: "no-store",
        });
        const body = createPushBody({ pause: () => response?.pause?.(), resume: () => response?.resume?.() });
        const abort = () => {
          try {
            request.abort();
          } catch {
            // already finished
          }
        };
        const fail = (error) => {
          if (!settled) {
            settled = true;
            reject(error);
          } else {
            body.error(error);
          }
        };
        try {
          request.setHeader("User-Agent", USER_AGENT);
          for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
        } catch (error) {
          abort();
          reject(httpError("HTTP_URL_REJECTED", error?.message ?? "header"));
          return;
        }
        try {
          // Ask for identity bytes so Range offsets and sizes match the file.
          request.setHeader("Accept-Encoding", "identity");
        } catch {
          // Chromium may own this header; content-encoded bodies then fail sha256.
        }
        // Never answer HTTP or proxy authentication challenges with credentials.
        request.on("login", (_authInfo, callback) => callback());
        request.on("redirect", (statusCode, _method, redirectUrl, responseHeaders) => {
          if (settled) return;
          settled = true;
          const { headers: normalized, size } = normalizeHeaders(responseHeaders);
          normalized.location = redirectUrl;
          abort();
          resolve({ status: statusCode, headers: normalized, headerBytes: size, body: EMPTY_BODY, abort() {} });
        });
        request.on("response", (incoming) => {
          if (settled) {
            abort();
            return;
          }
          settled = true;
          response = incoming;
          incoming.on("data", (chunk) => body.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          incoming.on("end", () => body.end());
          incoming.on("error", (error) => body.error(httpError("HTTP_NETWORK", error?.message ?? "response error")));
          incoming.on("aborted", () => body.error(httpError("HTTP_NETWORK", "response aborted")));
          const { headers: normalized, size } = normalizeHeaders(incoming.headers);
          resolve({ status: incoming.statusCode, headers: normalized, headerBytes: size, body, abort });
        });
        request.on("error", (error) => fail(httpError("HTTP_NETWORK", error?.message ?? "request error")));
        request.on("abort", () => fail(abortError()));
        if (signal) {
          if (signal.aborted) {
            abort();
            fail(abortError());
            return;
          }
          signal.addEventListener("abort", () => {
            abort();
            fail(abortError());
          }, { once: true });
        }
        request.end();
      });
    },
  };
}

/** node:http(s) transport; plain http is allowed only for 127.0.0.1 with the test flag. */
export function nodeTransport({ allowHttpLoopbackForTests = false } = {}) {
  return {
    allowHttpLoopback: allowHttpLoopbackForTests === true,
    request({ url, method, headers, signal }) {
      return new Promise((resolve, reject) => {
        const target = new URL(url);
        const isHttp = target.protocol === "http:";
        if (isHttp && !(allowHttpLoopbackForTests === true && target.hostname === "127.0.0.1")) {
          reject(httpError("HTTP_URL_REJECTED", "plain http"));
          return;
        }
        const module = isHttp ? http : https;
        let settled = false;
        const request = module.request(target, {
          method,
          headers: { ...headers, "user-agent": USER_AGENT, "accept-encoding": "identity" },
          agent: false,
          maxHeaderSize: MAX_HEADER_BYTES,
          signal,
        });
        request.on("response", (incoming) => {
          settled = true;
          const { headers: normalized, size } = normalizeHeaders(incoming.headers);
          const body = {
            async *[Symbol.asyncIterator]() {
              try {
                for await (const chunk of incoming) yield chunk;
              } catch (error) {
                if (signal?.aborted) throw abortError();
                throw httpError("HTTP_NETWORK", error?.message ?? "response error");
              }
              if (!incoming.complete) throw httpError("HTTP_NETWORK", "response ended early");
            },
          };
          resolve({
            status: incoming.statusCode,
            headers: normalized,
            headerBytes: size,
            body,
            abort: () => request.destroy(),
          });
        });
        request.on("error", (error) => {
          if (settled) return;
          settled = true;
          if (signal?.aborted || error?.name === "AbortError") reject(abortError());
          else if (error?.code === "HPE_HEADER_OVERFLOW") reject(httpError("HTTP_HEADERS_TOO_LARGE", "headers"));
          else reject(httpError("HTTP_NETWORK", error?.code ?? error?.message ?? "request error"));
        });
        request.end();
      });
    },
  };
}

export function createHttpClient({ transport }) {
  if (!transport?.request) throw new TypeError("createHttpClient requires a transport");
  const allowHttpLoopback = transport.allowHttpLoopback === true;

  async function request(url, { method = "GET", headers = {}, signal, timeoutMs = 30_000, idleTimeoutMs = 60_000 } = {}) {
    const href = validateRequestUrl(url, { allowHttpLoopback });
    if (method !== "GET" && method !== "HEAD") throw httpError("HTTP_URL_REJECTED", `method ${method}`);
    const requestHeaders = validateRequestHeaders(headers);
    if (signal?.aborted) throw abortError();
    const controller = new AbortController();
    let reason = null;
    const onExternalAbort = () => {
      reason = abortError();
      controller.abort();
    };
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    const headerTimer = setTimeout(() => {
      reason = httpError("HTTP_TIMEOUT", `no response headers within ${timeoutMs} ms`);
      controller.abort();
    }, timeoutMs);
    let raw;
    try {
      raw = await transport.request({ url: href, method, headers: requestHeaders, signal: controller.signal });
    } catch (error) {
      signal?.removeEventListener("abort", onExternalAbort);
      if (reason) throw reason;
      throw error?.code ? error : httpError("HTTP_NETWORK", error?.message ?? "request failed");
    } finally {
      clearTimeout(headerTimer);
    }
    const headerBytes = raw.headerBytes ?? normalizeHeaders(raw.headers).size;
    const abort = () => {
      try {
        raw.abort();
      } catch {
        // already closed
      }
    };
    if (headerBytes > MAX_HEADER_BYTES) {
      abort();
      signal?.removeEventListener("abort", onExternalAbort);
      throw httpError("HTTP_HEADERS_TOO_LARGE", "headers");
    }
    const body = {
      async *[Symbol.asyncIterator]() {
        const iterator = raw.body[Symbol.asyncIterator]();
        let completed = false;
        const aborted = new Promise((_, reject) => {
          const onAbort = () => reject(reason ?? abortError());
          if (controller.signal.aborted) onAbort();
          else controller.signal.addEventListener("abort", onAbort, { once: true });
        });
        aborted.catch(() => {});
        try {
          while (true) {
            let idleTimer;
            const next = iterator.next();
            next.catch(() => {});
            const idle = new Promise((_, reject) => {
              idleTimer = setTimeout(() => {
                reason = httpError("HTTP_IDLE_TIMEOUT", `no data within ${idleTimeoutMs} ms`);
                controller.abort();
                abort();
                reject(reason);
              }, idleTimeoutMs);
            });
            idle.catch(() => {});
            let step;
            try {
              step = await Promise.race([next, idle, aborted]);
            } catch (error) {
              throw reason ?? error;
            } finally {
              clearTimeout(idleTimer);
            }
            if (step.done) {
              completed = true;
              return;
            }
            yield Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value);
          }
        } finally {
          signal?.removeEventListener("abort", onExternalAbort);
          if (!completed) abort();
          iterator.return?.().catch?.(() => {});
        }
      },
    };
    return {
      status: raw.status,
      headers: raw.headers,
      url: href,
      body,
      abort() {
        signal?.removeEventListener("abort", onExternalAbort);
        abort();
      },
    };
  }

  async function fetchFollowing(url, { allowRedirect, inspectRedirect, maxRedirects = 5, ...options } = {}) {
    const redirects = [];
    let current = url;
    while (true) {
      const response = await request(current, options);
      if (!REDIRECT_STATUSES.has(response.status)) {
        return { ...response, redirects, firstHop: redirects[0] ?? null };
      }
      response.abort();
      const location = response.headers.location;
      if (!location) throw httpError("HTTP_REDIRECT_INVALID", "missing location");
      let next;
      try {
        next = new URL(location, current).href;
      } catch {
        throw httpError("HTTP_REDIRECT_INVALID", "bad location");
      }
      const hop = { url: current, status: response.status, headers: response.headers };
      // Lets callers reject a hop (e.g. a changed X-Linked-Etag) before the target is requested.
      inspectRedirect?.(hop);
      redirects.push(hop);
      if (redirects.length > maxRedirects) throw httpError("HTTP_TOO_MANY_REDIRECTS", String(maxRedirects));
      next = validateRequestUrl(next, { allowHttpLoopback });
      if (typeof allowRedirect !== "function" || !allowRedirect(current, next)) {
        throw httpError("HTTP_REDIRECT_REJECTED", new URL(next).host, { redirectHost: new URL(next).host });
      }
      current = next;
    }
  }

  return { request, fetchFollowing };
}

/** Reads a body fully up to maxBytes; throws HTTP_BODY_TOO_LARGE beyond it. */
export async function readBoundedBody(response, maxBytes) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw httpError("HTTP_BODY_TOO_LARGE", String(maxBytes));
      chunks.push(chunk);
    }
  } finally {
    response.abort();
  }
  return Buffer.concat(chunks, size);
}

export async function readBoundedJson(response, maxBytes) {
  const buffer = await readBoundedBody(response, maxBytes);
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw httpError("HTTP_BODY_INVALID", "json");
  }
}
