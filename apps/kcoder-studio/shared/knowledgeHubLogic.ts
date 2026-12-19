/**
 * Client-neutral Knowledge Hub (`knowledgeHub/*`) logic shared by the Studio renderer and
 * Mobile: failure classes, view-scope fences, bounded status polling, connection projection
 * and Q&A history helpers. Nothing here performs I/O, renders UI or depends on a framework;
 * each client keeps its own transport, localization namespace and components.
 */
import type {
  KnowledgeHubCapabilities,
  KnowledgeHubChatMessage,
  KnowledgeHubChatReference,
  KnowledgeHubChatSession,
  KnowledgeHubClassificationLevel,
  KnowledgeHubConnection,
  KnowledgeHubConnectionChange,
  KnowledgeHubDocument,
  KnowledgeHubDocumentStatusKind,
  KnowledgeHubError,
  KnowledgeHubKnowledgeBase,
} from './generated/contracts'

// ---------------------------------------------------------------------------------------
// Failures

/** User-facing failure classes; each maps to exactly one localized line. */
export type KnowledgeHubFailureKind =
  | 'unsupported'
  | 'chatUnsupported'
  | 'writeUnsupported'
  | 'unknownOutcome'
  | 'indeterminateOutcome'
  | 'operationInProgress'
  | 'payloadTooLarge'
  | 'unsupportedMediaType'
  | 'confirmationMismatch'
  | 'uploadSlotsBusy'
  | 'attachmentNotOwned'
  | 'staleChunk'
  | 'sessionBusy'
  | 'chatStreamLimit'
  | 'scopeChanged'
  | 'unreachable'
  | 'tlsUntrusted'
  | 'invalidCredentials'
  | 'accountDisabled'
  | 'passwordChangeRequired'
  | 'accountLocked'
  | 'rateLimited'
  | 'sessionExpired'
  | 'forbidden'
  | 'clearanceRequired'
  | 'notFound'
  | 'connectionMissing'
  | 'differentAccount'
  | 'revisionMismatch'
  | 'conflict'
  | 'httpsRequired'
  | 'invalidAddress'
  | 'invalidRequest'
  | 'unsupportedServer'
  | 'unsupportedOperation'
  | 'credentialStore'
  | 'serverError'
  | 'timeout'
  | 'unknown'

export interface KnowledgeHubFailure {
  kind: KnowledgeHubFailureKind
  /** Structured target error, when the target produced one. */
  error: KnowledgeHubError | null
  /** Bounded diagnostic text for the collapsed details; never contains params. */
  message: string
}

/** An explicit denial or disappearance invalidates the last readable projection.
 * A transport failure alone does not establish that access was withdrawn. */
export function knowledgeHubReadDenied(failure: KnowledgeHubFailure): boolean {
  switch (failure.kind) {
    case 'forbidden':
    case 'clearanceRequired':
    case 'notFound':
    case 'sessionExpired':
    case 'accountDisabled':
    case 'connectionMissing':
    case 'passwordChangeRequired':
      return true
    default:
      return false
  }
}

/** Write-specific reasons that take precedence over the generic code mapping. */
const WRITE_REASONS: Partial<Record<string, KnowledgeHubFailureKind>> = {
  unknownOutcome: 'unknownOutcome',
  indeterminateOutcome: 'indeterminateOutcome',
  operationInProgress: 'operationInProgress',
  confirmationMismatch: 'confirmationMismatch',
  uploadSlotsBusy: 'uploadSlotsBusy',
  unsupportedMediaType: 'unsupportedMediaType',
  attachmentNotOwned: 'attachmentNotOwned',
  staleChunk: 'staleChunk',
}

