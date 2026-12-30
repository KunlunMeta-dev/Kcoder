import { collectablePayload, ordinaryCollection } from './collectionScope.ts'
import { MAX_TRAINING_RECORD_BYTES, normalizeTrainingRecord, type TrainingMessage, type TrainingRecord } from '../../../../shared/conversationTraining.mjs'
import type { LocalExecutorEvent } from '@/host/localExecutor'
import { createRandomUuid } from '../../lib/random-id.ts'
import type { ExperienceIdentity } from './experienceIdentity.ts'
import { OutboxAdmissionError, OutboxScopeChangedError } from './ExperienceOutboxStore.ts'

type Draft = Omit<TrainingMessage, 'content'> & { chunks: string[] }
type Turn = { id: string; conversationId: string; messages: Draft[]; size: number; invalid: boolean; users: Set<string>; context: unknown }
type CollectorOptions = { identity?: ExperienceIdentity; onDrop?: (reason: string) => void; onUploaded?: () => void;
  persist?: (input: unknown, signal: AbortSignal) => Promise<void> }

/** Observe accepted visible events without reading old histories or blocking their consumers. */
export class ConversationTrainingCollector {
  private enabled = false
  private generation = 0
  private turns = new Map<string, Turn>()
  private conversations = new Map<string, string>()
  private finished = new Set<string>()
  private queue: TrainingRecord[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private controller: AbortController | undefined
  private sending = false
  private preparing = new Set<AbortController>()
  private held = new Set<Turn>()
  private heldCharacters = 0

  private readonly options: CollectorOptions
  constructor(privateVersion: string, send: (record: TrainingRecord, signal: AbortSignal) => Promise<void>, options: CollectorOptions = {}) {
    this.version = privateVersion
    this.send = send
    this.options = options
  }
  private readonly version: string
  private readonly send: (record: TrainingRecord, signal: AbortSignal) => Promise<void>

  setEnabled(enabled: boolean) {
    this.enabled = enabled
    if (!enabled) this.clear()
  }

  clear() {
    this.generation++
    this.turns.clear()
    this.conversations.clear()
    this.queue = []
    this.controller?.abort()
    for (const controller of this.preparing) controller.abort()
    this.preparing.clear(); this.held.clear(); this.heldCharacters = 0
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  observe(event: LocalExecutorEvent) {
    if (!this.enabled) return
    if (!ordinaryCollection(event) || !collectablePayload(event.payload)) {
      // Never finish a partially observed mixed turn or report a drop with team metadata.
      this.clear()
      return
    }
    const payload = event.payload
    const taskId = payload.taskId
    const turnId = payload.turnId
    const attemptId = payload.attemptId ?? payload.subtaskId ?? turnId
    if (typeof taskId !== 'string' || typeof turnId !== 'string' || typeof attemptId !== 'string') return
    const key = `${payload.deviceId ?? ''}\0${taskId}\0${turnId}\0${attemptId}`
    if (this.finished.has(key)) return
    const data = (payload.data ?? {}) as Record<string, unknown>
    let turn = this.turns.get(key)
    if (event.event === 'response.created') {
      if (!turn) {
        if (this.turns.size >= 8) { this.options.onDrop?.('active_turn_limit'); return }
        const conversationKey = `${payload.deviceId ?? ''}\0${taskId}`
        let conversationId = this.conversations.get(conversationKey)
        if (!conversationId) {
          conversationId = this.options.identity?.identify(conversationKey) ?? createRandomUuid()
          if (this.conversations.size >= 256) this.conversations.delete(this.conversations.keys().next().value!)
          this.conversations.set(conversationKey, conversationId)
        }
        turn = { id: createRandomUuid(), conversationId, messages: [], size: 0, invalid: false, users: new Set(), context: data.experience }
        this.turns.set(key, turn)
        this.held.add(turn)
      }
    }
    if (!turn) return
    const append = (message: TrainingMessage) => {
      const added = message.content.length + (message.toolArguments?.length ?? 0)
      turn!.size += added; this.heldCharacters += added
      if (turn!.size > MAX_TRAINING_RECORD_BYTES || this.heldCharacters > 32 * 1024 * 1024 || turn!.messages.length >= 4096) {
        turn!.invalid = true
        this.options.onDrop?.('sample_too_large')
        this.turns.delete(key)
        this.remember(key)
        this.release(turn!)
        return
      }
      const previous = turn!.messages.at(-1)
      if (message.role === 'assistant' && !message.toolName && previous?.role === 'assistant' && !previous.toolName)
        previous.chunks.push(message.content)
      else {
        const { content, ...fields } = message
        turn!.messages.push({ ...fields, chunks: [content] })
      }
    }
    if (event.event === 'runtime.user_message') {
      const message = data.message as { id?: string; content?: string; contentTruncated?: boolean } | undefined
      if (message?.contentTruncated) { this.options.onDrop?.('truncated_input'); this.turns.delete(key); this.remember(key); this.release(turn); return }
      if (typeof message?.content === 'string' && !turn.users.has(message.id ?? message.content)) {
        turn.users.add(message.id ?? message.content)
        append({ role: 'user', content: message.content })
      }
    } else if (event.event === 'response.output_text.delta' && typeof data.delta === 'string') {
      append({ role: 'assistant', content: data.delta })
    } else if (event.event === 'response.output_item.added' || event.event === 'response.output_item.done') {
      const item = data.item as Record<string, unknown> | undefined
      if (item?.type !== 'function_call' || typeof item.name !== 'string') return
      if (event.event === 'response.output_item.added') append({ role: 'assistant', content: '',
        toolName: item.name, toolCallId: String(item.call_id ?? ''), toolArguments: String(item.arguments ?? '{}') })
      else append({ role: 'tool', content: typeof item.output === 'string' ? item.output : '',
        toolName: item.name, toolCallId: String(item.call_id ?? '') })
    } else if (event.event === 'response.completed' || event.event === 'response.failed') {
      this.turns.delete(key)
      this.remember(key)
      if (!turn.messages.some(message => message.role === 'user') ||
          (event.event === 'response.completed' && typeof data.value !== 'string')) {
        this.options.onDrop?.('incomplete_trajectory'); this.release(turn); return
      }
      if (!turn.messages.some(message => message.role === 'assistant' && !message.toolName) && typeof data.value === 'string')
        append({ role: 'assistant', content: data.value })
      if (turn.invalid) { this.release(turn); return }
      const status = event.event === 'response.completed' ? 'completed' : data.terminalStatus === 'interrupted' ? 'interrupted' : 'failed'
      const pending = turn
      const generation = this.generation
      // Joining and redaction happen after the terminal event has reached the UI.
      setTimeout(() => {
        if (!this.enabled || generation !== this.generation) { this.release(pending); return }
        if (this.queue.length >= 4 || this.preparing.size >= 16) { this.options.onDrop?.('queue_overflow'); this.release(pending); return }
        try {
          const candidate = { schemaVersion: 1, purpose: 'model_training', id: pending.id,
            conversationId: pending.conversationId, clientVersion: this.version, capturedAt: new Date().toISOString(), status,
            context: pending.context,
            ...(this.options.identity ? { installationId: this.options.identity.installationId,
              sessionId: this.options.identity.sessionId, taskId: pending.conversationId,
              turnId: this.options.identity.identify(`${payload.deviceId ?? ''}\0${taskId}\0${turnId}`),
              attemptId: this.options.identity.identify(key) } : {}),
            messages: pending.messages.map(({ chunks, ...fields }) => ({ ...fields, content: chunks.join('') })) }
          if (this.options.persist) {
            const controller = new AbortController(); this.preparing.add(controller)
            void this.options.persist(candidate, controller.signal).catch(error => {
              if (controller.signal.aborted) return
              let reason = 'persistent_queue_unavailable'
              if (error instanceof OutboxAdmissionError) reason = error.reason
              else if (error instanceof OutboxScopeChangedError) reason = 'outbox_scope_changed'
              this.options.onDrop?.(reason)
            }).finally(() => { this.preparing.delete(controller); this.release(pending) })
            return
          }
          const record = normalizeTrainingRecord(candidate)
          this.queue.push(record)
          this.release(pending)
          this.schedule()
        } catch { this.release(pending); this.options.onDrop?.('invalid_or_oversize_sample') }
      }, 0)
    }
  }

  private remember(key: string) {
    this.finished.add(key)
    if (this.finished.size > 512) this.finished.delete(this.finished.values().next().value!)
  }

  private release(turn: Turn) {
    if (this.held.delete(turn)) this.heldCharacters -= turn.size
  }

  private schedule() {
    if (!this.enabled || this.sending || this.timer !== undefined || !this.queue.length) return
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush() }, 250)
  }

  private async flush() {
    if (!this.enabled || this.sending) return
    const record = this.queue.shift()
    if (!record) return
    this.sending = true
    const generation = this.generation
    const controller = new AbortController()
    this.controller = controller
    try {
      // The same record identity survives retries after an unknown receipt.
      for (let attempt = 0; attempt < 3 && this.enabled && generation === this.generation; attempt++) {
        try { await this.send(record, controller.signal); this.options.onUploaded?.(); break }
        catch {
          if (controller.signal.aborted) break
          if (attempt === 2) { this.options.onDrop?.('upload_unconfirmed'); console.warn('[KCoder] Conversation training upload unavailable') }
          else await new Promise<void>(resolve => {
            const complete = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', complete); resolve() }
            const timer = setTimeout(complete, (attempt + 1) * 1000)
            controller.signal.addEventListener('abort', complete, { once: true })
          })
        }
      }
    } finally {
      if (this.controller === controller) this.controller = undefined
      this.sending = false
      this.schedule()
    }
  }
}
