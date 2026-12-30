import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FileText, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { InputWithIcon } from '@/components/settings/settings-ui'
import { useRetainedPageVisible } from '@/components/layout/retainedPageState'
import { useTranslation } from '@/hooks/useTranslation'
import {
  knowledgeHubApi,
  type KnowledgeHubCapabilities,
  type KnowledgeHubDocument,
  type KnowledgeHubKnowledgeBase,
} from '@/kcoder/knowledgeHubApi'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import {
  isTerminalDocumentStatus,
  mergeDocumentStatuses,
  statusPollDelay,
  statusPollIds,
} from './knowledgeHubPolling'
import { useKnowledgeHubReadFence, type KnowledgeHubRequestFence } from './knowledgeHubScope'
import { KnowledgeHubFailureLine, KnowledgeHubStaleNotice } from './KnowledgeHubNotices'
import { DocumentStatusChip, DocumentWarningBadge, LoadingLine } from './KnowledgeHubParts'
import { classificationLabel, deferEffect, formatDate } from './knowledgeHubFormat'
import { KnowledgeHubDocumentDialog } from './KnowledgeHubDocumentDialog'
import { KnowledgeHubUploadArea } from './KnowledgeHubUpload'
import type { KnowledgeHubWriteAccess } from './knowledgeHubWrite'
import type { KnowledgeHubClassificationLevel } from '@/kcoder/knowledgeHubApi'

/** Write context of the documents tab; absent when nothing may be written. */
export interface KnowledgeHubDocumentsWrite {
  access: KnowledgeHubWriteAccess
  levels: KnowledgeHubClassificationLevel[]
  isCurrent: () => boolean
  onShowOperations: () => void
  /** Document counts changed; refresh the knowledge base projection. */
  onKbChanged: () => void
}

const PAGE_SIZE = 50

