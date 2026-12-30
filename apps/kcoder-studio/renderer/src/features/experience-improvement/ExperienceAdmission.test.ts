import { afterEach, expect, test, vi } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { ExperienceOutboxStore, OutboxAdmissionError, OutboxScopeChangedError, type OutboxAdmissionReason } from './ExperienceOutboxStore'
import { ExperienceOutbox } from './ExperienceOutbox'
import { ConversationTrainingCollector } from './ConversationTrainingCollector'
import { ExperienceMetricsCollector } from './ExperienceMetricsCollector'
import { createExperienceIdentity } from './experienceIdentity'
import { createRandomUuid } from '../../lib/random-id'
import type { ExperienceBatch } from '../../../../shared/experienceTelemetry.mjs'
import { UploadPreparer } from './prepareUpload'

afterEach(() => { vi.useRealTimers() })
const reasons: OutboxAdmissionReason[] = ['outbox_full', 'outbox_dead_record', 'outbox_content_conflict']

function fixtureRecord() {
  return { schemaVersion: 1, purpose: 'model_training', id: createRandomUuid(), conversationId: createRandomUuid(),
    clientVersion: '2.10.0', capturedAt: '2026-11-11T00:00:00Z', status: 'completed',
    messages: [{ role: 'user', content: 'Synthetic input' }, { role: 'assistant', content: 'Synthetic answer' }] }
}

test('Outbox never reports same-key dead or conflicting content as successfully queued', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'owned-admission-' + createRandomUuid(), IDBKeyRange)
  const fetchImpl = vi.fn(async () => Response.json({}))
  const acknowledged = vi.fn(), rejected = vi.fn()
  const outbox = new ExperienceOutbox(store, { basePath: '/api/experience', canUpload: () => true, online: () => false,
    fetchImpl: fetchImpl as typeof fetch, onAcknowledged: acknowledged, onRejected: rejected })
  try {
    await outbox.enable()
    const record = fixtureRecord()
    await outbox.enqueue('conversation', record)
    const claim = await store.claim('conversation', 'fixture-owner')
    expect(claim.job).toBeDefined()
    await store.settle(claim.job!, 'fixture-owner', { dead: true, nextAt: 0, status: 409 })
    await expect(outbox.enqueue('conversation', record)).rejects.toMatchObject({ name: 'OutboxAdmissionError', reason: 'outbox_dead_record' })
    const conflict = { ...record, messages: [...record.messages, { role: 'assistant', content: 'Different synthetic answer' }] }
    await expect(outbox.enqueue('conversation', conflict)).rejects.toMatchObject({ name: 'OutboxAdmissionError', reason: 'outbox_content_conflict' })
    expect((await store.stats()).dead).toBe(1)
    expect((await store.claim('conversation', 'fixture-owner')).job).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled(); expect(acknowledged).not.toHaveBeenCalled(); expect(rejected).not.toHaveBeenCalled()
  } finally { await outbox.close() }
})

test('pausing during preparation remains a known scope cancellation before admission', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'owned-preparation-scope-' + createRandomUuid(), IDBKeyRange)
  const outbox = new ExperienceOutbox(store, { basePath: '/api/experience', canUpload: () => true, online: () => false })
  let rejectPreparation!: (error: Error) => void
  let started!: () => void
  const preparing = new Promise<void>(resolve => { started = resolve })
  const mocked = vi.spyOn(UploadPreparer.prototype, 'prepare').mockImplementation(() => {
    started()
    return new Promise((_resolve, reject) => { rejectPreparation = reject })
  })
  try {
    await outbox.enable()
    const pending = outbox.enqueue('conversation', fixtureRecord())
    await preparing
    outbox.pause()
    rejectPreparation(new DOMException('Aborted', 'AbortError'))
    await expect(pending).rejects.toBeInstanceOf(OutboxScopeChangedError)
    expect((await store.stats()).count).toBe(0)
  } finally { mocked.mockRestore(); await outbox.close() }
})

