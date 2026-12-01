import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import * as http from 'node:http';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEndpointProxy, findRejectedMedia } from './endpoint-proxy.mjs';
import { startLlamaInstance } from './llama-instance.mjs';
import { localModelError } from './process-errors.mjs';
import { createModelScheduler } from './scheduler.mjs';
import { createFakeModel, fakeBuildLaunch, testSpawnOptions } from './test-support/fake-launch.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const KEY = 'internal-key-'.padEnd(43, 'x');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function hasCors(headers) {
  return Object.keys(headers).some(name => name.toLowerCase().startsWith('access-control-'));
}

function call(port, { method = 'GET', path = '/v1/models', headers = {}, body = null, host = `127.0.0.1:${port}`, onData = null } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path, headers: { host, ...headers }, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => { chunks.push(chunk); onData?.(chunk, request); });
      response.on('error', () => {});
      response.on('close', () => resolve({
        status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8'), complete: response.complete,
      }));
    });
    request.on('error', error => (error.code === 'ECONNRESET' && onData ? resolve({ aborted: true }) : reject(error)));
    request.end(body);
  });
}

function chatBody(extra = {}) {
  return JSON.stringify({ model: 'fake-model', stream: true, messages: [{ role: 'user', content: 'hi' }], ...extra });
}

const jsonHeaders = { 'content-type': 'application/json' };

async function startUpstream() {
  const events = [];
  const seen = [];
  const mode = { value: 'stream', delayMs: 10 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.on('close', () => events.push(res.writableFinished ? 'finished' : 'closed'));
      if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); res.end(); return; }
      if (mode.value === 'hold-headers') return;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*', 'x-request-id': 'r1' });
      const deltas = [{ content: 'Hel' }, { content: 'lo' }, { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }];
      for (const [index, delta] of deltas.entries()) {
        if (res.destroyed) return;
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
        if (mode.value === 'crash' && index === 0) { await sleep(20); res.socket.destroy(); return; }
        await sleep(mode.delayMs);
      }
      if (res.destroyed) return;
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port, events, seen, mode };
}

function stubScheduler(upstreamPort) {
  const calls = { acquire: 0, released: 0 };
  let failure = null;
  let controller = null;
  return {
    calls,
    fail: error => { failure = error; },
    endLease: reason => controller.abort(localModelError('LOCAL_MODEL_CRASHED', reason)),
    async acquire(modelId, { signal } = {}) {
      calls.acquire += 1;
      if (failure) throw failure;
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      controller = new AbortController();
      return { modelId, port: upstreamPort, internalKey: KEY, signal: controller.signal, crashed: new Promise(() => {}), release: () => { calls.released += 1; } };
    },
  };
}

async function setup({ maxBodyBytes } = {}) {
  const upstream = await startUpstream();
  const scheduler = stubScheduler(upstream.port);
  const counters = { listModels: 0, resolveModel: 0 };
  const models = new Map([
    ['fake-model', { state: 'ok' }],
    ['broken-model', { state: 'unavailable', error: { code: 'LOCAL_MODEL_FILE_MISSING', detail: 'model.gguf', action: 'relocate' } }],
  ]);
  const proxy = createEndpointProxy({
    port: 0, scheduler, maxBodyBytes,
    resolveModel: id => { counters.resolveModel += 1; return models.get(id) ?? { state: 'unknown' }; },
    listModels: () => { counters.listModels += 1; return [{ id: 'fake-model', contextTokens: 32768, capabilities: { text: true } }]; },
  });
  const { port } = await proxy.start();
  return {
    upstream, scheduler, counters, proxy, port,
    async close() { await proxy.stop({ drainMs: 200 }); upstream.server.closeAllConnections(); upstream.server.close(); },
  };
}

