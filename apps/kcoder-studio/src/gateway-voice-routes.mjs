import { requestBodyBytes } from './gateway-http-body.js';

const maxAudioBytes = 16 * 1024 * 1024;
const maxJsonBytes = 64 * 1024;
const maxSpeechCharacters = 4096;
const maxActiveRequests = 4;
const timeoutMilliseconds = 60_000;
const decoder = new TextDecoder('utf-8', { fatal: true });
const routes = new Map([
  ['/api/voice/capabilities', 'capabilities'],
  ['/api/voice/options', 'options'],
  ['/api/voice/check', 'check'],
  ['/api/voice/transcribe', 'asr'],
  ['/api/voice/speech', 'tts'],
]);
const audioTypes = new Map([
  ['audio/webm', 'webm'],
  ['audio/ogg', 'ogg'],
  ['application/ogg', 'ogg'],
  ['audio/mp4', 'mp4'],
  ['audio/m4a', 'mp4'],
  ['audio/x-m4a', 'mp4'],
  ['audio/wav', 'wav'],
  ['audio/wave', 'wav'],
  ['audio/x-wav', 'wav'],
  ['audio/flac', 'flac'],
  ['audio/x-flac', 'flac'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp3', 'mp3'],
]);
const normalizedAudioTypes = {
  webm: 'audio/webm', ogg: 'audio/ogg', mp4: 'audio/mp4', wav: 'audio/wav',
  flac: 'audio/flac', mp3: 'audio/mpeg',
};
const transcriptionResponseTypes = new Set(['application/json']);
const speechResponseTypes = new Set(['audio/mpeg', 'audio/mp3', 'application/octet-stream']);

class VoiceRequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function serviceConfiguration(env, service, id) {
  const prefix = 'KCODER_STUDIO_' + service + '_' + (id === 'default' ? '' : id + '_');
  const protocol = env[prefix + 'PROTOCOL']?.trim() || 'openai';
  const label = env[prefix + 'LABEL']?.trim().slice(0, 80) || id;
  if (!['openai', 'azure'].includes(protocol)) return null;
  const base = env[prefix + 'BASE_URL']?.trim();
  const model = env[prefix + 'MODEL']?.trim() || (protocol === 'azure' ? 'Azure Speech' : '');
  const voice = env[prefix + 'VOICE']?.trim();
  const key = env[prefix + 'API_KEY']?.trim();
  if (!model || (service === 'TTS' && !voice) || (key && !/^[A-Za-z0-9._~+/-]+=*$/.test(key))) return null;
  try {
    const region = env[prefix + 'REGION']?.trim();
    const azure = protocol === 'azure';
    if (azure && (!key || !region || !/^[a-z0-9-]{1,50}$/.test(region))) return null;
    const host = service === 'ASR' ? 'stt' : 'tts';
    const url = new URL(azure ? 'https://' + region + '.' + host + '.speech.microsoft.com' : base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    // A deployment can address an unauthenticated LAN service over HTTP. Keep provider keys on TLS or loopback.
    if (key && url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
    const route = service === 'ASR' ? 'transcriptions' : 'speech';
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/audio/${route}`;
    if (azure) url.pathname = service === 'ASR'
      ? '/speech/recognition/conversation/cognitiveservices/v1' : '/cognitiveservices/v1';
    const selected = service === 'ASR' ? model : voice;
    const configured = env[prefix + (service === 'ASR' ? 'MODELS' : 'VOICES')] ?? '';
    const choices = [...new Set([selected, ...configured.split(',').map(item => item.trim())])]
      .filter(item => item && item.length <= 128 && !/[\x00-\x1f\x7f]/.test(item)).slice(0, 32);
    const locale = new Intl.Locale(env[prefix + 'LANGUAGE'] || 'zh-CN').baseName;
    return { id, label, protocol, locale, url: url.href, model, voice, key, choices };
  } catch {
    return null;
  }
}

function serviceCatalog(env, kind) {
  const names = (env['KCODER_STUDIO_' + kind + '_PROVIDERS'] ?? '').split(',').map(id => id.trim());
  const services = new Map();
  for (const id of ['default', ...names.slice(0, 16)]) {
    if (id !== 'default' && !/^[A-Z][A-Z0-9_]{0,31}$/.test(id)) continue;
    const service = serviceConfiguration(env, kind, id);
    if (service) services.set(id, service);
  }
  return services;
}

function describe(services) {
  return Array.from(services.values(), ({ id, label, protocol, choices }) => ({ id, label, protocol, choices }));
}

function selectService(request, services, kind) {
  const id = request.headers['x-kcoder-' + kind + '-provider'];
  return services.get(id ?? 'default');
}

function mediaType(header) {
  return header?.split(';', 1)[0].trim().toLowerCase();
}

function audioContainerMatches(bytes, extension) {
  const prefix = bytes.toString('latin1', 0, 4);
  switch (extension) {
    case 'webm': return bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3;
    case 'ogg': return prefix === 'OggS';
    case 'mp4': return bytes.toString('latin1', 4, 8) === 'ftyp';
    case 'wav': return ['RIFF', 'RF64', 'RIFX'].includes(prefix) && bytes.toString('latin1', 8, 12) === 'WAVE';
    case 'flac': return prefix === 'fLaC';
    case 'mp3': return (bytes.length >= 10 && prefix.startsWith('ID3')) ||
      (bytes.length >= 4 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 &&
        (bytes[1] & 0x18) !== 0x08 && (bytes[1] & 0x06) !== 0 && (bytes[2] & 0x0c) !== 0x0c);
    default: return false;
  }
}

function languageHint(header) {
  if (header === undefined) return undefined;
  if (header.length > 64) throw new VoiceRequestError(400, 'VOICE_INVALID_LANGUAGE');
  try {
    const { language } = new Intl.Locale(header);
    // OpenAI-compatible transcription expects an ISO 639-1 hint. Leave other valid tags to detection.
    return /^[a-z]{2}$/.test(language) ? language : undefined;
  } catch {
    throw new VoiceRequestError(400, 'VOICE_INVALID_LANGUAGE');
  }
}

async function readVoiceInput(request, limit, signal) {
  if (Number(request.headers['content-length']) > limit) throw new VoiceRequestError(413, 'VOICE_INPUT_TOO_LARGE');
  signal.throwIfAborted();
  const abortUpload = () => { if (!request.complete) request.destroy(); };
  signal.addEventListener('abort', abortUpload, { once: true });
  try {
    return await requestBodyBytes(request, limit);
  } finally {
    signal.removeEventListener('abort', abortUpload);
  }
}

async function transcriptionForm(request, service, signal) {
  const extension = audioTypes.get(mediaType(request.headers['content-type']));
  if (!extension) throw new VoiceRequestError(415, 'VOICE_UNSUPPORTED_MEDIA_TYPE');
  const language = languageHint(request.headers['x-kcoder-voice-language']);
  const bytes = await readVoiceInput(request, maxAudioBytes, signal);
  if (!audioContainerMatches(bytes, extension)) throw new VoiceRequestError(400, 'VOICE_INVALID_AUDIO');
  if (service.protocol === 'azure') {
    if (extension !== 'wav' || bytes.length < 44 || bytes.readUInt16LE(20) !== 1 ||
        bytes.readUInt16LE(22) !== 1 || bytes.readUInt32LE(24) !== 16000 || bytes.readUInt16LE(34) !== 16) {
      throw new VoiceRequestError(415, 'VOICE_UNSUPPORTED_MEDIA_TYPE');
    }
    const locale = language ? new Intl.Locale(request.headers['x-kcoder-voice-language']).maximize() : null;
    const url = new URL(service.url);
    url.searchParams.set('language', locale ? locale.language + '-' + locale.region : service.locale);
    return { url: url.href, body: bytes, headers: { 'Ocp-Apim-Subscription-Key': service.key,
      'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000' } };
  }
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: normalizedAudioTypes[extension] }), `recording.${extension}`);
  const model = request.headers['x-kcoder-voice-model'];
  if (model !== undefined && !service.choices.includes(model)) throw new VoiceRequestError(400, 'VOICE_INVALID_MODEL');
  form.set('model', model ?? service.model);
  form.set('response_format', 'json');
  if (language) form.set('language', language);
  return { url: service.url, body: form, headers: service.key ? { authorization: 'Bearer ' + service.key } : {} };
}

async function speechPayload(request, service, signal) {
  if (mediaType(request.headers['content-type']) !== 'application/json') throw new VoiceRequestError(415, 'VOICE_UNSUPPORTED_MEDIA_TYPE');
  const bytes = await readVoiceInput(request, maxJsonBytes, signal);
  let payload;
  try {
    payload = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new VoiceRequestError(400, 'VOICE_INVALID_TEXT');
  }
  if (!payload || typeof payload.text !== 'string' || Object.keys(payload).some(key => !['text', 'voice', 'speed'].includes(key)) || !payload.text.isWellFormed()) {
    throw new VoiceRequestError(400, 'VOICE_INVALID_TEXT');
  }
  const text = payload.text.trim();
  if (!text) throw new VoiceRequestError(400, 'VOICE_INVALID_TEXT');
  if (Array.from(text).length > maxSpeechCharacters) throw new VoiceRequestError(413, 'VOICE_INPUT_TOO_LARGE');
  const { voice = service.voice, speed } = payload;
  if (payload.voice !== undefined && !service.choices.includes(voice)) throw new VoiceRequestError(400, 'VOICE_INVALID_VOICE');
  if (speed !== undefined && (!Number.isFinite(speed) || speed < 0.5 || speed > 2)) {
    throw new VoiceRequestError(400, 'VOICE_INVALID_SPEED');
  }
  if (service.protocol === 'azure') {
    const escapeXml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
    const rate = Math.round(((speed ?? 1) - 1) * 100);
    const locale = voice.match(/^[a-z]{2,3}-[A-Z]{2}(?=-)/)?.[0] || service.locale;
    const body = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}"><voice name="${escapeXml(voice)}"><prosody rate="${rate >= 0 ? '+' : ''}${rate}%">${escapeXml(text)}</prosody></voice></speak>`;
    return { body, headers: { 'Ocp-Apim-Subscription-Key': service.key, 'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'KCoderStudio' } };
  }
  return {
    body: JSON.stringify({ model: service.model, voice, speed, input: text, response_format: 'mp3' }),
    headers: { 'content-type': 'application/json', ...(service.key ? { authorization: 'Bearer ' + service.key } : {}) },
  };
}

async function readVoiceResponse(upstream, types, limit) {
  const reader = upstream.body?.getReader();
  try {
    if (!reader || !upstream.ok || !types.has(mediaType(upstream.headers.get('content-type'))) ||
        Number(upstream.headers.get('content-length')) > limit) throw new Error('Unexpected voice response');
    const chunks = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error('Voice response exceeded its limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}

async function checkService(service, fetchImpl, signal, selectedModel) {
  if (!service) return 'disabled';
  if (selectedModel !== undefined && !service.choices.includes(selectedModel)) return 'missing';
  if (service.protocol === 'azure') return 'unknown';
  try {
    const catalog = await fetchImpl(new URL('../models', service.url), {
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { accept: 'application/json', ...(service.key ? { authorization: 'Bearer ' + service.key } : {}) },
    });
    if ([404, 405].includes(catalog.status)) {
      await catalog.body?.cancel();
      return 'unknown';
    }
    const bytes = await readVoiceResponse(catalog, transcriptionResponseTypes, maxJsonBytes);
    const { data } = JSON.parse(decoder.decode(bytes));
    if (!Array.isArray(data)) return 'unknown';
    return data.some(item => item?.id === (selectedModel ?? service.model)) ? 'ready' : 'missing';
  } catch {
    return 'unreachable';
  }
}

async function transcribe(request, service, signal, fetchImpl) {
  const { url, body, headers } = await transcriptionForm(request, service, signal);
  const upstream = await fetchImpl(url, {
    method: 'POST', body, redirect: 'error', signal, headers: { accept: 'application/json', ...headers },
  });
  const bytes = await readVoiceResponse(upstream, transcriptionResponseTypes, maxJsonBytes);
  const result = JSON.parse(decoder.decode(bytes));
  if (service.protocol === 'azure') {
    if (['NoMatch', 'InitialSilenceTimeout'].includes(result.RecognitionStatus)) return { text: '' };
    if (result.RecognitionStatus !== 'Success') throw new Error('Recognition failed');
  }
  const text = service.protocol === 'azure' ? result.DisplayText : result.text;
  if (typeof text !== 'string' || !text.isWellFormed()) throw new Error('Invalid voice transcription');
  return { text: text.trim() };
}

async function synthesize(request, service, signal, fetchImpl) {
  const { body, headers } = await speechPayload(request, service, signal);
  const upstream = await fetchImpl(service.url, {
    method: 'POST', body, redirect: 'error', signal, headers: { accept: 'audio/mpeg', ...headers },
  });
  const audio = await readVoiceResponse(upstream, speechResponseTypes, maxAudioBytes);
  if (!audioContainerMatches(audio, 'mp3')) throw new Error('Invalid synthesized audio');
  return audio;
}

// Remove speech credentials before spawning workspace tools or native servers.
export function takeVoiceEnvironment(env) {
  const voice = {};
  for (const name of Object.keys(env)) {
    if (!/^KCODER_STUDIO_(ASR|TTS)_/.test(name)) continue;
    voice[name] = env[name];
    if (name.endsWith('_API_KEY')) delete env[name];
  }
  return voice;
}

export function createGatewayVoiceRoutes({
  env = process.env, authRequired, isAllowedOrigin, jsonResponse, fetchImpl = fetch, timeoutMs = timeoutMilliseconds,
}) {
  const catalog = { asr: serviceCatalog(env, 'ASR'), tts: serviceCatalog(env, 'TTS') };
  const asrMaxRecordingSeconds = Number(env.KCODER_STUDIO_ASR_MAX_RECORDING_SECONDS);
  let activeRequests = 0;
  return async ({ request, response, pathname, authSession }) => {
    const route = routes.get(pathname);
    if (!route) return false;
    if (!authRequired || !authSession) { jsonResponse(response, 401, { code: 'AUTHENTICATION_REQUIRED' }); return true; }
    const method = ['capabilities', 'options'].includes(route) ? 'GET' : 'POST';
    if (request.method !== method) { jsonResponse(response, 405, { code: 'METHOD_NOT_ALLOWED' }, { allow: method }); return true; }
    const { origin, host, authorization } = request.headers;
    const allowedOrigin = origin === undefined ? method === 'GET' || authorization !== undefined : isAllowedOrigin(origin, host);
    if (!allowedOrigin) { jsonResponse(response, 403, { code: 'SAME_ORIGIN_REQUIRED' }); return true; }
    if (route === 'options') {
      jsonResponse(response, 200, { asr: describe(catalog.asr), tts: describe(catalog.tts) });
      return true;
    }
    const services = {
      asr: selectService(request, catalog.asr, 'asr'),
      tts: selectService(request, catalog.tts, 'tts'),
    };
    if (route === 'capabilities') {
      const capabilities = { asr: !!services.asr, tts: !!services.tts };
      if (services.asr?.protocol === 'azure') capabilities.asrPcm = true;
      if (services.asr && Number.isInteger(asrMaxRecordingSeconds) &&
          asrMaxRecordingSeconds >= 1 && asrMaxRecordingSeconds <= 55) {
        capabilities.asrMaxRecordingSeconds = asrMaxRecordingSeconds;
      }
      jsonResponse(response, 200, capabilities);
      return true;
    }
    const service = services[route];
    if (!service && route !== 'check') { jsonResponse(response, 503, { code: 'VOICE_UNAVAILABLE' }); return true; }
    if (activeRequests >= maxActiveRequests) { jsonResponse(response, 429, { code: 'VOICE_BUSY' }); return true; }
    if (request.headers['content-encoding'] !== undefined && request.headers['content-encoding'] !== 'identity') {
      jsonResponse(response, 415, { code: 'VOICE_UNSUPPORTED_MEDIA_TYPE' }); return true;
    }

    activeRequests++;
    const deadline = AbortSignal.timeout(timeoutMs);
    const disconnect = new AbortController();
    const onClose = () => { if (!response.writableEnded) disconnect.abort(); };
    response.once('close', onClose);
    if (response.destroyed) disconnect.abort();
    const signal = AbortSignal.any([deadline, disconnect.signal]);
    try {
      if (route === 'check') {
        const [asr, tts] = await Promise.all([
          checkService(services.asr, fetchImpl, signal, request.headers['x-kcoder-voice-model']),
          checkService(services.tts, fetchImpl, signal),
        ]);
        signal.throwIfAborted();
        jsonResponse(response, 200, { asr, tts });
      } else if (route === 'asr') {
        const transcript = await transcribe(request, service, signal, fetchImpl);
        signal.throwIfAborted();
        jsonResponse(response, 200, transcript);
      } else {
        const audio = await synthesize(request, service, signal, fetchImpl);
        signal.throwIfAborted();
        response.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': audio.length,
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.end(audio);
      }
    } catch (error) {
      if (!response.destroyed && !response.writableEnded && !disconnect.signal.aborted) {
        if (response.headersSent) response.destroy();
        else if (deadline.aborted) jsonResponse(response, 504, { code: 'VOICE_TIMEOUT' }, { connection: 'close' });
        else if (error?.code === 'REQUEST_BODY_TOO_LARGE' || error instanceof VoiceRequestError && error.status === 413) {
          jsonResponse(response, 413, { code: 'VOICE_INPUT_TOO_LARGE' }, { connection: 'close' });
        } else if (error instanceof VoiceRequestError) jsonResponse(response, error.status, { code: error.code });
        else jsonResponse(response, 502, { code: 'VOICE_UPSTREAM_FAILED' });
      }
    } finally {
      response.off('close', onClose);
      activeRequests--;
    }
    return true;
  };
}
