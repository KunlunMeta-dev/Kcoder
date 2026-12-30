import { ordinaryCollection } from './collectionScope.ts'
import { createRandomUuid } from '../../lib/random-id.ts'
import { ExperienceOutboxStore, OutboxAdmissionError, OutboxScopeChangedError, type UploadKind, type StoredUpload } from './ExperienceOutboxStore.ts'
import { UploadPreparer } from './prepareUpload.ts'
import { transmitExperienceUpload, uploadFailurePolicy } from './uploadTransport.ts'

type OutboxOptions = {
  basePath: string; canUpload: () => boolean; fetchImpl?: typeof fetch; online?: () => boolean;
  onAcknowledged?: (kind: UploadKind) => void; onRejected?: (kind: UploadKind, status: number) => void;
}

export class ExperienceOutbox {
  private enabled = false
  private generation = 0
  private owner = createRandomUuid()
  private preparer = new UploadPreparer()
  private operation = new AbortController()
  private controllers = new Map<UploadKind, AbortController>()
  private timers = new Map<UploadKind, ReturnType<typeof setTimeout>>()
  private running = new Set<UploadKind>()
  readonly store: ExperienceOutboxStore
  private options: OutboxOptions

  constructor(store: ExperienceOutboxStore, options: OutboxOptions) { this.store = store; this.options = options }

  async enable(rotate = false) {
    const generation = this.enabled && !rotate ? this.generation : ++this.generation
    const epoch = await this.store.consent(true, this.options.canUpload, rotate)
    if (!epoch || generation !== this.generation || !this.options.canUpload()) return false
    if (this.operation.signal.aborted) this.operation = new AbortController()
    this.enabled = true; this.wake()
    return true
  }

  pause() {
    const owner = this.owner, epoch = this.store.epoch
    this.owner = createRandomUuid()
    this.enabled = false; this.generation++
    this.operation.abort(); this.preparer.close()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const controller of this.controllers.values()) controller.abort()
    void Promise.all(['conversation','events'].map(kind => this.store.release(kind as UploadKind, owner, epoch))).catch(() => {})
  }

  async revoke() { this.pause(); await this.store.consent(false, () => false) }
  async resetScope() { this.pause(); await this.enable(true) }

  async enqueue(kind: UploadKind, input: unknown, signal?: AbortSignal) {
    const events = (input as { events?: unknown })?.events
    if (!this.enabled || !this.options.canUpload() || !ordinaryCollection(input) ||
        (Array.isArray(events) && events.some(event => !ordinaryCollection(event) || !ordinaryCollection(event?.properties))))
      throw new OutboxScopeChangedError()
    const generation = this.generation, operation = this.operation.signal
    const epoch = await this.store.currentEpoch()
    const combined = signal ? AbortSignal.any([signal, operation]) : operation
    const checkScope = () => {
      if (operation.aborted || generation !== this.generation || !this.enabled || !this.options.canUpload()) throw new OutboxScopeChangedError()
      combined.throwIfAborted()
    }
    checkScope()
    const prepared = await this.preparer.prepare(kind, input, combined).catch(error => { checkScope(); throw error })
    checkScope()
    if (!epoch) throw new OutboxScopeChangedError()
    const job: StoredUpload = { collectionScope: 'ordinary', key: kind + ':' + prepared.id, id: prepared.id, kind, epoch,
      bytes: prepared.bytes, sha256: prepared.sha256, size: prepared.bytes.byteLength,
      createdAt: Date.now(), attempts: 0, dueAt: 0, status: 'pending' }
    const admission = await this.store.admit(job, this.options.canUpload, combined)
    if (!admission.accepted) {
      if (admission.reason === 'scope_changed') throw new OutboxScopeChangedError()
      throw new OutboxAdmissionError(admission.reason)
    }
    this.wake()
  }

  wake() { for (const kind of ['conversation','events'] as const) this.schedule(kind, 0) }

  private schedule(kind: UploadKind, delay: number) {
    if (!this.enabled || this.running.has(kind)) return
    const previous = this.timers.get(kind)
    if (previous !== undefined) clearTimeout(previous)
    this.timers.set(kind, setTimeout(() => { this.timers.delete(kind); void this.run(kind) }, Math.min(Math.max(delay, 0), 60000)))
  }

  private async run(kind: UploadKind) {
    if (!this.enabled || this.running.has(kind)) return
    this.running.add(kind)
    let delay = 30000
    const generation = this.generation
    const owner = this.owner
    try {
      if (!this.options.canUpload() || !(this.options.online?.() ?? (typeof navigator === 'undefined' || navigator.onLine !== false))) return
      const { job, waitUntil, failures } = await this.store.claim(kind, owner)
      if (!job) { delay = waitUntil ? Math.max(100, waitUntil - Date.now()) : 30000; return }
      const controller = new AbortController(); this.controllers.set(kind, controller)
      try {
        const eligible = () => this.enabled && generation === this.generation && this.options.canUpload()
        await transmitExperienceUpload(job, this.options.basePath, this.options.fetchImpl ?? fetch, controller.signal, async () =>
          eligible() && await this.store.renew(kind, owner, job.epoch) && eligible())
        if (this.enabled && generation === this.generation && this.options.canUpload()) {
          const settled = await this.store.settle(job, owner)
          if (settled && this.enabled && generation === this.generation && this.options.canUpload()) this.options.onAcknowledged?.(kind)
        }
        delay = 0
      } catch (error) {
        if (!controller.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) {
          const policy = uploadFailurePolicy(error, Math.max(job.attempts, failures ?? 0))
          const settled = await this.store.settle(job, owner, policy)
          if (settled && policy.dead && this.enabled && generation === this.generation && this.options.canUpload()) this.options.onRejected?.(kind, policy.status)
          delay = policy.dead ? 0 : Math.max(100, policy.nextAt - Date.now())
        }
      } finally {
        this.controllers.delete(kind)
        await this.store.release(kind, owner, job.epoch)
      }
    } catch { delay = 30000 }
    finally { this.running.delete(kind); if (this.enabled) this.schedule(kind, generation === this.generation ? delay : 0) }
  }

  async close() { this.pause(); await this.store.close() }
}
