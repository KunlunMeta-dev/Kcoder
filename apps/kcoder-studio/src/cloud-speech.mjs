import { createHash, createHmac, randomUUID } from 'node:crypto';
import { cloudSpeechPreset, miniMaxBases } from '../shared/cloudSpeech.mjs';
import { VoiceRequestError, readVoiceResponse } from './voice-http.mjs';

const jsonTypes = new Set(['application/json']);
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const contentType = 'application/json; charset=utf-8';
const invalid = () => {
  throw new VoiceRequestError(400, 'VOICE_INVALID_CONFIG');
};
const failed = () => {
  throw new VoiceRequestError(502, 'VOICE_UPSTREAM_FAILED');
};
const denied = () => {
  throw new VoiceRequestError(502, 'VOICE_UPSTREAM_AUTH');
};
const badParams = () => {
  throw new VoiceRequestError(502, 'VOICE_UPSTREAM_PARAMETERS');
};
const busy = () => {
  throw new VoiceRequestError(429, 'VOICE_BUSY');
};
const quota = () => {
  throw new VoiceRequestError(502, 'VOICE_UPSTREAM_QUOTA');
};

function validVoice(protocol, value) {
  if (typeof value !== 'string') return false;
  if (protocol === 'tencent') return /^[1-9]\d{0,8}$/.test(value);
  return /^[ -~]{1,128}$/.test(value) && !value.includes(',') && value.trim() === value;
}

// Shared validation for editor-managed credentials and environment providers.
// Neither custom origins nor a custom CA can redirect vendor credentials.
export function cloudService(config) {
  const { kind, protocol, key, credentialId = '', legacy = false } = config;
  const preset = cloudSpeechPreset(protocol, kind, config.model);
  const base = config.base || preset.base;
  const model = config.model || preset.models[0];
  const voice = kind === 'tts' ? config.voice || preset.voices[0] : '';
  if (
    !['tts', 'asr'].includes(kind) ||
    config.pem ||
    !preset.models.includes(model) ||
    (protocol === 'minimax' ? !miniMaxBases.includes(base) : base !== preset.base)
  )
    invalid();
  if (typeof key !== 'string' || !/^[!-~]{1,4096}$/.test(key)) invalid();
  if (legacy && protocol !== 'volcengine') invalid();
  if (protocol === 'tencent' || legacy) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(credentialId)) invalid();
  } else if (credentialId) invalid();
  if (kind === 'tts' && !validVoice(protocol, voice)) invalid();
  const options =
    kind === 'asr'
      ? preset.models
      : [
          ...preset.voices,
          ...(config.choices ?? []).filter(
            (id) => validVoice(protocol, id) && !id.includes(key) && (!credentialId || !id.includes(credentialId)),
          ),
        ];
  const choices = [...new Set([kind === 'asr' ? model : voice, ...options])].slice(0, 32);
  const suffix = {
    volcengine: kind === 'asr' ? '/auc/bigmodel/recognize/flash' : '/tts/unidirectional/sse',
    minimax: kind === 'asr' ? '/speech_to_text' : '/t2a_v2',
    tencent: '/',
  }[protocol];
  return { ...config, model, voice, base, choices, url: base + suffix };
}

function volcHeaders(service) {
  const asr = service.kind === 'asr';
  const auth = service.legacy
    ? { [asr ? 'X-Api-App-Key' : 'X-Api-App-Id']: service.credentialId, 'X-Api-Access-Key': service.key }
    : { 'X-Api-Key': service.key };
  return {
    ...auth,
    'Content-Type': 'application/json',
    'X-Api-Resource-Id': service.model,
    'X-Api-Request-Id': randomUUID(),
    ...(asr && { 'X-Api-Sequence': '-1' }),
  };
}

const sha256 = (input) => createHash('sha256').update(input).digest('hex');
const hmac = (key, input) => createHmac('sha256', key).update(input).digest();

// Tencent TC3 signs the exact UTF-8 request bytes. Only the product and
// operation below can be signed, never a URL or header supplied by the renderer.
function tencentRequest(service, payload) {
  const asr = service.kind === 'asr';
  const product = asr ? 'asr' : 'tts';
  const action = asr ? 'SentenceRecognition' : 'TextToVoice';
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const scope = date + '/' + product + '/tc3_request';
  const host = product + '.tencentcloudapi.com';
  const fields = 'content-type;host';
  const canonical = ['POST', '/', '', 'content-type:' + contentType, 'host:' + host, '', fields, sha256(body)].join(
    '\n',
  );
  const signed = ['TC3-HMAC-SHA256', timestamp, scope, sha256(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac('TC3' + service.key, date), product), 'tc3_request');
  const signature = hmac(signingKey, signed).toString('hex');
  return {
    url: 'https://' + host + '/',
    body,
    headers: {
      'Content-Type': contentType,
      'X-TC-Action': action,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Version': asr ? '2019-06-14' : '2019-08-23',
      Authorization:
        'TC3-HMAC-SHA256 Credential=' +
        service.credentialId +
        '/' +
        scope +
        ', SignedHeaders=' +
        fields +
        ', Signature=' +
        signature,
    },
  };
}

