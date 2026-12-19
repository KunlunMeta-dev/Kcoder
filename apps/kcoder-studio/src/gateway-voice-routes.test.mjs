import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { requestBodyBytes } from './gateway-http-body.js';
import { createGatewayVoiceRoutes } from './gateway-voice-routes.mjs';

const recording = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]);
const mp3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64]);
const browserCookie = 'session=voice-test-browser';

function jsonResponse(response, status, payload, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  response.end(JSON.stringify(payload));
}

async function listener(t, handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, provider, options = {}) {
  const calls = [];
  const upstream = await listener(t, async (request, response) => {
    try {
      const bytes = await requestBodyBytes(request, 1024 * 1024);
      const call = { path: request.url, headers: request.headers, body: bytes };
      calls.push(call);
      await provider(call, response);
    } catch {
      response.destroy();
    }
  });
  const env = {
    KCODER_STUDIO_ASR_BASE_URL: upstream + '/v1/',
    KCODER_STUDIO_ASR_MODEL: 'test-asr',
    KCODER_STUDIO_ASR_API_KEY: 'test-asr-secret',
    KCODER_STUDIO_TTS_BASE_URL: upstream + '/tts-service/v1',
    KCODER_STUDIO_TTS_MODEL: 'test-tts',
    KCODER_STUDIO_TTS_VOICE: 'test-voice',
    KCODER_STUDIO_TTS_API_KEY: 'test-tts-secret',
    ...options.env,
  };
  const handle = createGatewayVoiceRoutes({
    authRequired: options.authRequired ?? true, env, jsonResponse, timeoutMs: options.timeoutMs, fetchImpl: options.fetchImpl,
    isAllowedOrigin: (origin, host) => origin === `http://${host}`,
  });
  const gateway = await listener(t, async (request, response) => {
    const authSession = request.headers.authorization === 'Bearer session-token'
      || request.headers.cookie === browserCookie ? {} : null;
    if (!await handle({ request, response, pathname: request.url, authSession })) response.writeHead(404).end();
  });
  const transmit = (method, headers, body, signal) => fetch(gateway + '/api/voice/transcribe', {
    method, headers: { cookie: browserCookie, origin: gateway, 'content-type': 'audio/webm; codecs=opus', ...headers },
    body, signal,
  });
  return {
    calls,
    gateway,
    asr: (body = recording, headers, signal) => transmit('POST', headers, body, signal),
    tts: (payload, headers) => fetch(gateway + '/api/voice/speech', {
      method: 'POST', headers: { cookie: browserCookie, origin: gateway, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    }),
  };
}

test('forwards separate ASR and TTS requests and returns just the typed result', async t => {
  const setup = await fixture(t, (call, response) => {
    if (call.path === '/v1/audio/transcriptions') {
      jsonResponse(response, 200, { text: ' 测试听写 ', internal: 'service metadata' });
    } else {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'x-private-service-info': 'hidden' });
      response.end(mp3);
    }
  });
  const capability = await fetch(setup.gateway + '/api/voice/capabilities', { headers: { cookie: browserCookie } });
  assert.deepEqual(await capability.json(), { asr: true, tts: true });
  assert.equal(capability.headers.get('cache-control'), 'no-store');
  assert.deepEqual(setup.calls, []);

  const asr = await setup.asr(recording, { 'x-kcoder-voice-language': 'zh-CN' });
  assert.equal(asr.status, 200);
  assert.deepEqual(await asr.json(), { text: '测试听写' });
  assert.equal(asr.headers.get('cache-control'), 'no-store');

  const tts = await setup.tts({ text: '朗读这段文字' });
  assert.equal(tts.status, 200);
  assert.equal(tts.headers.get('content-type'), 'audio/mpeg');
  assert.equal(tts.headers.get('cache-control'), 'no-store');
  assert.equal(tts.headers.get('x-private-service-info'), null);
  assert.deepEqual(Buffer.from(await tts.arrayBuffer()), mp3);

  const [transcription, speech] = setup.calls;
  assert.equal(transcription.path, '/v1/audio/transcriptions');
  assert.equal(transcription.headers.authorization, 'Bearer test-asr-secret');
  assert.equal(transcription.headers.cookie, undefined);
  const form = await new Request('http://example.test', {
    method: 'POST', headers: { 'content-type': transcription.headers['content-type'] }, body: transcription.body,
  }).formData();
  assert.equal(form.get('language'), 'zh');
  assert.equal(form.get('model'), 'test-asr');
  assert.equal(form.get('response_format'), 'json');
  assert.equal(form.get('file').name, 'recording.webm');
  assert.equal(form.get('file').type, 'audio/webm');
  assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), recording);
  assert.equal(speech.path, '/tts-service/v1/audio/speech');
  assert.equal(speech.headers.authorization, 'Bearer test-tts-secret');
  assert.deepEqual(JSON.parse(speech.body), {
    model: 'test-tts', voice: 'test-voice', input: '朗读这段文字', response_format: 'mp3',
  });
});