/** The failure class of a structured `knowledgeHubError` reported by the target. */
export function knowledgeHubFailureKindOf(error: KnowledgeHubError): KnowledgeHubFailureKind {
  const reason = error.reason ?? ''
  const write = WRITE_REASONS[reason]
  if (write) return write
  switch (error.code) {
    case 'unreachable':
      return 'unreachable'
    case 'tlsUntrusted':
      return 'tlsUntrusted'
    case 'invalidCredentials':
      return reason === 'accountDisabled'
        ? 'accountDisabled'
        : reason === 'passwordChangeRequired'
          ? 'passwordChangeRequired'
          : 'invalidCredentials'
    case 'rateLimited':
      return reason === 'accountLocked'
        ? 'accountLocked'
        : reason === 'chatStreamLimit'
          ? 'chatStreamLimit'
          : 'rateLimited'
    case 'sessionExpired':
      return 'sessionExpired'
    case 'forbidden':
      return reason === 'clearanceRequired' ? 'clearanceRequired' : 'forbidden'
    case 'notFound':
      return reason === 'connectionNotFound' ? 'connectionMissing' : 'notFound'
    case 'conflict':
      return reason === 'differentAccount'
        ? 'differentAccount'
        : reason === 'revisionMismatch'
          ? 'revisionMismatch'
          : reason === 'sessionBusy'
            ? 'sessionBusy'
            : 'conflict'
    case 'invalidRequest':
      return reason === 'httpsRequired'
        ? 'httpsRequired'
        : reason === 'invalidBaseUrl'
          ? 'invalidAddress'
          : 'invalidRequest'
    case 'unsupported':
      return ['unsupportedServer', 'serverVersion', 'crossOriginRedirect', 'redirect'].includes(reason)
        ? 'unsupportedServer'
        : 'unsupportedOperation'
    case 'serverError':
      return reason === 'keyringUnavailable' || reason === 'localStorage'
        ? 'credentialStore'
        : 'serverError'
    case 'payloadTooLarge':
      return 'payloadTooLarge'
    case 'incompatibleResponse':
      return 'serverError'
    default:
      return 'unknown'
  }
}

/** Validate an untrusted `error.data.knowledgeHubError`; anything malformed is ignored. */
export function knowledgeHubErrorFromData(data: unknown): KnowledgeHubError | null {
  const value =
    data && typeof data === 'object' ? (data as { knowledgeHubError?: unknown }).knowledgeHubError : undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const error = value as KnowledgeHubError
  return typeof error.code === 'string' && typeof error.message === 'string' ? error : null
}

/** Classify an error recorded earlier (for example in the operations journal). */
export function knowledgeHubStoredFailure(error: KnowledgeHubError): KnowledgeHubFailure {
  return { kind: knowledgeHubFailureKindOf(error), error, message: error.message }
}

/** A localization key below the client's Knowledge Hub namespace, with its parameters. */
export interface KnowledgeHubMessage {
  key: string
  params: Record<string, string | number>
}

