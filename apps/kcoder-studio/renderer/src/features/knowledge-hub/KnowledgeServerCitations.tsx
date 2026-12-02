import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { FileText, LoaderCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useRetainedPageActive } from '@/components/layout/retainedPageState'
import { useTranslation } from '@/hooks/useTranslation'
import { knowledgeHubApi, type KnowledgeHubCitationResolveResult } from '@/kcoder/knowledgeHubApi'
import { classifyKnowledgeHubFailure } from './knowledgeHubErrors'
import { openKnowledgeHubCitation, useKnowledgeServerTarget } from './knowledgeHubOpenRequest'
import { KnowledgeServerCitationsContext } from './knowledgeServerCitationIndex'
import {
  citationReasonFor,
  knowledgeServerErrorKey,
  knowledgeServerSearchDeduplicationSummary,
  type CitationUnavailableReason,
  type KnowledgeServerCitationSnapshot,
  type KnowledgeServerResult,
} from './knowledgeServerTool'

/** Transcript details of one server knowledge base call: citation chips and unavailable sources. */
export function KnowledgeServerResultDetail({ result }: { result: KnowledgeServerResult }) {
  const { t } = useTranslation('knowledgeHub')
  const turnCitations = useContext(KnowledgeServerCitationsContext)
  const deduplication = knowledgeServerSearchDeduplicationSummary(t, result)
  const visibleHandles = new Set(result.citations.map(citation => citation.handle))
  const earlierCitations = (deduplication ? result.alreadyReturnedHandles : []).flatMap(handle => {
    const citation = turnCitations.get(handle)
    return citation && !visibleHandles.has(handle) ? [citation] : []
  })
  const citations = [...result.citations, ...earlierCitations]
  return (
    <div className="min-w-0 space-y-2" data-testid="knowledge-server-detail">
      {result.error && (
        <p className="text-sm text-text-secondary" data-testid="knowledge-server-error">
          {t(knowledgeServerErrorKey(result.error.code))}
        </p>
      )}
      {result.unavailable.length > 0 && (
        <ul className="space-y-0.5 text-xs text-text-muted" data-testid="knowledge-server-unavailable">
          {result.unavailable.map((item, index) => (
            <li key={`${item.kbId ?? ''}:${index}`}>
              {t('tool.unavailableKb', {
                kb: item.kbName ?? item.kbId ?? t('tool.unknownKb'),
                reason: t(knowledgeServerErrorKey(item.code)),
              })}
            </li>
          ))}
        </ul>
      )}
      {result.budgetExceeded && (
        <p className="text-xs text-text-muted">
          {t('tool.budgetExceeded', { count: result.budgetExceeded.omittedResults })}
        </p>
      )}
      {deduplication && (
        <p className="text-xs text-text-muted" data-testid="knowledge-server-deduplication">
          {deduplication}
        </p>
      )}
      {citations.length > 0 && <KnowledgeServerCitationChips citations={citations} />}
    </div>
  )
}

export function KnowledgeServerCitationChips({
  citations,
}: {
  citations: KnowledgeServerCitationSnapshot[]
}) {
  const [open, setOpen] = useState<{ handle: string; reason: CitationUnavailableReason } | null>(null)
  const selected = citations.find(citation => citation.handle === open?.handle) ?? null
  return (
    <div className="min-w-0">
      <ul className="flex min-w-0 flex-wrap gap-1.5">
        {citations.map(citation => (
          <li key={citation.handle} className="min-w-0 max-w-full">
            <KnowledgeServerCitationChip
              citation={citation}
              onUnavailable={reason => setOpen(reason ? { handle: citation.handle, reason } : null)}
              unavailableOpen={open?.handle === citation.handle}
            />
          </li>
        ))}
      </ul>
      {selected && open && <CitationSnapshot citation={selected} reason={open.reason} />}
    </div>
  )
}

