import { randomUUID, X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { writePrivateFile } from '../../kcoder-channel-host/src/jsonc-file.mjs';
import { createSshCredentialCipher } from './ssh-credential-cipher.js';
import { cloudService } from './cloud-speech.mjs';
import { cloudSpeechPreset, isCloudSpeech } from '../shared/cloudSpeech.mjs';
import { isTokenPlanBase, tokenPlanModel } from '../shared/voiceTokenPlan.mjs';

const binding = id => ({ id, host: 'voice', username: 'gateway', authMethod: 'voice-service-v1' });
const limit = 1024 * 1024;

// Gateway storage is protected by its instance lease. Serialize revision checks
// and atomic publication here; never write a plaintext service or return its key.
export function voiceStore(directory) {
  const root = join(directory, 'voice-services');
  const file = join(root, 'catalog.json');
  const cipher = createSshCredentialCipher({ keyPath: join(root, '.voice-key') });
  let pending = Promise.resolve();
  let loaded;
  async function verifyDirectory() {
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink() ||
        (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o077)))) throw Error('Unsafe voice storage');
  }
  async function load() {
    let handle;
    try {
      await verifyDirectory();
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    let rows;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw Error('Invalid voice store');
      const data = JSON.parse(await handle.readFile('utf8'));
      if (data.version !== 1 || !Array.isArray(data.rows) || data.rows.length > 32) throw Error('Invalid voice records');
      rows = data.rows;
    } finally { await handle.close(); }
    const result = [];
    for (const { id, sealed } of rows) {
      const entry = JSON.parse(await cipher.decrypt(sealed, binding(id)));
      if (entry.id !== id || !/^user-[a-f0-9-]{36}$/.test(id)) throw Error('Invalid voice identity');
      result.push({ entry, sealed });
    }
    return result;
  }
  const read = () => loaded ??= load().catch(error => { loaded = null; throw error; });
  return {
    async list() { return (await read()).map(row => row.entry); },
    change(previous, config, authorized) {
      const operation = pending.then(async () => {
        const rows = await read();
        if (previous && !rows.some(row => row.entry === previous)) throw Error('Voice service changed');
        const next = rows.filter(row => row.entry !== previous);
        await mkdir(root, { recursive: true, mode: 0o700 });
        await verifyDirectory();
        let entry;
        if (config) {
          if (next.filter(row => row.entry.kind === config.kind).length >= 16) throw Error('Voice catalog full');
          entry = { ...config, id: previous?.id ?? 'user-' + randomUUID(), revision: randomUUID() };
          const text = JSON.stringify(entry);
          if (Buffer.byteLength(text) > 16000) throw Error('Voice profile too large');
          next.push({ entry, sealed: await cipher.encrypt(text, binding(entry.id)) });
        }
        if (!authorized()) throw Error('Voice owner changed');
        await writePrivateFile(file, JSON.stringify({ version: 1, rows: next.map(row => ({ id: row.entry.id, sealed: row.sealed })) }), limit);
        loaded = Promise.resolve(next);
        return entry;
      });
      pending = operation.catch(() => {});
      return operation;
    },
  };
}

export function publicVoiceConfig({ key, credentialId, ...config }) {
  return { ...config, hasKey: Boolean(key), ...(credentialId && { hasCredentialId: true }) };
}

export function parseVoiceConfig(input, previous, discovery = false) {
  const field = (name, max = 128) => {
    const value = input[name] ?? '';
    if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw Error('Invalid voice field');
    return value.trim();
  };
  const kind = field('kind');
  const protocol = field('protocol');
  if (!['asr', 'tts'].includes(kind) || !(['azure', 'openai', 'token-plan'].includes(protocol) || isCloudSpeech(protocol))) throw Error('Invalid voice type');
  const azure = protocol === 'azure';
  const region = azure ? field('region', 48) : '';
  if (azure && !/^[a-z0-9-]+$/.test(region)) throw Error('Invalid region');
  const cloud = cloudSpeechPreset(protocol, kind, field('model'));
  const url = azure ? null : new URL(field('base', 2048) || cloud?.base || '');
  if (url && (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)) throw Error('Invalid endpoint');
  const base = url ? url.href.replace(/\/+$/, '') : '';
  const pem = input.pem ?? '';
  if (typeof pem !== 'string' || pem.length > 10000) throw Error('Invalid certificate');
  if (pem && (url?.protocol !== 'https:' || !/^-----BEGIN CERTIFICATE-----[\sa-zA-Z0-9+/=]+-----END CERTIFICATE-----$/.test(pem.trim()) ||
      !new X509Certificate(pem).raw.length)) throw Error('Invalid certificate');
  const newKey = field('key', 4096);
  const key = newKey || (input.clearKey ? '' : previous?.key ?? '');
  if (cloud) {
    const legacy = protocol === 'volcengine' && input.legacy === true;
    const dual = legacy || protocol === 'tencent';
    const unchanged = previous?.protocol === protocol && previous.base === base && previous.legacy === legacy;
    const credentialId = dual ? field('credentialId') || (unchanged ? previous.credentialId : '') : '';
    if (!newKey && (!unchanged || credentialId !== previous.credentialId)) throw Error('Reenter credentials');
    const label = field('label',80);
    if (!discovery && !label) throw Error('Missing voice label');
    const profile = { kind, protocol, base, key, legacy, credentialId, label, pem, region,
      model: field('model'), voice: kind === 'tts' ? field('voice') : '',
      choices: Array.isArray(input.choices) ? input.choices.slice(0,31) : [] };
    const {model,voice,choices} = cloudService(profile);
    return { ...profile, model, voice, choices };
  }
  if (previous?.key && !newKey && !input.clearKey &&
      (previous.base !== base || previous.region !== region || previous.pem !== pem || previous.protocol !== protocol)) throw Error('Reenter key');
  if ((azure && !key) || (key && (!/^[A-Za-z0-9._~+/-]+=*$/.test(key) ||
      (url?.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))) throw Error('Invalid credential');
  const label = field('label', 80);
  const model = azure ? 'Azure Speech' : field('model');
  const voice = kind === 'tts' ? field('voice') : '';
  const tokenPlan = isTokenPlanBase(base);
  if (protocol === 'token-plan' && !tokenPlan) throw Error('Invalid Token Plan endpoint');
  if (tokenPlan && (pem || !key || (!discovery && model !== tokenPlanModel[kind]))) throw Error('Invalid Token Plan configuration');
  if (!discovery && (!label || !model || (kind === 'tts' && !voice))) throw Error('Missing voice fields');
  const choices = Array.isArray(input.choices) ? input.choices.filter(value =>
    typeof value === 'string' && /^[ -~]{1,128}$/.test(value) && !value.includes(',') && (!key || !value.includes(key))).slice(0, 31) : [];
  return { kind, label, model, voice, region, protocol, base, key, pem, choices };
}

// Per-service TLS trust. No redirects, global trust changes or disabled verification.
export function voiceFetcher(pem, fallback) {
  if (!pem) return fallback;
  return async (url, options) => {
    const request = new Request(url, options);
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    const headers = Object.fromEntries(request.headers);
    if (body) headers['content-length'] = String(body.length);
    return new Promise((resolve, reject) => {
      const req = httpsRequest(url, { method: request.method, headers, signal: options.signal, ca: pem,
        agent: false, rejectUnauthorized: true }, res => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(new Response(null, { status: res.statusCode }));
          return;
        }
        resolve(new Response(Readable.toWeb(res), { headers: { 'content-type': res.headers['content-type'] ?? '' } }));
      });
      req.once('error', reject);
      req.end(body);
    });
  };
}
