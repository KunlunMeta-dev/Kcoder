import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, Pencil } from 'lucide-react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import {
  knowledgeHubApi,
  type KnowledgeHubCapabilities,
  type KnowledgeHubChunk,
  type KnowledgeHubClassificationLevel,
  type KnowledgeHubDocument,
} from '@/kcoder/knowledgeHubApi'
import { downloadKnowledgeDocument } from '@/kcoder/knowledgeHubConsole'
import { KnowledgeHubDocActions } from './KnowledgeHubDocActions'
import { KnowledgeHubChunkEditor } from './KnowledgeHubChunkEditor'
import type { KnowledgeHubWriteAccess } from './knowledgeHubWrite'

/** Write actions offered inside the document dialog; absent when the account may not write. */
export interface KnowledgeHubDocumentWrite {
  access: KnowledgeHubWriteAccess
  levels: KnowledgeHubClassificationLevel[]
  isCurrent: () => boolean
  onChanged: (document: KnowledgeHubDocument) => void
  onDeleted: (document: KnowledgeHubDocument) => void
  onShowOperations: () => void
}
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { useKnowledgeHubReadFence, type KnowledgeHubRequestFence } from './knowledgeHubScope'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { DocumentStatusChip, DocumentWarnings, LoadingLine, UnavailableReason } from './KnowledgeHubParts'
import { deferEffect, formatBytes, operationAvailability } from './knowledgeHubFormat'
import { CopyCitationButton, KnowledgeHubTabs } from './KnowledgeHubTabs'

type DocumentView = 'preview' | 'chunks'

export function KnowledgeHubDocumentDialog({
  serverId,
  downloadAvailable,
  connectionId,
  document: opened,
  capabilities,
  fence: parentFence,
  targetName,
  onFailure,
  onClose,
  focusChunk,
  write,
}: {
  serverId: string
  downloadAvailable?: boolean
  connectionId: string
  document: KnowledgeHubDocument
  capabilities: KnowledgeHubCapabilities | null
  fence: () => KnowledgeHubRequestFence
  targetName: string
  onFailure: (failure: KnowledgeHubFailure) => void
  onClose: () => void
  /** Opened from a citation: start on the chunk view and locate this chunk. */
  focusChunk?: { chunkId: string; chunkIndex: number }
  write?: KnowledgeHubDocumentWrite
}) {
  const fence = useKnowledgeHubReadFence(parentFence)
  const { t, i18n } = useTranslation('knowledgeHub')
  const [view, setView] = useState<DocumentView>(focusChunk ? 'chunks' : 'preview')
  // Local projection of the opened document; write actions update it in place.
  const [current, setCurrent] = useState(opened)
  const [downloading, setDownloading] = useState(false)
  const [downloadFailure, setDownloadFailure] = useState<KnowledgeHubFailure | null>(null)
  const downloadInFlight = useRef(false)
  const document = current
  const previewAvailability = operationAvailability(capabilities, 'doc.preview')
  const chunkAvailability = operationAvailability(capabilities, 'chunk.read')
  const canDownload = downloadAvailable && operationAvailability(capabilities, 'doc.read').supported
  const download = async () => {
    const scope = fence()
    if (!canDownload || !scope.current() || downloadInFlight.current) return
    downloadInFlight.current = true
    setDownloading(true)
    setDownloadFailure(null)
    try {
      await downloadKnowledgeDocument(serverId, connectionId, document.id, document.fileName || document.title, scope)
    } catch (cause) {
      if (scope.current()) {
        const failure = classifyKnowledgeHubFailure(cause)
        setDownloadFailure(failure)
        onFailure(failure)
      }
    } finally {
      downloadInFlight.current = false
      if (scope.current()) setDownloading(false)
    }
  }
  return (
    <ModalDialog
      title={document.title}
      testId="knowledge-hub-document-dialog"
      wide
      onClose={onClose}
      closeLabel={t('actions.close')}
      className="min-h-[min(480px,calc(100dvh-2rem))]"
    >
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-text-muted">
        <DocumentStatusChip status={document.status} />
        {document.fileName && <span className="truncate">{document.fileName}</span>}
        {typeof document.fileSize === 'number' && <span>{formatBytes(document.fileSize, i18n.language)}</span>}
        <span>{t('documents.chunkCount', { count: document.chunkCount })}</span>
        {canDownload && (
          <Button type="button" size="sm" variant="outline" className="relative ml-auto" disabled={downloading}
            onClick={() => void download()}>
            <ButtonPendingContent pending={downloading}>
              <Download aria-hidden="true" className="size-4" />
              {t('documents.downloadOriginal')}
            </ButtonPendingContent>
          </Button>
        )}
      </div>
      {downloadFailure && (
        <KnowledgeHubFailureLine failure={downloadFailure} target={targetName}
          onRetry={() => void download()} testId="knowledge-hub-doc-download-error" />
      )}
      {document.error && (
        <p className="mt-2 text-sm text-destructive [overflow-wrap:anywhere]">{document.error.message}</p>
      )}
      <DocumentWarnings warnings={document.warnings} />
      {write?.access.edit && (
        <KnowledgeHubDocActions
          key={`${document.id}:${document.updatedAt}`}
          serverId={serverId}
          connectionId={connectionId}
          document={document}
          levels={write.levels}
          canManage={write.access.manage}
          isCurrent={write.isCurrent}
          onChanged={updated => {
            setCurrent(updated)
            write.onChanged(updated)
          }}
          onDeleted={write.onDeleted}
          onShowOperations={write.onShowOperations}
        />
      )}
      <KnowledgeHubTabs
        className="mt-3"
        label={t('documents.viewTabs')}
        idPrefix="knowledge-hub-doc-view"
        value={view}
        options={[
          { value: 'preview', label: t('documents.preview') },
          { value: 'chunks', label: t('documents.chunks') },
        ]}
        onChange={setView}
      />
      <div
        role="tabpanel"
        id={`knowledge-hub-doc-view-panel-${view}`}
        aria-labelledby={`knowledge-hub-doc-view-tab-${view}`}
        className="mt-3 min-h-0 flex-1 overflow-y-auto"
      >
        {view === 'preview' ? (
          previewAvailability.supported ? (
            <DocumentPreview
              serverId={serverId}
              connectionId={connectionId}
              docId={document.id}
              fence={fence}
              targetName={targetName}
              onFailure={onFailure}
            />
          ) : (
            <UnavailableReason availability={previewAvailability} />
          )
        ) : chunkAvailability.supported ? (
          <DocumentChunks
            serverId={serverId}
            connectionId={connectionId}
            docId={document.id}
            fence={fence}
            targetName={targetName}
            onFailure={onFailure}
            focusChunk={focusChunk}
            edit={
              write?.access.edit && document.status === 'ready' && operationAvailability(capabilities, 'chunk.write').supported
                ? { label: document.title, isCurrent: write.isCurrent, onShowOperations: write.onShowOperations }
                : undefined
            }
          />
        ) : (
          <UnavailableReason availability={chunkAvailability} />
        )}
      </div>
    </ModalDialog>
  )
}

