import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import test from 'node:test';
import { requestBodyBytes } from './gateway-http-body.js';
import { createGatewayVoiceRoutes } from './gateway-voice-routes.mjs';
import { tokenPlanBase, tokenPlanModel, tokenPlanVoices } from '../shared/voiceTokenPlan.mjs';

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
    storageDirectory: options.storageDirectory, isAdmin: request => request.headers.cookie === browserCookie,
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
    upstream,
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

test('refuses oversized uploads at headers without resetting a bounded upload in flight', { timeout: 5000 }, async t => {
  const setup = await fixture(t, (_, response) => response.end());
  const limit = 16 * 1024 * 1024;
  for (const [length, close] of [[limit + 1, false], [limit * 8, true]]) {
    const request = httpRequest(setup.gateway + '/api/voice/transcribe', {
      method: 'POST',
      headers: { connection: 'keep-alive', cookie: browserCookie, origin: setup.gateway,
        'content-type': 'audio/webm', 'content-length': length },
    });
    try {
      const received = once(request, 'response');
      request.flushHeaders();
      const [response] = await received;
      assert.equal(response.statusCode, 413);
      assert.deepEqual(JSON.parse(await requestBodyBytes(response)), { code: 'VOICE_INPUT_TOO_LARGE' });
      assert.equal(response.headers.connection === 'close', close);
    } finally {
      request.destroy();
    }
  }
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

test('Token Plan checks the compatible catalog but uses native speech APIs and an isolated HTTPS download', async t => {
  const calls = [];
  const oss = 'dashscope-result-bj.oss-cn-beijing.aliyuncs.com';
  const setup = await fixture(t, null, {
    env: {
      KCODER_STUDIO_ASR_BASE_URL: tokenPlanBase + '/', KCODER_STUDIO_ASR_MODEL: tokenPlanModel.asr,
      KCODER_STUDIO_TTS_BASE_URL: '', KCODER_STUDIO_TTS_PROTOCOL: 'token-plan',
      KCODER_STUDIO_TTS_MODEL: '', KCODER_STUDIO_TTS_VOICE: '',
    },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), ...init });
      if (String(url) === tokenPlanBase + '/models') return Response.json({ data: Object.values(tokenPlanModel).map(id => ({ id })) });
      if (String(url).includes(oss)) return new Response(mp3, { headers: { 'Content-Type': 'audio/mpeg' } });
      if (String(url).endsWith('/SpeechSynthesizer')) {
        return Response.json({ output: { audio: { url: 'http://' + oss + '/sample.mp3?signature=sample%2Bvalue' } } });
      }
      return Response.json({ output: { text: ' 测试语音。 ', sentence: { words: 'x'.repeat(70000) } } });
    },
  });
  const check = await fetch(setup.gateway + '/api/voice/check', {
    method: 'POST', headers: { cookie: browserCookie, origin: setup.gateway },
  });
  assert.deepEqual(await check.json(), { asr: 'ready', tts: 'ready' });
  assert.equal((await setup.asr(recording, { 'x-kcoder-voice-model': tokenPlanModel.tts })).status, 400);
  const transcript = await setup.asr(recording, { 'x-kcoder-voice-language': 'zh-CN' });
  assert.deepEqual(await transcript.json(), { text: '测试语音。' });
  const speech = await setup.tts({ text: '测试语音。', speed: 1.25 });
  assert.deepEqual(Buffer.from(await speech.arrayBuffer()), mp3);
  const [asr, tts, download] = calls.slice(2);
  assert.equal(asr.url, new URL('/api/v1/services/aigc/multimodal-generation/generation', tokenPlanBase).href);
  assert.equal(asr.headers.authorization, 'Bearer test-asr-secret');
  assert.deepEqual(JSON.parse(asr.body), {
    model: tokenPlanModel.asr,
    input: { messages: [{ role: 'user', content: [{ type: 'input_audio',
      input_audio: { data: 'data:audio/webm;base64,' + recording.toString('base64') } }] }] },
    parameters: { format: 'webm', language_hints: ['zh'] },
  });
  assert.equal(tts.url, new URL('/api/v1/services/audio/tts/SpeechSynthesizer', tokenPlanBase).href);
  assert.equal(tts.headers.authorization, 'Bearer test-tts-secret');
  assert.deepEqual(JSON.parse(tts.body), { model: tokenPlanModel.tts,
    input: { text: '测试语音。', voice: tokenPlanVoices[0], format: 'mp3', sample_rate: 22050, rate: 1.25 } });
  assert.equal(download.url, 'https://' + oss + '/sample.mp3?signature=sample%2Bvalue');
  assert.deepEqual(download.headers, { accept: 'audio/mpeg' });
  assert.equal(download.redirect, 'error');
  assert.equal(download.signal, tts.signal);
});

