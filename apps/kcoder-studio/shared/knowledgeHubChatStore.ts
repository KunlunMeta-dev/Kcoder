/**
 * Live Knowledge Hub answers, keyed by runtime target, connection and server session.
 *
 * A stream is accepted only after its `chat/start` or `chat/attach` response passed the view
 * fence; events for it are applied in strictly increasing `seq` order and duplicates are
 * dropped. Events that arrive before the response settles are held briefly and replayed
 * when the stream is bound. The store is a UI projection: saved messages on the server stay
 * authoritative and replace a finished live turn once they are read back.
 *
 * Framework-neutral: clients feed validated notifications into `receive` and bind React
 * (or another view layer) to `subscribe`/`version`.
 */
import type {
  KnowledgeHubChatEvent,
  KnowledgeHubChatFailure,
  KnowledgeHubChatFinishReason,
  KnowledgeHubChatReference,
  KnowledgeHubChatStage,
  KnowledgeHubError,
} from './generated/contracts'
import type { KnowledgeHubFailure } from './knowledgeHubLogic'

export type KnowledgeHubChatTurnStatus =
  'starting' | 'streaming' | 'complete' | 'interrupted' | 'failed'

export interface KnowledgeHubChatDiagnostics {
  rerankOutcome?: string
  vectorSkipped?: boolean
}

export interface KnowledgeHubChatTurn {
  key: string
  serverId: string
  connectionId: string
  workspaceId: string
  sessionId: string
  streamId: string | null
  /** The question when this client asked it; attached runs show the saved question. */
  question: string | null
  userMessageId: string | null
  assistantMessageId: string | null
  answer: string
  thinking: string
  references: KnowledgeHubChatReference[]
  diagnostics?: KnowledgeHubChatDiagnostics
  /** The stored failed answer that this explicit retry replaces. */
  retryMessageId?: string
  stage: KnowledgeHubChatStage | null
  title: string | null
  status: KnowledgeHubChatTurnStatus
  finishReason: KnowledgeHubChatFinishReason | null
  serverError: KnowledgeHubChatFailure | null
  interruption: KnowledgeHubError | null
  /** A local request failure (start, attach or stop). */
  failure: KnowledgeHubFailure | null
  /** The client's connection to the target closed; the Gateway detached the stream. */
  transportLost?: boolean
  lastSeq: number
  stopping: boolean
  startedAt: number
  thinkingStartedAt: number | null
  thinkingCompletedAt: number | null
}

/** One `knowledgeHub/chat/event` frame, tagged with the runtime target that emitted it. */
export interface KnowledgeHubChatEventMessage {
  serverId: string
  streamId: string
  connectionId: string
  sessionId: string
  seq: number
  event: KnowledgeHubChatEvent
}

const STREAM_ID = /^(?!\.)[A-Za-z0-9._-]{1,128}$/

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Validate a `knowledgeHub/chat/event` frame; malformed frames are dropped. */
export function parseKnowledgeHubChatEvent(
  serverId: string | undefined,
  params: Record<string, unknown>
): KnowledgeHubChatEventMessage | null {
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null)
  const streamId = text(params.streamId)
  const connectionId = text(params.connectionId)
  const sessionId = text(params.sessionId)
  const seq = params.seq
  const event = record(params.event)
  if (!serverId || !streamId || !connectionId || !sessionId) return null
  if (![streamId, connectionId, sessionId].every(id => STREAM_ID.test(id))) return null
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return null
  if (typeof event.kind !== 'string') return null
  if (event.kind === 'diagnostics' && (
    (event.rerankOutcome != null && (typeof event.rerankOutcome !== 'string' ||
      !/^[a-z_]{1,64}$/.test(event.rerankOutcome))) ||
    (event.vectorSkipped != null && typeof event.vectorSkipped !== 'boolean')
  )) return null
  return {
    serverId,
    streamId,
    connectionId,
    sessionId,
    seq,
    event: event as unknown as KnowledgeHubChatEvent,
  }
}

export function chatTurnKey(serverId: string, connectionId: string, sessionId: string) {
  return `${serverId}\u0000${connectionId}\u0000${sessionId}`
}

export function isLiveTurn(turn: KnowledgeHubChatTurn | null | undefined): boolean {
  return turn?.status === 'starting' || turn?.status === 'streaming'
}

export function knowledgeHubChatAccessLost(error: { code: string } | null | undefined): boolean {
  return error?.code === 'forbidden' || error?.code === 'notFound' || error?.code === 'sessionExpired'
}

export function knowledgeHubChatReplayUnavailable(error: KnowledgeHubError | null | undefined): boolean {
  return error?.code === 'conflict' && error.reason === 'replay_unavailable'
}

export function discardKnowledgeHubChatContent(turn: KnowledgeHubChatTurn): KnowledgeHubChatTurn {
  return {
    ...turn, answer: '', thinking: '', references: [], diagnostics: undefined, serverError: null,
    thinkingStartedAt: null, thinkingCompletedAt: null,
  }
}