function formatLimit(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** The one localized line for a failure; `target` names the runtime target for network errors. */
export function knowledgeHubFailureMessage(
  failure: KnowledgeHubFailure,
  context: { target?: string } = {}
): KnowledgeHubMessage {
  const retryAfter = failure.error?.retryAfterSecs
  if (failure.kind === 'payloadTooLarge' && failure.error?.limit)
    return { key: 'errors.payloadTooLargeLimit', params: { size: formatLimit(failure.error.limit) } }
  if ((failure.kind === 'accountLocked' || failure.kind === 'rateLimited') && retryAfter)
    return {
      key: `errors.${failure.kind}After`,
      params: { minutes: Math.max(1, Math.ceil(retryAfter / 60)) },
    }
  return { key: `errors.${failure.kind}`, params: { target: context.target ?? '' } }
}

/** Diagnostic rows for the collapsed details: request ID, server version and raw codes. */
export function knowledgeHubFailureDetails(
  failure: KnowledgeHubFailure,
  serverVersion?: string
): Array<[string, string]> {
  const rows: Array<[string, string]> = []
  const error = failure.error
  if (error?.requestId) rows.push(['requestId', error.requestId])
  if (serverVersion) rows.push(['serverVersion', serverVersion])
  if (error) rows.push(['code', error.reason ? `${error.code} (${error.reason})` : error.code])
  if (error?.upstreamCode) rows.push(['upstreamCode', error.upstreamCode])
  if (error?.endpoint) rows.push(['endpoint', error.endpoint])
  if (error?.operationId) rows.push(['operationId', error.operationId])
  if (failure.message) rows.push(['message', failure.message])
  return rows
}

/** Failures that mean the connection projection itself changed on the target. */
export const KNOWLEDGE_HUB_CONNECTION_FAILURES: ReadonlySet<KnowledgeHubFailureKind> = new Set([
  'sessionExpired',
  'connectionMissing',
  'revisionMismatch',
])

// ---------------------------------------------------------------------------------------
// View scope fences

/** The connection projection a request was issued for. */
export interface KnowledgeHubViewScope {
  serverId: string
  connectionId: string
  workspaceId: string | null
  revision: number
}

/** The scope a target result echoes. */
export interface KnowledgeHubResultScope {
  connectionId: string
  workspaceId?: string | null
  connectionRevision: number
}

/** `ahead`: the target moved past the local projection, which must be reloaded. */
export type KnowledgeHubScopeVerdict = 'current' | 'stale' | 'ahead'

export function viewScopeOf(serverId: string, connection: KnowledgeHubConnection): KnowledgeHubViewScope {
  return {
    serverId,
    connectionId: connection.connectionId,
    workspaceId: connection.activeWorkspaceId ?? null,
    revision: connection.revision,
  }
}

export function sameViewScope(a: KnowledgeHubViewScope, b: KnowledgeHubViewScope): boolean {
  return (
    a.serverId === b.serverId &&
    a.connectionId === b.connectionId &&
    a.workspaceId === b.workspaceId &&
    a.revision === b.revision
  )
}

export function compareKnowledgeHubScope(
  view: KnowledgeHubViewScope,
  result: KnowledgeHubResultScope
): KnowledgeHubScopeVerdict {
  if (result.connectionId !== view.connectionId) return 'stale'
  const workspaceId = result.workspaceId ?? null
  if (workspaceId !== null && view.workspaceId !== null && workspaceId !== view.workspaceId)
    return 'stale'
  if (result.connectionRevision > view.revision) return 'ahead'
  if (result.connectionRevision < view.revision) return 'stale'
  return 'current'
}

export interface KnowledgeHubRequestFence {
  /** Still the same target, connection, workspace and revision as when issued. */
  current(): boolean
  /** Accept a result only when it echoes the issued scope; `ahead` also reloads connections. */
  accept(result: KnowledgeHubResultScope): boolean
}

/**
 * A fence for one request issued now. `latest` reads the view scope at check time, `alive`
 * the owner's lifetime (mounted view, current target); `onAhead` reloads the connections.
 */
export function issueKnowledgeHubFence(
  latest: () => KnowledgeHubViewScope,
  alive: () => boolean,
  onAhead: () => void
): KnowledgeHubRequestFence {
  const issued = latest()
  const current = () => alive() && sameViewScope(latest(), issued)
  return {
    current,
    accept: result => {
      if (!current()) return false
      const verdict = compareKnowledgeHubScope(issued, result)
      if (verdict === 'ahead') onAhead()
      return verdict === 'current'
    },
  }
}

// ---------------------------------------------------------------------------------------
// Parsing progress polling (design §3.6): business progress, never a health probe

export const STATUS_POLL_FAST_MS = 2_000
export const STATUS_POLL_SLOW_MS = 10_000
export const STATUS_POLL_FAST_WINDOW_MS = 120_000
/** After this long without reaching a terminal state, polling pauses until the user refreshes. */
export const STATUS_POLL_MAX_MS = 30 * 60_000
export const STATUS_POLL_MAX_IDS = 50

const TERMINAL = new Set<KnowledgeHubDocumentStatusKind>(['ready', 'failed', 'cancelled', 'unknown'])

/** `unknown` is terminal for polling: an unrecognized server status must not poll forever. */
export function isTerminalDocumentStatus(status: KnowledgeHubDocumentStatusKind): boolean {
  return TERMINAL.has(status)
}

/** Delay before the next status poll, or null when the bounded polling window has ended. */
export function statusPollDelay(elapsedMs: number): number | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return STATUS_POLL_FAST_MS
  if (elapsedMs >= STATUS_POLL_MAX_MS) return null
  return elapsedMs < STATUS_POLL_FAST_WINDOW_MS ? STATUS_POLL_FAST_MS : STATUS_POLL_SLOW_MS
}

/**
 * Non-terminal document IDs for one poll, at most 50 and the server's batch limit.
 * Larger sets rotate by `round` so every pending document is eventually refreshed.
 */
export function statusPollIds(
  documents: ReadonlyArray<{ id: string; status: KnowledgeHubDocumentStatusKind }>,
  maxBatchIds: number,
  round = 0
): string[] {
  const pending = documents.filter(document => !isTerminalDocumentStatus(document.status))
  const limit = Math.max(1, Math.min(STATUS_POLL_MAX_IDS, Math.floor(maxBatchIds) || 1))
  if (pending.length <= limit) return pending.map(document => document.id)
  const start = (Math.max(0, round) * limit) % pending.length
  return Array.from({ length: limit }, (_, index) => pending[(start + index) % pending.length].id)
}