test('auth, origin, configuration, and upload checks run before contacting services', async t => {
  const setup = await fixture(t, (_, response) => response.end(), { env: { KCODER_STUDIO_TTS_VOICE: '' } });
  assert.equal((await fetch(setup.gateway + '/api/voice/capabilities')).status, 401);
  const unauthorizedOrigin = await fetch(setup.gateway + '/api/voice/capabilities', {
    headers: { cookie: browserCookie, origin: 'https://another-origin.test' },
  });
  assert.equal(unauthorizedOrigin.status, 403);
  const owned = { headers: { cookie: browserCookie } };
  assert.deepEqual(await (await fetch(setup.gateway + '/api/voice/capabilities', owned)).json(), { asr: true, tts: false });
  const off = await setup.tts({ text: 'Disabled' });
  assert.equal(off.status, 503);
  assert.deepEqual(await off.json(), { code: 'VOICE_UNAVAILABLE' });
  assert.equal((await setup.asr(recording, { origin: 'https://another-origin.test' })).status, 403);
  assert.equal((await fetch(setup.gateway + '/api/voice/transcribe', {
    method: 'POST', headers: { ...owned.headers, 'content-type': 'audio/webm' }, body: recording,
  })).status, 403);
  assert.equal((await setup.asr(recording, { 'content-type': 'text/html' })).status, 415);
  assert.equal((await setup.asr(recording, { 'x-kcoder-voice-language': 'not a locale' })).status, 400);
  assert.equal((await setup.asr(Buffer.from('not audio'))).status, 400);
  const oversized = await setup.asr(Buffer.concat([recording, Buffer.alloc(16 * 1024 * 1024)]));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { code: 'VOICE_INPUT_TOO_LARGE' });
  assert.deepEqual(setup.calls, []);
});

test('does not enable voice for absent providers or unauthenticated Gateway mode', async t => {
  const disabled = await fixture(t, (_, response) => response.end(), {
    env: { KCODER_STUDIO_ASR_BASE_URL: '', KCODER_STUDIO_TTS_BASE_URL: 'http://username:secret@example.test/v1' },
  });
  const headers = { cookie: browserCookie };
  const response = await fetch(disabled.gateway + '/api/voice/capabilities', { headers });
  assert.deepEqual(await response.json(), { asr: false, tts: false });
  assert.deepEqual(disabled.calls, []);

  const anonymousGateway = await fixture(t, (_, response) => response.end(), { authRequired: false });
  assert.equal((await fetch(anonymousGateway.gateway + '/api/voice/capabilities', { headers })).status, 401);
  assert.deepEqual(anonymousGateway.calls, []);
});

test('advertises a configured shorter recording limit only for enabled ASR', async t => {
  const headers = { cookie: browserCookie };
  for (const [env, expected] of [
    [{ KCODER_STUDIO_ASR_MAX_RECORDING_SECONDS: '28' }, { asr: true, tts: true, asrMaxRecordingSeconds: 28 }],
    [{ KCODER_STUDIO_ASR_MAX_RECORDING_SECONDS: '0' }, { asr: true, tts: true }],
    [{ KCODER_STUDIO_ASR_MAX_RECORDING_SECONDS: '28', KCODER_STUDIO_ASR_MODEL: '' }, { asr: false, tts: true }],
  ]) {
    const setup = await fixture(t, (_, response) => response.end(), { env });
    const response = await fetch(setup.gateway + '/api/voice/capabilities', { headers });
    assert.deepEqual(await response.json(), expected);
    assert.deepEqual(setup.calls, []);
  }
});

