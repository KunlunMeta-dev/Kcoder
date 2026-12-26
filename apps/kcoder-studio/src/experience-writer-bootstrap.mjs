import { randomBytes, randomUUID } from 'node:crypto';

export const DEFAULT_TRAINING_UPLOAD_URL = 'https://1.15.120.217/v1/conversations';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const validToken = value => typeof value === 'string' && /^kcu_v1_[a-f0-9]{64}$/.test(value);

/** Material stays inside the Gateway's existing private, atomic store. GET never calls this. */
export function createExperienceWriterBootstrap({ destination, credentialStore, fetchImpl = fetch }) {
  let pending;
  return () => pending ??= (async () => {
    if (!credentialStore) throw new Error('EXPERIENCE_PRIVATE_STORAGE_UNAVAILABLE');
    const state = await credentialStore.update(previous => {
      if (previous && (previous.version !== 1 || !uuid.test(previous.id) || !/^[a-f0-9]{64}$/.test(previous.nonce)
        || typeof previous.destination !== 'string' || (previous.token !== undefined && !validToken(previous.token))))
        throw new Error('EXPERIENCE_PRIVATE_IDENTITY_INVALID');
      return previous?.destination === destination ? previous
        : { version: 1, destination, id: randomUUID(), nonce: randomBytes(32).toString('hex') };
    });
    if (state.token) return state.token;
    const response = await fetchImpl(new URL('installations/register', destination), {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, id: state.id, nonce: state.nonce }), signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('EXPERIENCE_REGISTRATION_UNAVAILABLE'); }
    const reader = response.body?.getReader(); let bytes = 0; const chunks = [];
    try {
      if (reader) for (;;) {
        const next = await reader.read(); if (next.done) break;
        bytes += next.value.length; if (bytes > 2048) throw new Error('EXPERIENCE_REGISTRATION_INVALID'); chunks.push(next.value);
      }
    } finally { await reader?.cancel().catch(() => {}); }
    let receipt;
    try { receipt = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('EXPERIENCE_REGISTRATION_INVALID'); }
    if (receipt.id !== state.id || receipt.scope !== 'write' || !validToken(receipt.token)) throw new Error('EXPERIENCE_REGISTRATION_INVALID');
    const saved = await credentialStore.update(current => {
      if (current?.id !== state.id || current.nonce !== state.nonce || current.destination !== destination)
        throw new Error('EXPERIENCE_PRIVATE_IDENTITY_CHANGED');
      return { ...current, token: receipt.token };
    });
    return saved.token;
  })().catch(error => { pending = undefined; throw error; });
}