test('Token Plan keeps empty ASR rejection distinct from service and configuration failures', async t => {
  let reply;
  const setup = await fixture(t, null, {
    env: { KCODER_STUDIO_ASR_BASE_URL: tokenPlanBase, KCODER_STUDIO_ASR_MODEL: tokenPlanModel.asr,
      KCODER_STUDIO_TTS_BASE_URL: tokenPlanBase, KCODER_STUDIO_TTS_MODEL: tokenPlanModel.tts },
    fetchImpl: async () => reply,
  });
  for (const [status, payload, expected] of [
    [400, {}, 'VOICE_ASR_NO_RESULT'],
    [400, { message: 'private' }, 'VOICE_UPSTREAM_PARAMETERS'],
    [400, [], 'VOICE_UPSTREAM_PARAMETERS'],
    [401, {}, 'VOICE_UPSTREAM_AUTH'],
    [403, {}, 'VOICE_UPSTREAM_AUTH'],
    [402, {}, 'VOICE_UPSTREAM_QUOTA'],
    [429, {}, 'VOICE_BUSY'],
    [500, {}, 'VOICE_UPSTREAM_FAILED'],
  ]) {
    reply = Response.json(payload, { status });
    const response = await setup.asr();
    assert.equal(response.status, status === 429 ? 429 : 502);
    assert.deepEqual(await response.json(), { code: expected });
  }
  reply = Response.json({}, { status: 400 });
  assert.deepEqual(await (await setup.tts({ text: 'test' })).json(), { code: 'VOICE_UPSTREAM_PARAMETERS' });
  reply = Response.json({ output: { text: 'next phrase' } });
  assert.deepEqual(await (await setup.asr()).json(), { text: 'next phrase' });
});

test('an empty 400 from another ASR protocol is not treated as an empty recording', async t => {
  const setup = await fixture(t, null, { fetchImpl: async () => Response.json({}, { status: 400 }) });
  assert.deepEqual(await (await setup.asr()).json(), { code: 'VOICE_UPSTREAM_PARAMETERS' });
});

test('Token Plan rejects off-site audio, nonstandard ports, credentials and invalid downloads', async t => {
  const oss = 'dashscope-result-bj.oss-cn-beijing.aliyuncs.com';
  let url;
  let downloads = 0;
  const setup = await fixture(t, null, {
    env: { KCODER_STUDIO_TTS_BASE_URL: tokenPlanBase, KCODER_STUDIO_TTS_MODEL: tokenPlanModel.tts },
    fetchImpl: async (_url, init) => {
      if (init.method === 'POST') return Response.json({ output: { audio: { url } } });
      downloads++;
      return new Response('not audio', { headers: { 'content-type': 'audio/mpeg' } });
    },
  });
  for (url of [undefined, 'https://example.org/test', 'https://' + oss + '.example.org/a', 'https://' + oss + ':8443/a',
    'https://user@' + oss + '/a', 'file:///a', 'http://localhost/a']) {
    const response = await setup.tts({ text: 'test' });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { code: 'VOICE_UPSTREAM_FAILED' });
  }
  assert.equal(downloads, 0);
  url = 'https://' + oss + '/sample.mp3';
  assert.equal((await setup.tts({ text: 'test' })).status, 502);
  assert.equal(downloads, 1);
});

