import { expect, test, vi } from 'vitest'
import { IDBFactory, IDBKeyRange, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb'
import { ExperienceOutboxStore, OUTBOX_LIMITS, type StoredUpload } from './ExperienceOutboxStore'
import { prepareUploadInline } from './prepareUploadCore'
import { createRandomUuid } from '../../lib/random-id'

function fixtureJob(epoch: string): StoredUpload {
  const prepared = prepareUploadInline('conversation', { schemaVersion: 1, purpose: 'model_training',
    id: createRandomUuid(), conversationId: createRandomUuid(), clientVersion: '2.10.0', capturedAt: '2026-11-11T00:00:00Z',
    status: 'completed', messages: [{ role: 'user', content: 'Synthetic input' }, { role: 'assistant', content: 'Synthetic answer' }] })
  return { ...prepared, key: 'conversation:' + prepared.id, epoch, size: prepared.bytes.byteLength,
    createdAt: 1000, attempts: 0, dueAt: 0, status: 'pending' }
}

async function writeStats(factory: IDBFactory, name: string, stats: { count: number; bytes: number; dead: number }) {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, 1)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('meta', 'readwrite')
      transaction.objectStore('meta').put(stats, 'stats')
      transaction.oncomplete = () => resolve()
      transaction.onerror = transaction.onabort = () => reject(transaction.error)
    })
  } finally { database.close() }
}

test('a dead record rejects same-key admission without reviving or dropping its retained evidence', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'owned-dead-' + createRandomUuid(), IDBKeyRange)
  try {
    const job = fixtureJob(await store.consent(true, () => true))
    expect(await store.enqueue(job, () => true)).toBe(true)
    expect(await store.enqueue(job, () => true)).toBe(true)
    expect((await store.claim('conversation', 'owner')).job?.id).toBe(job.id)
    expect(await store.settle(job, 'owner', { dead: true, nextAt: 0, status: 409 })).toBe(true)
    expect(await store.enqueue(job, () => true)).toBe(false)
    expect(await store.admit(job, () => true)).toEqual({ accepted: false, reason: 'outbox_dead_record' })
    expect((await store.claim('conversation', 'owner')).job).toBeUndefined()
    expect(await store.stats()).toEqual({ count: 1, bytes: job.size, dead: 1 })
  } finally { await store.close() }
})

test('capacity and content conflicts reject admission normally rather than reporting storage failure', async () => {
  const factory = new IDBFactory(), name = 'owned-capacity-' + createRandomUuid()
  const store = new ExperienceOutboxStore(factory, name, IDBKeyRange)
  try {
    const job = fixtureJob(await store.consent(true, () => true))
    expect(await store.enqueue(job, () => true)).toBe(true)
    const conflict = { ...job, sha256: '0'.repeat(64) }
    expect(await store.enqueue(conflict, () => true)).toBe(false)
    expect(await store.admit(conflict, () => true)).toEqual({ accepted: false, reason: 'outbox_content_conflict' })
    const next = fixtureJob(store.epoch)
    // Saturate the committed accounting without allocating a 256 MiB payload.
    for (const stats of [{ count: OUTBOX_LIMITS.jobs, bytes: job.size, dead: OUTBOX_LIMITS.jobs }, { count: 1, bytes: OUTBOX_LIMITS.bytes, dead: 1 }]) {
      await writeStats(factory, name, stats)
      expect(await store.enqueue(next, () => true)).toBe(false)
      expect(await store.admit(next, () => true)).toEqual({ accepted: false, reason: 'outbox_full' })
      expect(await store.stats()).toEqual(stats)
    }
  } finally { await store.close() }
})

test('claim and renewal share one lease duration and accept the same deterministic clock', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'owned-clock-' + createRandomUuid(), IDBKeyRange)
  try {
    const job = fixtureJob(await store.consent(true, () => true))
    await store.enqueue(job, () => true)
    expect((await store.claim('conversation', 'owner', 1000)).job?.id).toBe(job.id)
    expect(await store.renew('conversation', 'owner', job.epoch, 2000)).toBe(true)
    expect(await store.claim('conversation', 'peer', 2000 + OUTBOX_LIMITS.leaseMs - 1)).toEqual({ waitUntil: 2000 + OUTBOX_LIMITS.leaseMs })
    expect((await store.claim('conversation', 'peer', 2000 + OUTBOX_LIMITS.leaseMs)).job?.id).toBe(job.id)
    expect(await store.renew('conversation', 'owner', job.epoch, 3000)).toBe(false)
  } finally { await store.close() }
})

test('a real IndexedDB request failure still rejects and rolls back its atomic accounting', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'owned-request-error-' + createRandomUuid(), IDBKeyRange)
  let restore: (() => void) | undefined
  try {
    const job = fixtureJob(await store.consent(true, () => true))
    await store.enqueue(job, () => true)
    const original = FakeObjectStore.prototype.add
    const mocked = vi.spyOn(FakeObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
      return original.call(this, this.name === 'jobs' ? { ...(value as StoredUpload), key: job.key } : value, key)
    })
    restore = () => mocked.mockRestore()
    await expect(store.enqueue(fixtureJob(job.epoch), () => true)).rejects.toThrow('OUTBOX_STORAGE_UNAVAILABLE')
    expect(await store.stats()).toEqual({ count: 1, bytes: job.size, dead: 0 })
  } finally { restore?.(); await store.close() }
})
