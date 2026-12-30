/**
 * Link compact and full citations from loaded results of the conversation's knowledge base tool.
 */
import {
  isKnowledgeServerHandle,
  isKnowledgeServerToolName,
  parseKnowledgeServerResult,
  type KnowledgeServerCitationSnapshot,
} from './knowledgeServerTool'

export type KnowledgeServerCitationIndex = ReadonlyMap<string, KnowledgeServerCitationSnapshot>

export const EMPTY_KNOWLEDGE_CITATIONS: KnowledgeServerCitationIndex = new Map()
const MAX_INDEXED = 200
/** `kh1:` and five bounded IDs; a sentence-ending dot is trimmed when it is not part of a known handle. */
const CITATION_HASH = '#kh-cite:'
const HANDLE_PATTERN = /kh2:[A-Za-z0-9_-]{38}(?![A-Za-z0-9_-])|kh1:(?:[A-Za-z0-9._-]{1,128}:){4}[A-Za-z0-9._-]{1,128}/g
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

type CitationSource = { kbName: string; chunkId?: string; kbId?: string; historical?: boolean }

export function hasKnowledgeCitationPrefix(text: string): boolean {
  return text.includes('kh1:') || text.includes('kh2:')
}

interface ToolLikeBlock {
  type?: string
  toolName?: string
  toolOutput?: unknown
}

const citationCache = new WeakMap<ToolLikeBlock, {
  output: unknown
  citations: KnowledgeServerCitationSnapshot[]
}>()

/** Citation snapshots from the server knowledge base results of one turn, in result order. */
export function collectKnowledgeServerCitations(
  blocks: readonly ToolLikeBlock[]
): KnowledgeServerCitationIndex {
  let index: Map<string, KnowledgeServerCitationSnapshot> | null = null
  for (const block of blocks) {
    if (!isKnowledgeServerToolName(block.toolName)) continue
    const cached = citationCache.get(block)
    const citations = cached && cached.output === block.toolOutput
      ? cached.citations
      : parseKnowledgeServerResult(block.toolOutput)?.citations ?? []
    if (!cached || cached.output !== block.toolOutput) {
      citationCache.set(block, { output: block.toolOutput, citations })
    }
    for (const citation of citations) {
      index ??= new Map()
      if (index.size >= MAX_INDEXED) return index
      if (!index.has(citation.handle)) index.set(citation.handle, citation)
    }
  }
  return index ?? EMPTY_KNOWLEDGE_CITATIONS
}

export interface KnowledgeCitationHistory {
  before(messageId: string | number, handle: string): KnowledgeServerCitationSnapshot | undefined
}

interface CitationHistoryMessage {
  id: string | number
  role: string
  peerAgent?: unknown
  blocks?: readonly ToolLikeBlock[]
}

/** One loaded conversation. A reply can link verified results preceding it in the same thread. */
export function buildKnowledgeCitationHistory(messages: readonly CitationHistoryMessage[]): KnowledgeCitationHistory {
  const positions = new Map<string | number, number>()
  const known = new Map<string, {
    index: number
    citation: KnowledgeServerCitationSnapshot
  }>()
  messages.forEach((message, index) => {
    if (message.role !== 'assistant' || message.peerAgent !== undefined) return
    positions.set(message.id, index)
    if (!message.blocks?.length) return
    for (const [handle, citation] of collectKnowledgeServerCitations(message.blocks)) {
      if (!known.has(handle)) known.set(handle, { index, citation })
    }
  })
  return {
    before(messageId, handle) {
      const position = positions.get(messageId)
      const source = known.get(handle)
      return position !== undefined && source && source.index < position ? source.citation : undefined
    },
  }
}

/** Add only prior references actually mentioned in the reply. Legacy repair stays turn-local. */
export function includeEarlierKnowledgeCitations(
  answer: string,
  messageId: string | number,
  current: KnowledgeServerCitationIndex,
  history: KnowledgeCitationHistory
): KnowledgeServerCitationIndex {
  if (!hasKnowledgeCitationPrefix(answer)) return current
  let combined: Map<string, KnowledgeServerCitationSnapshot> | undefined
  for (const match of answer.matchAll(HANDLE_PATTERN)) {
    let handle = match[0]
    while (handle.length) {
      if ((combined ?? current).has(handle)) break
      const citation = history.before(messageId, handle)
      if (citation) {
        combined ??= new Map(current)
        combined.set(handle, { ...citation, historical: true })
        break
      }
      if (!handle.endsWith('.')) break
      handle = handle.slice(0, -1)
    }
  }
  return combined ?? current
}

function knownHandle(raw: string, known: ReadonlyMap<string, CitationSource>): { handle: string; end: number } | null {
  let candidate = raw
  while (candidate.length) {
    if (known.has(candidate)) return { handle: candidate, end: candidate.length }
    if (!candidate.endsWith('.')) break
    candidate = candidate.slice(0, -1)
  }
  if (!candidate.startsWith('kh1:') || !isKnowledgeServerHandle(candidate)) return null
  const chunk = candidate.split(':')[5]
  if (!UUID.test(chunk)) return null
  let matched: string | null = null
  for (const [handle, source] of known) {
    if (source.historical) continue
    const knownChunk = source.chunkId ?? (handle.startsWith('kh1:') ? handle.split(':')[5] : undefined)
    if (knownChunk !== chunk) continue
    if (matched) return null
    matched = handle
  }
  if (matched) return { handle: matched, end: candidate.length }
  return null
}

function linkText(text: string, known: ReadonlyMap<string, CitationSource>): string {
  return text.replace(HANDLE_PATTERN, (match, offset: number, whole: string) => {
    if (whole[offset - 1] === '<') return match
    const citation = knownHandle(match, known)
    if (!citation) return match
    if (whole.slice(Math.max(0, offset - CITATION_HASH.length), offset) === CITATION_HASH)
      return citation.handle
    // Preserve a model's Markdown label while replacing the custom scheme with
    // the fragment the renderer accepts for citation links.
    if (whole.slice(offset - 2, offset) === '](')
      return `${CITATION_HASH}${citation.handle}`
    return `[${citation.handle.slice(0, 3)}](${CITATION_HASH}${citation.handle})${match.slice(citation.end)}`
  })
}

/** Rewrite known bare handles as links outside code fences and inline code. */
export function linkKnowledgeServerHandles(
  markdown: string,
  known: ReadonlyMap<string, CitationSource>
): string {
  if (known.size === 0 || !hasKnowledgeCitationPrefix(markdown)) return markdown
  return markdown
    .split(/(^```[^\n]*\n[\s\S]*?^```[^\n]*$)/m)
    .map((segment, index) =>
      index % 2 === 1
        ? segment
        : segment
            .split(/(`[^`\n]*`)/)
            .map((part, inner) => (inner % 2 === 1 ? part : linkText(part, known)))
            .join('')
    )
    .join('')
}

/**
 * The handle behind a citation link. Links use a hash destination (`#kh-cite:<handle>`)
 * because the Markdown sanitizer blocks unknown URL schemes such as `kh1:`.
 */
export function knowledgeServerCitationHandle(href: string | undefined): string | null {
  if (typeof href !== 'string') return null
  const handle = href.startsWith(CITATION_HASH) ? href.slice(CITATION_HASH.length) : href
  return isKnowledgeServerHandle(handle) ? handle : null
}