test('the proxy module performs no filesystem I/O: it imports only node:http', async () => {
  const source = await readFile(join(here, 'endpoint-proxy.mjs'), 'utf8');
  const imports = [...source.matchAll(/^import\s.+?from\s+['"]([^'"]+)['"]/gm)].map(match => match[1]);
  assert.deepEqual(imports, ['node:http']);
  assert.doesNotMatch(source, /node:fs|require\(\s*['"]fs['"]\s*\)|import\(\s*['"](?:node:)?fs/);
});

test('/v1/models lists registered models from memory without starting processes', async () => {
  const s = await setup();
  try {
    const response = await call(s.port);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.text), { object: 'list', data: [{ id: 'fake-model', object: 'model', owned_by: 'kcoder-local', meta: { n_ctx: 32768 } }] });
    assert.equal(s.scheduler.calls.acquire, 0);
    assert.equal(s.counters.listModels, 1);
    assert.equal(hasCors(response.headers), false);
    const viaLocalhost = await call(s.port, { host: `localhost:${s.port}` });
    assert.equal(viaLocalhost.status, 200);
  } finally {
    await s.close();
  }
});

test('Host validation rejects DNS-rebinding and foreign hosts; Origin is rejected; no CORS headers', async () => {
  const s = await setup();
  try {
    for (const host of [`evil.example:${s.port}`, `127.0.0.1:${s.port + 1}`, '127.0.0.1', `[::1]:${s.port}`, `localhost.evil.example:${s.port}`]) {
      const response = await call(s.port, { host });
      assert.equal(response.status, 403, host);
      assert.equal(JSON.parse(response.text).error.code, 'local_model_host_rejected');
      assert.equal(hasCors(response.headers), false);
    }
    const withOrigin = await call(s.port, { headers: { origin: 'https://evil.example' } });
    assert.equal(withOrigin.status, 403);
    assert.equal(hasCors(withOrigin.headers), false);
    assert.equal(s.counters.listModels, 0);
  } finally {
    await s.close();
  }
});

test('OPTIONS and every other route return 404 without CORS headers', async () => {
  const s = await setup();
  try {
    for (const [method, path] of [['OPTIONS', '/v1/chat/completions'], ['GET', '/v1/chat/completions'], ['GET', '/props'], ['GET', '/health'], ['POST', '/slots'], ['GET', '/'], ['POST', '/v1/models']]) {
      const response = await call(s.port, { method, path, headers: { 'access-control-request-method': 'POST' } });
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.equal(hasCors(response.headers), false);
    }
    assert.equal(s.scheduler.calls.acquire, 0);
  } finally {
    await s.close();
  }
});

test('request validation: content type, size, JSON, model, unknown and unavailable models', async () => {
  const s = await setup({ maxBodyBytes: 1024 });
  try {
    const post = (body, headers = jsonHeaders) => call(s.port, { method: 'POST', path: '/v1/chat/completions', headers, body });
    assert.equal((await post(chatBody(), { 'content-type': 'text/plain' })).status, 415);
    const tooLarge = await post(JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: 'x'.repeat(4096) }] }));
    assert.equal(tooLarge.status, 413);
    assert.equal((await post('{nope')).status, 400);
    assert.equal(JSON.parse((await post('{"messages":[]}')).text).error.code, 'local_model_missing_model');
    const unknown = await post(chatBody({ model: 'other' }));
    assert.equal(unknown.status, 404);
    assert.deepEqual(JSON.parse(unknown.text).error.code, 'local_model_unknown');
    assert.equal(JSON.parse(unknown.text).error.type, 'invalid_request_error');
    const unavailable = await post(chatBody({ model: 'broken-model' }));
    assert.equal(unavailable.status, 409);
    const error = JSON.parse(unavailable.text).error;
    assert.equal(error.code, 'local_model_unavailable');
    assert.equal(error.kcoder_code, 'LOCAL_MODEL_FILE_MISSING');
    assert.equal(error.kcoder_action, 'relocate');
    assert.equal(s.scheduler.calls.acquire, 0);
  } finally {
    await s.close();
  }
});

