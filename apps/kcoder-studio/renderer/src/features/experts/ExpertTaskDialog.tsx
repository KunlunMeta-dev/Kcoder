import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useTranslation } from '@/hooks/useTranslation'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { taskDefinitionRejectionMessage } from '@/kcoder/runtimeTaskCreationError'
import { isContract } from '../../../../shared/generated/validator.mjs'
import type { OfficeAssistantVersion } from '../../../../shared/generated/contracts'
import type { OfficeAssistantItem, OfficeList } from '@/features/office-integration/controller'
import type { ExpertClient } from './client'
import { expertPresentation } from './presentation'
import type { ExpertTaskSelection } from '@/types/workbench'

/** Selection prepares an ordinary draft; only its first submission creates the original task. */
export function ExpertTaskDialog({
  client,
  initial,
  onClose,
  onSelect,
  onClear,
  nextTurn,
}: {
  client: ExpertClient
  initial?: OfficeAssistantItem
  onClose: () => void
  onSelect?: (expert: ExpertTaskSelection) => void | Promise<void>
  onClear?: () => Promise<void>
  nextTurn?: boolean
}) {
  const { t } = useTranslation('experts')
  const { startExpertTask } = useWorkbench()
  const select = onSelect ?? startExpertTask
  const target = client.target
  const workspacePath = target?.workspacePath
  return (
    <ModalDialog
      title={t('task.selectorLabel')}
      testId="expert-task-dialog"
      onClose={onClose}
      closeLabel={t('close')}
    >
      <ExpertVersionPicker
        client={client}
        initial={initial}
        onClose={onClose}
        onClear={onClear}
        nextTurn={nextTurn}
        actionLabel={t(onSelect ? 'task.apply' : 'task.prepare')}
        unavailable={!workspacePath}
        onSelect={
          select && target && workspacePath
            ? saved =>
                select({
                  deviceId: target.serverId,
                  workspacePath,
                  reference: {
                    id: saved.definition.id,
                    version: saved.version,
                    definitionSha256: saved.definitionSha256,
                  },
                  title: saved.definition.title,
                })
            : undefined
        }
      />
    </ModalDialog>
  )
}

