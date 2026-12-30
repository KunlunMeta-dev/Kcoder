/**
 * Projection of server knowledge base tool results for the transcript. The tool output is a
 * JSON document written by the target; everything in it is untrusted server data and is
 * rendered as plain text only. Malformed or truncated output falls back to the generic row.
 */

import { isKnowledgeHubCitationHandle, type KnowledgeHubFailureKind } from './knowledgeHubLogic'

export const KNOWLEDGE_SERVER_TOOL_NAME = 'local_knowledge_search'
const LEGACY_KNOWLEDGE_SERVER_TOOL_NAME = 'KnowledgeServer'

export type KnowledgeServerAction = 'sources' | 'search' | 'read' | 'citation'

/** A citation as captured when the tool ran ("snapshot at citation time"). */
export interface KnowledgeServerCitationSnapshot {
  handle: string
  kbId?: string
  chunkId?: string
  kbName: string
  docTitle: string
  chunkIndex: number | null
  referenceIndex?: number
  historical?: boolean
  excerpt: string
  retrievedAt: string | null
}

export interface KnowledgeServerKbSummary {
  kbId: string
  kbName: string | null
  available: boolean
}

export interface KnowledgeServerUnavailable {
  kbId: string | null
  kbName: string | null
  code: string
}

export interface KnowledgeServerResult {
  action: KnowledgeServerAction | null
  query: string | null
  kbs: KnowledgeServerKbSummary[]
  resultCount: number | null
  alreadyReturnedCount: number
  alreadyReturnedHandles: string[]
  citations: KnowledgeServerCitationSnapshot[]
  unavailable: KnowledgeServerUnavailable[]
  budgetExceeded: { limit: string; omittedResults: number } | null
  docTitle: string | null
  connectionCount: number | null
  error: { code: string; message: string } | null
}

const ACTIONS = new Set<KnowledgeServerAction>(['sources', 'search', 'read', 'citation'])
const MAX_CITATIONS = 50
const MAX_TEXT = 2000

export function isKnowledgeServerToolName(name: unknown): boolean {
  return name === KNOWLEDGE_SERVER_TOOL_NAME || name === LEGACY_KNOWLEDGE_SERVER_TOOL_NAME
}

export const isKnowledgeServerHandle = isKnowledgeHubCitationHandle

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown, max = MAX_TEXT): string | null {
  return typeof value === 'string' && value.trim() ? value.slice(0, max) : null
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** The tool output as text: a string, a `{text}` block, or an array of text blocks. */
function outputText(output: unknown): string | null {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) {
    const parts = output
      .map(item => (isRecord(item) && typeof item.text === 'string' ? item.text : null))
      .filter((item): item is string => item !== null)
    return parts.length > 0 ? parts.join('') : null
  }
  if (isRecord(output) && typeof output.text === 'string') return output.text
  return null
}

function documentOf(output: unknown): Record<string, unknown> | null {
  if (isRecord(output) && isKnowledgeServerToolName(output.tool)) return output
  const text = outputText(output)?.trim()
  if (!text || !text.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) && isKnowledgeServerToolName(parsed.tool) ? parsed : null
  } catch {
    return null
  }
}

/** Parse a current or historical server knowledge base tool result. */
export function parseKnowledgeServerResult(output: unknown): KnowledgeServerResult | null {
  const document = documentOf(output)
  if (!document) return null
  const action = ACTIONS.has(document.action as KnowledgeServerAction)
    ? (document.action as KnowledgeServerAction)
    : null
  const retrievedAt = str(document.retrievedAt, 64)
  const citations: KnowledgeServerCitationSnapshot[] = []
  const seen = new Set<string>()
  for (const item of Array.isArray(document.citations) ? document.citations.slice(0, MAX_CITATIONS) : []) {
    if (!isRecord(item)) continue
    const handle = str(item.handle, 800)
    if (!handle || !isKnowledgeServerHandle(handle) || seen.has(handle)) continue
    seen.add(handle)
    citations.push({
      handle,
      kbId: str(item.kbId, 128) ?? undefined,
      chunkId: str(item.chunkId, 128) ?? undefined,
      kbName: str(item.kbName, 200) ?? '',
      docTitle: str(item.docTitle, 300) ?? '',
      chunkIndex: count(item.chunkIndex),
      excerpt: str(item.excerpt) ?? '',
      retrievedAt,
    })
  }
  const alreadyReturnedHandles = Array.isArray(document.alreadyReturnedHandles)
    ? [...new Set(document.alreadyReturnedHandles.slice(0, MAX_CITATIONS).filter(
        (handle): handle is string => typeof handle === 'string' && isKnowledgeServerHandle(handle)
      ))]
    : []
  const kbs = (Array.isArray(document.kbs) ? document.kbs.slice(0, 20) : [])
    .filter(isRecord)
    .map(item => ({
      kbId: str(item.kbId, 128) ?? '',
      kbName: str(item.kbName, 200),
      available: item.available !== false,
    }))
    .filter(item => item.kbId)
  const unavailable = (Array.isArray(document.unavailable) ? document.unavailable.slice(0, 20) : [])
    .filter(isRecord)
    .map(item => ({
      kbId: str(item.kbId, 128),
      kbName: str(item.kbName, 200),
      code: str(item.code, 64) ?? 'UNKNOWN',
    }))
  const budget = isRecord(document.budgetExceeded) ? document.budgetExceeded : null
  const error = isRecord(document.error)
    ? { code: str(document.error.code, 64) ?? 'UNKNOWN', message: str(document.error.message) ?? '' }
    : null
  const doc = isRecord(document.doc) ? document.doc : null
  return {
    action,
    query: str(document.query, 500),
    kbs,
    resultCount: count(document.resultCount),
    alreadyReturnedCount: count(document.alreadyReturnedCount) ?? alreadyReturnedHandles.length,
    alreadyReturnedHandles,
    citations,
    unavailable,
    budgetExceeded: budget
      ? { limit: str(budget.limit, 64) ?? '', omittedResults: count(budget.omittedResults) ?? 0 }
      : null,
    docTitle: doc ? str(doc.docTitle, 300) : null,
    connectionCount: Array.isArray(document.connections) ? document.connections.length : null,
    error,
  }
}

