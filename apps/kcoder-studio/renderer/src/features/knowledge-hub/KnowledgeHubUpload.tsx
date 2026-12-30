import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { FilePlus2, FolderUp, Link2, Upload } from 'lucide-react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import {
  knowledgeHubWriteApi,
  newKnowledgeHubOperationId,
  releaseKnowledgeHubStagedFile,
  stageKnowledgeHubFile,
  type KnowledgeHubUploadSource,
} from '@/kcoder/knowledgeHubApi'
import { subscribeKnowledgeHubOperationProgress } from '@/kcoder/gatewayKnowledgeHub'
import { classifyKnowledgeHubFailure, knowledgeHubFailureText, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { KnowledgeHubUnknownOutcome } from './KnowledgeHubOperations'
import { FIELD_CLASS } from './KnowledgeHubKbDialogs'
import { formatBytes } from './knowledgeHubFormat'
import {
  MAX_IMPORT_URL_BYTES,
  MAX_TEXT_BYTES,
  UPLOAD_CONCURRENCY,
  droppedCandidates,
  fileTypeAccepted,
  importUrlIssue,
  isUnknownOutcome,
  pickedCandidates,
  planUploads,
  supportedTypesSummary,
  type UploadCandidate,
  type UploadSkipReason,
} from './knowledgeHubWrite'

type ItemPhase = 'queued' | 'staging' | 'uploading' | 'waiting' | 'done' | 'skipped' | 'failed' | 'unknown'

interface UploadItem {
  key: number
  name: string
  size: number
  phase: ItemPhase
  /** 0..1 within the current phase. */
  progress: number
  reason?: UploadSkipReason
  failure?: KnowledgeHubFailure
  candidate?: UploadCandidate
  operationId?: string
}

const ACTIVE = new Set<ItemPhase>(['staging', 'uploading', 'waiting'])
const BUSY_RETRY_MS = 1500

/**
 * Upload queue for one knowledge base: files are staged on the run target through the
 * attachment channel, then uploaded by the target with a journaled operation ID. Skipped
 * files keep their reason; a lost answer is shown as unknown and reconciled, never resent.
 */
export function KnowledgeHubUploadArea({
  serverId,
  connectionId,
  kbId,
  maxUploadBytes,
  supportedFileTypes,
  isCurrent,
  onUploaded,
  onShowOperations,
  children,
}: {
  serverId: string
  connectionId: string
  kbId: string
  maxUploadBytes: number
  /** Extensions the server publishes as accepted; null when unknown (older servers). */
  supportedFileTypes: readonly string[] | null
  isCurrent: () => boolean
  /** A document was created or found; refresh the list. */
  onUploaded: () => void
  onShowOperations: () => void
  children: ReactNode
}) {
  const { t, i18n } = useTranslation('knowledgeHub')
  const [items, setItems] = useState<UploadItem[]>([])
  const [dragging, setDragging] = useState(false)
  const [dialog, setDialog] = useState<'url' | 'text' | null>(null)
  // A 415 answer lists the accepted types; it refines the published list for queued files.
  const [learnedTypes, setLearnedTypes] = useState<readonly string[] | null>(null)
  const fileTypes = learnedTypes ?? supportedFileTypes
  const fileTypesRef = useRef(fileTypes)
  useEffect(() => {
    fileTypesRef.current = fileTypes
  }, [fileTypes])
  const nextKey = useRef(0)
  const running = useRef(new Set<number>())
  const filePicker = useRef<HTMLInputElement>(null)
  const folderPicker = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  useEffect(() => {
    // Folder selection is a non-standard attribute that React does not type.
    folderPicker.current?.setAttribute('webkitdirectory', '')
  }, [])
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const live = useCallback(() => alive.current && isCurrent(), [isCurrent])
  const patch = useCallback((key: number, change: Partial<UploadItem>) => {
    if (!alive.current) return
    setItems(previous => previous.map(item => (item.key === key ? { ...item, ...change } : item)))
  }, [])

  const enqueue = (candidates: UploadCandidate[], skipped: Array<{ name: string; reason: UploadSkipReason }> = []) => {
    const plan = planUploads(candidates, maxUploadBytes, fileTypes)
    const added: UploadItem[] = [
      ...plan.queued.map(candidate => ({
        key: nextKey.current++,
        name: candidate.relativePath ?? candidate.file.name,
        size: candidate.file.size,
        phase: 'queued' as const,
        progress: 0,
        candidate,
      })),
      ...[...plan.skipped, ...skipped].map(skip => ({
        key: nextKey.current++,
        name: skip.name,
        size: 0,
        phase: 'skipped' as const,
        progress: 0,
        reason: skip.reason,
      })),
    ]
    setItems(previous => [...previous, ...added])
  }

  const run = useCallback(
    async (item: UploadItem) => {
      const candidate = item.candidate!
      const knownTypes = fileTypesRef.current
      if (knownTypes && !fileTypeAccepted(candidate.file.name, knownTypes)) {
        // Learned after this file was queued: skip it without staging or uploading.
        running.current.delete(item.key)
        patch(item.key, { phase: 'skipped', reason: 'unsupportedType' })
        return
      }
      const operationId = item.operationId ?? newKnowledgeHubOperationId()
      let staged: string | null = null
      let settled = true
      patch(item.key, { phase: 'staging', progress: 0, operationId, failure: undefined })
      try {
        staged = await stageKnowledgeHubFile(serverId, candidate.file, (sent, total) =>
          patch(item.key, { progress: total ? sent / total : 1 })
        )
        if (!live()) return
        patch(item.key, { phase: 'uploading', progress: 0 })
        const source: KnowledgeHubUploadSource = {
          kind: 'stagedAttachment',
          attachmentPath: staged,
          fileName: candidate.file.name,
          ...(candidate.relativePath ? { relativePath: candidate.relativePath } : {}),
        }
        for (;;) {
          const stop = subscribeKnowledgeHubOperationProgress(event => {
            if (event.serverId !== serverId || event.operationId !== operationId) return
            patch(item.key, {
              phase: event.phase === 'waiting' ? 'waiting' : 'uploading',
              progress: event.totalBytes ? event.doneBytes / event.totalBytes : 1,
            })
          })
          try {
            const result = await knowledgeHubWriteApi.upload(serverId, {
              connectionId,
              operationId,
              kbId,
              source,
            })
            if (!live()) return
            patch(item.key, result.duplicate
              ? { phase: 'skipped', reason: 'duplicate', progress: 1 }
              : { phase: 'done', progress: 1 })
            onUploaded()
            break
          } catch (cause) {
            const failure = classifyKnowledgeHubFailure(cause)
            // Both slots are taken by another window: nothing was journaled or sent; wait.
            if (failure.kind === 'uploadSlotsBusy' && live()) {
              await new Promise(resolve => setTimeout(resolve, BUSY_RETRY_MS))
              continue
            }
            throw cause
          } finally {
            stop()
          }
        }
      } catch (cause) {
        if (!live()) return
        const failure = classifyKnowledgeHubFailure(cause)
        if (failure.kind === 'scopeChanged') return
        if (isUnknownOutcome(failure)) {
          // Keep the staged copy: the operation may still be reconciled or resubmitted.
          settled = false
          patch(item.key, { phase: 'unknown', failure })
        } else if (failure.kind === 'payloadTooLarge')
          patch(item.key, { phase: 'skipped', reason: 'tooLarge', failure })
        else if (failure.kind === 'unsupportedMediaType') {
          const learned = failure.error?.supportedFileTypes
          if (learned?.length) setLearnedTypes(learned)
          patch(item.key, { phase: 'skipped', reason: 'unsupportedType', failure })
        }
        else patch(item.key, { phase: 'failed', failure })
      } finally {
        running.current.delete(item.key)
        if (staged && settled) void releaseKnowledgeHubStagedFile(serverId, staged).catch(() => {})
        // Wake the scheduler for the next queued file.
        if (alive.current) setItems(previous => [...previous])
      }
    },
    [connectionId, kbId, live, onUploaded, patch, serverId]
  )

  // Start queued files while fewer than the per-connection number of uploads run.
  useEffect(() => {
    if (!live()) return
    for (const item of items) {
      if (running.current.size >= UPLOAD_CONCURRENCY) break
      if (item.phase !== 'queued' || running.current.has(item.key)) continue
      running.current.add(item.key)
      void run(item)
    }
  }, [items, live, run])

  const active = items.some(item => item.phase === 'queued' || ACTIVE.has(item.phase))
  const uploaded = items.filter(item => item.phase === 'done').length
  const skipped = items.filter(item => item.phase === 'skipped')
  return (
    <div
      className={cn('relative flex min-h-0 flex-1 flex-col gap-3', dragging && 'rounded-xl ring-2 ring-focus/40')}
      data-testid="knowledge-hub-upload-area"
      onDragOver={event => {
        if (!event.dataTransfer?.types.includes('Files')) return
        event.preventDefault()
        setDragging(true)
      }}
      onDragLeave={event => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setDragging(false)
      }}
      onDrop={event => {
        if (!event.dataTransfer?.types.includes('Files')) return
        event.preventDefault()
        setDragging(false)
        // Entries and files must be read before the handler returns.
        void droppedCandidates(event.dataTransfer.items, event.dataTransfer.files).then(found => {
          if (live()) enqueue(found.candidates, found.skipped)
        })
      }}
    >
      <div className="flex flex-wrap items-center gap-2" data-testid="knowledge-hub-upload-actions">
        <Button type="button" size="sm" variant="outline" data-testid="knowledge-hub-upload-files"
          onClick={() => filePicker.current?.click()}>
          <Upload aria-hidden="true" className="size-4" />
          {t('write.upload.files')}
        </Button>
        <Button type="button" size="sm" variant="ghost" data-testid="knowledge-hub-upload-folder"
          onClick={() => folderPicker.current?.click()}>
          <FolderUp aria-hidden="true" className="size-4" />
          {t('write.upload.folder')}
        </Button>
        <Button type="button" size="sm" variant="ghost" data-testid="knowledge-hub-add-url"
          onClick={() => setDialog('url')}>
          <Link2 aria-hidden="true" className="size-4" />
          {t('write.upload.url')}
        </Button>
        <Button type="button" size="sm" variant="ghost" data-testid="knowledge-hub-add-text"
          onClick={() => setDialog('text')}>
          <FilePlus2 aria-hidden="true" className="size-4" />
          {t('write.upload.text')}
        </Button>
        <span className="text-xs text-text-muted max-md:hidden">
          {t('write.upload.dropHint', { size: formatBytes(maxUploadBytes, i18n.language) })}
        </span>
        {fileTypes && fileTypes.length > 0 && <KnowledgeHubAcceptedTypes types={fileTypes} />}
        <input ref={filePicker} type="file" multiple hidden data-testid="knowledge-hub-file-input"
          onChange={event => {
            enqueue(pickedCandidates(event.target.files))
            event.target.value = ''
          }} />
        <input ref={folderPicker} type="file" multiple hidden
          onChange={event => {
            enqueue(pickedCandidates(event.target.files))
            event.target.value = ''
          }} />
      </div>
      {items.length > 0 && (
        <section
          aria-label={t('write.upload.queue')}
          className="rounded-xl border border-border/60 p-3"
          data-testid="knowledge-hub-upload-queue"
        >
          <div className="mb-2 flex items-center gap-2 text-sm">
            <span className="min-w-0 flex-1 text-text-secondary">
              {active
                ? t('write.upload.progress', { done: uploaded, total: items.length - skipped.length })
                : t('write.upload.summary', { done: uploaded, skipped: skipped.length })}
            </span>
            {!active && (
              <Button type="button" size="sm" variant="ghost" onClick={() => setItems([])}>
                {t('write.upload.clear')}
              </Button>
            )}
          </div>
          <ul className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
            {items.map(item => (
              <li key={item.key} className="text-sm" data-testid={`knowledge-hub-upload-${item.phase}`}>
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate" title={item.name}>{item.name}</span>
                  {item.size > 0 && (
                    <span className="text-xs tabular-nums text-text-muted">{formatBytes(item.size, i18n.language)}</span>
                  )}
                  <span className={cn('whitespace-nowrap text-xs',
                    item.phase === 'done' && 'text-success',
                    item.phase === 'failed' && 'text-destructive',
                    item.phase === 'unknown' && 'text-warning',
                    (item.phase === 'skipped' || item.phase === 'queued') && 'text-text-muted')}>
                    {item.phase === 'skipped'
                      ? t(`write.upload.skip.${item.reason ?? 'unsupportedType'}`)
                      : t(`write.upload.phase.${item.phase}`)}
                  </span>
                </div>
                {ACTIVE.has(item.phase) && (
                  <div className="mt-1 h-1 overflow-hidden rounded-full bg-text-primary/5" role="progressbar"
                    aria-label={item.name} aria-valuemin={0} aria-valuemax={100}
                    aria-valuenow={Math.round(item.progress * 100)}>
                    <div className="h-full rounded-full bg-focus transition-[width]"
                      style={{ width: `${Math.round(Math.max(0.03, item.progress) * 100)}%` }} />
                  </div>
                )}
                {item.phase === 'failed' && item.failure && (
                  <p className="mt-0.5 text-xs text-destructive">{knowledgeHubFailureText(t, item.failure)}</p>
                )}
              </li>
            ))}
          </ul>
          {items.some(item => item.phase === 'unknown') && (
            <KnowledgeHubUnknownOutcome className="mt-2" onShowOperations={onShowOperations} />
          )}
        </section>
      )}
      {children}
      {dialog === 'url' && (
        <KnowledgeHubImportDialog
          kind="url"
          serverId={serverId}
          connectionId={connectionId}
          kbId={kbId}
          isCurrent={live}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null)
            onUploaded()
          }}
          onShowOperations={onShowOperations}
        />
      )}
      {dialog === 'text' && (
        <KnowledgeHubImportDialog
          kind="text"
          serverId={serverId}
          connectionId={connectionId}
          kbId={kbId}
          isCurrent={live}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null)
            onUploaded()
          }}
          onShowOperations={onShowOperations}
        />
      )}
    </div>
  )
}