export function KnowledgeServerCitationChip({
  citation,
  onUnavailable,
  unavailableOpen = false,
  compactLabel,
}: {
  citation: KnowledgeServerCitationSnapshot
  onUnavailable: (reason: CitationUnavailableReason | null) => void
  unavailableOpen?: boolean
  /** Inline answer chip: a short marker such as `[1]` before a truncated title. */
  compactLabel?: string
}) {
  const { t } = useTranslation('knowledgeHub')
  const serverId = useKnowledgeServerTarget()
  const active = useRetainedPageActive()
  const [pending, setPending] = useState(false)
  const [preview, setPreview] = useState<{
    serverId: string
    handle: string
    result: KnowledgeHubCitationResolveResult
  } | null>(null)
  const showPreview = preview?.serverId === serverId && preview?.handle === citation.handle
  const resolved = showPreview ? preview?.result.citation : null
  const alive = useRef(true)
  const owner = useRef(serverId)
  useLayoutEffect(() => {
    owner.current = serverId
  })
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const fail = (reason: CitationUnavailableReason) => onUnavailable(reason)
  const open = async () => {
    if (pending) return
    const issuedFor = serverId
    if (!issuedFor) return fail('targetUnknown')
    setPending(true)
    try {
      // Always resolve first: the snapshot is never silently replaced by the latest version.
      const result = await knowledgeHubApi.resolveCitation(issuedFor, citation.handle)
      if (!alive.current || owner.current !== issuedFor) return
      const resolved = result.citation
      if (!result.available || !resolved) return fail(citationReasonFor(result.reason))
      onUnavailable(null)
      setPreview({ serverId: issuedFor, handle: citation.handle, result })
    } catch (cause) {
      if (!alive.current || owner.current !== issuedFor) return
      fail(citationReasonFor(classifyKnowledgeHubFailure(cause).kind))
    } finally {
      if (alive.current) setPending(false)
    }
  }
  const index = citation.chunkIndex === null ? null : citation.chunkIndex + 1
  const title = citation.docTitle || citation.kbName || t('tool.untitled')
  return (<>
    <button
      type="button"
      data-testid="knowledge-server-citation-chip"
      data-handle={citation.handle}
      aria-expanded={Boolean(resolved) || unavailableOpen || undefined}
      aria-haspopup="dialog"
      aria-busy={pending || undefined}
      title={citation.excerpt || undefined}
      onClick={() => void open()}
      className={`${compactLabel ? 'mx-0.5 inline-flex h-6 max-w-60 align-middle' : 'flex h-7 max-w-full'} min-w-0 items-center gap-1.5 rounded-lg bg-surface px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 max-md:h-11`}
    >
      {pending ? (
        <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
      ) : compactLabel ? (
        <span className="shrink-0 font-medium text-text-primary">{compactLabel}</span>
      ) : (
        <FileText aria-hidden="true" className="size-3.5 shrink-0" />
      )}
      <span className="min-w-0 truncate">{title}</span>
      {index !== null && (
        <span className="shrink-0 text-text-muted">{t('tool.chunk', { index })}</span>
      )}
    </button>
    {resolved && preview && (
      <ModalDialog
        title={resolved.docTitle || title}
        testId="knowledge-hub-citation-dialog"
        closeLabel={t('actions.close')}
        wide
        hidden={!active}
        onClose={() => setPreview(null)}
      >
        <p className="mt-2 text-sm text-text-secondary">
          {resolved.kbName} · {t('documents.chunkIndex', { index: resolved.chunkIndex + 1 })}
        </p>
        {preview.result.content == null && <p className="mt-2 text-sm text-text-muted">{t('citationOpen.previewExcerpt')}</p>}
        <div className="mt-4 whitespace-pre-wrap break-words rounded-lg border border-border/60 p-3 text-sm leading-6 [overflow-wrap:anywhere]"
          data-testid="knowledge-hub-chunk-focused">
          {preview.result.content ?? resolved.excerpt}
        </div>
        <div className="mt-4 flex justify-end">
          <Button size="sm" variant="secondary" onClick={() => {
            setPreview(null)
            openKnowledgeHubCitation({
              serverId: preview.serverId,
              connectionId: preview.result.connectionId,
              workspaceId: preview.result.workspaceId,
              kbId: resolved.kbId,
              docId: resolved.docId,
              chunkId: resolved.chunkId,
              chunkIndex: resolved.chunkIndex,
            })
          }}>
            {t('citationOpen.openSource')}
          </Button>
        </div>
      </ModalDialog>
    )}
  </>)
}

/** Shown when a citation cannot be opened: the reason plus what was captured when cited. */
export function CitationSnapshot({
  citation,
  reason,
}: {
  citation: KnowledgeServerCitationSnapshot
  reason: CitationUnavailableReason
}) {
  const { t } = useTranslation('knowledgeHub')
  return (
    <div
      role="status"
      data-testid="knowledge-server-citation-unavailable"
      data-reason={reason}
      className="mt-2 min-w-0 rounded-lg border border-border/60 p-3 text-sm"
    >
      <p className="text-text-secondary">{t(`citationOpen.${reason}`)}</p>
      <p className="mt-2 text-xs text-text-muted" data-testid="knowledge-server-citation-snapshot-label">
        {t('citationOpen.snapshot')}
      </p>
      <p className="mt-0.5 truncate text-text-primary">
        {citation.docTitle || t('tool.untitled')}
        {citation.kbName ? <span className="text-text-muted"> · {citation.kbName}</span> : null}
      </p>
      {citation.excerpt && (
        <p className="mt-1 line-clamp-4 whitespace-pre-wrap break-words text-text-secondary">
          {citation.excerpt}
        </p>
      )}
    </div>
  )
}