interface ReaderProps {
  serverId: string
  connectionId: string
  docId: string
  fence: () => KnowledgeHubRequestFence
  targetName: string
  onFailure: (failure: KnowledgeHubFailure) => void
}

function DocumentPreview({ serverId, connectionId, docId, fence, targetName, onFailure }: ReaderProps) {
  const { t, i18n } = useTranslation('knowledgeHub')
  const [preview, setPreview] = useState<{ content: string; truncated: boolean; bytes: number } | null>(null)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(
    () =>
      deferEffect(() => {
        const scope = fence()
        setFailure(null)
        knowledgeHubApi
          .preview(serverId, connectionId, docId)
          .then(result => {
            if (scope.accept(result)) setPreview(result.preview)
          })
          .catch(cause => {
            if (!scope.current()) return
            const classified = classifyKnowledgeHubFailure(cause)
            if (classified.kind === 'scopeChanged') return
            setFailure(classified)
            onFailure(classified)
          })
      }),
    [attempt, connectionId, docId, fence, onFailure, serverId]
  )
  if (failure)
    return (
      <KnowledgeHubFailureLine failure={failure} target={targetName} onRetry={() => setAttempt(value => value + 1)} />
    )
  if (!preview) return <LoadingLine label={t('documents.previewLoading')} />
  return (
    <div data-testid="knowledge-hub-preview">
      {preview.truncated && (
        <p className="mb-2 text-xs text-text-muted">
          {t('documents.previewTruncated', { size: formatBytes(preview.bytes, i18n.language) })}
        </p>
      )}
      <div className="whitespace-pre-wrap break-words rounded-lg bg-surface/60 p-4 text-sm leading-6 text-text-primary">
        {preview.content || t('documents.previewEmpty')}
      </div>
    </div>
  )
}

/** Pages read while locating a cited chunk; beyond this the user continues with "Load more". */
const FOCUS_PAGE_LIMIT = 10

