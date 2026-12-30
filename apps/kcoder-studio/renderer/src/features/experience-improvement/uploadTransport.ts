import { sha256 } from '@noble/hashes/sha2.js'
import { MAX_DIRECT_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES } from '../../../../shared/experienceTransfer.mjs'
import type { StoredUpload } from './ExperienceOutboxStore.ts'

export class ExperienceUploadError extends Error {
  readonly status: number
  readonly retryAfterMs: number
  constructor(status: number, retryAfterMs = 0) { super('EXPERIENCE_UPLOAD_FAILED'); this.status = status; this.retryAfterMs = retryAfterMs }
}

export function experienceResponseError(response: Response) {
  const value = response.headers.get('retry-after')
  const retryAfterMs = value && /^\d+$/.test(value) ? Number(value) * 1000 : value ? Math.max(0, Date.parse(value) - Date.now()) : 0
  return new ExperienceUploadError(response.status, Number.isFinite(retryAfterMs) ? retryAfterMs : 0)
}

export function uploadFailurePolicy(error: unknown, attempts: number, now = Date.now(), random = Math.random) {
  const status = error instanceof ExperienceUploadError ? error.status : 0
  const retryAfter = error instanceof ExperienceUploadError ? error.retryAfterMs : 0
  const auth = status === 401 || status === 403
  const protocol = status === 404 || status === 405
  const retryable = status === 0 || auth || protocol || status === 408 || status === 425 || status === 429 || status >= 500
  const backoff = Math.min(300000, 1000 * 2 ** Math.min(attempts, 20)) * (0.8 + random() * 0.4)
  return { dead: !retryable, nextAt: now + Math.max(retryAfter, auth || protocol ? 60000 : backoff), status }
}

function base64(bytes: Uint8Array) {
  let value = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) value += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  return btoa(value)
}

/** Resume from authoritative server chunk receipts before sending missing data. */
export async function transmitExperienceUpload(job: StoredUpload, basePath: string, fetchImpl: typeof fetch,
  signal: AbortSignal, renew: () => Promise<boolean>) {
  // Unclassified jobs from older clients cannot acquire the new ordinary-only label.
  if (job.collectionScope !== 'ordinary') throw new ExperienceUploadError(422)
  const hash = globalThis.crypto?.subtle ? new Uint8Array(await crypto.subtle.digest('SHA-256', job.bytes)) : sha256(new Uint8Array(job.bytes))
  const digest = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
  if (digest !== job.sha256) throw new ExperienceUploadError(422)
  const request = async (path: string, method: string, body?: unknown, allowMissing = false) => {
    signal.throwIfAborted()
    if (!await renew()) throw new DOMException('Upload ownership changed', 'AbortError')
    signal.throwIfAborted()
    const response = await fetchImpl(basePath + path, { method, credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-kcoder-experience-scope': 'ordinary-v1' }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) })
    if (allowMissing && response.status === 404) { await response.body?.cancel(); return null }
    if (!response.ok) {
      await response.body?.cancel()
      throw experienceResponseError(response)
    }
    return response.json() as Promise<Record<string, unknown>>
  }
  if (job.size <= MAX_DIRECT_UPLOAD_BYTES) {
    try {
      const body = new TextDecoder().decode(job.bytes)
      const receipt = await request(job.kind === 'conversation' ? '/conversations' : '/events', 'POST', body)
      if (receipt?.id !== job.id || (job.kind === 'conversation' ? typeof receipt.duplicate !== 'boolean'
        : receipt.accepted !== JSON.parse(body).events.length)) throw new ExperienceUploadError(502)
      return
    } catch (error) { if (!(error instanceof ExperienceUploadError) || error.status !== 413) throw error }
  }
  const totalChunks = Math.ceil(job.size / UPLOAD_CHUNK_BYTES)
  const state = await request('/transfers/' + job.id, 'GET', undefined, true)
  if (state && (state.id !== job.id || state.recordId !== job.id || state.payloadSha256 !== job.sha256)) throw new ExperienceUploadError(409)
  if (state?.committed === true) return
  const received = new Set(Array.isArray(state?.received) ? state.received as number[] : [])
  const bytes = new Uint8Array(job.bytes)
  for (let index = 0; index < totalChunks; index++) {
    if (received.has(index)) continue
    const part = bytes.subarray(index * UPLOAD_CHUNK_BYTES, (index + 1) * UPLOAD_CHUNK_BYTES)
    const receipt = await request('/transfers/chunks', 'POST', { schemaVersion: 1, id: job.id,
      recordId: job.id, kind: job.kind, payloadSha256: job.sha256, totalBytes: job.size, totalChunks, index, data: base64(part) })
    if (receipt?.id !== job.id || receipt.payloadSha256 !== job.sha256 || receipt.index !== index) throw new ExperienceUploadError(502)
    if (receipt.committed === true) break
  }
  const receipt = await request('/transfers/' + job.id + '/commit', 'POST', { payloadSha256: job.sha256 })
  if (receipt?.id !== job.id || receipt.recordId !== job.id || receipt.payloadSha256 !== job.sha256 || receipt.committed !== true)
    throw new ExperienceUploadError(502)
}