test('media parts must be data: URIs', async () => {
  const s = await setup();
  try {
    const image = url => chatBody({ messages: [{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url } }] }] });
    for (const url of ['http://169.254.169.254/latest', 'https://example.com/a.png', 'file:///etc/passwd', ' HTTP://x']) {
      const response = await call(s.port, { method: 'POST', path: '/v1/chat/completions', headers: jsonHeaders, body: image(url) });
      assert.equal(response.status, 400, url);
      assert.equal(JSON.parse(response.text).error.code, 'local_model_media_url_rejected');
    }
    assert.equal(s.scheduler.calls.acquire, 0);
    const ok = await call(s.port, { method: 'POST', path: '/v1/chat/completions', headers: jsonHeaders, body: image('data:image/png;base64,iVBORw0KGgo=') });
    assert.equal(ok.status, 200);
    assert.ok(findRejectedMedia([{ content: [{ type: 'input_audio', input_audio: { data: 'https://x/a.wav', format: 'wav' } }] }]));
    assert.equal(findRejectedMedia([{ content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }] }]), null);
    assert.ok(findRejectedMedia([{ content: [{ type: 'video_url', video_url: { url: 'https://x/v.mp4' } }] }]));
    assert.ok(findRejectedMedia([{ content: [{ type: 'input_video', input_video: 'https://x/v.mp4' }] }]));
  } finally {
    await s.close();
  }
});

test('SSE passes through with tool_calls, internal key replaces client Authorization, CORS stripped', async () => {
  const s = await setup();
  try {
    const body = chatBody();
    const response = await call(s.port, { method: 'POST', path: '/v1/chat/completions', headers: { ...jsonHeaders, authorization: 'Bearer client-secret', 'x-custom': 'leak' }, body });
    assert.equal(response.status, 200);
    assert.equal(response.complete, true);
    assert.match(response.headers['content-type'], /text\/event-stream/);
    assert.equal(response.headers['x-request-id'], 'r1');
    assert.equal(hasCors(response.headers), false);
    assert.match(response.text, /"tool_calls"/);
    assert.match(response.text, /data: \[DONE\]/);
    const [forwarded] = s.upstream.seen;
    assert.equal(forwarded.headers.authorization, `Bearer ${KEY}`);
    assert.equal(forwarded.headers['x-custom'], undefined);
    assert.equal(forwarded.body, body, 'body bytes are forwarded unchanged');
    await sleep(20);
    assert.equal(s.scheduler.calls.released, 1);
  } finally {
    await s.close();
  }
});

test('client abort cancels the upstream request and releases the lease once', async () => {
  const s = await setup();
  s.upstream.mode.delayMs = 500;
  try {
    const result = await call(s.port, {
      method: 'POST', path: '/v1/chat/completions', headers: jsonHeaders, body: chatBody(),
      onData: (_chunk, request) => request.destroy(),
    });
    assert.ok(result.aborted || result.complete === false);
    for (let index = 0; index < 50 && !s.upstream.events.includes('closed'); index += 1) await sleep(20);
    assert.deepEqual(s.upstream.events, ['closed']);
    await sleep(50);
    assert.equal(s.scheduler.calls.released, 1);
  } finally {
    await s.close();
  }
});

test('an upstream crash mid-stream ends the client stream abruptly', async () => {
  const s = await setup();
  s.upstream.mode.value = 'crash';
  try {
    const response = await call(s.port, { method: 'POST', path: '/v1/chat/completions', headers: jsonHeaders, body: chatBody() });
    assert.equal(response.status, 200);
    assert.equal(response.complete, false);
    assert.doesNotMatch(response.text, /\[DONE\]/);
    await sleep(20);
    assert.equal(s.scheduler.calls.released, 1);
  } finally {
    await s.close();
  }
});

test('a crash before response headers returns a 502 JSON error', async () => {
  const s = await setup();
  s.upstream.mode.value = 'hold-headers';
  try {
    const pending = call(s.port, { method: 'POST', path: '/v1/chat/completions', headers: jsonHeaders, body: chatBody() });
    for (let index = 0; index < 50 && s.upstream.seen.length === 0; index += 1) await sleep(20);
    s.scheduler.endLease('crashed');
    const response = await pending;
    assert.equal(response.status, 502);
    assert.equal(JSON.parse(response.text).error.code, 'local_model_crashed');
    assert.equal(hasCors(response.headers), false);
  } finally {
    await s.close();
  }
});