/** Distinct knowledge base names in result order, falling back to citation names. */
export function knowledgeServerKbNames(result: KnowledgeServerResult): string[] {
  const names = [
    ...result.kbs.map(kb => kb.kbName),
    ...result.citations.map(citation => citation.kbName),
  ].filter((name): name is string => Boolean(name))
  return [...new Set(names)]
}

type Translate = (key: string, options?: Record<string, unknown>) => string

export function knowledgeServerSearchDeduplicationSummary(
  t: Translate,
  result: KnowledgeServerResult
): string | null {
  if (result.error || result.alreadyReturnedCount === 0) return null
  const count = result.resultCount ?? result.citations.length
  const skipped = t('knowledgeHub:tool.searchSkippedSegments', { count: result.alreadyReturnedCount })
  return count === 0
    ? skipped
    : t('knowledgeHub:tool.searchMixed', {
        added: t('knowledgeHub:tool.searchNewSegments', { count }),
        skipped,
      })
}

/** Tool error codes the transcript explains; others use the generic failure line. */
const ERROR_KEYS: Record<string, string> = {
  KNOWLEDGE_SERVER_UNREACHABLE: 'unreachable',
  SESSION_EXPIRED: 'sessionExpired',
  INCOMPATIBLE_SERVER: 'incompatible',
  budget_exceeded: 'budgetExceeded',
  SELECTION_REQUIRED: 'selectionRequired',
  OUT_OF_SELECTION: 'outOfSelection',
  NO_ACCESS: 'noAccess',
  NOT_FOUND: 'notFound',
  INVALID_INPUT: 'invalidInput',
}

export function knowledgeServerErrorKey(code: string): string {
  return `knowledgeHub:tool.errors.${ERROR_KEYS[code] ?? 'unknown'}`
}

/**
 * One-line transcript summary such as "Searched Backend KB · 4 results". Returns null for
 * running calls and unparseable output so the caller keeps its generic label.
 */
export function knowledgeServerSummary(
  t: Translate,
  status: 'running' | 'done' | 'error',
  input: Record<string, unknown> | undefined,
  output: unknown
): string | null {
  const requested = typeof input?.action === 'string' ? input.action : null
  if (status === 'running') {
    const action = ACTIONS.has(requested as KnowledgeServerAction) ? requested : 'search'
    return t(`knowledgeHub:tool.running.${action}`)
  }
  const result = parseKnowledgeServerResult(output)
  if (!result) return null
  if (status === 'error' || result.error) {
    return t('knowledgeHub:tool.failed', {
      reason: t(knowledgeServerErrorKey(result.error?.code ?? 'UNKNOWN')),
    })
  }
  const names = knowledgeServerKbNames(result).join('、')
  const action = result.action ?? requested
  const total = result.resultCount ?? result.citations.length
  switch (action) {
    case 'search':
      return knowledgeServerSearchDeduplicationSummary(t, result) ?? (names
        ? t('knowledgeHub:tool.search', { kbs: names, count: total })
        : t('knowledgeHub:tool.searchNoKb', { count: total }))
    case 'read':
      return t('knowledgeHub:tool.read', {
        doc: result.docTitle ?? result.citations[0]?.docTitle ?? '',
        count: result.citations.length,
      })
    case 'citation':
      return t('knowledgeHub:tool.citation', {
        doc: result.citations[0]?.docTitle ?? result.docTitle ?? '',
      })
    case 'sources':
      return t('knowledgeHub:tool.sources', { count: result.kbs.length })
    default:
      return null
  }
}

/** Why a cited chunk cannot be opened; each maps to one localized sentence. */
export type CitationUnavailableReason =
  | 'signedOut'
  | 'noAccess'
  | 'deleted'
  | 'connectionRemoved'
  | 'unreachable'
  | 'unsupported'
  | 'targetUnknown'
  | 'failed'

/** Map a `citation/resolve` reason or failure to the reason shown with the snapshot. */
export function citationReasonFor(value: string | KnowledgeHubFailureKind | null | undefined): CitationUnavailableReason {
  switch (value) {
    case 'sessionExpired':
      return 'signedOut'
    case 'forbidden':
    case 'clearanceRequired':
      return 'noAccess'
    case 'notFound':
      return 'deleted'
    case 'connectionMissing':
      return 'connectionRemoved'
    case 'unreachable':
    case 'tlsUntrusted':
    case 'timeout':
    case 'rateLimited':
    case 'serverError':
      return 'unreachable'
    case 'unsupported':
    case 'unsupportedServer':
    case 'unsupportedOperation':
      return 'unsupported'
    default:
      return 'failed'
  }
}
