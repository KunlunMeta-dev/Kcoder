// Fixed-port loopback endpoint for the `kcoder-local` Provider (design §4.4, brief Q1/Q2/Q10).
// - Listens only on 127.0.0.1:<port>; Host must be `127.0.0.1:<port>` or `localhost:<port>`.
// - No Access-Control-* headers ever; requests carrying an Origin header are rejected.
// - Only GET /v1/models and POST /v1/chat/completions; everything else is 404.
// - No client Authorization check (Q2); the client header is never forwarded and the
//   per-launch internal key is added towards llama-server.
// - The request path performs no filesystem I/O: this module imports only the HTTP module.
import * as nodeHttp from 'node:http';

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;
const FORWARDED_RESPONSE_HEADERS = new Set(['content-type', 'content-length', 'cache-control', 'content-encoding', 'x-request-id']);
const MEDIA_CONTAINER_KEYS = ['image_url', 'input_image', 'video_url', 'input_video', 'audio_url', 'input_audio', 'file', 'input_file'];
const MEDIA_URL_KEYS = ['url', 'image_url', 'video_url', 'audio_url', 'file_url'];
const URL_SCHEME = /^\s*[A-Za-z][A-Za-z0-9+.-]*:/;

function isDataUri(value) {
  return typeof value === 'string' && /^\s*data:/i.test(value);
}

/** Returns a short reason when any media part references a non-`data:` URL, else null. */
export function findRejectedMedia(messages) {
  if (!Array.isArray(messages)) return null;
  for (const message of messages) {
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object' || part.type === 'text') continue;
      const candidates = [];
      if (typeof part.url === 'string') candidates.push(part.url);
      for (const key of MEDIA_CONTAINER_KEYS) {
        const value = part[key];
        if (typeof value === 'string') {
          // input_audio as a bare base64 string is data; anything with a scheme is a URL.
          if (key !== 'input_audio' || URL_SCHEME.test(value)) candidates.push(value);
        } else if (value && typeof value === 'object') {
          for (const urlKey of MEDIA_URL_KEYS) if (typeof value[urlKey] === 'string') candidates.push(value[urlKey]);
          if (typeof value.data === 'string' && URL_SCHEME.test(value.data)) candidates.push(value.data);
          if (typeof value.file_data === 'string' && URL_SCHEME.test(value.file_data)) candidates.push(value.file_data);
        }
      }
      for (const candidate of candidates) {
        if (!isDataUri(candidate)) return `${String(part.type ?? 'media').slice(0, 32)} must use a data: URI`;
      }
    }
  }
  return null;
}

function errorPayload(code, message, type = 'invalid_request_error', extra = {}) {
  return { error: { message, type, code, ...extra } };
}

function sendJson(res, status, payload, { close = false } = {}) {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload));
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (close) headers.connection = 'close';
  res.writeHead(status, headers);
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) { finish({ tooLarge: true }); req.pause(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ body: Buffer.concat(chunks, size) }));
    req.on('error', () => finish({ failed: true }));
    req.on('close', () => finish({ failed: true }));
  });
}

function filterResponseHeaders(headers) {
  const result = { 'x-content-type-options': 'nosniff' };
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (FORWARDED_RESPONSE_HEADERS.has(lower) && value !== undefined) result[lower] = value;
  }
  return result;
}

