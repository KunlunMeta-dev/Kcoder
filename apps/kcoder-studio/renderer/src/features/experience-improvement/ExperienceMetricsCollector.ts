import { collectablePayload, ordinaryCollection } from './collectionScope.ts'
import { normalizeExperienceBatch, normalizeExperienceProperties, classifyTrainingTask, EXPERIENCE_EVENT_NAMES,
  type ExperienceBatch, type ExperienceEvent } from '../../../../shared/experienceTelemetry.mjs'
import { createRandomUuid } from '../../lib/random-id.ts'
import type { LocalExecutorEvent } from '@/host/localExecutor'
import type { ExperienceIdentity } from './experienceIdentity.ts'
import type { ExperienceSignal } from './experienceSignals.ts'
import { OutboxAdmissionError, OutboxScopeChangedError, type OutboxAdmissionReason } from './ExperienceOutboxStore.ts'

type ObservedTurn = { address: {deviceId?: string; taskId: string; turnId: string; attemptId: string}; start: number;
  firstOutput?: number; lastOutput?: number; maxGap: number; chars: number; toolMs: number;
  tools: Map<string, {start: number; name: string; language?: string}>; calls: number; category: string;
  context: Record<string, unknown> }
type MetricsOptions = { appVersion: string; platform: string; buildCommit?: string;
  send: (batch: ExperienceBatch, signal: AbortSignal) => Promise<void> }

export class ExperienceMetricsCollector {
  private enabled = false
  private sequence = 0
  private generation = 0
  private sending = false
  private dropped = 0
  private unconfirmed = 0
  private invalid = 0
  private admissionRejected = new Map<OutboxAdmissionReason, number>()
  private once = new Set<string>()
  private requested = new Map<string, { start: number; context: Record<string, unknown> }>()
  private queue: ExperienceEvent[] = []
  private turns = new Map<string, ObservedTurn>()
  private finished = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private controller: AbortController | undefined

  readonly identity: ExperienceIdentity
  private readonly options: MetricsOptions
  constructor(identity: ExperienceIdentity, options: MetricsOptions) { this.identity = identity; this.options = options }