/** Compact accepted-format hint; the full extension list stays behind a disclosure. */
function KnowledgeHubAcceptedTypes({ types }: { types: readonly string[] }) {
  const { t } = useTranslation('knowledgeHub')
  const { examples, count } = supportedTypesSummary(types)
  return (
    <details className="text-xs text-text-muted" data-testid="knowledge-hub-upload-types">
      <summary className="cursor-pointer">
        {t('write.upload.types', { examples: examples.join(t('write.upload.typesSeparator')), total: count })}
      </summary>
      <p className="mt-1 max-w-md break-words font-mono text-text-secondary">
        {types.map(type => `.${type}`).join(' ')}
      </p>
    </details>
  )
}

/** Import a web page (the knowledge server fetches it) or add Markdown text. */
function KnowledgeHubImportDialog({
  kind,
  serverId,
  connectionId,
  kbId,
  isCurrent,
  onClose,
  onDone,
  onShowOperations,
}: {
  kind: 'url' | 'text'
  serverId: string
  connectionId: string
  kbId: string
  isCurrent: () => boolean
  onClose: () => void
  onDone: () => void
  onShowOperations: () => void
}) {
  const { t } = useTranslation('knowledgeHub')
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [markdown, setMarkdown] = useState('')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const [duplicate, setDuplicate] = useState(false)
  const operationId = useRef(newKnowledgeHubOperationId())
  const inFlight = useRef(false)
  const textBytes = new TextEncoder().encode(markdown).length
  const urlIssue = importUrlIssue(url)
  const ready =
    kind === 'url'
      ? !urlIssue
      : title.trim().length > 0 && markdown.trim().length > 0 && textBytes <= MAX_TEXT_BYTES
  const submit = async () => {
    if (!ready || inFlight.current || !isCurrent()) return
    inFlight.current = true
    setPending(true)
    setFailure(null)
    try {
      const source: KnowledgeHubUploadSource =
        kind === 'url'
          ? { kind: 'url', url: url.trim() }
          : { kind: 'text', title: title.trim(), markdown }
      const result = await knowledgeHubWriteApi.upload(serverId, {
        connectionId,
        operationId: operationId.current,
        kbId,
        source,
        ...(kind === 'url' && title.trim() ? { title: title.trim() } : {}),
      })
      if (!isCurrent()) return
      if (result.duplicate) {
        setDuplicate(true)
        operationId.current = newKnowledgeHubOperationId()
        return
      }
      onDone()
    } catch (cause) {
      if (!isCurrent()) return
      const classified = classifyKnowledgeHubFailure(cause)
      setFailure(classified)
      if (!isUnknownOutcome(classified) && classified.kind !== 'operationInProgress')
        operationId.current = newKnowledgeHubOperationId()
    } finally {
      inFlight.current = false
      if (isCurrent()) setPending(false)
    }
  }
  return (
    <ModalDialog
      title={kind === 'url' ? t('write.import.urlTitle') : t('write.import.textTitle')}
      testId={`knowledge-hub-import-${kind}`}
      wide={kind === 'text'}
      pending={pending}
      onClose={onClose}
      closeLabel={t('actions.close')}
    >
      <form className="mt-4 space-y-4" noValidate onSubmit={event => {
        event.preventDefault()
        void submit()
      }}>
        {kind === 'url' && (
          <>
            <label className="block text-sm text-text-secondary">
              {t('write.import.url')}
              <input data-testid="knowledge-hub-import-url-input" className={FIELD_CLASS} type="url"
                inputMode="url" spellCheck={false} placeholder="https://"
                aria-invalid={Boolean(url.trim() && urlIssue)}
                value={url} disabled={pending} autoFocus
                onChange={event => {
                  setUrl(event.target.value)
                  setDuplicate(false)
                }} />
            </label>
            <p className="text-xs text-text-muted">{t('write.import.urlHint', { max: MAX_IMPORT_URL_BYTES })}</p>
            {url.trim() && urlIssue && (
              <p role="alert" className="text-sm text-destructive">{t(`write.import.${urlIssue}`, { max: MAX_IMPORT_URL_BYTES })}</p>
            )}
          </>
        )}
        <label className="block text-sm text-text-secondary">
          {kind === 'url' ? t('write.import.optionalTitle') : t('write.import.title')}
          <input data-testid="knowledge-hub-import-title" className={FIELD_CLASS} maxLength={200}
            value={title} disabled={pending} autoFocus={kind === 'text'}
            onChange={event => setTitle(event.target.value)} />
        </label>
        {kind === 'text' && (
          <label className="block text-sm text-text-secondary">
            {t('write.import.markdown')}
            <textarea data-testid="knowledge-hub-import-markdown" className={cn(FIELD_CLASS, 'font-mono')}
              rows={12} value={markdown} disabled={pending}
              onChange={event => {
                setMarkdown(event.target.value)
                setDuplicate(false)
              }} />
            <span className={cn('mt-1 block text-xs', textBytes > MAX_TEXT_BYTES ? 'text-destructive' : 'text-text-muted')}>
              {t('write.import.textLimit')}
            </span>
          </label>
        )}
        {duplicate && (
          <p role="status" className="rounded-lg bg-surface px-3 py-2 text-sm text-text-secondary">
            {t('write.import.duplicate')}
          </p>
        )}
        {failure &&
          (isUnknownOutcome(failure) ? (
            <KnowledgeHubUnknownOutcome onShowOperations={onShowOperations} />
          ) : (
            <KnowledgeHubFailureLine failure={failure} />
          ))}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>
            {t('actions.cancel')}
          </Button>
          <Button type="submit" size="sm" variant="primary" className="relative"
            data-testid="knowledge-hub-import-submit" disabled={pending || !ready}>
            <ButtonPendingContent pending={pending}>
              {kind === 'url' ? t('write.import.importUrl') : t('write.import.add')}
            </ButtonPendingContent>
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}