/** Merge a status batch into the projection; `missing` documents were deleted on the server. */
export function mergeDocumentStatuses(
  documents: KnowledgeHubDocument[],
  items: ReadonlyArray<
    Pick<KnowledgeHubDocument, 'id' | 'status' | 'chunkCount' | 'error' | 'warnings' | 'progress' | 'stage' | 'updatedAt'>
  >,
  missing: readonly string[]
): KnowledgeHubDocument[] {
  const updates = new Map(items.map(item => [item.id, item]))
  const gone = new Set(missing)
  return documents
    .filter(document => !gone.has(document.id))
    .map(document => {
      const update = updates.get(document.id)
      return update
        ? {
            ...document,
            status: update.status,
            chunkCount: update.chunkCount,
            error: update.error ?? null,
            warnings: update.warnings ?? (isTerminalDocumentStatus(update.status) ? [] : document.warnings),
            progress: update.progress ?? null,
            stage: update.stage ?? null,
            updatedAt: update.updatedAt,
          }
        : document
    })
}

// ---------------------------------------------------------------------------------------
// Connections

/** Apply one connection record; an older revision never replaces a newer projection. */
export function upsertKnowledgeHubConnection(
  connections: KnowledgeHubConnection[],
  connection: KnowledgeHubConnection
): KnowledgeHubConnection[] {
  const index = connections.findIndex(item => item.connectionId === connection.connectionId)
  if (index < 0) return [...connections, connection]
  if (connections[index].revision > connection.revision) return connections
  return connections.map((item, position) => (position === index ? connection : item))
}

export function applyKnowledgeHubConnectionChange(
  connections: KnowledgeHubConnection[],
  event: { connectionId: string; change: KnowledgeHubConnectionChange; connection: KnowledgeHubConnection | null }
): KnowledgeHubConnection[] {
  if (event.change === 'removed')
    return connections.filter(item => item.connectionId !== event.connectionId)
  return event.connection ? upsertKnowledgeHubConnection(connections, event.connection) : connections
}

/** Connections are usable when signed in or awaiting a password-only sign-in. */
export function isOpenKnowledgeHubConnection(connection: KnowledgeHubConnection): boolean {
  return (
    connection.state === 'active' ||
    connection.state === 'reloginRequired' ||
    connection.state === 'incompatible'
  )
}

/** Prefer the remembered connection, then an active one; signed-out records only offer sign-in. */
export function pickKnowledgeHubConnection(
  connections: KnowledgeHubConnection[],
  remembered: string | null
): KnowledgeHubConnection | null {
  const open = connections.filter(isOpenKnowledgeHubConnection)
  return (
    open.find(item => item.connectionId === remembered) ??
    open.find(item => item.state === 'active') ??
    open[0] ??
    null
  )
}

const CHANGES = new Set<KnowledgeHubConnectionChange>(['created', 'updated', 'removed'])

/** A validated `knowledgeHub/connection/changed` notification, tagged with its runtime target. */
export interface KnowledgeHubConnectionChangedEvent {
  /** Runtime target that emitted the notification; listeners ignore other targets. */
  serverId: string
  connectionId: string
  change: KnowledgeHubConnectionChange
  connection: KnowledgeHubConnection | null
}

/** Validate a `knowledgeHub/connection/changed` frame; malformed frames are dropped. */
export function parseKnowledgeHubConnectionChanged(
  serverId: string | undefined,
  params: Record<string, unknown>
): KnowledgeHubConnectionChangedEvent | null {
  const connectionId = typeof params.connectionId === 'string' ? params.connectionId : ''
  const change = params.change as KnowledgeHubConnectionChange
  if (!serverId || !connectionId || !CHANGES.has(change)) return null
  const connection =
    params.connection && typeof params.connection === 'object' && !Array.isArray(params.connection)
      ? (params.connection as KnowledgeHubConnection)
      : null
  if (connection && connection.connectionId !== connectionId) return null
  if (change !== 'removed' && (!connection || !Number.isSafeInteger(connection.revision)))
    return null
  return { serverId, connectionId, change, connection: change === 'removed' ? null : connection }
}

// ---------------------------------------------------------------------------------------
// Presentation helpers