test('invalid or redirected service responses stay private', async t => {
  const setup = await fixture(t, (call, response) => {
    if (call.path === '/v1/audio/transcriptions') {
      response.writeHead(307, { location: '/do-not-forward' });
      response.end('private redirect');
    } else {
      response.writeHead(200, { 'content-type': 'audio/mpeg' });
      response.end('private nonaudio response');
    }
  });
  for (const result of [await setup.asr(), await setup.tts({ text: 'Synthesize aloud' })]) {
    assert.equal(result.status, 502);
    assert.deepEqual(await result.json(), { code: 'VOICE_UPSTREAM_FAILED' });
  }
  assert.deepEqual(setup.calls.map(call => call.path), ['/v1/audio/transcriptions', '/tts-service/v1/audio/speech']);
  assert.equal((await setup.tts({ text: 'x'.repeat(4097) })).status, 413);
  assert.equal((await setup.tts({ text: 'no client provider overrides', model: 'other' })).status, 400);
  assert.equal(setup.calls.length, 2);
});

test('reports a timeout and closes the pending upstream operation', { timeout: 5_000 }, async t => {
  let complete;
  const closed = new Promise(resolve => { complete = resolve; });
  const setup = await fixture(t, (_, response) => {
    response.once('close', complete);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.flushHeaders();
  }, { timeoutMs: 250 });
  const result = await setup.asr();
  assert.equal(result.status, 504);
  assert.deepEqual(await result.json(), { code: 'VOICE_TIMEOUT' });
  await closed;
});

test('cancels the service when its browser disconnects', { timeout: 5_000 }, async t => {
  let signalStart;
  let complete;
  const started = new Promise(resolve => { signalStart = resolve; });
  const closed = new Promise(resolve => { complete = resolve; });
  const setup = await fixture(t, (_, response) => {
    response.once('close', complete);
    signalStart();
  });
  const controller = new AbortController();
  const result = setup.asr(recording, undefined, controller.signal);
  // Attach before abort because the client and service can close in either order.
  const rejected = assert.rejects(result, { name: 'AbortError' });
  await started;
  controller.abort();
  await rejected;
  await closed;
});

test('bounds admitted requests across both voice services', { timeout: 5_000 }, async t => {
  let signalFull;
  const full = new Promise(resolve => { signalFull = resolve; });
  const active = [];
  const setup = await fixture(t, (_, response) => {
    active.push(response);
    if (active.length === 4) signalFull();
  });
  const uploads = Array.from({ length: 4 }, () => setup.asr());
  await full;
  const result = await setup.tts({ text: 'Busy' });
  assert.equal(result.status, 429);
  assert.deepEqual(await result.json(), { code: 'VOICE_BUSY' });
  for (const response of active) jsonResponse(response, 200, { text: 'finished' });
  assert.deepEqual((await Promise.all(uploads)).map(response => response.status), [200, 200, 200, 200]);
});

