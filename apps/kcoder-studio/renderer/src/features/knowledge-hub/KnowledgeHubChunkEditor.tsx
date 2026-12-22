import { useRef, useState } from 'react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import {
  knowledgeHubWriteApi,
  newKnowledgeHubOperationId,
  type KnowledgeHubChunk,
} from '@/kcoder/knowledgeHubApi'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { KnowledgeHubUnknownOutcome } from './KnowledgeHubOperations'
import { FIELD_CLASS } from './KnowledgeHubKbDialogs'
import { isUnknownOutcome } from './knowledgeHubWrite'

/**
 * Conditional chunk edit. The edit names the version it started from (content hash and
 * update time); when someone else saved in between, the server refuses it and both
 * versions are shown so the user decides. Nothing is overwritten silently.
 */
export function KnowledgeHubChunkEditor({
  serverId,
  connectionId,
  chunk,
  label,
  isCurrent,
  onSaved,
  onCancel,
  onShowOperations,
}: {
  serverId: string
  connectionId: string
  chunk: KnowledgeHubChunk
  label: string
  isCurrent: () => boolean
  onSaved: (chunk: KnowledgeHubChunk) => void
  onCancel: () => void
  onShowOperations: () => void
}) {
  const { t } = useTranslation('knowledgeHub')
  // The version this edit is based on; replaced when the user rebases onto the server's.
  const [base, setBase] = useState(chunk)
  const [draft, setDraft] = useState(chunk.content)
  const [conflict, setConflict] = useState<KnowledgeHubChunk | null>(null)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const operationId = useRef(newKnowledgeHubOperationId())
  const inFlight = useRef(false)
  const changed = draft.trim().length > 0 && draft !== base.content
  const save = async () => {
    if (!changed || inFlight.current || !isCurrent()) return
    inFlight.current = true
    setPending(true)
    setFailure(null)
    try {
      const result = await knowledgeHubWriteApi.updateChunk(serverId, {
        connectionId,
        operationId: operationId.current,
        chunkId: base.id,
        content: draft,
        label,
        ...(base.contentHash ? { expectedContentHash: base.contentHash } : {}),
        expectedUpdatedAt: base.updatedAt,
      })
      if (!isCurrent()) return
      if (result.status === 'conflict') {
        operationId.current = newKnowledgeHubOperationId()
        setConflict(result.chunk ?? null)
        return
      }
      onSaved(result.chunk ?? { ...base, content: draft, edited: true })
    } catch (cause) {
      if (!isCurrent()) return
      const classified = classifyKnowledgeHubFailure(cause)
      if (!isUnknownOutcome(classified) && classified.kind !== 'operationInProgress')
        operationId.current = newKnowledgeHubOperationId()
      setFailure(classified)
    } finally {
      inFlight.current = false
      if (isCurrent()) setPending(false)
    }
  }
  return (
    <div className="space-y-2" data-testid="knowledge-hub-chunk-editor">
      <label className="sr-only" htmlFor={`knowledge-hub-chunk-edit-${chunk.id}`}>
        {t('write.chunk.edit')}
      </label>
      <textarea
        id={`knowledge-hub-chunk-edit-${chunk.id}`}
        data-testid="knowledge-hub-chunk-text"
        className={cn(FIELD_CLASS, 'mt-0 min-h-32 leading-6')}
        value={draft}
        maxLength={65536}
        disabled={pending}
        autoFocus
        onChange={event => setDraft(event.target.value)}
      />
      {conflict !== null && (
        <section
          role="alert"
          aria-label={t('write.chunk.conflictTitle')}
          className="space-y-2 rounded-lg border border-warning/40 bg-warning/5 p-3"
          data-testid="knowledge-hub-chunk-conflict"
        >
          <p className="text-sm font-medium">{t('write.chunk.conflictTitle')}</p>
          <p className="text-sm text-text-secondary">{t('write.chunk.conflictBody')}</p>
          <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
            <div>
              <p className="mb-1 text-xs text-text-muted">{t('write.chunk.theirs')}</p>
              <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-background p-2 text-sm"
                data-testid="knowledge-hub-chunk-theirs">
                {conflict.content}
              </p>
            </div>
            <div>
              <p className="mb-1 text-xs text-text-muted">{t('write.chunk.yours')}</p>
              <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-background p-2 text-sm"
                data-testid="knowledge-hub-chunk-yours">
                {draft}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" data-testid="knowledge-hub-chunk-discard"
              onClick={() => onSaved(conflict)}>
              {t('write.chunk.useTheirs')}
            </Button>
            <Button type="button" size="sm" variant="outline" data-testid="knowledge-hub-chunk-rebase"
              onClick={() => {
                // Keep the draft and base the next save on the server's current version.
                setBase(conflict)
                setConflict(null)
              }}>
              {t('write.chunk.keepMine')}
            </Button>
          </div>
        </section>
      )}
      {failure &&
        (isUnknownOutcome(failure) ? (
          <KnowledgeHubUnknownOutcome onShowOperations={onShowOperations} />
        ) : (
          <KnowledgeHubFailureLine failure={failure} />
        ))}
      {conflict === null && (
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-xs text-text-muted">{t('write.chunk.reembedHint')}</span>
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onCancel}>
            {t('actions.cancel')}
          </Button>
          <Button type="button" size="sm" variant="primary" className="relative" data-testid="knowledge-hub-chunk-save"
            disabled={pending || !changed} onClick={() => void save()}>
            <ButtonPendingContent pending={pending}>{t('write.chunk.save')}</ButtonPendingContent>
          </Button>
        </div>
      )}
    </div>
  )
}
