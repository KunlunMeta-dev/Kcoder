import type { KnowledgeHubChatReference } from './generated/contracts'
import { linkAnswerCitations, orderedChatReferences } from './knowledgeHubLogic'
import {
  knowledgeServerCitationHandle,
  linkKnowledgeServerHandles,
  hasKnowledgeCitationPrefix,
} from './knowledgeServerCitationIndex'

export interface KnowledgeCitationCount {
  key: string
  name: string
  count: number
}

const LINK = /\[([^\[\]\n]+)\]\(((?:#kh-cite:)?kh[12]:[A-Za-z0-9._:-]+)\)/g

/** The footer uses the same citation links as the answer. Code examples aren't citations. */
function* citationLinks(markdown: string): Iterable<RegExpMatchArray> {
  const prose = markdown
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*(?=\r?$)|(?![\s\S]))/gm, '')
    .replace(/(`+)[^\n]*?\1(?!`)/g, '')
  for (const match of prose.matchAll(LINK)) {
    const start = match.index
    let previous = start - 1
    while (prose[previous] === '\\') previous -= 1
    if (prose[start - 1] !== '!' && (start - previous - 1) % 2 === 0) yield match
  }
}

function* matchedCitations<T extends { kbName: string; kbId?: string; chunkId?: string }>(answer: string, known: ReadonlyMap<string, T>) {
  if (!known.size || !hasKnowledgeCitationPrefix(answer)) return
  const seen = new Set<string>()
  for (const link of citationLinks(linkKnowledgeServerHandles(answer, known))) {
    const handle = knowledgeServerCitationHandle(link[2])
    if (!handle || seen.has(handle)) continue
    const citation = known.get(handle)
    if (!citation) continue
    seen.add(handle)
    yield { handle, label: link[1], citation }
  }
}

function countLibraries(citations: Iterable<{ handle: string; name: string; kbId?: string }>): KnowledgeCitationCount[] {
  const groups = new Map<string, KnowledgeCitationCount>()
  for (const { handle, name, kbId } of citations) {
    const key = handle.startsWith('kh2:')
      ? kbId ? `${handle.slice(0, 12)}:${kbId}` : handle
      : handle.split(':').slice(1, 4).join(':')
    const group = groups.get(key) ?? { key, name, count: 0 }
    group.count += 1
    if (!group.name) group.name = name
    groups.set(key, group)
  }
  return [...groups.values()]
}

/** Count a cited chunk once per answer, by the underlying library rather than its name. */
export function countKnowledgeCitations(
  answer: string,
  known: ReadonlyMap<string, { kbName: string; kbId?: string; chunkId?: string }>
): KnowledgeCitationCount[] {
  return countLibraries([...matchedCitations(answer, known)].map(({ handle, citation }) => ({
    handle, name: citation.kbName, kbId: citation.kbId,
  })))
}

/** The source row and library totals share the references actually linked from the answer. */
export function projectKnowledgeQaCitations(
  answer: string,
  references: readonly KnowledgeHubChatReference[]
) {
  const known = new Map(orderedChatReferences(references).map(reference => [reference.citationHandle, reference]))
  const byIndex = new Map(references.map(reference => [reference.index, reference]))
  const linked = linkAnswerCitations(answer, references, String)
  const cited = [...matchedCitations(linked, known)].map(({ handle, label, citation }) => {
    const numbered = byIndex.get(Number(label))
    return numbered?.citationHandle === handle ? numbered : citation
  })
  return {
    references: cited.sort((left, right) => left.index - right.index),
    counts: countLibraries(cited.map(reference => ({ handle: reference.citationHandle, name: reference.kbName, kbId: reference.kbId }))),
  }
}