test('Token Plan settings require the official base and key, and only list the matching speech model', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const storageDirectory = await mkdtemp(join(tmpdir(), 'voice-token-plan-'));
  t.after(() => rm(storageDirectory, { recursive: true, force: true }));
  const calls = [];
  const setup = await fixture(t, null, { storageDirectory, fetchImpl: async url => {
    calls.push(String(url));
    return Response.json({ data: ['chat', tokenPlanModel.asr, tokenPlanModel.tts].map(id => ({ id })) });
  } });
  const config = { kind: 'tts', protocol: 'token-plan', base: tokenPlanBase, label: 'Qwen', model: tokenPlanModel.tts,
    voice: tokenPlanVoices[0], key: 'fixture-key', action: 'discover' };
  const send = patch => fetch(setup.gateway + '/api/voice/services', {
    method: 'POST', headers: { cookie: browserCookie, origin: setup.gateway, 'content-type': 'application/json' },
    body: JSON.stringify({ ...config, ...patch }),
  });
  for (const patch of [{ key: '' }, { base: 'https://example.org/v1' }, { base: tokenPlanBase + '/other' },
    { action: 'save', model: tokenPlanModel.asr }]) {
    assert.equal((await send(patch)).status, 400);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await (await send({})).json(), { models: [tokenPlanModel.tts], voices: tokenPlanVoices });
  assert.deepEqual(await (await send({ kind: 'asr' })).json(), { models: [tokenPlanModel.asr], voices: [] });
  assert.deepEqual(calls, [tokenPlanBase + '/models', tokenPlanBase + '/models']);
  const { id } = await (await send({ action: 'save', choices: tokenPlanVoices })).json();
  const options = await (await fetch(setup.gateway + '/api/voice/options', { headers: { cookie: browserCookie } })).json();
  const selected = options.tts.find(row => row.id === id);
  assert.equal(selected.protocol, 'token-plan');
  assert.deepEqual(selected.choices, tokenPlanVoices);
  assert.equal(selected.config.hasKey, true);
  assert.ok(!JSON.stringify(options).includes(config.key));
});

