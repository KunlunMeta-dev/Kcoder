import { createRandomUuid } from '../../lib/random-id.ts'

export type UploadKind = 'conversation' | 'events'
export interface StoredUpload {
  collectionScope?: 'ordinary'; key: string; id: string; kind: UploadKind; epoch: string; bytes: ArrayBuffer; sha256: string;
  size: number; createdAt: number; attempts: number; dueAt: number; status: 'pending' | 'dead'; lastStatus?: number;
}
type Control = { enabled: boolean; epoch: string }
type Stats = { bytes: number; count: number; dead: number }
export const OUTBOX_LIMITS = Object.freeze({ jobs: 10000, bytes: 256 * 1024 * 1024, leaseMs: 60000 })
export type OutboxAdmissionReason = 'outbox_full' | 'outbox_dead_record' | 'outbox_content_conflict'
type Admission = { accepted: true } | { accepted: false; reason: OutboxAdmissionReason | 'scope_changed' }

/** This enqueue was refused locally; it makes no claim about earlier uploads. */
export class OutboxAdmissionError extends Error {
  readonly reason: OutboxAdmissionReason
  constructor(reason: OutboxAdmissionReason) { super('OUTBOX_ADMISSION_REJECTED'); this.name = 'OutboxAdmissionError'; this.reason = reason }
}

/** A scope refusal before admission retains the existing AbortError contract. */
export class OutboxScopeChangedError extends DOMException {
  constructor() { super('Upload scope changed', 'AbortError') }
}

/** Queue ownership is the private Studio origin, shared by its participating windows. */
export class ExperienceOutboxStore {
  private database: Promise<IDBDatabase>
  private keyRange: typeof IDBKeyRange
  epoch = ''

  constructor(factory: IDBFactory = indexedDB, name = 'kcoder-experience-outbox-v1', keyRange = globalThis.IDBKeyRange) {
    this.keyRange = keyRange
    this.database = new Promise((resolve, reject) => {
      let unavailable = false
      const request = factory.open(name, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        const jobs = db.createObjectStore('jobs', { keyPath: 'key' })
        jobs.createIndex('due', ['kind', 'status', 'dueAt'])
        db.createObjectStore('meta')
      }
      request.onerror = () => reject(new Error('OUTBOX_STORAGE_UNAVAILABLE'))
      request.onblocked = () => { unavailable = true; reject(new Error('OUTBOX_STORAGE_BLOCKED')) }
      request.onsuccess = () => {
        if (unavailable) { request.result.close(); return }
        request.result.onversionchange = () => request.result.close(); resolve(request.result)
      }
    })
  }

  private async write<T>(body: (jobs: IDBObjectStore, meta: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
    const db = await this.database
    return new Promise((resolve, reject) => {
      let result: T, failure: unknown
      let transaction: IDBTransaction
      try { transaction = db.transaction(['jobs', 'meta'], 'readwrite', { durability: 'strict' }) }
      catch { transaction = db.transaction(['jobs', 'meta'], 'readwrite') }
      const fail = (error: unknown) => { failure = error; try { transaction.abort() } catch { /* Already settled. */ } }
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = transaction.onerror = () => reject(failure ?? new Error('OUTBOX_STORAGE_UNAVAILABLE'))
      const jobs = transaction.objectStore('jobs'), meta = transaction.objectStore('meta')
      // Synchronous callback errors abort the whole atomic update.
      try { body(jobs, meta, value => { result = value }) } catch (error) { fail(error) }
    })
  }

  async consent(enabled: boolean, freshChoice: () => boolean, rotate = false) {
    const epoch = await this.write<string>((jobs, meta, done) => {
      const request = meta.get('control')
      request.onsuccess = () => {
        const old = request.result as Control | undefined
        const allowed = enabled && freshChoice()
        if (enabled && !allowed && !rotate) { done(''); return }
        if (old?.enabled === allowed && !rotate && allowed) { done(old.epoch); return }
        const next: Control = { enabled: allowed, epoch: old?.epoch ?? createRandomUuid() }
        if (!allowed || rotate || old?.enabled === false) {
          next.epoch = createRandomUuid(); jobs.clear(); meta.put({ bytes: 0, count: 0, dead: 0 }, 'stats')
          meta.delete('lease:conversation'); meta.delete('lease:events')
          meta.delete('cooldown:conversation'); meta.delete('cooldown:events')
        }
        meta.put(next, 'control'); done(next.epoch)
      }
    })
    this.epoch = epoch
    return epoch
  }

  async enqueue(job: StoredUpload, freshChoice: () => boolean, signal?: AbortSignal) {
    return (await this.admit(job, freshChoice, signal)).accepted
  }

  async admit(job: StoredUpload, freshChoice: () => boolean, signal?: AbortSignal) {
    signal?.throwIfAborted()
    return this.write<Admission>((jobs, meta, done) => {
      const request = meta.get('control')
      request.onsuccess = () => {
        const control = request.result as Control | undefined
        if (!control?.enabled || control.epoch !== job.epoch || !freshChoice() || signal?.aborted) { done({ accepted: false, reason: 'scope_changed' }); return }
        const existing = jobs.get(job.key)
        existing.onsuccess = () => {
          if (existing.result) {
            const stored = existing.result as StoredUpload
            if (stored.sha256 !== job.sha256) { done({ accepted: false, reason: 'outbox_content_conflict' }); return }
            if (stored.status === 'dead') { done({ accepted: false, reason: 'outbox_dead_record' }); return }
            done({ accepted: true }); return
          }
          const statsRequest = meta.get('stats')
          statsRequest.onsuccess = () => {
            const stats: Stats = statsRequest.result ?? { bytes: 0, count: 0, dead: 0 }
            if (stats.count >= OUTBOX_LIMITS.jobs || stats.bytes + job.size > OUTBOX_LIMITS.bytes) { done({ accepted: false, reason: 'outbox_full' }); return }
            jobs.add(job); meta.put({ ...stats, count: stats.count + 1, bytes: stats.bytes + job.size }, 'stats'); done({ accepted: true })
          }
        }
      }
    })
  }

  async claim(kind: UploadKind, owner: string, now = Date.now()): Promise<{job?: StoredUpload; waitUntil?: number; failures?: number}> {
    return this.write((jobs, meta, done) => {
      const controlRequest = meta.get('control')
      controlRequest.onsuccess = () => {
        const control = controlRequest.result as Control | undefined
        if (!control?.enabled) { done({}); return }
        this.epoch = control.epoch
        const cooldownRequest = meta.get('cooldown:' + kind)
        cooldownRequest.onsuccess = () => {
        const cooldown = cooldownRequest.result as {until: number; failures: number} | undefined
        if (cooldown && cooldown.until > now) { done({ waitUntil: cooldown.until }); return }
        const leaseRequest = meta.get('lease:' + kind)
        leaseRequest.onsuccess = () => {
          const lease = leaseRequest.result as {owner: string; until: number} | undefined
          if (lease && lease.owner !== owner && lease.until > now) { done({ waitUntil: lease.until }); return }
          const cursorRequest = jobs.index('due').openCursor(this.keyRange.bound([kind, 'pending', 0], [kind, 'pending', Number.MAX_SAFE_INTEGER]))
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result
            if (!cursor) { done({}); return }
            const job = cursor.value as StoredUpload
            if (job.kind !== kind || job.status !== 'pending' || job.epoch !== control.epoch) { cursor.continue(); return }
            if (job.dueAt > now) { done({ waitUntil: job.dueAt }); return }
            meta.put({ owner, until: now + OUTBOX_LIMITS.leaseMs, epoch: control.epoch }, 'lease:' + kind)
            done({ job, failures: cooldown?.failures ?? 0 })
          }
        }
        }
      }
    })
  }