  setEnabled(value: boolean) { this.enabled = value; if (!value) this.clear() }
  clear() {
    this.generation++
    this.queue = []; this.turns.clear(); this.requested.clear(); this.dropped = 0; this.unconfirmed = 0; this.invalid = 0; this.admissionRejected.clear()
    this.controller?.abort()
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  signal(input: ExperienceSignal) {
    if (!this.enabled || !ordinaryCollection(input) || !ordinaryCollection(input.properties) || !EXPERIENCE_EVENT_NAMES.has(input.name)) return
    if (this.queue.length >= 1024) { this.dropped++; return }
    if (['client.started','startup.ready'].includes(input.name)) {
      if (this.once.has(input.name)) return
      this.once.add(input.name)
    }
    if (input.name === 'task.requested' && input.taskId) {
      if (this.requested.size >= 256) this.requested.delete(this.requested.keys().next().value!)
      this.requested.set(`${input.deviceId ?? ''}\0${input.taskId}`, { start: performance.now(), context: normalizeExperienceProperties(input.properties) })
    }
    const event: ExperienceEvent = { id: createRandomUuid(), installationId: this.identity.installationId,
      sessionId: this.identity.sessionId, sequence: this.sequence++, name: input.name,
      occurredAt: new Date().toISOString(), appVersion: this.options.appVersion, platform: this.options.platform,
      buildCommit: this.options.buildCommit, properties: normalizeExperienceProperties(input.properties) }
    if (input.taskId) event.taskId = this.identity.identify(`${input.deviceId ?? ''}\0${input.taskId}`)
    if (input.turnId) event.turnId = this.identity.identify(`${input.deviceId ?? ''}\0${input.taskId ?? ''}\0${input.turnId}`)
    if (input.attemptId) event.attemptId = this.identity.identify(`${input.deviceId ?? ''}\0${input.taskId ?? ''}\0${input.turnId ?? ''}\0${input.attemptId}`)
    this.queue.push(event)
    this.schedule()
  }

  observe(event: LocalExecutorEvent) {
    if (!this.enabled) return
    if (!ordinaryCollection(event) || !collectablePayload(event.payload)) {
      // Never finish a partially observed mixed turn or report a drop with team metadata.
      this.clear()
      return
    }
    const p = event.payload
    if (event.event === 'executor.task_stream_gap') {
      this.signal({ name: 'task.observation_lost', deviceId: typeof p.deviceId === 'string' ? p.deviceId : undefined,
        taskId: typeof p.taskId === 'string' ? p.taskId : undefined, properties: { reason: 'stream_gap' } })
      return
    }
    if (typeof p.taskId !== 'string' || typeof p.turnId !== 'string') return
    const address = { deviceId: typeof p.deviceId === 'string' ? p.deviceId : undefined,
      taskId: p.taskId, turnId: p.turnId, attemptId: String(p.attemptId ?? p.subtaskId ?? p.turnId) }
    const key = `${address.deviceId}\0${p.taskId}\0${p.turnId}\0${p.attemptId ?? p.subtaskId ?? ''}`
    if (this.finished.has(key)) return
    const data = (p.data ?? {}) as Record<string, unknown>
    const now = performance.now()
    if (event.event === 'response.created') {
      if (this.turns.has(key)) return
      if (this.turns.size >= 128) { this.signal({ name: 'collection.health', properties: { reason: 'active_turn_limit', count: 1 } }); return }
      const request = this.requested.get(`${address.deviceId ?? ''}\0${address.taskId}`)
      const context = { ...request?.context, ...(data.experience ?? {}) as Record<string, unknown> }
      this.turns.set(key, { address, start: now, maxGap: 0, chars: 0, toolMs: 0, tools: new Map(), calls: 0, category: 'other', context })
      this.signal({ name: 'task.started', ...address, properties: { ...context, phase: 'client_observed',
        ...(request ? { queueMs: now - request.start } : {}) } })
      return
    }
    const turn = this.turns.get(key)
    if (!turn) return
    if (event.event === 'runtime.user_message') {
      const message = data.message as {content?: string} | undefined
      if (typeof message?.content === 'string') {
        const classification = classifyTrainingTask({messages: [{role: 'user', content: message.content}]})
        turn.category = classification.category
        if (classification.demand) this.signal({ name: 'need.candidate', ...address,
          properties: { taskCategory: classification.category, feature: classification.feature, phase: 'rules-v1' } })
      }
    } else if (event.event === 'response.output_text.delta' && typeof data.delta === 'string' && data.delta.length) {
      turn.chars += data.delta.length
      if (turn.firstOutput === undefined) {
        turn.firstOutput = now
        this.signal({ name: 'task.first_output', ...address, properties: { firstOutputMs: now - turn.start } })
      }
      if (turn.lastOutput !== undefined && !turn.tools.size) turn.maxGap = Math.max(turn.maxGap, now - turn.lastOutput)
      turn.lastOutput = now
    } else if (event.event === 'response.output_item.added' || event.event === 'response.output_item.done') {
      const item = data.item as Record<string, unknown> | undefined
      if (!item || typeof item.call_id !== 'string') return
      if (event.event === 'response.output_item.added') {
        if (!turn.tools.has(item.call_id)) {
          let language: string | undefined
          if (typeof item.arguments === 'string' && item.arguments.length < 16384) try {
            const args = JSON.parse(item.arguments)
            const file = args.file_path ?? args.path
            const extension = typeof file === 'string' ? file.split('.').at(-1)?.toLowerCase() : undefined
            if (extension && ['rs','py','js','ts','tsx','go','java','cs','cpp','c','sh','ps1','sql','md','csv','xlsx'].includes(extension)) language = extension
          } catch { /* Free-form tool inputs have no inferred language. */ }
          turn.calls++; turn.tools.set(item.call_id, { start: now, name: String(item.name ?? 'unknown'), language })
        }
      } else {
        const tool = turn.tools.get(item.call_id)
        if (!tool) return
        const durationMs = now - tool.start; turn.toolMs += durationMs
        turn.tools.delete(item.call_id)
        this.signal({ name: 'tool.completed', ...address, properties: { feature: tool.name,
          durationMs, status: item.status === 'failed' ? 'failed' : 'completed', language: tool.language,
          ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}), phase: 'client_observed' } })
        const sources = item.webSources as Record<string, unknown> | undefined
        if (sources && typeof sources === 'object') this.signal({ name: 'search.outcome', ...address,
          properties: { provider: sources.provider, action: sources.operation, status: sources.status,
            reason: sources.failure, resultCount: Array.isArray(sources.sources) ? sources.sources.length : undefined,
            retryCount: Array.isArray(sources.attempts) ? Math.max(0, sources.attempts.length - 1) : undefined, durationMs } })
      }
    } else if (event.event === 'response.completed' || event.event === 'response.failed') {
      this.turns.delete(key)
      this.finished.add(key)
      if (this.finished.size > 512) this.finished.delete(this.finished.values().next().value!)
      if (turn.firstOutput === undefined && typeof data.value === 'string' && data.value.length) {
        turn.firstOutput = now; turn.chars = data.value.length
        this.signal({ name: 'task.first_output', ...address, properties: { firstOutputMs: now - turn.start } })
      }
      const status = event.event === 'response.completed' ? 'completed' : data.terminalStatus === 'interrupted' ? 'interrupted' : 'failed'
      const failure = data.provider_failure as {category?: string; http_status?: number} | undefined
      this.signal({ name: `task.${status}`, ...address, properties: { ...turn.context, durationMs: now - turn.start,
        firstOutputMs: turn.firstOutput === undefined ? undefined : turn.firstOutput - turn.start,
        outputChars: turn.chars, toolMs: turn.toolMs, toolCalls: turn.calls,
        streamGapMaxMs: turn.maxGap, taskCategory: turn.category, status, phase: 'client_observed',
        reason: failure?.category, errorCode: typeof failure?.http_status === 'number' ? String(failure.http_status) : undefined,
        stopReason: status === 'interrupted' ? 'unknown' : status } })
      if (data.review_evidence && typeof data.review_evidence === 'object') {
        const evidence = data.review_evidence as Record<string, unknown>
        this.signal({ name: 'task.evidence', ...address, properties: { evidenceKind: 'native_review_observed',
          evidenceOutcome: typeof evidence.state === 'string' ? evidence.state : 'unknown' } })
        if (Array.isArray(evidence.observations)) for (const observation of evidence.observations.slice(0, 32)) {
          if (!observation) continue
          if (observation.outcome === 'denied') {
            this.signal({ name: 'feature.blocked', ...address, properties: { feature: observation.toolName,
              action: 'execute', reason: 'permission_denied', phase: 'native_review_observed' } })
            continue
          }
          if (observation.outcome !== 'recorded') continue
          const exitCode = observation.process?.exitCode
          this.signal({ name: 'task.evidence', ...address, properties: { evidenceKind: 'native_process',
            feature: observation.toolName, exitCode,
            evidenceOutcome: typeof exitCode === 'number' ? exitCode === 0 ? 'passed' : 'failed' : 'unknown',
            ...(typeof observation.executionObservedAtMs === 'number' && typeof observation.resultObservedAtMs === 'number'
              ? { durationMs: Math.max(0, observation.resultObservedAtMs - observation.executionObservedAtMs) } : {}) } })
          const counts = new Map<string, number>()
          if (Array.isArray(observation.validation?.entries)) for (const check of observation.validation.entries.slice(0, 32))
            if (typeof check.status === 'string') counts.set(check.status, (counts.get(check.status) ?? 0) + 1)
          for (const [outcome, count] of counts) this.signal({ name: 'task.evidence', ...address,
            properties: { evidenceKind: 'artifact_check', evidenceOutcome: outcome, count } })
        }
      }
      const usage = data.experienceUsage as Record<string, unknown> | undefined
      if (usage && Object.values(usage).some(value => typeof value === 'number'))
        this.signal({ name: 'context.usage', ...address, properties: { ...usage, phase: 'turn_usage' } })
      else this.signal({ name: 'collection.health', ...address, properties: { reason: 'turn_usage_unavailable', count: 1 } })
    }
  }

  heartbeat() {
    for (const turn of this.turns.values()) this.signal({ name: 'task.progress', ...turn.address,
      properties: { durationMs: performance.now() - turn.start, toolCalls: turn.calls, phase: 'client_observed' } })
    if (this.dropped && this.queue.length < 1024) {
      const count = this.dropped; this.dropped = 0
      this.signal({ name: 'collection.health', properties: { reason: 'queue_overflow', droppedEvents: count } })
    }
    if (this.unconfirmed && this.queue.length < 1024) {
      const count = this.unconfirmed; this.unconfirmed = 0
      this.signal({ name: 'collection.health', properties: { reason: 'upload_unconfirmed', count } })
    }
    if (this.invalid && this.queue.length < 1024) {
      const count = this.invalid; this.invalid = 0
      this.signal({ name: 'collection.health', properties: { reason: 'invalid_batch', droppedEvents: count } })
    }
    for (const [reason, count] of this.admissionRejected) {
      if (this.queue.length >= 1024) break
      this.admissionRejected.delete(reason)
      this.signal({ name: 'collection.health', properties: { reason, droppedEvents: count } })
    }
  }

  observationLost() {
    for (const turn of this.turns.values()) this.signal({ name: 'task.observation_lost', ...turn.address,
      properties: { durationMs: performance.now() - turn.start, reason: 'client_scope_changed' } })
    this.turns.clear()
  }

  private schedule() {
    if (this.sending || this.timer !== undefined || !this.enabled || !this.queue.length) return
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush() }, this.queue.length >= 32 ? 0 : 2000)
  }

  async flush() {
    if (this.sending || !this.enabled || !this.queue.length) return
    this.sending = true
    const generation = this.generation
    const controller = new AbortController(); this.controller = controller
    const events = this.queue.splice(0, 64)
    try {
      const batch = normalizeExperienceBatch({ schemaVersion: 1, id: createRandomUuid(), events })
      for (let attempt = 0; attempt < 3 && this.enabled && generation === this.generation; attempt++) {
        try { await this.options.send(batch, controller.signal); break }
        catch (error) {
          if (controller.signal.aborted || error instanceof OutboxScopeChangedError) break
          if (error instanceof OutboxAdmissionError) {
            this.admissionRejected.set(error.reason, (this.admissionRejected.get(error.reason) ?? 0) + events.length)
            break
          }
          if (attempt === 2) { this.unconfirmed += events.length; break }
          await new Promise<void>(resolve => {
            const done = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve() }
            const timer = setTimeout(done, (attempt + 1) * 1000)
            controller.signal.addEventListener('abort', done, { once: true })
          })
        }
      }
    } catch { this.invalid += events.length }
    finally { this.sending = false; if (this.controller === controller) this.controller = undefined; this.schedule() }
  }
}