function waitWithin(promise, ms) {
  let timer;
  return Promise.race([
    promise.then(() => true),
    new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); timer.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
}

function loadFailurePayload(error) {
  const code = typeof error?.code === 'string' ? error.code : 'LOCAL_MODEL_START_FAILED';
  const detail = typeof error?.detail === 'string' ? error.detail : null;
  if (code === 'LOCAL_MODEL_BUSY') {
    return [503, errorPayload('local_model_busy', 'The local model is busy; try again later.', 'server_error', { kcoder_code: code, kcoder_detail: detail })];
  }
  return [503, errorPayload('local_model_load_failed', `The local model could not be loaded (${code}).`, 'server_error', {
    kcoder_code: code, kcoder_detail: detail, kcoder_action: error?.action ?? null,
  })];
}

/**
 * Creates the proxy. `resolveModel(id)` → `{ state: 'ok' } | { state: 'unknown' } |
 * { state: 'unavailable', error: { code, detail, action } }` (synchronous, from memory);
 * `listModels()` → `[{ id, contextTokens, capabilities }]` (synchronous, from memory).
 */
export function createEndpointProxy({
  port, scheduler, resolveModel, listModels, maxBodyBytes = DEFAULT_MAX_BODY_BYTES, http = nodeHttp,
  upstreamHttp = http, log = () => {}, requestTimeoutMs = 120_000,
} = {}) {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new TypeError('port must be 0..65535');
  if (!scheduler || typeof resolveModel !== 'function' || typeof listModels !== 'function') {
    throw new TypeError('scheduler, resolveModel and listModels are required');
  }
  let server = null;
  let boundPort = null;
  let stopping = false;
  const active = new Set();

  const record = (event, fields) => {
    try { log({ event, ...fields }); } catch {}
  };

  function hostAllowed(host) {
    if (typeof host !== 'string' || boundPort === null) return false;
    const value = host.toLowerCase();
    return value === `127.0.0.1:${boundPort}` || value === `localhost:${boundPort}`;
  }

  function handleModels(res) {
    let models;
    try { models = listModels(); } catch { models = []; }
    const data = (Array.isArray(models) ? models : []).map(model => ({
      id: model.id,
      object: 'model',
      owned_by: 'kcoder-local',
      meta: { n_ctx: model.contextTokens ?? null },
    }));
    sendJson(res, 200, { object: 'list', data });
  }

  async function handleChat(req, res) {
    const contentType = req.headers['content-type'];
    if (typeof contentType !== 'string' || !/^application\/json\s*(;|$)/i.test(contentType)) {
      return sendJson(res, 415, errorPayload('local_model_unsupported_media_type', 'Content-Type must be application/json.'), { close: true });
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      return sendJson(res, 413, errorPayload('local_model_request_too_large', 'Request body is too large.'), { close: true });
    }
    const read = await readBody(req, maxBodyBytes);
    if (read.tooLarge) return sendJson(res, 413, errorPayload('local_model_request_too_large', 'Request body is too large.'), { close: true });
    if (read.failed) return undefined;
    let parsed;
    try { parsed = JSON.parse(read.body.toString('utf8')); } catch {
      return sendJson(res, 400, errorPayload('local_model_invalid_json', 'Request body is not valid JSON.'));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.model !== 'string' || !parsed.model) {
      return sendJson(res, 400, errorPayload('local_model_missing_model', 'Request must name a model.'));
    }
    const modelId = parsed.model;
    let resolved;
    try { resolved = resolveModel(modelId); } catch { resolved = { state: 'unknown' }; }
    if (resolved?.state === 'unknown' || !resolved) {
      return sendJson(res, 404, errorPayload('local_model_unknown', 'This model is not registered in KCoder local models.'));
    }
    if (resolved.state === 'unavailable') {
      const error = resolved.error ?? {};
      return sendJson(res, 409, errorPayload('local_model_unavailable', `The local model is unavailable (${error.code ?? 'unknown'}).`, 'invalid_request_error', {
        kcoder_code: error.code ?? null, kcoder_detail: error.detail ?? null, kcoder_action: error.action ?? null,
      }));
    }
    if (resolved.state !== 'ok') return sendJson(res, 404, errorPayload('local_model_unknown', 'This model is not registered in KCoder local models.'));
    const rejectedMedia = findRejectedMedia(parsed.messages);
    if (rejectedMedia) return sendJson(res, 400, errorPayload('local_model_media_url_rejected', `Media URLs are not accepted: ${rejectedMedia}.`));

    const clientGone = new AbortController();
    res.once('close', () => { if (!res.writableFinished) clientGone.abort(); });
    let lease;
    try {
      // While the model loads no response headers are sent; the TCP connection stays open.
      lease = await scheduler.acquire(modelId, { signal: clientGone.signal });
    } catch (error) {
      if (clientGone.signal.aborted) return undefined;
      const [status, payload] = loadFailurePayload(error);
      record('local-model-proxy-load-failed', { model: modelId, code: payload.error.kcoder_code });
      return sendJson(res, status, payload);
    }
    let released = false;
    const release = () => { if (!released) { released = true; lease.release(); } };
    if (clientGone.signal.aborted || res.destroyed) { release(); return undefined; }
    res.once('close', release);
    forward({ res, lease, body: read.body, accept: req.headers.accept, clientGone, release, modelId });
    return undefined;
  }

  function forward({ res, lease, body, accept, clientGone, release, modelId }) {
    const headers = {
      host: `127.0.0.1:${lease.port}`,
      'content-type': 'application/json',
      'content-length': String(body.length),
      authorization: `Bearer ${lease.internalKey}`,
    };
    if (typeof accept === 'string' && accept.length <= 256) headers.accept = accept;
    const upstream = upstreamHttp.request({
      host: '127.0.0.1', port: lease.port, method: 'POST', path: '/v1/chat/completions', headers, agent: false,
    });
    const leaseEnded = () => upstream.destroy(new Error(`lease ${lease.signal.reason?.detail ?? 'ended'}`));
    lease.signal?.addEventListener('abort', leaseEnded, { once: true });
    const cleanup = () => lease.signal?.removeEventListener('abort', leaseEnded);
    // The instance may have ended between acquire and forward.
    if (lease.signal?.aborted) queueMicrotask(leaseEnded);
    clientGone.signal.addEventListener('abort', () => upstream.destroy(new Error('client disconnected')), { once: true });
    upstream.on('response', upstreamResponse => {
      if (res.destroyed) { upstreamResponse.destroy(); return; }
      res.writeHead(upstreamResponse.statusCode ?? 502, filterResponseHeaders(upstreamResponse.headers));
      // pipe() applies backpressure in both directions for SSE streams.
      upstreamResponse.pipe(res);
      upstreamResponse.on('error', () => res.destroy());
      upstreamResponse.on('close', () => {
        cleanup();
        // A crash mid-stream leaves the body incomplete; end the client stream abruptly.
        if (!upstreamResponse.complete) res.destroy();
      });
      record('local-model-proxy-forward', { model: modelId, status: upstreamResponse.statusCode ?? null });
    });
    upstream.on('error', () => {
      cleanup();
      if (clientGone.signal.aborted) { release(); return; }
      if (res.headersSent) { res.destroy(); return; }
      const reason = lease.signal?.reason?.detail;
      if (reason === 'stopped') {
        sendJson(res, 503, errorPayload('local_model_stopped', 'The local model was stopped.', 'server_error'));
      } else {
        sendJson(res, 502, errorPayload('local_model_crashed', 'The local model process ended unexpectedly.', 'server_error'));
      }
    });
    upstream.end(body);
  }

  function onRequest(req, res) {
    active.add(res);
    res.once('close', () => active.delete(res));
    if (stopping) return sendJson(res, 503, errorPayload('local_model_endpoint_stopping', 'The local model endpoint is stopping.', 'server_error'), { close: true });
    if (!hostAllowed(req.headers.host)) {
      return sendJson(res, 403, errorPayload('local_model_host_rejected', 'Host header is not allowed.'), { close: true });
    }
    if (req.headers.origin !== undefined) {
      return sendJson(res, 403, errorPayload('local_model_origin_rejected', 'Browser origins are not allowed.'), { close: true });
    }
    const path = String(req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/v1/models') return handleModels(res);
    if (req.method === 'POST' && path === '/v1/chat/completions') {
      handleChat(req, res).catch(() => sendJson(res, 500, errorPayload('local_model_proxy_error', 'Internal proxy error.', 'server_error')));
      return undefined;
    }
    return sendJson(res, 404, errorPayload('local_model_route_not_found', 'Not found.', 'not_found_error'), { close: true });
  }

  return {
    start() {
      if (server) return Promise.resolve({ port: boundPort });
      stopping = false;
      const created = http.createServer(onRequest);
      created.requestTimeout = requestTimeoutMs;
      created.headersTimeout = Math.min(60_000, requestTimeoutMs);
      created.timeout = 0;
      return new Promise((resolve, reject) => {
        const onError = error => {
          created.off('listening', onListening);
          const failure = new Error(`LOCAL_MODEL_ENDPOINT_UNAVAILABLE: ${error?.code ?? 'listen failed'}`, { cause: error });
          failure.code = 'LOCAL_MODEL_ENDPOINT_UNAVAILABLE';
          failure.detail = error?.code ?? null;
          reject(failure);
        };
        const onListening = () => {
          created.off('error', onError);
          server = created;
          boundPort = created.address().port;
          resolve({ port: boundPort });
        };
        created.once('error', onError);
        created.once('listening', onListening);
        created.listen(port, '127.0.0.1');
      });
    },
    async stop({ drainMs = 3_000 } = {}) {
      if (!server) return { confirmed: true, drained: true };
      const current = server;
      stopping = true;
      const closed = new Promise(resolve => current.close(() => resolve()));
      current.closeIdleConnections?.();
      const drained = await waitWithin((async () => {
        while (active.size > 0) await new Promise(resolve => setTimeout(resolve, 25));
      })(), drainMs);
      if (!drained) {
        for (const res of [...active]) {
          if (!res.headersSent) sendJson(res, 503, errorPayload('local_model_endpoint_stopping', 'The local model endpoint is stopping.', 'server_error'), { close: true });
          res.destroy();
        }
        current.closeAllConnections?.();
      }
      const confirmed = await waitWithin(closed, 2_000);
      server = null;
      boundPort = null;
      return { confirmed, drained };
    },
    address() {
      return boundPort === null ? null : { host: '127.0.0.1', port: boundPort };
    },
  };
}