  async renew(kind: UploadKind, owner: string, epoch: string, now = Date.now()) {
    return this.write<boolean>((_jobs, meta, done) => {
      const request = meta.get('control')
      request.onsuccess = () => {
        if (!(request.result as Control | undefined)?.enabled || request.result.epoch !== epoch) { done(false); return }
        const lease = meta.get('lease:' + kind)
        lease.onsuccess = () => {
          if (lease.result?.owner !== owner || lease.result.epoch !== epoch) { done(false); return }
          meta.put({ ...lease.result, until: now + OUTBOX_LIMITS.leaseMs }, 'lease:' + kind); done(true)
        }
      }
    })
  }

  async settle(job: StoredUpload, owner: string, outcome?: { dead: boolean; nextAt: number; status?: number }) {
    return this.write<boolean>((jobs, meta, done) => {
      const lease = meta.get('lease:' + job.kind)
      lease.onsuccess = () => {
        if (lease.result?.owner !== owner || lease.result.epoch !== job.epoch) { done(false); return }
        const current = jobs.get(job.key)
        current.onsuccess = () => {
          if (!current.result || current.result.sha256 !== job.sha256 || current.result.epoch !== job.epoch) { done(false); return }
          const statsRequest = meta.get('stats')
          statsRequest.onsuccess = () => {
            const stats: Stats = statsRequest.result ?? { bytes: 0, count: 0, dead: 0 }
            if (!outcome) {
              jobs.delete(job.key); meta.put({ ...stats, count: stats.count - 1, bytes: stats.bytes - current.result.size }, 'stats')
              meta.delete('cooldown:' + job.kind)
            } else {
              jobs.put({ ...current.result, attempts: current.result.attempts + 1, dueAt: outcome.nextAt,
                status: outcome.dead ? 'dead' : 'pending', lastStatus: outcome.status })
              if (outcome.dead) meta.put({ ...stats, dead: stats.dead + 1 }, 'stats')
              else {
                const previous = meta.get('cooldown:' + job.kind)
                previous.onsuccess = () => meta.put({ until: outcome.nextAt, failures: (previous.result?.failures ?? 0) + 1 }, 'cooldown:' + job.kind)
              }
            }
            meta.delete('lease:' + job.kind); done(true)
          }
        }
      }
    })
  }

  async release(kind: UploadKind, owner: string, epoch: string) {
    return this.write<void>((_jobs, meta, done) => {
      const request = meta.get('lease:' + kind)
      request.onsuccess = () => {
        if (request.result?.owner === owner && request.result.epoch === epoch) meta.delete('lease:' + kind)
        done()
      }
    })
  }

  async stats(): Promise<Stats> {
    const db = await this.database
    return new Promise((resolve, reject) => {
      const request = db.transaction('meta').objectStore('meta').get('stats')
      request.onsuccess = () => resolve(request.result ?? { bytes: 0, count: 0, dead: 0 })
      request.onerror = () => reject(new Error('OUTBOX_STORAGE_UNAVAILABLE'))
    })
  }

  async currentEpoch() {
    const db = await this.database
    return new Promise<string>((resolve, reject) => {
      const request = db.transaction('meta').objectStore('meta').get('control')
      request.onsuccess = () => { this.epoch = request.result?.enabled ? request.result.epoch : ''; resolve(this.epoch) }
      request.onerror = () => reject(new Error('OUTBOX_STORAGE_UNAVAILABLE'))
    })
  }

  async close() { (await this.database).close() }
}
