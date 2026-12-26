import { VoiceRequestError, readVoiceResponse } from './voice-http.mjs';
import { isCloudSpeech, needsPcmSpeech } from '../shared/cloudSpeech.mjs';
import { cloudService, cloudSpeechRequest, cloudSpeechResult, cloudTranscriptRequest, cloudTranscriptResult,
  cloudChoices, checkCloudService } from './cloud-speech.mjs';
import { voiceStore, parseVoiceConfig, publicVoiceConfig, voiceFetcher } from './voice-service-store.mjs';
import { finished } from 'node:stream/promises';
import { requestBodyBytes } from './gateway-http-body.js';
import { isTokenPlanBase, tokenPlanBase, tokenPlanModel, tokenPlanVoices } from '../shared/voiceTokenPlan.mjs';

const maxAudioBytes = 16 * 1024 * 1024;
const maxJsonBytes = 64 * 1024;
const maxCatalogBytes = 2 * 1024 * 1024;
const maxSpeechCharacters = 4096;
const maxActiveRequests = 4;
const timeoutMilliseconds = 60_000;
const decoder = new TextDecoder('utf-8', { fatal: true });
const routes = new Map([
  ['/api/voice/capabilities', 'capabilities'],
  ['/api/voice/options', 'options'],
  ['/api/voice/services', 'services'],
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

function serviceConfiguration(env, service, id) {
  const prefix = 'KCODER_STUDIO_' + service + '_' + (id === 'default' ? '' : id + '_');
  const configuredProtocol = env[prefix + 'PROTOCOL']?.trim() || 'openai';
  const label = env[prefix + 'LABEL']?.trim().slice(0, 80) || id;
  if (isCloudSpeech(configuredProtocol)) {
    const field = name => env[prefix + name]?.trim() ?? '';
    const legacy = configuredProtocol === 'volcengine' && Boolean(field('APP_ID'));
    const tencent = configuredProtocol === 'tencent';
    try {
      return cloudService({ id, label, protocol: configuredProtocol, kind: service.toLowerCase(),
        base: field('BASE_URL').replace(/\/+$/, ''), model: field('MODEL'), voice: field('VOICE'),
        key: field(tencent ? 'SECRET_KEY' : legacy ? 'ACCESS_TOKEN' : 'API_KEY'),
        credentialId: tencent ? field('SECRET_ID') : legacy ? field('APP_ID') : '', legacy,
        choices: field('VOICES').split(',').map(v => v.trim()) });
    } catch { return null; }
  }
  if (!['openai', 'azure', 'token-plan'].includes(configuredProtocol)) return null;
  const base = env[prefix + 'BASE_URL']?.trim() || (configuredProtocol === 'token-plan' ? tokenPlanBase : '');
  const tokenPlan = configuredProtocol !== 'azure' && isTokenPlanBase(base);
  if (configuredProtocol === 'token-plan' && !tokenPlan) return null;
  const protocol = tokenPlan ? 'token-plan' : configuredProtocol;
  const model = env[prefix + 'MODEL']?.trim() || (tokenPlan ? tokenPlanModel[service.toLowerCase()]
    : protocol === 'azure' ? 'Azure Speech' : '');
  const voice = env[prefix + 'VOICE']?.trim() || (tokenPlan && service === 'TTS' ? tokenPlanVoices[0] : undefined);
  const key = env[prefix + 'API_KEY']?.trim();
  if (tokenPlan && !key) return null;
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
    const root = url.pathname.replace(/\/+$/, '');
    const catalogUrl = url.origin + root + '/models';
    if (tokenPlan) url.pathname = service === 'ASR'
      ? '/api/v1/services/aigc/multimodal-generation/generation' : '/api/v1/services/audio/tts/SpeechSynthesizer';
    else if (azure) url.pathname = service === 'ASR'
      ? '/speech/recognition/conversation/cognitiveservices/v1' : '/cognitiveservices/v1';
    else url.pathname = root + (service === 'ASR' ? '/audio/transcriptions' : '/audio/speech');
    const selected = service === 'ASR' ? model : voice;
    const configured = env[prefix + (service === 'ASR' ? 'MODELS' : 'VOICES')] ?? '';
    const alternatives = tokenPlan && service === 'ASR' ? [] : configured.split(',').map(item => item.trim());
    const choices = [...new Set([selected, ...alternatives])]
      .filter(item => item && item.length <= 128 && !/[\x00-\x1f\x7f]/.test(item)).slice(0, 32);
    const locale = new Intl.Locale(env[prefix + 'LANGUAGE'] || 'zh-CN').baseName;
    return { id, label, protocol, locale, url: url.href, catalogUrl, model, voice, key, choices };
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
  return Array.from(services.values(), ({ id, label, protocol, choices, config }) => ({ id, label, protocol, choices, ...(config && { config }) }));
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
  const model = request.headers['x-kcoder-voice-model'];
  if (model !== undefined && !service.choices.includes(model)) throw new VoiceRequestError(400, 'VOICE_INVALID_MODEL');
  if (needsPcmSpeech(service.protocol)) {
    if (extension !== 'wav' || bytes.length < 44 || bytes.readUInt16LE(20) !== 1 ||
        bytes.readUInt16LE(22) !== 1 || bytes.readUInt32LE(24) !== 16000 || bytes.readUInt16LE(34) !== 16) {
      throw new VoiceRequestError(415, 'VOICE_UNSUPPORTED_MEDIA_TYPE');
    }
    if (isCloudSpeech(service.protocol)) return cloudTranscriptRequest(service, bytes, language, model ?? service.model);
    const locale = language ? new Intl.Locale(request.headers['x-kcoder-voice-language']).maximize() : null;
    const url = new URL(service.url);
    url.searchParams.set('language', locale ? locale.language + '-' + locale.region : service.locale);
    return { url: url.href, body: bytes, headers: { 'Ocp-Apim-Subscription-Key': service.key,
      'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000' } };
  }
  if (service.protocol === 'token-plan') {
    const data = 'data:' + normalizedAudioTypes[extension] + ';base64,' + bytes.toString('base64');
    return {
      url: service.url,
      body: JSON.stringify({
        model: model ?? service.model,
        input: { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data } }] }] },
        parameters: { format: extension === 'mp4' ? 'm4a' : extension, ...(language && { language_hints: [language] }) },
      }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + service.key },
    };
  }
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: normalizedAudioTypes[extension] }), `recording.${extension}`);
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
  if (isCloudSpeech(service.protocol)) return cloudSpeechRequest(service, text, voice, speed);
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
    body: JSON.stringify(service.protocol === 'token-plan'
      ? { model: service.model, input: { text, voice, format: 'mp3', sample_rate: 22050, rate: speed } }
      : { model: service.model, voice, speed, input: text, response_format: 'mp3' }),
    headers: { 'content-type': 'application/json', ...(service.key ? { authorization: 'Bearer ' + service.key } : {}) },
  };
}