test('load failure returns 503 with the classified code before any headers', async () => {
  const s = await setup();
  s.scheduler.fail(localModelError('LOCAL_MODEL_GPU_OOM', 'cudaMalloc failed', { action: 'view-log' }));
  try {
    const response = await call(s.port, { method: 'POST', path: '/v1/chat/completions', headers: jsonHeaders, body: chatBody() });
    assert.equal(response.status, 503);
    const error = JSON.parse(response.text).error;
    assert.equal(error.code, 'local_model_load_failed');
    assert.equal(error.kcoder_code, 'LOCAL_MODEL_GPU_OOM');
    s.scheduler.fail(localModelError('LOCAL_MODEL_BUSY', 'queue'));
    const busy = await call(s.port, { method: 'POST', path: '/v1/chat/completions', headers: jsonHeaders, body: chatBody() });
    assert.equal(busy.status, 503);
    assert.equal(JSON.parse(busy.text).error.code, 'local_model_busy');
  } finally {
    await s.close();
  }
});

test('the proxy listens only on 127.0.0.1 and stop is confirmed', async () => {
  const s = await setup();
  assert.deepEqual(s.proxy.address(), { host: '127.0.0.1', port: s.port });
  await s.close();
  assert.equal(s.proxy.address(), null);
  await assert.rejects(call(s.port), /ECONNREFUSED/);
});

test('integration: JIT start of the fake llama-server, SSE tool_calls, crash mid-stream, no replay', async () => {
  const fixture = await createFakeModel({ control: { healthDelayMs: 300 } });
  const scheduler = createModelScheduler({
    idleUnloadMinutes: 0,
    prepareLaunch: async () => ({ launch: fixture.launch, expectedContextTokens: 8192, backend: 'cpu' }),
    startInstance: options => startLlamaInstance({
      ...options, buildLaunch: fakeBuildLaunch, spawnOptions: testSpawnOptions(fixture.statusDir),
      logsDir: fixture.logsDir, runDir: fixture.runDir, loadTimeoutMs: 20_000,
    }),
  });
  const proxy = createEndpointProxy({
    port: 0, scheduler,
    resolveModel: id => (id === 'fake-model' ? { state: 'ok' } : { state: 'unknown' }),
    listModels: () => [{ id: 'fake-model', contextTokens: 8192 }],
  });
  const { port } = await proxy.start();
  try {
    assert.equal(scheduler.status('fake-model').state, 'idle');
    const response = await call(port, { method: 'POST', path: '/v1/chat/completions', headers: { ...jsonHeaders, authorization: 'Bearer nope' }, body: chatBody() });
    assert.equal(response.status, 200);
    assert.match(response.text, /"tool_calls"/);
    assert.equal(hasCors(response.headers), false, 'llama-server CORS headers are stripped');
    assert.equal(scheduler.status('fake-model').state, 'ready');

    await scheduler.stop('fake-model');
    await fixture.setControl({ mode: 'crash-mid-stream', healthDelayMs: 100 });
    const crashed = await call(port, { method: 'POST', path: '/v1/chat/completions', headers: jsonHeaders, body: chatBody() });
    assert.equal(crashed.complete, false);
    for (let index = 0; index < 100 && scheduler.status('fake-model').state !== 'failed'; index += 1) await sleep(20);
    assert.equal(scheduler.status('fake-model').error.code, 'LOCAL_MODEL_CRASHED');
    const events = (await readFile(`${fixture.modelPath}.events.jsonl`, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(events.filter(event => event.event === 'chat').length, 2, 'the crashed request is not replayed');
  } finally {
    await proxy.stop({ drainMs: 200 });
    await scheduler.dispose({ graceMs: 1_000 });
    await rm(fixture.root, { recursive: true, force: true });
  }
});