test('admin voice configuration survives restart, never returns secrets and binds the key to the service', async t => {
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const storageDirectory = await mkdtemp(join(tmpdir(), 'voice-admin-'));
  t.after(() => rm(storageDirectory, { recursive: true, force: true }));
  const start = () => fixture(t, (call, response) => {
    if (call.path.endsWith('/models')) jsonResponse(response, 200, { data: [{ id: 'whisper' }] });
    else if (call.path.endsWith('/voices')) jsonResponse(response, 200, { voices: ['sample'] });
    else jsonResponse(response, 200, { text: '测试录音' });
  }, { storageDirectory });
  const first = await start();
  const request = (server, payload, headers = {}) => fetch(server.gateway + '/api/voice/services', {
    method: 'POST', headers: { cookie: browserCookie, origin: server.gateway, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const config = { kind: 'asr', action: 'save', protocol: 'openai', label: 'Local', model: 'whisper',
    base: first.upstream + '/v1', key: 'secret-for-voice-test', choices: ['whisper', 'another'] };
  assert.equal((await request(first, config, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await request(first, config, { cookie: '', authorization: 'Bearer session-token' })).status, 403);
  assert.equal((await request(first, { ...config, base: 'http://10.0.0.5/v1' })).status, 400);
  assert.equal((await request(first, { ...config, pem: 'invalid' })).status, 400);
  const catalog = await request(first, { ...config, kind: 'tts', action: 'discover' });
  assert.deepEqual(await catalog.json(), { models: ['whisper'], voices: ['sample'] });
  const save = await request(first, config);
  assert.equal(save.status, 200);
  const { id } = await save.json();
  assert.ok(id.startsWith('user-'));
  assert.ok(!(await readFile(join(storageDirectory, 'voice-services/catalog.json'), 'utf8')).includes(config.key));
  const second = await start();
  const options = await (await fetch(second.gateway + '/api/voice/options', { headers: { cookie: browserCookie } })).json();
  assert.equal(options.manage, true);
  assert.ok(!JSON.stringify(options).includes(config.key));
  const row = options.asr.find(item => item.id === id).config;
  assert.equal(row.hasKey, true);
  assert.deepEqual(options.asr.find(item => item.id === id).choices, ['whisper', 'another']);
  const asr = await second.asr(recording, { 'X-KCoder-ASR-Provider': id });
  assert.equal((await asr.json()).text, '测试录音');
  assert.equal(first.calls.at(-1).headers.authorization, 'Bearer ' + config.key);
  assert.equal((await request(second, { ...row, action: 'save', base: second.upstream })).status, 400);
  assert.equal((await request(second, { ...row, action: 'save', label: 'edited' })).status, 200);
  assert.equal((await request(second, { ...row, action: 'delete' })).status, 409);
  const latest = await (await fetch(second.gateway + '/api/voice/options', { headers: { cookie: browserCookie } })).json();
  const edited = latest.asr.find(item => item.id === id);
  assert.equal(edited.label, 'edited');
  assert.equal((await request(second, { ...edited.config, action: 'delete' })).status, 200);
  assert.equal((await second.asr(recording, { 'X-KCoder-ASR-Provider': id })).status, 503);
});

function pcmSample() {
  const wav = Buffer.alloc(48);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(4, 40);
  return wav;
}

const wavHeaders = { 'content-type': 'audio/wav', 'x-kcoder-voice-language': 'zh-CN' };
function cloudEnv(protocol) {
  return Object.fromEntries(['ASR', 'TTS'].flatMap(side => Object.entries({
    PROTOCOL: protocol, BASE_URL: '', VOICE: '', MODEL: '', API_KEY: 'test-key',
    ...(protocol === 'tencent' ? { SECRET_ID: 'test-id', SECRET_KEY: 'test-key' } : {}),
  }).map(([name, value]) => ['KCODER_STUDIO_' + side + '_' + name, value])));
}
function cloudProbe(setup) {
  return fetch(setup.gateway + '/api/voice/check', { method: 'POST', headers: { cookie: browserCookie, origin: setup.gateway } });
}

for (const legacy of [false, true]) {
  test('Volcengine WAV and signed-in SSE playback, legacy=' + legacy, async t => {
    const env = cloudEnv('volcengine');
    if (legacy) for (const prefix of ['KCODER_STUDIO_ASR_', 'KCODER_STUDIO_TTS_']) {
      env[prefix + 'APP_ID'] = '123456';
      env[prefix + 'ACCESS_TOKEN'] = 'legacy-secret';
    }
    const events = [
      'event: 352\r\ndata: ' + JSON.stringify({ code: 0, data: mp3.subarray(0, 5).toString('base64') }),
      'event: 351\r\ndata: ' + JSON.stringify({ code: 0, data: null, sentence: { text: '测试' } }),
      'event: 352\r\ndata: ' + JSON.stringify({ code: 0, data: mp3.subarray(5).toString('base64') }),
      'event: 152\r\ndata: ' + JSON.stringify({ code: 20000000, data: null }),
    ];
    const calls = [];
    const setup = await fixture(t, null, { env, fetchImpl: async (url, init) => {
      calls.push({url, ...init});
      if (url.endsWith('/flash')) return Response.json({result:{ text:' 中文 ' }}, {headers:{'X-Api-Status-Code':'20000000'}});
      return new Response(new ReadableStream({start(controller) {
        const bytes = Buffer.from(events.join('\r\n\r\n'));
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i,i+7));
        controller.close();
      }}),{headers:{'content-type':'text/event-stream; charset=utf-8'}});
    } });
    assert.deepEqual(await (await cloudProbe(setup)).json(), {asr:'manual',tts:'manual'});
    assert.equal(calls.length, 0);
    const result = await setup.asr(pcmSample(), wavHeaders);
    assert.deepEqual(await result.json(), {text:'中文'});
    const speech = await setup.tts({ text:'示例',speed:1.5 });
    assert.equal(speech.status,200);
    assert.deepEqual(Buffer.from(await speech.arrayBuffer()),mp3);
    const [asr, tts] = calls;
    assert.equal(asr.url,'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash');
    assert.equal(tts.url,'https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse');
    for (const call of [asr,tts]) {
      assert.equal(call.redirect,'error');
      assert.equal(call.headers['X-Api-Key'],legacy ? undefined : 'test-key');
      assert.equal(call.headers['X-Api-Access-Key'],legacy ? 'legacy-secret' : undefined);
      assert.match(call.headers['X-Api-Request-Id'],/^[\da-f-]{36}$/);
    }
    assert.notEqual(asr.headers['X-Api-Request-Id'],tts.headers['X-Api-Request-Id']);
    assert.equal(asr.headers['X-Api-App-Key'],legacy ? '123456' : undefined);
    assert.equal(tts.headers['X-Api-App-Id'],legacy ? '123456' : undefined);
    assert.equal(asr.headers['X-Api-Resource-Id'],'volc.bigasr.auc_turbo');
    assert.equal(asr.headers['X-Api-Sequence'],'-1');
    assert.equal(JSON.parse(asr.body).audio.data,pcmSample().toString('base64'));
    assert.equal(tts.headers['X-Api-Resource-Id'],'seed-tts-2.0');
    assert.deepEqual(JSON.parse(tts.body).req_params, { text:'示例',speaker:'zh_female_vv_uranus_bigtts',
      audio_params:{format:'mp3',sample_rate:24000,speech_rate:50} });
  });
}

test('rejects partial or failed Volcengine audio and handles silent recognition', async t => {
  const audio = 'data: ' + JSON.stringify({code:0,data:mp3.toString('base64')}) + '\n\n';
  let ending = '';
  const setup = await fixture(t,null,{env:cloudEnv('volcengine'), fetchImpl:async url => url.endsWith('/flash') ?
    Response.json({}, {headers:{'x-api-status-code':'20000003'}}) :
    new Response(audio + ending, {headers:{'content-type':'text/event-stream'}})});
  assert.deepEqual(await (await setup.asr(pcmSample(),wavHeaders)).json(),{text:''});
  for (ending of ['', 'data: {"code":45000001}', 'data: {"code":0,"data":"abc?"}\n\ndata: {"code":20000000}']) {
    assert.equal((await setup.tts({text:'never partial'})).status,502);
  }
});

test('Tencent Cloud matches the official Python SDK TC3 fixture and encodes the correct product parameters', async t => {
  const {cloudService,cloudTranscriptRequest} = await import('./cloud-speech.mjs');
  t.mock.method(Date,'now',()=>1700000000000);
  const service = cloudService({kind:'asr',protocol:'tencent',credentialId:'test-id',key:'test-key'});
  const signed = cloudTranscriptRequest(service, Buffer.from([1,2,3]),undefined,'16k_zh');
  // Reference signature from tencentcloud-sdk-python-common 3.1.230 for this synthetic request.
  assert.equal(signed.headers.Authorization,
    'TC3-HMAC-SHA256 Credential=test-id/2023-11-14/asr/tc3_request, SignedHeaders=content-type;host, Signature=6f0b1e328700aad5e1fcbb8b413541488bc0ac5977a1b57ab6a883a9fa3f5e41');
  const calls=[];
  const setup = await fixture(t,null,{env:cloudEnv('tencent'),fetchImpl:async(url,init)=>{
    calls.push({url,...init});
    return Response.json({Response:url.includes('asr.')?{Result:'语音'}:{Audio:mp3.toString('base64')}});
  }});
  assert.equal((await setup.asr()).status,415);
  assert.deepEqual(await (await setup.asr(pcmSample(),wavHeaders)).json(),{text:'语音'});
  assert.deepEqual(Buffer.from(await (await setup.tts({text:'你好',speed:1.5})).arrayBuffer()),mp3);
  const [asr,tts]=calls;
  assert.equal(asr.url,'https://asr.tencentcloudapi.com/');
  assert.equal(asr.headers['X-TC-Version'],'2019-06-14');
  assert.equal(asr.headers['X-TC-Action'],'SentenceRecognition');
  assert.deepEqual(JSON.parse(asr.body), {EngSerViceType:'16k_zh',SourceType:1,VoiceFormat:'wav',
    Data:pcmSample().toString('base64'),DataLen:48});
  assert.equal(tts.url,'https://tts.tencentcloudapi.com/');
  assert.equal(tts.headers['X-TC-Version'],'2019-08-23');
  assert.equal(tts.headers['X-TC-Action'],'TextToVoice');
  assert.match(tts.headers.Authorization,/2023-11-14\/tts\/tc3_request/);
  const payload=JSON.parse(tts.body);
  assert.equal(payload.VoiceType,101001);
  assert.equal(payload.Codec,'mp3');
  assert.equal(payload.Speed,2);
  assert.ok(!JSON.stringify(calls).includes('test-key'));
});

test('MiniMax discovers account voices, accepts JSON ASR and decodes hexadecimal MP3', async t=>{
 const calls=[];
 const setup=await fixture(t,null,{env:cloudEnv('minimax'),fetchImpl:async(url,init)=>{
   calls.push({url,...init});
   if(url.endsWith('/get_voice'))return Response.json({system_voice:[{voice_id:'male-qn-qingse'}],base_resp:{status_code:0}});
   if(url.endsWith('/speech_to_text'))return Response.json({text:' 正常。 ',trace_id:'private'});
   return Response.json({data:{audio:mp3.toString('hex')},base_resp:{status_code:0}});
 }});
 assert.deepEqual(await (await cloudProbe(setup)).json(),{asr:'manual',tts:'voice-listed'});
 assert.deepEqual(await (await setup.asr(pcmSample(),wavHeaders)).json(),{text:'正常。'});
 assert.deepEqual(Buffer.from(await (await setup.tts({text:'合成',speed:1.25})).arrayBuffer()),mp3);
 const [catalog,asr,tts]=calls;
 assert.equal(catalog.url,'https://api.minimax.cn/v1/get_voice');
 assert.deepEqual(JSON.parse(catalog.body),{voice_type:'all'});
 assert.equal(asr.url,'https://api.minimax.cn/v1/speech_to_text');
 assert.equal(asr.body.get('model'),'asr-1.0');
 assert.equal(asr.body.get('stream'),'false');
 assert.equal(asr.headers.language,'zh');
 assert.deepEqual(Buffer.from(await asr.body.get('file').arrayBuffer()),pcmSample());
 assert.equal(tts.url,'https://api.minimax.cn/v1/t2a_v2');
 assert.equal(JSON.parse(tts.body).model,'speech-2.8-turbo');
 assert.equal(JSON.parse(tts.body).voice_setting.speed,1.25);
 assert.equal(JSON.parse(tts.body).audio_setting.format,'mp3');
 for(const call of calls)assert.equal(call.headers.authorization,'Bearer test-key');
});

test('MiniMax plan exhaustion is explicit for HTTP 200 synthesis and HTTP 429 transcription, without vendor text', async t=>{
 const setup=await fixture(t,null,{env:cloudEnv('minimax'),fetchImpl: async url=>url.endsWith('/speech_to_text')?
   Response.json({error:{message:'private input (2056)'}},{status:429}):
   Response.json({base_resp:{status_code:2056,status_msg:'private data'}})});
 for(const response of [await setup.asr(pcmSample(),wavHeaders),await setup.tts({text:'example'})]){
   assert.equal(response.status,502);
   assert.deepEqual(await response.json(),{code:'VOICE_PLAN_EXHAUSTED'});
 }
});

test('saved cloud credentials survive restart without credential disclosure or cross-site reuse', async t => {
  const {mkdtemp,rm,readFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const storageDirectory=await mkdtemp(join(tmpdir(),'voice-cloud-'));
  t.after(()=>rm(storageDirectory,{recursive:true,force:true}));
  const calls=[];
  const start=()=>fixture(t,null,{storageDirectory,fetchImpl:async(url,init)=>{
    calls.push({url,...init});
    if(url.endsWith('/get_voice'))return Response.json({
      system_voice:[{voice_id:'male-qn-qingse'},{voice_id:'custom.1'},{voice_id:'test-minimax-secret'}],
      voice_cloning:[{voice_id:'custom.1'}],voice_generation:[{voice_id:'custom.2'}],
      base_resp:{status_code:0},
    });
    if(url.includes('tencentcloudapi'))return Response.json({Response:{Audio:mp3.toString('base64')}});
    if(url.includes('minimax'))return Response.json({base_resp:{status_code:0},data:{audio:mp3.toString('hex')}});
    return Response.json({result:{text:'你好'}},{headers:{'X-Api-Status-Code':'20000000'}});
  }});
  const first=await start();
  const manage=(server,payload)=>fetch(server.gateway+'/api/voice/services',{method:'POST',
    headers:{cookie:browserCookie,origin:server.gateway,'content-type':'application/json'},body:JSON.stringify({action:'save',...payload})});
  const entries=[
    {kind:'tts',label:'Tencent',protocol:'tencent',key:'test-tencent-secret',credentialId:'fixture-id'},
    {kind:'tts',label:'MiniMax',protocol:'minimax',key:'test-minimax-secret',voice:'custom.2'},
    {kind:'asr',label:'Volcano',protocol:'volcengine',key:'test-volcano-secret',legacy:true,credentialId:'fixture-volcano-id'},
  ];
  for(const entry of entries) {
    assert.equal((await manage(first,{...entry,base:'https://other.invalid/v1'})).status,400);
    assert.equal((await manage(first,{...entry,key:''})).status,400);
    assert.equal((await manage(first,entry)).status,200);
  }
  assert.equal((await manage(first,{...entries[0],voice:'invalid'})).status,400);
  assert.equal((await manage(first,{...entries[0],credentialId:undefined})).status,400);
  assert.equal(calls.length,0);
  const next=await start();
  const data=await (await fetch(next.gateway+'/api/voice/options',{headers:{cookie:browserCookie}})).json();
  const candidates=[...data.asr,...data.tts].map(row=>row.config).filter(Boolean);
  const file=await readFile(join(storageDirectory,'voice-services/catalog.json'),'utf8');
  assert.equal(candidates.length,3);
  for(const entry of entries) {
    for(const secret of [entry.key,entry.credentialId].filter(Boolean)) {
      assert.ok(!file.includes(secret));
      assert.ok(!JSON.stringify(data).includes(secret));
    }
    const config=candidates.find(c=>c.label===entry.label);
    assert.equal(config.hasKey,true);
    if(entry.credentialId) {
      assert.equal(config.hasCredentialId,true);
      assert.equal((await manage(next,{...config,credentialId:'changed'})).status,400);
    }
    if(entry.protocol==='minimax') {
      const reply=await manage(next,{...config,action:'discover'});
      const choices=await reply.json();
      assert.deepEqual(choices.voices,['custom.1','custom.2','male-qn-qingse']);
      assert.equal((await manage(next,{...config,action:'discover',base:'https://api.minimax.io/v1'})).status,400);
      assert.equal((await manage(next,{...config,action:'discover',protocol:'openai',base:'https://other.invalid/v1'})).status,400);
    }
    if (entry.protocol==='volcengine') assert.equal((await manage(next,{...config,legacy:false})).status,400);
    const selected={['x-kcoder-'+config.kind+'-provider']:config.id};
    const response=config.kind==='asr'?await next.asr(pcmSample(),{...wavHeaders,...selected}):await next.tts({text:'你好'},selected);
    assert.equal(response.status,200);
    if(entry.protocol==='tencent') assert.match(calls.at(-1).headers.Authorization,/Credential=fixture-id\//);
    if(entry.protocol==='minimax') assert.equal(JSON.parse(calls.at(-1).body).voice_setting.voice_id,'custom.2');
    if(entry.protocol==='volcengine') assert.equal(calls.at(-1).headers['X-Api-App-Key'],'fixture-volcano-id');
    assert.equal((await manage(next,{...config,label:'Edited '+entry.label})).status,200);
  }
  assert.equal(calls.length,4);
});

test('cloud credentials are isolated from subprocesses and invalid profiles do not silently fall back', async t=>{
  const {takeVoiceEnvironment}=await import('./gateway-voice-routes.mjs');
  const env={KCODER_STUDIO_TTS_SECRET_ID:'id',KCODER_STUDIO_TTS_SECRET_KEY:'secret',
    KCODER_STUDIO_ASR_BY_APP_ID:'123456',KCODER_STUDIO_ASR_BY_ACCESS_TOKEN:'access',
    KCODER_STUDIO_TTS_API_KEY:'key',UNRELATED_SETTING:'other'};
  const values=takeVoiceEnvironment(env);
  assert.equal(Object.keys(values).length,5);
  assert.deepEqual(env,{UNRELATED_SETTING:'other'});
  const setup=await fixture(t,null,{env:{...cloudEnv('tencent'),KCODER_STUDIO_ASR_SECRET_KEY:'',
    KCODER_STUDIO_TTS_BASE_URL:'https://example.invalid/'},fetchImpl:async()=>assert.fail('unexpected request')});
  assert.deepEqual(await (await cloudProbe(setup)).json(),{asr:'disabled',tts:'disabled'});
  assert.equal((await setup.tts({text:'test'})).status,503);
});

test('cloud request failures are redacted and malformed audio is never played', async t=>{
 for(const [protocol,reply,expected] of [
   ['minimax',{base_resp:{status_code:1004,status_msg:'private'}},'VOICE_UPSTREAM_AUTH'],
   ['minimax',{base_resp:{status_code:0},data:{audio:mp3.toString('hex')+'Z'}},'VOICE_UPSTREAM_FAILED'],
   ['tencent',{Response:{Error:{Code:'AuthFailure.SignatureFailure', Message:'private'}}},'VOICE_UPSTREAM_AUTH'],
   ['tencent',{Response:{Audio:'invalid'}},'VOICE_UPSTREAM_FAILED'],
 ]){
   const setup=await fixture(t,null,{env:cloudEnv(protocol),fetchImpl:async()=>Response.json(reply)});
   const response=await setup.tts({text:'test'});
   assert.equal(response.status,502);
   assert.deepEqual(await response.json(),{code:expected});
 }
});
