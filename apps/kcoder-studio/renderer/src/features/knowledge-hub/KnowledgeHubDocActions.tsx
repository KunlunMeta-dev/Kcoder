import { useRef, useState } from 'react'
import { Ban, Pencil, RotateCw, Trash2 } from 'lucide-react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useTranslation } from '@/hooks/useTranslation'
import {
  knowledgeHubWriteApi,
  newKnowledgeHubOperationId,
  type KnowledgeHubClassificationLevel,
  type KnowledgeHubDocument,
} from '@/kcoder/knowledgeHubApi'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { KnowledgeHubUnknownOutcome } from './KnowledgeHubOperations'
import { FIELD_CLASS } from './KnowledgeHubKbDialogs'
import { isUnknownOutcome } from './knowledgeHubWrite'

const CANCELLABLE = new Set(['queued', 'processing', 'finalizing'])

type Mode = 'idle' | 'rename' | 'delete'
type Action = 'update' | 'reparse' | 'cancel' | 'delete'

/**
 * Document management inside the document dialog: rename, raise the classification,
 * reparse, cancel parsing and delete (confirmed inline; dialogs are never stacked).
 */
export function KnowledgeHubDocActions({
  serverId,
  connectionId,
  document,
  levels,
  canManage,
  isCurrent,
  onChanged,
  onDeleted,
  onShowOperations,
}: {
  serverId: string
  connectionId: string
  document: KnowledgeHubDocument
  /** Levels the account may assign (at most its clearance). */
  levels: KnowledgeHubClassificationLevel[]
  /** Knowledge base managers may also lower a classification. */
  canManage: boolean
  isCurrent: () => boolean
  onChanged: (document: KnowledgeHubDocument) => void
  onDeleted: (document: KnowledgeHubDocument) => void
  onShowOperations: () => void
}) {
  const { t } = useTranslation('knowledgeHub')
  const [mode, setMode] = useState<Mode>('idle')
  const [title, setTitle] = useState(document.title)
  const [pending, setPending] = useState<Action | null>(null)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  // One operation ID per intended change; kept after an unknown outcome so a retry reconciles.
  const operations = useRef(new Map<string, string>())
  const operationFor = (key: string) => {
    let id = operations.current.get(key)
    if (!id) {
      id = newKnowledgeHubOperationId()
      operations.current.set(key, id)
    }
    return id
  }
  const run = async (action: Action, key: string, call: (operationId: string) => Promise<KnowledgeHubDocument | null | undefined>) => {
    if (pending || !isCurrent()) return
    setPending(action)
    setFailure(null)
    try {
      const result = await call(operationFor(key))
      operations.current.delete(key)
      if (!isCurrent()) return
      setMode('idle')
      if (action === 'delete') onDeleted(result ?? document)
      else if (result) onChanged(result)
    } catch (cause) {
      if (!isCurrent()) return
      const classified = classifyKnowledgeHubFailure(cause)
      if (!isUnknownOutcome(classified) && classified.kind !== 'operationInProgress')
        operations.current.delete(key)
      setFailure(classified)
    } finally {
      if (isCurrent()) setPending(null)
    }
  }
  const base = { connectionId, label: document.title }
  const choices = levels.filter(level => canManage || level.level >= document.classification)
  const cancellable = CANCELLABLE.has(document.status)
  const busy = pending !== null || document.status === 'deleting'
  return (
    <div className="mt-3 space-y-2" data-testid="knowledge-hub-doc-actions">
      {mode === 'rename' ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault()
          const next = title.trim()
          if (!next || next === document.title) return setMode('idle')
          void run('update', `title:${next}`, async operationId =>
            (await knowledgeHubWriteApi.updateDoc(serverId, { ...base, operationId, docId: document.id, title: next })).document)
        }}>
          <label className="min-w-0 flex-1 basis-64 text-sm text-text-secondary">
            {t('write.doc.title')}
            <input data-testid="knowledge-hub-doc-title" className={FIELD_CLASS} value={title} maxLength={200}
              autoFocus disabled={busy} onChange={event => setTitle(event.target.value)} />
          </label>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setMode('idle')}>
            {t('actions.cancel')}
          </Button>
          <Button type="submit" size="sm" variant="primary" className="relative" data-testid="knowledge-hub-doc-title-save"
            disabled={busy || !title.trim()}>
            <ButtonPendingContent pending={pending === 'update'}>{t('write.doc.save')}</ButtonPendingContent>
          </Button>
        </form>
      ) : mode === 'delete' ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-destructive/5 px-3 py-2" role="alertdialog"
          aria-label={t('write.doc.deleteTitle')}>
          <span className="min-w-0 flex-1 text-sm">{t('write.doc.deleteConfirm', { title: document.title })}</span>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setMode('idle')}>
            {t('actions.cancel')}
          </Button>
          <Button type="button" size="sm" variant="destructive" className="relative" data-testid="knowledge-hub-doc-delete-confirm"
            disabled={busy}
            onClick={() => void run('delete', 'delete', async operationId =>
              (await knowledgeHubWriteApi.docAction(serverId, 'delete', { ...base, operationId, docId: document.id })).document)}>
            <ButtonPendingContent pending={pending === 'delete'}>{t('write.doc.delete')}</ButtonPendingContent>
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" size="sm" variant="ghost" data-testid="knowledge-hub-doc-rename" disabled={busy}
            onClick={() => {
              setTitle(document.title)
              setMode('rename')
            }}>
            <Pencil aria-hidden="true" className="size-4" />
            {t('write.doc.rename')}
          </Button>
          {choices.length > 1 && (
            <SettingsSelect density="compact" aria-label={t('write.doc.classification')}
              data-testid="knowledge-hub-doc-classification" value={String(document.classification)} disabled={busy}
              onChange={event => {
                const classification = Number(event.target.value)
                if (classification === document.classification) return
                void run('update', `classification:${classification}`, async operationId =>
                  (await knowledgeHubWriteApi.updateDoc(serverId, { ...base, operationId, docId: document.id, classification })).document)
              }}>
              {!choices.some(level => level.level === document.classification) && (
                <option value={String(document.classification)}>L{document.classification}</option>
              )}
              {choices.map(level => (
                <option key={level.level} value={String(level.level)}>{level.label}</option>
              ))}
            </SettingsSelect>
          )}
          <Button type="button" size="sm" variant="ghost" className="relative" data-testid="knowledge-hub-doc-reparse"
            disabled={busy}
            onClick={() => void run('reparse', 'reparse', async operationId =>
              (await knowledgeHubWriteApi.docAction(serverId, 'reparse', { ...base, operationId, docId: document.id })).document)}>
            <RotateCw aria-hidden="true" className="size-4" />
            <ButtonPendingContent pending={pending === 'reparse'}>{t('write.doc.reparse')}</ButtonPendingContent>
          </Button>
          {cancellable && (
            <Button type="button" size="sm" variant="ghost" className="relative" data-testid="knowledge-hub-doc-cancel"
              disabled={busy}
              onClick={() => void run('cancel', 'cancel', async operationId =>
                (await knowledgeHubWriteApi.docAction(serverId, 'cancel', { ...base, operationId, docId: document.id })).document)}>
              <Ban aria-hidden="true" className="size-4" />
              <ButtonPendingContent pending={pending === 'cancel'}>{t('write.doc.cancelParse')}</ButtonPendingContent>
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive"
            data-testid="knowledge-hub-doc-delete" disabled={busy} onClick={() => setMode('delete')}>
            <Trash2 aria-hidden="true" className="size-4" />
            {t('write.doc.delete')}
          </Button>
        </div>
      )}
      {failure &&
        (isUnknownOutcome(failure) ? (
          <KnowledgeHubUnknownOutcome onShowOperations={onShowOperations} />
        ) : (
          <KnowledgeHubFailureLine failure={failure} />
        ))}
    </div>
  )
}