/**
 * Apply one stream event. Returns `null` when the event is stale (its `seq` was already
 * applied) or the turn already ended; `interrupted` repeats the last `seq` by contract.
 */
export function applyChatEvent(
  turn: KnowledgeHubChatTurn,
  seq: number,
  event: KnowledgeHubChatEvent,
  now = Date.now()
): KnowledgeHubChatTurn | null {
  if (turn.status !== 'streaming' && turn.status !== 'starting') return null
  if (event.kind === 'interrupted') {
    if (seq < turn.lastSeq) return null
    const interrupted: KnowledgeHubChatTurn = {
      ...turn,
      status: 'interrupted',
      interruption: event.error,
      stopping: false,
      thinkingCompletedAt:
        turn.thinkingStartedAt !== null ? (turn.thinkingCompletedAt ?? now) : null,
    }
    return knowledgeHubChatAccessLost(interrupted.interruption) || knowledgeHubChatReplayUnavailable(interrupted.interruption)
      ? discardKnowledgeHubChatContent(interrupted) : interrupted
  }
  if (!Number.isSafeInteger(seq) || seq <= turn.lastSeq) return null
  const next: KnowledgeHubChatTurn = { ...turn, lastSeq: seq, status: 'streaming' }
  switch (event.kind) {
    case 'started':
      next.userMessageId = event.userMessageId ?? next.userMessageId
      next.assistantMessageId = event.assistantMessageId ?? next.assistantMessageId
      return next
    case 'progress':
      next.stage = event.stage
      return next
    case 'diagnostics':
      next.diagnostics = { rerankOutcome: event.rerankOutcome ?? undefined, vectorSkipped: event.vectorSkipped ?? undefined }
      return next
    case 'references':
      next.references = event.references
      return next
    case 'thinking':
      next.thinking = turn.thinking + event.delta
      next.thinkingStartedAt = turn.thinkingStartedAt ?? now
      return next
    case 'answer':
      next.answer = turn.answer + event.delta
      if (turn.thinkingStartedAt !== null && turn.thinkingCompletedAt === null)
        next.thinkingCompletedAt = now
      return next
    case 'sessionTitle':
      next.title = event.title
      return next
    case 'error':
      next.serverError = event.error
      return next
    case 'complete':
      next.status = 'complete'
      next.stopping = false
      next.finishReason = event.finishReason
      next.assistantMessageId = event.messageId ?? next.assistantMessageId
      if (turn.thinkingStartedAt !== null && turn.thinkingCompletedAt === null)
        next.thinkingCompletedAt = now
      return next
    default:
      // A kind this client does not know is ignored, never rendered as answer text.
      return null
  }
}

export interface KnowledgeHubChatTurnInit {
  serverId: string
  connectionId: string
  workspaceId: string
  sessionId: string
  question: string | null
  lastSeq?: number
  carry?: KnowledgeHubChatTurn | null
  retryMessageId?: string
}

export interface KnowledgeHubChatStore {
  /** Apply a validated notification; unknown streams are held briefly for a late bind. */
  receive(message: KnowledgeHubChatEventMessage): void
  get(key: string): KnowledgeHubChatTurn | null
  /** A new local turn for a question or an attach; replaces a finished turn of the session. */
  begin(init: KnowledgeHubChatTurnInit): KnowledgeHubChatTurn
  /** Bind an accepted stream to its turn and replay events that arrived first. */
  bind(key: string, streamId: string): void
  update(key: string, change: (turn: KnowledgeHubChatTurn) => KnowledgeHubChatTurn): void
  drop(key: string): void
  /**
   * The client's connection to `serverId` closed: its streams were detached by the Gateway,
   * so live turns stop receiving events. They become `interrupted` with `transportLost` and
   * can attach again from their last `seq`. The runs themselves keep going on the server.
   */
  interruptTransport(serverId: string): void
  /** Live sessions of one connection, for session-list badges. */
  liveSessions(serverId: string, connectionId: string): Set<string>
  subscribe(listener: () => void): () => void
  version(): number
  rememberedSession(scope: string): string | null
  rememberSession(scope: string, sessionId: string | null): void
  reset(): void
}

const MAX_TURNS = 64
const MAX_HELD_STREAMS = 16
const MAX_HELD_EVENTS = 4000
const HOLD_MS = 60_000
const MAX_REMEMBERED = 32