test('voice choices stay within the configured models and voices', async t => {
  const setup = await fixture(t, (call, response) => {
    if (call.path.endsWith('/speech')) response.writeHead(200, { 'content-type': 'audio/mpeg' }).end(mp3);
    else jsonResponse(response, 200, { text: 'ok' });
  }, { env: { KCODER_STUDIO_ASR_MODELS: 'alternate', KCODER_STUDIO_TTS_VOICES: 'second' } });
  const options = await fetch(setup.gateway + '/api/voice/options', { headers: { cookie: browserCookie } });
  const providers = await options.json();
  assert.deepEqual(providers.asr[0].choices, ['test-asr', 'alternate']);
  assert.deepEqual(providers.tts[0].choices, ['test-voice', 'second']);
  assert.doesNotMatch(JSON.stringify(providers), /secret|http:|https:/);
  assert.equal((await setup.asr(recording, { 'x-kcoder-voice-model': 'other' })).status, 400);
  assert.equal((await setup.tts({ text: 'test', voice: 'other' })).status, 400);
  assert.equal((await setup.tts({ text: 'test', speed: 10 })).status, 400);
  assert.equal(setup.calls.length, 0);
  assert.equal((await setup.asr(recording, { 'x-kcoder-voice-model': 'alternate' })).status, 200);
  assert.equal((await setup.tts({ text: 'test', voice: 'second', speed: 1.25 })).status, 200);
  const [asr, tts] = setup.calls;
  const form = await new Request('http://example.test', { method: 'POST', headers: asr.headers, body: asr.body }).formData();
  assert.equal(form.get('model'), 'alternate');
  assert.equal(JSON.parse(tts.body).voice, 'second');
  assert.equal(JSON.parse(tts.body).speed, 1.25);
});

test('service probe reads only the configured model catalog and does not forward metadata', async t => {
  const setup = await fixture(t, (call, response) => {
    assert.ok(call.path.endsWith('/v1/models'));
    jsonResponse(response, 200, { data: [{ id: 'test-asr', trace: 'private' }] });
  });
  const response = await fetch(setup.gateway + '/api/voice/check', {
    method: 'POST', headers: { cookie: browserCookie, origin: setup.gateway },
  });
  assert.deepEqual(await response.json(), { asr: 'ready', tts: 'missing' });
});