async function checkService(service, fetchImpl, signal, selectedModel) {
  fetchImpl = voiceFetcher(service?.config?.pem, fetchImpl);
  if (!service) return 'disabled';
  if (selectedModel !== undefined && !service.choices.includes(selectedModel)) return 'missing';
  if (isCloudSpeech(service.protocol)) return checkCloudService(service, signal, fetchImpl);
  if (service.protocol === 'azure') return 'unknown';
  try {
    const catalog = await fetchImpl(new URL(service.catalogUrl), {
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { accept: 'application/json', ...(service.key ? { authorization: 'Bearer ' + service.key } : {}) },
    });
    if ([401, 403].includes(catalog.status)) {
      await catalog.body?.cancel();
      return 'unauthorized';
    }
    if ([404, 405].includes(catalog.status)) {
      await catalog.body?.cancel();
      return 'unknown';
    }
    const bytes = await readVoiceResponse(catalog, transcriptionResponseTypes, maxCatalogBytes);
    const { data } = JSON.parse(decoder.decode(bytes));
    if (!Array.isArray(data)) return 'unknown';
    return data.some(item => item?.id === (selectedModel ?? service.model)) ? 'ready' : 'missing';
  } catch (error) {
    const code = error.cause?.code ?? error.code;
    if (typeof code === 'string' && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ISSUER/.test(code)) return 'certificate';
    return 'unreachable';
  }
}