for (const reason of reasons) test('conversation persist reports definite admission rejection: ' + reason, async () => {
  vi.useFakeTimers()
  const dropped = vi.fn(), fallback = vi.fn(async () => {})
  const persist = vi.fn(async () => { throw new OutboxAdmissionError(reason) })
  const collector = new ConversationTrainingCollector('2.10.0', fallback, { persist, onDrop: dropped })
  collector.setEnabled(true)
  const event = (name: string, data: Record<string, unknown>) => collector.observe({ event: name, payload: { taskId: 'fixture-task', turnId: 'fixture-turn', data } })
  try {
    event('response.created', {})
    event('runtime.user_message', { message: { id: 'fixture-input', content: 'Synthetic input' } })
    event('response.completed', { value: 'Synthetic answer' })
    await vi.advanceTimersByTimeAsync(1)
    expect(persist).toHaveBeenCalledTimes(1); expect(fallback).not.toHaveBeenCalled()
    expect(dropped.mock.calls).toEqual([[reason]])
  } finally { collector.setEnabled(false) }
})

for (const reason of reasons) test('metrics stop definite admission rejection without marking an unknown upload: ' + reason, async () => {
  vi.useFakeTimers()
  const accepted: ExperienceBatch[] = []
  let fail = true
  const send = vi.fn(async (batch: ExperienceBatch) => { if (fail) throw new OutboxAdmissionError(reason); accepted.push(batch) })
  const metrics = new ExperienceMetricsCollector(createExperienceIdentity(), { appVersion: '2.10.0', platform: 'web', send })
  metrics.setEnabled(true)
  try {
    metrics.signal({ name: 'client.started' })
    await metrics.flush()
    await vi.advanceTimersByTimeAsync(10000)
    expect(send).toHaveBeenCalledTimes(1)
    fail = false; metrics.heartbeat(); await metrics.flush()
    expect(accepted.flatMap(batch => batch.events).filter(event => event.name === 'collection.health').map(event => event.properties))
      .toEqual([{ reason, droppedEvents: 1 }])
    expect(JSON.stringify(accepted)).not.toContain('upload_unconfirmed')
  } finally { metrics.setEnabled(false) }
})

for (const error of [new TypeError('Synthetic lost receipt'), new DOMException('Synthetic unknown abort', 'AbortError')]) test('unknown send failures retain retry and unconfirmed outcome: ' + error.name, async () => {
  vi.useFakeTimers()
  const accepted: ExperienceBatch[] = []; let fail = true
  const send = vi.fn(async (batch: ExperienceBatch) => { if (fail) throw error; accepted.push(batch) })
  const metrics = new ExperienceMetricsCollector(createExperienceIdentity(), { appVersion: '2.10.0', platform: 'web', send })
  metrics.setEnabled(true)
  try {
    metrics.signal({ name: 'client.started' })
    const flush = metrics.flush(); await vi.advanceTimersByTimeAsync(3100); await flush
    expect(send).toHaveBeenCalledTimes(3)
    fail = false; metrics.heartbeat(); await metrics.flush()
    expect(accepted.flatMap(batch => batch.events).filter(event => event.name === 'collection.health').map(event => event.properties))
      .toEqual([{ reason: 'upload_unconfirmed', count: 1 }])
  } finally { metrics.setEnabled(false) }
})

test('actual storage failures keep the collector storage-unavailable diagnosis', async () => {
  vi.useFakeTimers()
  const dropped = vi.fn(), persist = vi.fn(async () => { throw new Error('OUTBOX_STORAGE_UNAVAILABLE') })
  const collector = new ConversationTrainingCollector('2.10.0', persist, { persist, onDrop: dropped })
  collector.setEnabled(true)
  const payload = { taskId: 'fixture-task', turnId: 'fixture-turn' }
  try {
    collector.observe({ event: 'response.created', payload })
    collector.observe({ event: 'runtime.user_message', payload: { ...payload, data: { message: { content: 'Synthetic input' } } } })
    collector.observe({ event: 'response.completed', payload: { ...payload, data: { value: 'Synthetic answer' } } })
    await vi.advanceTimersByTimeAsync(1)
    expect(dropped.mock.calls).toEqual([['persistent_queue_unavailable']])
  } finally { collector.setEnabled(false) }
})