test('model-independent: checks the selected ASR model and never probes unlisted models', async t => {
  const setup = await fixture(t, (call, response) => {
    assert.equal(call.path, '/v1/models');
    assert.equal(call.headers['x-kcoder-voice-model'], undefined);
    jsonResponse(response, 200, { data: [{ id: 'alternate' }] });
  }, { env: { KCODER_STUDIO_ASR_MODELS: 'alternate', KCODER_STUDIO_TTS_BASE_URL: '' } });
  const check = async model => {
    const response = await fetch(setup.gateway + '/api/voice/check', {
      method: 'POST', headers: { cookie: browserCookie, origin: setup.gateway, 'x-kcoder-voice-model': model },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await check('alternate'), { asr: 'ready', tts: 'disabled' });
  assert.deepEqual(await check('test-asr'), { asr: 'missing', tts: 'disabled' });
  assert.deepEqual(await check('unlisted'), { asr: 'missing', tts: 'disabled' });
  assert.equal(setup.calls.length, 2);
});

test('model-independent: named providers require explicit selection when the default is absent', async t => {
  const calls = [];
  const setup = await fixture(t, () => assert.fail('unexpected fallback'), {
    env: {
      KCODER_STUDIO_ASR_BASE_URL: '', KCODER_STUDIO_TTS_BASE_URL: '',
      KCODER_STUDIO_ASR_PROVIDERS: 'EXTRA', KCODER_STUDIO_TTS_PROVIDERS: 'EXTRA',
      KCODER_STUDIO_ASR_EXTRA_BASE_URL: 'https://asr.example.test/v1',
      KCODER_STUDIO_ASR_EXTRA_MODEL: 'extra-asr',
      KCODER_STUDIO_TTS_EXTRA_BASE_URL: 'https://tts.example.test/v1',
      KCODER_STUDIO_TTS_EXTRA_MODEL: 'extra-tts', KCODER_STUDIO_TTS_EXTRA_VOICE: 'second',
    },
    fetchImpl: async url => {
      calls.push(url);
      return url.includes('transcriptions') ? Response.json({ text: 'typed result' })
        : new Response(mp3, { headers: { 'content-type': 'audio/mpeg' } });
    },
  });
  const capabilities = async headers => (await fetch(setup.gateway + '/api/voice/capabilities', {
    headers: { cookie: browserCookie, ...headers },
  })).json();
  assert.deepEqual(await capabilities(), { asr: false, tts: false });
  assert.equal((await setup.asr()).status, 503);
  assert.equal((await setup.tts({ text: 'private' })).status, 503);
  assert.equal((await setup.asr(recording, { 'x-kcoder-asr-provider': 'RETIRED' })).status, 503);
  assert.deepEqual(calls, []);
  const selected = { 'x-kcoder-asr-provider': 'EXTRA', 'x-kcoder-tts-provider': 'EXTRA' };
  assert.deepEqual(await capabilities(selected), { asr: true, tts: true });
  assert.equal((await setup.asr(recording, selected)).status, 200);
  assert.equal((await setup.tts({ text: 'selected' }, selected)).status, 200);
  assert.deepEqual(calls, ['https://asr.example.test/v1/audio/transcriptions', 'https://tts.example.test/v1/audio/speech']);
});

test('isolates Azure Speech keys, PCM, escaped SSML and third-party provider selection', async t => {
  const calls = [];
  const setup = await fixture(t, () => assert.fail('unexpected default service'), {
    env: {
      KCODER_STUDIO_ASR_PROVIDERS: 'MS',
      KCODER_STUDIO_ASR_MS_PROTOCOL: 'azure', KCODER_STUDIO_ASR_MS_REGION: 'eastus',
      KCODER_STUDIO_ASR_MS_API_KEY: 'asr-key',
      KCODER_STUDIO_TTS_PROVIDERS: 'MS',
      KCODER_STUDIO_TTS_MS_PROTOCOL: 'azure', KCODER_STUDIO_TTS_MS_REGION: 'westus',
      KCODER_STUDIO_TTS_MS_API_KEY: 'tts-key', KCODER_STUDIO_TTS_MS_VOICE: 'en-US-JennyNeural',
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      return url.includes('.stt.') ? Response.json({ RecognitionStatus: 'Success', DisplayText: 'hello' })
        : new Response(mp3, { headers: { 'Content-Type': 'audio/mpeg' } });
    },
  });
  const capabilities = await fetch(setup.gateway + '/api/voice/capabilities', {
    headers: { cookie: browserCookie, 'x-kcoder-asr-provider': 'MS', 'x-kcoder-tts-provider': 'RETIRED' },
  });
  assert.deepEqual(await capabilities.json(), { asr: true, tts: false, asrPcm: true });
  const wav = Buffer.alloc(48);
  wav.write('RIFF'); wav.write('WAVE', 8); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt16LE(16, 34);
  const asrHeaders = { 'content-type': 'audio/wav', 'x-kcoder-asr-provider': 'MS', 'x-kcoder-voice-language': 'en-US' };
  const result = await setup.asr(wav, asrHeaders);
  assert.deepEqual(await result.json(), { text: 'hello' });
  assert.equal(calls[0].url, 'https://eastus.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=en-US');
  assert.deepEqual(calls[0].body, wav);
  assert.equal(calls[0].headers['Ocp-Apim-Subscription-Key'], 'asr-key');
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal((await setup.tts({ text: 'A < B & C', speed: 1.25 }, { 'x-kcoder-tts-provider': 'MS' })).status, 200);
  assert.equal(calls[1].headers['Ocp-Apim-Subscription-Key'], 'tts-key');
  assert.match(calls[1].body, /rate="\+25%">A &lt; B &amp; C/);
  assert.equal((await setup.asr(wav, { ...asrHeaders, 'x-kcoder-asr-provider': 'bad' })).status, 503);
  assert.equal(calls.length, 2);
});

test('voice keys leave the subprocess environment and stay isolated per service', async () => {
  const { takeVoiceEnvironment } = await import('./gateway-voice-routes.mjs');
  const env = { KCODER_STUDIO_ASR_CLOUD_API_KEY: 'one', KCODER_STUDIO_TTS_API_KEY: 'two', OTHER: 'kept' };
  const selected = takeVoiceEnvironment(env);
  assert.deepEqual(env, { OTHER: 'kept' });
  assert.deepEqual(selected, { KCODER_STUDIO_ASR_CLOUD_API_KEY: 'one', KCODER_STUDIO_TTS_API_KEY: 'two' });
});