export function cloudTranscriptRequest(service, bytes, language, model) {
  if (service.protocol === 'tencent') {
    if (Math.ceil(bytes.length / 3) * 4 > 3 * 1024 * 1024) throw new VoiceRequestError(413, 'VOICE_INPUT_TOO_LARGE');
    const engine = language === 'en' && model === '16k_zh' ? '16k_en' : model;
    return tencentRequest(service, {
      EngSerViceType: engine,
      SourceType: 1,
      VoiceFormat: 'wav',
      Data: bytes.toString('base64'),
      DataLen: bytes.length,
    });
  }
  if (service.protocol === 'volcengine') {
    return {
      url: service.url,
      headers: volcHeaders(service),
      body: JSON.stringify({
        user: { uid: 'kcoder-studio' },
        audio: { data: bytes.toString('base64'), format: 'wav' },
        request: { model_name: 'bigmodel', enable_itn: true, enable_punc: true },
      }),
    };
  }
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: 'audio/wav' }), 'recording.wav');
  form.set('model', model);
  form.set('response_format', 'json');
  form.set('stream', 'false');
  return {
    url: service.url,
    body: form,
    headers: { authorization: 'Bearer ' + service.key, ...(language && { language }) },
  };
}

function tencentSpeed(multiplier) {
  // Interpolate the documented rate points: 0.6x, 0.8x, 1x, 1.2x, 1.5x, 2.5x.
  if (multiplier <= 1.2) return Math.max(-2, Math.round((multiplier - 1) * 500) / 100);
  if (multiplier < 1.5) return Math.round((1 + (multiplier - 1.2) / 0.3) * 100) / 100;
  return Math.round((2 + (multiplier - 1.5) * 4) * 100) / 100;
}

export function cloudSpeechRequest(service, text, voice, speed = 1) {
  if (service.protocol === 'tencent') {
    return tencentRequest(service, {
      Text: text,
      SessionId: randomUUID(),
      VoiceType: Number(voice),
      Codec: 'mp3',
      SampleRate: 16000,
      Speed: tencentSpeed(speed),
    });
  }
  if (service.protocol === 'volcengine') {
    return {
      url: service.url,
      headers: { ...volcHeaders(service), accept: 'text/event-stream' },
      body: JSON.stringify({
        user: { uid: 'kcoder-studio' },
        req_params: {
          text,
          speaker: voice,
          audio_params: { format: 'mp3', sample_rate: 24000, speech_rate: Math.round((speed - 1) * 100) },
        },
      }),
    };
  }
  return {
    url: service.url,
    headers: { authorization: 'Bearer ' + service.key, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: service.model,
      text,
      stream: false,
      output_format: 'hex',
      voice_setting: { voice_id: voice, speed, vol: 1, pitch: 0 },
      audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'mp3', channel: 1 },
    }),
  };
}

async function ensureOk(response) {
  if (response.ok) return;
  await response.body?.cancel().catch(() => {});
  if ([401, 403].includes(response.status)) denied();
  if (response.status === 429) busy();
  if (response.status === 402) quota();
  if ([400, 422].includes(response.status)) badParams();
  failed();
}

async function readJson(response, limit, miniMax = false) {
  // MiniMax ASR reports plan exhaustion in an HTTP 429 error envelope;
  // TTS returns the same vendor code in HTTP 200. Never relay vendor text.
  if (miniMax && !response.ok) {
    let body;
    try {
      const bytes = await readVoiceResponse(response, jsonTypes, 16 * 1024, true);
      body = JSON.parse(textDecoder.decode(bytes));
    } catch {
      /* Map non-JSON or oversized failures by HTTP status. */
    }
    const suffix =
      typeof body?.error?.message === 'string' ? body.error.message.match(/\((\d{4})\)\s*$/)?.[1] : undefined;
    const code = Number(body?.base_resp?.status_code ?? suffix ?? body?.error?.code);
    if (code) miniMaxCode(code);
  }
  await ensureOk(response);
  const bytes = await readVoiceResponse(response, jsonTypes, limit);
  return JSON.parse(textDecoder.decode(bytes));
}

function tencentResult(data) {
  const result = data?.Response;
  const code = result?.Error?.Code;
  if (!result) failed();
  if (result.Error) {
    if (/^(AuthFailure|UnauthorizedOperation|InvalidCredential)/.test(code)) denied();
    if (/^(RequestLimitExceeded|LimitExceeded|RequestLimit)/.test(code)) busy();
    if (/Balance|Arrears|NoFree|ResourceInsufficient/i.test(code)) quota();
    if (/^(InvalidParameter|MissingParameter|Unsupported)/.test(code)) badParams();
    failed();
  }
  return result;
}

function miniMaxResult(data, requireStatus = true) {
  const code = data?.base_resp?.status_code;
  if (code === 0 || (!requireStatus && code === undefined && !data?.error)) return data;
  miniMaxCode(code);
  failed();
}