export function KnowledgeHubDocuments({
  serverId,
  downloadAvailable,
  connectionId,
  kb,
  capabilities,
  fence: parentFence,
  active,
  targetName,
  onFailure,
  write,
}: {
  serverId: string
  downloadAvailable?: boolean
  connectionId: string
  kb: KnowledgeHubKnowledgeBase
  write?: KnowledgeHubDocumentsWrite
  capabilities: KnowledgeHubCapabilities | null
  fence: () => KnowledgeHubRequestFence
  /** This tab is selected; polling also requires the page and browser tab to be visible. */
  active: boolean
  targetName: string
  onFailure: (failure: KnowledgeHubFailure) => void
}) {
  const fence = useKnowledgeHubReadFence(parentFence)
  const { t, i18n } = useTranslation('knowledgeHub')
  const [documents, setDocuments] = useState<KnowledgeHubDocument[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<{ failure: KnowledgeHubFailure; at: number } | null>(null)
  const [filter, setFilter] = useState('')
  const [query, setQuery] = useState('')
  const [opened, setOpened] = useState<KnowledgeHubDocument | null>(null)
  const [pollPaused, setPollPaused] = useState(false)
  const [pollGeneration, setPollGeneration] = useState(0)
  const ticket = useRef(0)
  const latest = useRef<KnowledgeHubDocument[]>([])
  useLayoutEffect(() => {
    latest.current = documents ?? []
  })
  const visible = useRetainedPageVisible() && active
  const maxBatch = capabilities?.limits.maxBatchIds ?? 50
  const pageSize = Math.min(PAGE_SIZE, capabilities?.limits.maxPageSize || PAGE_SIZE)

  const load = useCallback(
    async (cursor: string | null) => {
      const request = ++ticket.current
      const scope = fence()
      setLoading(true)
      try {
        const result = await knowledgeHubApi.listDocs(serverId, {
          connectionId,
          kbId: kb.id,
          pageSize,
          ...(cursor ? { cursor } : {}),
          ...(query ? { query } : {}),
        })
        if (request !== ticket.current || !scope.accept(result)) return
        setDocuments(previous => (cursor && previous ? [...previous, ...result.items] : result.items))
        setNext(result.nextCursor ?? null)
        setFailure(null)
        setPollPaused(false)
      } catch (cause) {
        if (request !== ticket.current || !scope.current()) return
        const classified = classifyKnowledgeHubFailure(cause)
        if (classified.kind === 'scopeChanged') return
        setFailure({ failure: classified, at: Date.now() })
        onFailure(classified)
      } finally {
        if (request === ticket.current && scope.current()) setLoading(false)
      }
    },
    [connectionId, fence, kb.id, onFailure, pageSize, query, serverId]
  )

  useEffect(() => deferEffect(() => void load(null)), [load])

  useEffect(() => {
    const timer = setTimeout(() => setQuery(filter.trim()), 300)
    return () => clearTimeout(timer)
  }, [filter])

  const hasPending = (documents ?? []).some(document => !isTerminalDocumentStatus(document.status))
  useEffect(() => {
    if (!visible || !hasPending || pollPaused) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const started = Date.now()
    let round = 0
    const schedule = () => {
      const delay = statusPollDelay(Date.now() - started)
      if (delay === null) {
        setPollPaused(true)
        return
      }
      timer = setTimeout(async () => {
        const ids = statusPollIds(latest.current, maxBatch, round++)
        if (!ids.length || cancelled) return
        const scope = fence()
        try {
          const result = await knowledgeHubApi.statusBatch(serverId, connectionId, ids)
          if (cancelled || !scope.accept(result)) return
          setDocuments(previous =>
            previous ? mergeDocumentStatuses(previous, result.items, result.missing) : previous
          )
          schedule()
        } catch (cause) {
          if (cancelled || !scope.current()) return
          const classified = classifyKnowledgeHubFailure(cause)
          if (classified.kind === 'scopeChanged') return
          // A failed poll stops polling; the user retries explicitly.
          setPollPaused(true)
          setFailure({ failure: classified, at: Date.now() })
          onFailure(classified)
        }
      }, delay)
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [connectionId, fence, hasPending, maxBatch, onFailure, pollGeneration, pollPaused, serverId, visible])

  const retry = () => {
    setPollGeneration(value => value + 1)
    void load(null)
  }
  const levels = capabilities?.classificationLevels
  const staleProjection = failure && documents !== null && failure.failure.kind === 'unreachable'

  const reloadAfterWrite = () => {
    setPollGeneration(value => value + 1)
    void load(null)
    write?.onKbChanged()
  }
  const showOperations = () => {
    setOpened(null)
    write?.onShowOperations()
  }
  const list = (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="knowledge-hub-documents">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-60">
          <label htmlFor="knowledge-hub-doc-filter" className="sr-only">
            {t('documents.filter')}
          </label>
          <InputWithIcon
            icon={<Search className="size-4" />}
            id="knowledge-hub-doc-filter"
            data-testid="knowledge-hub-doc-filter"
            className="mt-0 h-9"
            textSize="sm"
            placeholder={t('documents.filter')}
            value={filter}
            maxLength={200}
            onChange={event => setFilter(event.target.value)}
          />
        </div>
        {documents !== null && (
          <span className="text-xs text-text-muted">
            {t('documents.count', { count: kb.stats.documentCount })}
          </span>
        )}
      </div>
      {staleProjection ? (
        <KnowledgeHubStaleNotice failedAt={failure.at} onRetry={retry} retrying={loading} />
      ) : failure ? (
        <KnowledgeHubFailureLine failure={failure.failure} target={targetName} onRetry={retry} retrying={loading} />
      ) : null}
      {pollPaused && !failure && hasPending && (
        <p className="flex items-center gap-2 text-sm text-text-secondary" data-testid="knowledge-hub-poll-paused">
          {t('documents.pollPaused')}
          <Button type="button" size="sm" variant="ghost" onClick={retry}>
            {t('actions.refresh')}
          </Button>
        </p>
      )}
      {documents === null ? (
        loading && <LoadingLine label={t('documents.loading')} />
      ) : documents.length === 0 ? (
        <p className="py-10 text-center text-sm text-text-secondary" data-testid="knowledge-hub-docs-empty">
          {query ? t('documents.noMatches') : t('documents.empty')}
        </p>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div
            role="row"
            className="grid grid-cols-[minmax(0,1fr)_7rem_6rem_5rem] gap-3 border-b border-border/60 px-3 pb-2 text-xs text-text-muted max-lg:grid-cols-[minmax(0,1fr)_7rem]"
          >
            <span role="columnheader">{t('documents.columns.title')}</span>
            <span role="columnheader">{t('documents.columns.status')}</span>
            <span role="columnheader" className="max-lg:hidden">
              {t('documents.columns.classification')}
            </span>
            <span role="columnheader" className="text-right max-lg:hidden">
              {t('documents.columns.chunks')}
            </span>
          </div>
          <ul role="rowgroup" className="py-1">
            {documents.map(document => (
              <li key={document.id} role="row">
                <button
                  type="button"
                  data-testid={`knowledge-hub-doc-${document.id}`}
                  className="grid w-full grid-cols-[minmax(0,1fr)_7rem_6rem_5rem] items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 max-lg:grid-cols-[minmax(0,1fr)_7rem] max-md:min-h-11"
                  onClick={() => setOpened(document)}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <FileText aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
                    <span className="min-w-0">
                      <span className="block truncate text-sm text-text-primary">{document.title}</span>
                      <span className="block truncate text-xs text-text-muted">
                        {formatDate(document.updatedAt, i18n.language)}
                        {document.fileType ? ` · ${document.fileType.toUpperCase()}` : ''}
                      </span>
                    </span>
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <DocumentStatusChip
                      status={document.status}
                      title={document.error?.message ?? undefined}
                    />
                    <DocumentWarningBadge count={document.warnings?.length ?? 0} />
                  </span>
                  <span className="truncate text-sm text-text-secondary max-lg:hidden">
                    {classificationLabel(levels, document.classification)}
                  </span>
                  <span className="text-right text-sm tabular-nums text-text-secondary max-lg:hidden">
                    {document.chunkCount}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {next && (
            <div className="flex justify-center py-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loading}
                data-testid="knowledge-hub-docs-more"
                onClick={() => void load(next)}
              >
                {t('actions.loadMore')}
              </Button>
            </div>
          )}
        </div>
      )}
      {opened && (
        <KnowledgeHubDocumentDialog
          serverId={serverId}
          connectionId={connectionId}
          downloadAvailable={downloadAvailable}
          document={opened}
          capabilities={capabilities}
          fence={fence}
          targetName={targetName}
          onFailure={onFailure}
          onClose={() => setOpened(null)}
          write={
            write?.access.edit
              ? {
                  access: write.access,
                  // A document is never classified below its knowledge base.
                  levels: write.levels.filter(level => level.level >= kb.classification),
                  isCurrent: write.isCurrent,
                  onShowOperations: showOperations,
                  onChanged: updated =>
                    setDocuments(previous =>
                      previous?.map(item => (item.id === updated.id ? updated : item)) ?? previous
                    ),
                  onDeleted: deleted => {
                    setOpened(null)
                    setDocuments(previous =>
                      previous?.map(item => (item.id === deleted.id ? { ...item, status: 'deleting' as const } : item)) ??
                      previous
                    )
                    reloadAfterWrite()
                  },
                }
              : undefined
          }
        />
      )}
    </div>
  )
  return write?.access.upload ? (
    <KnowledgeHubUploadArea
      serverId={serverId}
      connectionId={connectionId}
      kbId={kb.id}
      maxUploadBytes={capabilities?.limits.maxUploadBytes ?? 0}
      supportedFileTypes={capabilities?.limits.supportedFileTypes ?? null}
      isCurrent={write.isCurrent}
      onUploaded={reloadAfterWrite}
      onShowOperations={showOperations}
    >
      {list}
    </KnowledgeHubUploadArea>
  ) : (
    list
  )
}