/** An owner-scoped, paged selector for saved expert versions. */
export function ExpertVersionPicker({
  client,
  initial,
  onClose,
  onSelect,
  onClear,
  nextTurn = false,
  eligible,
  actionLabel,
  emptyVersionsMessage,
  unavailable = false,
}: {
  client: ExpertClient
  initial?: OfficeAssistantItem
  onClose: () => void
  onSelect?: (saved: OfficeAssistantVersion) => void | Promise<void>
  onClear?: () => Promise<void>
  nextTurn?: boolean
  eligible?: (saved: OfficeAssistantVersion) => boolean
  actionLabel: string
  emptyVersionsMessage?: string
  unavailable?: boolean
}) {
  const { t, i18n } = useTranslation('experts')
  const [items, setItems] = useState<OfficeAssistantItem[]>(initial ? [initial] : [])
  const [id, setId] = useState(initial?.definition.id ?? '')
  const [versions, setVersions] = useState<OfficeAssistantVersion[]>([])
  const [version, setVersion] = useState('')
  const [cursor, setCursor] = useState<string>()
  const [next, setNext] = useState<string | null>(null)
  const [versionCursor, setVersionCursor] = useState<string>()
  const [versionNext, setVersionNext] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const [selectionError, setSelectionError] = useState<string>()
  useEffect(() => {
    if (initial) return
    const abort = new AbortController()
    void client
      .list(cursor, i18n.language.startsWith('zh') ? 'zh-CN' : 'en', abort.signal)
      .then(result => {
        if (abort.signal.aborted) return
        setItems(
          result.items.filter(
            item =>
              expertPresentation(item.definition).kind !== 'team' &&
              expertPresentation(item.definition).enabled
          )
        )
        setNext(result.nextCursor)
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true)
      })
    return () => abort.abort()
  }, [client, cursor, i18n.language, initial])
  useEffect(() => {
    const abort = new AbortController()
    if (!id) {
      queueMicrotask(() => {
        if (!abort.signal.aborted) setBusy(false)
      })
      return () => abort.abort()
    }
    queueMicrotask(() => {
      if (!abort.signal.aborted) {
        setBusy(true)
        setSelectionError(undefined)
        setError(false)
      }
    })
    void client.controller
      .call<OfficeList<OfficeAssistantVersion>>(
        'assistant/versions',
        { id, limit: 10, ...(versionCursor ? { cursor: versionCursor } : {}) },
        undefined,
        abort.signal
      )
      .then(result => {
        if (abort.signal.aborted) return
        const scope = JSON.parse(client.controller.scopeKey())
        setVersions(
          result.items.filter(
            saved =>
              isContract('OfficeAssistantVersion', saved) &&
              !saved.archived &&
              saved.definition.id === id &&
              saved.owner.accountId === scope.accountId &&
              saved.owner.targetId === scope.targetId &&
              saved.owner.workspaceId === scope.workspaceId
          )
        )
        setVersionNext(result.nextCursor)
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true)
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false)
      })
    return () => abort.abort()
  }, [client, id, versionCursor])
  const eligibleVersions = eligible ? versions.filter(eligible) : versions
  const saved = eligibleVersions.find(item => item.version === version)
  return (
    <div className="mt-4 space-y-4">
      {!initial && (
        <SettingsSelect
          aria-label={t('task.selectorLabel')}
          data-testid="expert-task-expert-select"
          value={id ? `expert:${id}` : ''}
          disabled={busy}
          onChange={async event => {
            const value = event.target.value
            if (value === 'none' && onClear) {
              setBusy(true)
              setSelectionError(undefined)
              setError(false)
              try {
                await onClear()
                onClose()
              } catch (error) {
                const message = taskDefinitionRejectionMessage(error)
                setSelectionError(message)
                setError(!message)
              } finally {
                setBusy(false)
              }
              return
            }
            setId(value.slice('expert:'.length))
            setVersion('')
            setVersions([])
            setVersionCursor(undefined)
            setVersionNext(null)
          }}
        >
          <option value="" disabled>
            {t('task.choose')}
          </option>
          {onClear && <option value="none">{t('task.noExpert')}</option>}
          {items.map(item => (
            <option key={item.definition.id} value={`expert:${item.definition.id}`}>
              {item.definition.title}
            </option>
          ))}
        </SettingsSelect>
      )}
      {next && !initial && (
        <Button
          type="button"
          variant="ghost"
          onClick={() => {
            setCursor(next)
            setId('')
            setVersion('')
            setVersions([])
            setVersionCursor(undefined)
            setVersionNext(null)
          }}
        >
          {t('next')}
        </Button>
      )}
      {id && (
        <SettingsSelect
          aria-label={t('version')}
          data-testid="expert-task-version-select"
          value={version}
          disabled={busy || !id}
          onChange={event => setVersion(event.target.value)}
        >
          <option value="">{t('task.chooseVersion')}</option>
          {eligibleVersions.map(item => (
            <option key={item.version} value={item.version}>
              {item.definition.title} · {item.version}
            </option>
          ))}
        </SettingsSelect>
      )}
      {id && versionNext && (
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setVersionCursor(versionNext)
            setVersion('')
            setVersions([])
          }}
        >
          {t('next')}
        </Button>
      )}
      {id && !busy && !eligibleVersions.length && !error && (
        <p role="status">{emptyVersionsMessage ?? t('task.saveVersionFirst')}</p>
      )}
      {(selectionError || error || unavailable) && <p role="alert">{selectionError || t('unavailable')}</p>}
      {id && nextTurn && (
        <p className="sr-only" role="status">
          {t('task.nextTurnHint')}
        </p>
      )}
      {id && (
        <Button
          type="button"
          disabled={busy || !saved || unavailable || !onSelect}
          onClick={async () => {
            if (!saved || unavailable || !onSelect) return
            setBusy(true)
            setSelectionError(undefined)
            setError(false)
            try {
              await onSelect(saved)
              onClose()
            } catch (error) {
              const message = taskDefinitionRejectionMessage(error)
              setSelectionError(message)
              setError(!message)
            } finally {
              setBusy(false)
            }
          }}
        >
          {actionLabel}
        </Button>
      )}
    </div>
  )
}
