/**
 * Pure helpers for the Knowledge Hub Q&A view: citation linking, history/live-turn merging
 * and reconnect decisions. The client-neutral parts are shared with Mobile.
 */
import type { KnowledgeHubChatReference } from '@/kcoder/knowledgeHubApi'
import type { KnowledgeServerCitationIndex } from './knowledgeServerCitationIndex'
import type { KnowledgeServerCitationSnapshot } from './knowledgeServerTool'

export {
  hasRunningAnswer,
  linkAnswerCitations,
  savedCopyArrived,
  turnKnowledgeBases,
  visibleHistory,
} from '../../../../shared/knowledgeHubLogic'

/** Snapshots in reference order (by `index`), one per distinct handle. */
export function citationSnapshotsOf(
  references: readonly KnowledgeHubChatReference[]
): KnowledgeServerCitationIndex {
  const snapshots = new Map<string, KnowledgeServerCitationSnapshot>()
  for (const reference of [...references].sort((a, b) => a.index - b.index)) {
    if (!reference.citationHandle || snapshots.has(reference.citationHandle)) continue
    snapshots.set(reference.citationHandle, {
      handle: reference.citationHandle,
      kbName: reference.kbName,
      docTitle: reference.docTitle,
      chunkIndex: reference.chunkIndex,
      referenceIndex: reference.index,
      excerpt: reference.excerpt,
      retrievedAt: null,
    })
  }
  return snapshots
}