async function checkVoiceResponse(response, { tokenPlanAsr = false } = {}) {
  if (response.ok) return;
  if (tokenPlanAsr && response.status === 400) {
    // Token Plan can return an empty JSON object for silence or background
    // noise. An empty rejection is not proof of a configuration failure.
    const bytes = await readVoiceResponse(response, transcriptionResponseTypes, 256, true).catch(() => null);
    if (bytes && /^\s*\{\s*\}\s*$/.test(bytes.toString('utf8'))) {
      throw new VoiceRequestError(502, 'VOICE_ASR_NO_RESULT');
    }
  } else {
    await response.body?.cancel().catch(() => {});
  }
  // Never pass through provider error text, signed URLs or response headers.
  if ([401, 403].includes(response.status)) throw new VoiceRequestError(502, 'VOICE_UPSTREAM_AUTH');
  if (response.status === 402) throw new VoiceRequestError(502, 'VOICE_UPSTREAM_QUOTA');
  if (response.status === 429) throw new VoiceRequestError(429, 'VOICE_BUSY');
  if ([400, 422].includes(response.status)) throw new VoiceRequestError(502, 'VOICE_UPSTREAM_PARAMETERS');
  throw new VoiceRequestError(502, 'VOICE_UPSTREAM_FAILED');
}

async function transcribe(request, service, signal, fetchImpl) {
  fetchImpl = voiceFetcher(service?.config?.pem, fetchImpl);
  const { url, body, headers } = await transcriptionForm(request, service, signal);
  const upstream = await fetchImpl(url, {
    method: 'POST', body, redirect: 'error', signal, headers: { accept: 'application/json', ...headers },
  });
  if (isCloudSpeech(service.protocol)) {
    const text = await cloudTranscriptResult(service, upstream);
    if (typeof text !== 'string' || !text.isWellFormed()) throw new Error('Invalid voice transcription');
    return { text: text.trim() };
  }
  // DashScope includes per-word timing data in addition to the transcript.
  await checkVoiceResponse(upstream, {
    tokenPlanAsr: service.protocol === 'token-plan' && service.model === tokenPlanModel.asr,
  });
  const bytes = await readVoiceResponse(upstream, transcriptionResponseTypes,
    service.protocol === 'token-plan' ? 2 * 1024 * 1024 : maxJsonBytes);
  const result = JSON.parse(decoder.decode(bytes));
  if (service.protocol === 'azure') {
    if (['NoMatch', 'InitialSilenceTimeout'].includes(result.RecognitionStatus)) return { text: '' };
    if (result.RecognitionStatus !== 'Success') throw new Error('Recognition failed');
  }
  const text = service.protocol === 'azure' ? result.DisplayText
    : service.protocol === 'token-plan' ? result.output?.text : result.text;
  if (typeof text !== 'string' || !text.isWellFormed()) throw new Error('Invalid voice transcription');
  return { text: text.trim() };
}

async function tokenPlanAudio(upstream, signal, fetchImpl) {
  const bytes = await readVoiceResponse(upstream, transcriptionResponseTypes, maxJsonBytes);
  const source = JSON.parse(decoder.decode(bytes)).output?.audio?.url;
  if (typeof source !== 'string' || source.length > 8192) throw new Error('Invalid audio location');
  const url = new URL(source);
  if (url.hostname !== 'dashscope-result-bj.oss-cn-beijing.aliyuncs.com' || url.port ||
      url.username || url.password || url.hash || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Unexpected audio location');
  }
  // The signed OSS link may use HTTP. Use TLS and never forward the API key or custom CA.
  url.protocol = 'https:';
  signal.throwIfAborted();
  return fetchImpl(url.href, { redirect: 'error', signal, headers: { accept: 'audio/mpeg' } });
}

async function synthesize(request, service, signal, fetchImpl) {
  const fetchService = voiceFetcher(service?.config?.pem, fetchImpl);
  const { body, headers } = await speechPayload(request, service, signal);
  const tokenPlan = service.protocol === 'token-plan';
  const cloud = isCloudSpeech(service.protocol);
  const upstream = await fetchService(service.url, {
    method: 'POST', body, redirect: 'error', signal, headers: { accept: tokenPlan || cloud ? 'application/json' : 'audio/mpeg', ...headers },
  });
  if (!cloud) await checkVoiceResponse(upstream);
  const response = tokenPlan ? await tokenPlanAudio(upstream, signal, fetchImpl) : upstream;
  const audio = cloud ? await cloudSpeechResult(service, response, maxAudioBytes)
    : await readVoiceResponse(response, speechResponseTypes, maxAudioBytes);
  if (!audioContainerMatches(audio, 'mp3')) throw new Error('Invalid synthesized audio');
  return audio;
}