function miniMaxCode(code) {
  if (code === 2056) throw new VoiceRequestError(502, 'VOICE_PLAN_EXHAUSTED');
  if ([1004, 2049].includes(code)) denied();
  if ([1002, 1039].includes(code)) busy();
  if (code === 1008) quota();
  if ([2013, 2042].includes(code)) badParams();
}

function volcStatus(code) {
  if (code === 20000000 || code === 0) return;
  if (code === 55000031) busy();
  if ([45000001, 45000002, 45000151].includes(code)) badParams();
  failed();
}

export async function cloudTranscriptResult(service, upstream) {
  if (service.protocol === 'volcengine') {
    await ensureOk(upstream);
    const code = upstream.headers.get('x-api-status-code');
    if (code !== '20000000') {
      await upstream.body?.cancel().catch(() => {});
      if (code === '20000003') return '';
      if (code) volcStatus(Number(code));
      failed();
    }
  }
  const data = await readJson(upstream, 2 * 1024 * 1024, service.protocol === 'minimax');
  if (service.protocol === 'tencent') return tencentResult(data).Result;
  if (service.protocol === 'volcengine') return data.result?.text;
  return miniMaxResult(data, false).text;
}

function base64Bytes(value, limit) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 4 * Math.ceil(limit / 3) ||
    value.length % 4 !== 0 ||
    /[^a-zA-Z0-9+/=]/.test(value)
  )
    failed();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== value) failed();
  return bytes;
}

async function volcAudio(upstream, limit) {
  await ensureOk(upstream);
  const source = await readVoiceResponse(upstream, new Set(['text/event-stream']), Math.ceil(limit * 1.5));
  const frames = textDecoder.decode(source).replaceAll('\r\n', '\n').split('\n\n');
  const chunks = [];
  let bytes = 0;
  let done = false;
  for (const frame of frames) {
    const payload = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5))
      .join('\n')
      .trim();
    if (!payload) continue;
    if (done) failed();
    const packet = JSON.parse(payload);
    volcStatus(packet.code);
    if (packet.data) {
      const chunk = base64Bytes(packet.data, limit - bytes);
      bytes += chunk.length;
      chunks.push(chunk);
    }
    done = packet.code === 20000000;
  }
  if (!done || !bytes) failed();
  return Buffer.concat(chunks, bytes);
}

export async function cloudSpeechResult(service, upstream, limit) {
  if (service.protocol === 'volcengine') return volcAudio(upstream, limit);
  const result = await readJson(upstream, 2 * limit + 64 * 1024, service.protocol === 'minimax');
  if (service.protocol === 'tencent') return base64Bytes(tencentResult(result).Audio, limit);
  const audio = miniMaxResult(result).data?.audio;
  if (typeof audio !== 'string' || !audio || audio.length > 2 * limit || audio.length % 2 || /[^a-fA-F0-9]/.test(audio))
    failed();
  return Buffer.from(audio, 'hex');
}

export async function cloudChoices(config, signal, fetchImpl) {
  const preset = cloudSpeechPreset(config.protocol, config.kind, config.model);
  if (config.protocol !== 'minimax' || config.kind !== 'tts') return { models: preset.models, voices: preset.voices };
  const upstream = await fetchImpl(config.base + '/get_voice', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.key },
    body: JSON.stringify({ voice_type: 'all' }),
  });
  const result = miniMaxResult(await readJson(upstream, 2 * 1024 * 1024, true));
  const voices = new Set();
  const voiceNames = new Map();
  for (const field of ['voice_cloning', 'voice_generation', 'system_voice']) {
    if (!Array.isArray(result[field])) continue;
    for (const item of result[field]) {
      const id = item?.voice_id;
      if (!validVoice('minimax', id) || id.includes(config.key) || voices.size >= 512) continue;
      voices.add(id);
      const name = item.voice_name ?? item.name;
      if (
        typeof name === 'string' &&
        name.length <= 100 &&
        name.trim() &&
        !name.includes(config.key) &&
        !/[\x00-\x1f\x7f]/.test(name)
      )
        voiceNames.set(id, name.trim());
    }
  }
  return {
    models: preset.models,
    voices: [...voices],
    ...(voiceNames.size && { voiceNames: Object.fromEntries(voiceNames) }),
  };
}

export async function checkCloudService(service, signal, fetchImpl) {
  if (service.protocol !== 'minimax' || service.kind !== 'tts') return 'manual';
  try {
    const { voices } = await cloudChoices(service, signal, fetchImpl);
    return voices.includes(service.voice) ? 'voice-listed' : 'manual';
  } catch (error) {
    if (error.code === 'VOICE_UPSTREAM_AUTH') return 'unauthorized';
    if (error.code === 'VOICE_PLAN_EXHAUSTED') return 'exhausted';
    if (error.code === 'VOICE_BUSY' || error.code === 'VOICE_UPSTREAM_QUOTA') return 'manual';
    return 'unreachable';
  }
}
