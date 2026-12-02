/**
 * `kh1:` citation handles inside an assistant answer render as compact numbered chips that
 * show the snapshot captured with the turn's server knowledge base result.
 */
import { useContext, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { KnowledgeServerCitationChip } from './KnowledgeServerCitations'
import { KnowledgeServerCitationsContext } from './knowledgeServerCitationIndex'
import type { CitationUnavailableReason } from './knowledgeServerTool'

/** A compact answer chip for a cited handle, or the plain handle when it is not known. */
export function KnowledgeServerInlineCitation({ handle }: { handle: string }) {
  const { t } = useTranslation('knowledgeHub')
  const known = useContext(KnowledgeServerCitationsContext)
  const [reason, setReason] = useState<CitationUnavailableReason | null>(null)
  const citation = known.get(handle)
  if (!citation) return <span className="break-all">{handle}</span>
  const number = citation.referenceIndex ?? [...known.keys()].indexOf(handle) + 1
  return (
    <span className="relative inline-block max-w-full align-baseline" data-testid="knowledge-server-inline-citation">
      <KnowledgeServerCitationChip
        citation={citation}
        compactLabel={`[${number}]`}
        onUnavailable={setReason}
        unavailableOpen={reason !== null}
      />
      {reason && (
        <span
          role="status"
          data-testid="knowledge-server-citation-unavailable"
          data-reason={reason}
          className="absolute left-0 top-full z-popover mt-1 block w-80 max-w-[min(20rem,calc(100vw-2rem))] rounded-lg border border-border/60 bg-background p-2 text-sm shadow-lg"
        >
          <span className="block text-text-secondary">{t(`citationOpen.${reason}`)}</span>
          <span
            className="mt-1 block text-xs text-text-muted"
            data-testid="knowledge-server-citation-snapshot-label"
          >
            {t('citationOpen.snapshot')}
          </span>
          <span className="block truncate text-text-primary">
            {citation.docTitle || t('tool.untitled')}
          </span>
          {citation.excerpt && (
            <span className="mt-0.5 line-clamp-3 block whitespace-pre-wrap break-words text-text-secondary">
              {citation.excerpt}
            </span>
          )}
        </span>
      )}
    </span>
  )
}