function managedService(entry) {
  if (isCloudSpeech(entry.protocol)) return { ...cloudService(entry), config: publicVoiceConfig(entry) };
  const kind = entry.kind.toUpperCase();
  const fields = { BASE_URL: entry.base, LABEL: entry.label, PROTOCOL: entry.protocol, REGION: entry.region,
    MODEL: entry.model, VOICE: entry.voice, API_KEY: entry.key,
    [kind === 'ASR' ? 'MODELS' : 'VOICES']: (entry.choices ?? []).join(',') };
  const env = Object.fromEntries(Object.entries(fields).map(([name, value]) => ['KCODER_STUDIO_' + kind + '_' + name, value]));
  const service = serviceConfiguration(env, kind, 'default');
  if (!service || !service.choices.length) throw new Error('Invalid saved service');
  return { ...service, id: entry.id, config: publicVoiceConfig(entry) };
}

async function discover(config, signal, fetchImpl) {
  if (isCloudSpeech(config.protocol)) return cloudChoices(config, signal, fetchImpl);
  const fetchService = voiceFetcher(config.pem, fetchImpl);
  const azure = config.protocol === 'azure';
  const headers = { accept: 'application/json' };
  if (azure) headers['Ocp-Apim-Subscription-Key'] = config.key;
  else if (config.key) headers.authorization = 'Bearer ' + config.key;
  const list = async (url, voices) => {
    try {
      const result = await fetchService(url, { headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
      const data = JSON.parse(decoder.decode(await readVoiceResponse(result, transcriptionResponseTypes, maxCatalogBytes)));
      const items = Array.isArray(data) ? data : (voices ? data.voices : data.models) ?? data.data;
      if (!Array.isArray(items)) return [];
      return [...new Set(items.map(item => typeof item === 'string' ? item : item?.ShortName ?? item?.id ?? item?.name)
        .filter(id => typeof id === 'string' && /^[ -~]{1,128}$/.test(id) && (!config.key || !id.includes(config.key))))].slice(0, 512);
    } catch { return []; }
  };
  if (azure) return { models: [], voices: await list('https://' + config.region + '.tts.speech.microsoft.com/cognitiveservices/voices/list', true) };
  if (isTokenPlanBase(config.base)) {
    const ids = await list(tokenPlanBase + '/models', false);
    const models = ids.filter(id => id === tokenPlanModel[config.kind]);
    return { models, voices: config.kind === 'tts' && models.length ? tokenPlanVoices : [] };
  }
  const [models, voices] = await Promise.all([
    list(config.base + '/models', false),
    config.kind === 'tts' ? list(config.base + '/audio/voices', true) : [],
  ]);
  return { models, voices: config.kind === 'tts' && !voices.length
    ? await list(config.base + '/voices', true) : voices };
}

// Remove speech credentials before spawning workspace tools or native servers.
export function takeVoiceEnvironment(env) {
  const voice = {};
  for (const name of Object.keys(env)) {
    const normalized = name.toUpperCase();
    if (!/^KCODER_STUDIO_(ASR|TTS)_/.test(normalized)) continue;
    if (name === normalized || !Object.hasOwn(voice, normalized)) voice[normalized] = env[name];
    if (/_(API_KEY|APP_ID|ACCESS_TOKEN|SECRET_ID|SECRET_KEY)$/.test(normalized)) delete env[name];
  }
  return voice;
}

export function createGatewayVoiceRoutes({
  storageDirectory, isAdmin = () => false, env = process.env, authRequired, isAllowedOrigin, jsonResponse, fetchImpl = fetch, timeoutMs = timeoutMilliseconds,
}) {
  const store = storageDirectory && voiceStore(storageDirectory);
  const predefined = { asr: serviceCatalog(env, 'ASR'), tts: serviceCatalog(env, 'TTS') };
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
    const authorized = () => Boolean(store && isAdmin(request, authSession));
    const manage = authorized();
    if (route === 'services' && (!manage || !origin || mediaType(request.headers['content-type']) !== 'application/json')) {
      jsonResponse(response, 403, { code: 'VOICE_ADMIN_REQUIRED' }); return true;
    }
    const catalog = { asr: new Map(predefined.asr), tts: new Map(predefined.tts) };
    let saved = [];
    if (manage) {
      try {
        saved = await store.list();
        for (const entry of saved) {
          const service = managedService(entry);
          catalog[entry.kind].set(entry.id, service);
        }
      } catch {
        jsonResponse(response, 503, { code: 'VOICE_STORAGE_ERROR' }); return true;
      }
    }
    if (manage && !authorized()) { jsonResponse(response, 403, { code: 'VOICE_ADMIN_REQUIRED' }); return true; }
    if (route === 'options') {
      jsonResponse(response, 200, { asr: describe(catalog.asr), tts: describe(catalog.tts), ...(manage && { manage }) });
      return true;
    }
    const services = {
      asr: selectService(request, catalog.asr, 'asr'),
      tts: selectService(request, catalog.tts, 'tts'),
    };
    if (route === 'capabilities') {
      const capabilities = { asr: !!services.asr, tts: !!services.tts, ...(manage && { manage }) };
      if (needsPcmSpeech(services.asr?.protocol)) capabilities.asrPcm = true;
      if (services.asr && Number.isInteger(asrMaxRecordingSeconds) &&
          asrMaxRecordingSeconds >= 1 && asrMaxRecordingSeconds <= 55) {
        capabilities.asrMaxRecordingSeconds = asrMaxRecordingSeconds;
      }
      jsonResponse(response, 200, capabilities);
      return true;
    }
    const service = services[route];
    if (!service && route !== 'check' && route !== 'services') { jsonResponse(response, 503, { code: 'VOICE_UNAVAILABLE' }); return true; }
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
      if (route === 'services') {
        const bytes = await readVoiceInput(request, 96 * 1024, signal);
        let input;
        try { input = JSON.parse(decoder.decode(bytes)); } catch {}
        if (!input || !['asr', 'tts'].includes(input.kind) || !['save','delete','discover'].includes(input.action))
          throw new VoiceRequestError(400, 'VOICE_INVALID_CONFIG');
        const previous = saved.find(row => row.id === input.id && row.kind === input.kind);
        if ((input.id || input.action === 'delete') && (!previous || previous.revision !== input.revision))
          throw new VoiceRequestError(409, 'VOICE_CHANGED');
        let config;
        if (input.action !== 'delete') {
          try { config = parseVoiceConfig(input, previous, input.action === 'discover'); }
          catch { throw new VoiceRequestError(400, 'VOICE_INVALID_CONFIG'); }
        }
        signal.throwIfAborted();
        if (!authorized()) throw new VoiceRequestError(403, 'VOICE_ADMIN_REQUIRED');
        if (input.action === 'discover') {
          const result = await discover(config, signal, fetchImpl);
          jsonResponse(response, 200, result);
        } else {
          let entry;
          try { entry = await store.change(previous, config, () => !signal.aborted && authorized()); }
          catch { throw new VoiceRequestError(409, 'VOICE_STORAGE_ERROR'); }
          jsonResponse(response, 200, { id: entry?.id ?? previous.id });
        }
      } else if (route === 'check') {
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
          const size = Number(request.headers['content-length']);
          const limit = route === 'asr' ? maxAudioBytes : maxJsonBytes;
          // Closing while the client is still sending can reset its socket on
          // Windows before it reads the 413. Discard bounded uploads without
          // buffering and retain the admission slot until the drain ends.
          const drain = !request.complete && size > limit && size <= limit * 2;
          jsonResponse(response, 413, { code: 'VOICE_INPUT_TOO_LARGE' }, drain ? {} : { connection: 'close' });
          if (drain) {
            request.resume();
            const drainSignal = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
            await finished(request, { signal: drainSignal, cleanup: true }).catch(() => {
              if (!request.complete) request.destroy();
            });
          }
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