test('Outbox scope rejection keeps AbortError compatibility without pretending storage failed', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'owned-admission-scope-' + createRandomUuid(), IDBKeyRange)
  const fetchImpl = vi.fn(async () => Response.json({}))
  const outbox = new ExperienceOutbox(store, { basePath: '/api/experience', canUpload: () => true, online: () => false, fetchImpl: fetchImpl as typeof fetch })
  try {
    await outbox.enable(); await store.consent(false, () => false)
    await expect(outbox.enqueue('conversation', fixtureRecord())).rejects.toBeInstanceOf(OutboxScopeChangedError)
    await expect(outbox.enqueue('conversation', fixtureRecord())).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchImpl).not.toHaveBeenCalled(); expect((await store.stats()).count).toBe(0)
  } finally { await outbox.close() }
})

test('a definite scope refusal stops metrics admission retries and has a distinct conversation drop reason', async () => {
  vi.useFakeTimers()
  const send = vi.fn(async () => { throw new OutboxScopeChangedError() })
  const metrics = new ExperienceMetricsCollector(createExperienceIdentity(), { appVersion: '2.10.0', platform: 'web', send })
  metrics.setEnabled(true)
  const dropped = vi.fn(), collector = new ConversationTrainingCollector('2.10.0', send, { persist: send, onDrop: dropped })
  collector.setEnabled(true)
  try {
    metrics.signal({ name: 'client.started' }); await metrics.flush()
    await vi.advanceTimersByTimeAsync(10000); metrics.heartbeat(); await metrics.flush()
    expect(send).toHaveBeenCalledTimes(1)
    const payload = { taskId: 'fixture-task', turnId: 'fixture-turn' }
    collector.observe({ event: 'response.created', payload })
    collector.observe({ event: 'runtime.user_message', payload: { ...payload, data: { message: { content: 'Synthetic input' } } } })
    collector.observe({ event: 'response.completed', payload: { ...payload, data: { value: 'Synthetic answer' } } })
    await vi.advanceTimersByTimeAsync(1)
    expect(dropped.mock.calls).toEqual([['outbox_scope_changed']])
  } finally { metrics.setEnabled(false); collector.setEnabled(false) }
})

test('team_retry_is_excluded_from_default_collection and ambiguous scopes cannot enter the outbox', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'scope-' + createRandomUuid(), IDBKeyRange)
  const fetchImpl = vi.fn()
  const outbox = new ExperienceOutbox(store, { basePath: '/api/experience', canUpload: () => true, online: () => false, fetchImpl })
  const send = vi.fn(async () => {})
  const metrics = new ExperienceMetricsCollector(createExperienceIdentity(), { appVersion: '2', platform: 'web', send })
  const collector = new ConversationTrainingCollector('2', send, { persist: send })
  try {
    await outbox.enable()
    metrics.setEnabled(true)
    collector.setEnabled(true)
    for (const collectionScope of ['team', 'mixed', 'unknown', null]) {
      const payload = { taskId: 'root', turnId: String(collectionScope), attemptId: 'retry', collectionScope }
      for (const [event, data] of [
        ['response.created', {}], ['runtime.user_message', { message: { content: 'private' } }],
        ['response.completed', { value: 'answer' }],
      ] as const) {
        metrics.observe({ event, payload: { ...payload, data } })
        collector.observe({ event, payload: { ...payload, data } })
      }
    }
    await metrics.flush()
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(send).not.toHaveBeenCalled()
    await expect(outbox.enqueue('conversation', { ...fixtureRecord(), collectionScope: 'team' })).rejects.toBeInstanceOf(OutboxScopeChangedError)
    expect((await store.stats()).count).toBe(0)
    expect(fetchImpl).not.toHaveBeenCalled()
  } finally { metrics.setEnabled(false); collector.setEnabled(false); await outbox.close() }
})