function DocumentChunks({
  serverId,
  connectionId,
  docId,
  fence,
  targetName,
  onFailure,
  focusChunk,
  edit,
}: ReaderProps & {
  focusChunk?: { chunkId: string; chunkIndex: number }
  edit?: { label: string; isCurrent: () => boolean; onShowOperations: () => void }
}) {
  const { t } = useTranslation('knowledgeHub')
  const [editing, setEditing] = useState<string | null>(null)
  const focusChunkId = focusChunk?.chunkId
  const focusPages = useRef(0)
  const focused = useRef<HTMLLIElement | null>(null)
  const [chunks, setChunks] = useState<KnowledgeHubChunk[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const ticket = useRef(0)
  const load = useCallback(
    async (cursor: string | null) => {
      const request = ++ticket.current
      const scope = fence()
      setLoading(true)
      setFailure(null)
      try {
        let page = cursor
        for (;;) {
          const result = await knowledgeHubApi.listChunks(serverId, {
            connectionId,
            docId,
            pageSize: 50,
            ...(page ? { cursor: page } : {}),
          })
          if (request !== ticket.current || !scope.accept(result)) return
          const append = page
          setChunks(previous => (append && previous ? [...previous, ...result.items] : result.items))
          setNext(result.nextCursor ?? null)
          // Keep paging (bounded) until the cited chunk is loaded.
          const found = result.items.some(chunk => chunk.id === focusChunkId)
          if (!focusChunkId || found || !result.nextCursor) break
          if (++focusPages.current >= FOCUS_PAGE_LIMIT) break
          page = result.nextCursor
        }
      } catch (cause) {
        if (request !== ticket.current || !scope.current()) return
        const classified = classifyKnowledgeHubFailure(cause)
        if (classified.kind === 'scopeChanged') return
        setFailure(classified)
        onFailure(classified)
      } finally {
        if (request === ticket.current && scope.current()) setLoading(false)
      }
    },
    [connectionId, docId, fence, focusChunkId, onFailure, serverId]
  )
  useEffect(() => deferEffect(() => void load(null)), [load])
  const focusLoaded = Boolean(focusChunkId && chunks?.some(chunk => chunk.id === focusChunkId))
  useEffect(() => {
    if (focusLoaded) focused.current?.scrollIntoView?.({ block: 'center' })
  }, [focusLoaded])
  return (
    <div data-testid="knowledge-hub-chunks" className="space-y-2">
      {failure && (
        <KnowledgeHubFailureLine failure={failure} target={targetName} onRetry={() => void load(null)} />
      )}
      {chunks === null ? (
        loading && <LoadingLine label={t('documents.chunksLoading')} />
      ) : chunks.length === 0 ? (
        <p className="py-8 text-center text-sm text-text-secondary">{t('documents.noChunks')}</p>
      ) : (
        <ol className="space-y-2">
          {chunks.map(chunk => (
            <li
              key={chunk.id}
              ref={chunk.id === focusChunk?.chunkId ? focused : undefined}
              data-testid={chunk.id === focusChunk?.chunkId ? 'knowledge-hub-chunk-focused' : undefined}
              aria-current={chunk.id === focusChunk?.chunkId ? 'true' : undefined}
              className={
                chunk.id === focusChunk?.chunkId
                  ? 'rounded-lg border border-focus/60 bg-focus/5 p-3'
                  : 'rounded-lg border border-border/60 p-3'
              }
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-xs text-text-muted">
                <span>
                  {t('documents.chunkIndex', { index: chunk.index + 1 })}
                  {chunk.sourceLocator?.page ? ` · ${t('documents.page', { page: chunk.sourceLocator.page })}` : ''}
                  {!chunk.enabled ? ` · ${t('documents.chunkDisabled')}` : ''}
                  {chunk.edited ? ` · ${t('write.chunk.edited')}` : ''}
                </span>
                <span className="flex items-center gap-1">
                  {edit && editing !== chunk.id && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2"
                      data-testid="knowledge-hub-chunk-edit"
                      disabled={editing !== null}
                      onClick={() => setEditing(chunk.id)}
                    >
                      <Pencil aria-hidden="true" className="size-3.5" />
                      {t('write.chunk.edit')}
                    </Button>
                  )}
                  <CopyCitationButton handle={chunk.citationHandle} />
                </span>
              </div>
              {edit && editing === chunk.id ? (
                <KnowledgeHubChunkEditor
                  serverId={serverId}
                  connectionId={connectionId}
                  chunk={chunk}
                  label={edit.label}
                  isCurrent={edit.isCurrent}
                  onCancel={() => setEditing(null)}
                  onShowOperations={edit.onShowOperations}
                  onSaved={saved => {
                    setChunks(previous =>
                      previous?.map(item =>
                        item.id === saved.id ? { ...saved, citationHandle: saved.citationHandle || item.citationHandle } : item
                      ) ?? previous
                    )
                    setEditing(null)
                  }}
                />
              ) : (
                <p className="whitespace-pre-wrap break-words text-sm leading-6">{chunk.content}</p>
              )}
            </li>
          ))}
        </ol>
      )}
      {next && (
        <div className="flex justify-center py-2">
          <Button type="button" size="sm" variant="outline" disabled={loading} onClick={() => void load(next)}>
            {t('actions.loadMore')}
          </Button>
        </div>
      )}
    </div>
  )
}