export function createKnowledgeHubChatStore(now: () => number = Date.now): KnowledgeHubChatStore {
  const turns = new Map<string, KnowledgeHubChatTurn>()
  const streams = new Map<string, string>()
  const held = new Map<string, { at: number; events: KnowledgeHubChatEventMessage[] }>()
  const listeners = new Set<() => void>()
  const selectedSessions = new Map<string, string | null>()
  let version = 0

  const publish = () => {
    version += 1
    for (const listener of [...listeners]) listener()
  }

  const put = (turn: KnowledgeHubChatTurn) => {
    turns.delete(turn.key)
    turns.set(turn.key, turn)
    // Forget the oldest finished turns; live ones are never evicted.
    for (const [key, value] of turns) {
      if (turns.size <= MAX_TURNS) break
      if (!isLiveTurn(value)) {
        turns.delete(key)
        if (value.streamId) streams.delete(value.streamId)
      }
    }
  }

  const hold = (message: KnowledgeHubChatEventMessage) => {
    const at = now()
    for (const [streamId, entry] of held) if (at - entry.at > HOLD_MS) held.delete(streamId)
    const entry = held.get(message.streamId) ?? { at, events: [] }
    if (entry.events.length >= MAX_HELD_EVENTS) return
    entry.events.push(message)
    held.delete(message.streamId)
    held.set(message.streamId, entry)
    while (held.size > MAX_HELD_STREAMS) held.delete(held.keys().next().value!)
  }

  const receive = (message: KnowledgeHubChatEventMessage) => {
    const key = streams.get(message.streamId)
    if (!key) {
      hold(message)
      return
    }
    const turn = turns.get(key)
    if (
      !turn ||
      turn.streamId !== message.streamId ||
      turn.serverId !== message.serverId ||
      turn.connectionId !== message.connectionId ||
      turn.sessionId !== message.sessionId
    )
      return
    const next = applyChatEvent(turn, message.seq, message.event, now())
    if (!next) return
    put(next)
    if (next.status !== 'streaming') streams.delete(message.streamId)
    publish()
  }

  return {
    receive,
    get: key => turns.get(key) ?? null,
    begin: init => {
      const key = chatTurnKey(init.serverId, init.connectionId, init.sessionId)
      const carry = init.carry ?? null
      const turn: KnowledgeHubChatTurn = {
        key,
        serverId: init.serverId,
        connectionId: init.connectionId,
        workspaceId: init.workspaceId,
        sessionId: init.sessionId,
        streamId: null,
        question: init.question ?? carry?.question ?? null,
        userMessageId: carry?.userMessageId ?? null,
        assistantMessageId: carry?.assistantMessageId ?? init.retryMessageId ?? null,
        answer: carry?.answer ?? '',
        thinking: carry?.thinking ?? '',
        references: carry?.references ?? [],
        diagnostics: carry?.diagnostics,
        retryMessageId: init.retryMessageId ?? carry?.retryMessageId,
        stage: carry?.stage ?? null,
        title: carry?.title ?? null,
        status: 'starting',
        finishReason: null,
        serverError: carry?.serverError ?? null,
        interruption: null,
        failure: null,
        lastSeq: init.lastSeq ?? carry?.lastSeq ?? 0,
        stopping: false,
        startedAt: carry?.startedAt ?? now(),
        thinkingStartedAt: carry?.thinkingStartedAt ?? null,
        thinkingCompletedAt: carry?.thinkingCompletedAt ?? null,
      }
      const previous = turns.get(key)
      if (previous?.streamId) streams.delete(previous.streamId)
      put(turn)
      publish()
      return turn
    },
    bind: (key, streamId) => {
      const turn = turns.get(key)
      if (!turn || turn.status !== 'starting') return
      put({ ...turn, streamId, status: 'streaming' })
      streams.set(streamId, key)
      const early = held.get(streamId)
      held.delete(streamId)
      publish()
      for (const message of early?.events ?? []) receive(message)
    },
    update: (key, change) => {
      const turn = turns.get(key)
      if (!turn) return
      const next = change(turn)
      if (next === turn) return
      if (turn.streamId && next.status !== 'streaming') streams.delete(turn.streamId)
      put(next)
      publish()
    },
    drop: key => {
      const turn = turns.get(key)
      if (!turn) return
      if (turn.streamId) streams.delete(turn.streamId)
      turns.delete(key)
      publish()
    },
    interruptTransport: serverId => {
      let changed = false
      for (const turn of [...turns.values()]) {
        if (turn.serverId !== serverId || turn.status !== 'streaming') continue
        if (turn.streamId) streams.delete(turn.streamId)
        put({ ...turn, status: 'interrupted', stopping: false, transportLost: true })
        changed = true
      }
      for (const [streamId, entry] of held)
        if (entry.events.some(message => message.serverId === serverId)) held.delete(streamId)
      if (changed) publish()
    },
    liveSessions: (serverId, connectionId) => {
      const live = new Set<string>()
      for (const turn of turns.values())
        if (turn.serverId === serverId && turn.connectionId === connectionId && isLiveTurn(turn))
          live.add(turn.sessionId)
      return live
    },
    subscribe: listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    version: () => version,
    rememberedSession: scope => selectedSessions.get(scope) ?? null,
    rememberSession: (scope, sessionId) => {
      selectedSessions.set(scope, sessionId)
      while (selectedSessions.size > MAX_REMEMBERED)
        selectedSessions.delete(selectedSessions.keys().next().value!)
    },
    reset: () => {
      turns.clear()
      streams.clear()
      held.clear()
      selectedSessions.clear()
      publish()
    },
  }
}