/** The server's label for a classification level, falling back to the raw level. */
export function classificationLabel(
  levels: KnowledgeHubClassificationLevel[] | undefined,
  level: number
): string {
  return levels?.find(item => item.level === level)?.label ?? `L${level}`
}

export type OperationAvailability = { supported: true } | { supported: false; reasonKey: string }

/** Capability-driven availability with the reason shown next to a hidden feature. */
export function operationAvailability(
  capabilities: KnowledgeHubCapabilities | null,
  operation: string
): OperationAvailability {
  if (!capabilities) return { supported: true }
  const capability = capabilities.operations[operation]
  if (capability?.supported) return { supported: true }
  return {
    supported: false,
    reasonKey: `capabilityReason.${capability?.reason ?? 'adapterUnsupported'}`,
  }
}

/** Add a scheme the user omitted; the target still normalizes and validates the address. */
export function normalizeServerAddress(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

const LOOPBACK_HOSTS = new Set(['localhost', '[::1]', '::1'])

/**
 * Plain HTTP to anything but loopback travels unencrypted. The target decides
 * whether the resolved address is private (allowed with a warning) or public (refused).
 */
export function isUnencryptedAddress(value: string): boolean {
  let url: URL
  try {
    url = new URL(normalizeServerAddress(value))
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  const host = url.hostname.toLowerCase()
  if (LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')) return false
  return !/^127(?:\.\d{1,3}){3}$/.test(host)
}

/** The protocol caps topK at 30; a server may advertise a lower limit. */
export const MAX_SEARCH_TOP_K = 30

export function searchTopKLimit(capabilities: KnowledgeHubCapabilities | null): number {
  const server = capabilities?.limits.maxSearchTopK
  return server && server > 0 ? Math.min(MAX_SEARCH_TOP_K, server) : MAX_SEARCH_TOP_K
}

export function clampTopK(value: number, limit: number): number {
  if (!Number.isFinite(value)) return Math.min(10, limit)
  return Math.max(1, Math.min(limit, Math.round(value)))
}

/** `host` without scheme or default port, for compact labels. */
export function serverHostLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || baseUrl
  } catch {
    return baseUrl
  }
}

export function activeWorkspaceName(connection: KnowledgeHubConnection): string | null {
  const workspace = connection.workspaces.find(item => item.id === connection.activeWorkspaceId)
  return workspace?.name ?? null
}

/** `server · user · workspace`, the identity every view and result is scoped to. */
export function sourceLabel(connection: KnowledgeHubConnection): string {
  return [
    serverHostLabel(connection.baseUrl),
    connection.principal.displayName || connection.principal.login,
    activeWorkspaceName(connection),
  ]
    .filter(Boolean)
    .join(' · ')
}

// ---------------------------------------------------------------------------------------
// Q&A history

/** The live part of a turn that history merging needs. */
export interface KnowledgeHubLiveTurnIdentity {
  status: string
  question: string | null
  userMessageId: string | null
  assistantMessageId: string | null
}

/** Hash prefix of a citation link produced by `linkAnswerCitations`. */
export const KNOWLEDGE_HUB_CITATION_HASH = '#kh-cite:'
const MARKER = /\[\^?(\d{1,4})\](?![(:])/g

function linkMarkers(
  text: string,
  handles: ReadonlyMap<number, string>,
  label: (index: number) => string
): string {
  return text.replace(MARKER, (match, digits: string) => {
    const handle = handles.get(Number(digits))
    return handle ? `[${label(Number(digits))}](${KNOWLEDGE_HUB_CITATION_HASH}${handle})` : match
  })
}

/**
 * Replace `[^n]` and legacy `[n]` markers for references the answer actually has,
 * outside code fences and inline code. Unknown markers stay as plain text. `label` is the
 * link text a client renders or replaces with its own chip.
 */
export function linkAnswerCitations(
  markdown: string,
  references: readonly KnowledgeHubChatReference[],
  label: (index: number) => string = () => 'kh1'
): string {
  if (!markdown.includes('[') || references.length === 0) return markdown
  const handles = new Map<number, string>()
  for (const reference of references)
    if (reference.citationHandle && !handles.has(reference.index))
      handles.set(reference.index, reference.citationHandle)
  return markdown
    .split(/(^```[^\n]*\n[\s\S]*?^```[^\n]*$)/m)
    .map((segment, index) =>
      index % 2 === 1
        ? segment
        : segment
            .split(/(`[^`\n]*`)/)
            .map((part, inner) => (inner % 2 === 1 ? part : linkMarkers(part, handles, label)))
            .join('')
    )
    .join('')
}

const HANDLE = /^kh1:(?:(?!\.)[A-Za-z0-9._-]{1,128}:){5}$/
const COMPACT_HANDLE = /^kh2:[A-Za-z0-9_-]{38}$/

/** A compact reference or a full reference made of five bounded IDs. */
export function isKnowledgeHubCitationHandle(value: string): boolean {
  return COMPACT_HANDLE.test(value) || (value.length <= 6 * 130 && HANDLE.test(`${value}:`))
}

/** The citation handle of a link produced by `linkAnswerCitations`, or null. */
export function citationHandleOfLink(href: string | undefined | null): string | null {
  if (!href?.startsWith(KNOWLEDGE_HUB_CITATION_HASH)) return null
  const handle = href.slice(KNOWLEDGE_HUB_CITATION_HASH.length)
  return isKnowledgeHubCitationHandle(handle) ? handle : null
}

/** One entry per distinct handle, in reference (`index`) order. */
export function orderedChatReferences(
  references: readonly KnowledgeHubChatReference[]
): KnowledgeHubChatReference[] {
  const seen = new Set<string>()
  return [...references]
    .sort((a, b) => a.index - b.index)
    .filter(reference => {
      if (!reference.citationHandle || seen.has(reference.citationHandle)) return false
      seen.add(reference.citationHandle)
      return true
    })
}

/**
 * History messages to render next to a live turn. The live turn owns its assistant message
 * (and its question, when this client asked it) until the saved copy replaces it.
 */
export function visibleHistory(
  messages: readonly KnowledgeHubChatMessage[],
  turn: KnowledgeHubLiveTurnIdentity | null
): KnowledgeHubChatMessage[] {
  if (!turn) return [...messages]
  const hidden = new Set<string>()
  if (turn.assistantMessageId) hidden.add(turn.assistantMessageId)
  if (turn.question !== null && turn.userMessageId) hidden.add(turn.userMessageId)
  return messages.filter(message => {
    if (hidden.has(message.id)) return false
    // An unsaved answer of the live run is rendered from the stream instead.
    return !(message.role === 'assistant' && message.status === 'streaming')
  })
}

/** The newest page shows a run that is still generating on the server. */
export function hasRunningAnswer(
  session: KnowledgeHubChatSession | undefined,
  messages: readonly KnowledgeHubChatMessage[]
): boolean {
  if (session?.running) return true
  const last = messages.at(-1)
  return last?.role === 'assistant' && last.status === 'streaming'
}

/** A finished live turn can be dropped once the saved answer was read back. */
export function savedCopyArrived(
  turn: KnowledgeHubLiveTurnIdentity,
  messages: readonly KnowledgeHubChatMessage[]
): boolean {
  if (turn.status !== 'complete' || !turn.assistantMessageId) return false
  return messages.some(
    message => message.id === turn.assistantMessageId && message.status !== 'streaming'
  )
}

/** Most knowledge bases one question may search; the target enforces the same bound. */
export const KNOWLEDGE_HUB_MAX_TURN_KBS = 20

/** Knowledge bases to send with a turn: the selection, bounded and in a stable order. */
export function turnKnowledgeBases(
  selection: readonly string[],
  available: readonly string[]
): string[] {
  const known = new Set(available)
  return [...new Set(selection)].filter(id => known.has(id)).slice(0, KNOWLEDGE_HUB_MAX_TURN_KBS)
}

/** Recheck a remembered selection against the readable libraries in this view. */
export function knowledgeHubSelection(
  current: KnowledgeHubKnowledgeBase,
  libraries: readonly KnowledgeHubKnowledgeBase[],
  remembered: readonly string[] | undefined
) {
  const readable = libraries.filter(item =>
    item.workspaceId === current.workspaceId && item.access.canRead && item.status !== 'deleting'
  )
  if (!readable.some(item => item.id === current.id) && current.access.canRead && current.status !== 'deleting') {
    readable.push(current)
  }
  const available = readable.map(item => item.id)
  const selection = turnKnowledgeBases(remembered ?? [current.id], available)
  return {
    readable,
    selection: selection.length ? selection : turnKnowledgeBases([current.id], available),
  }
}
