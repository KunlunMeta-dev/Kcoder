import { useEffect, useId, useRef, useState } from 'react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { Switch } from '@/components/ui/switch'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useTranslation } from '@/hooks/useTranslation'
import {
  knowledgeHubApi,
  knowledgeHubWriteApi,
  newKnowledgeHubOperationId,
  type KnowledgeHubCapabilities,
  type KnowledgeHubConnection,
  type KnowledgeHubKnowledgeBase,
} from '@/kcoder/knowledgeHubApi'
import { knowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { KnowledgeHubUnknownOutcome } from './KnowledgeHubOperations'
import { assignableLevels, isUnknownOutcome } from './knowledgeHubWrite'
import { FIELD_CLASS, KnowledgeHubKbSettingsFields } from './KnowledgeHubKbSettingsFields'
import { LoadingLine } from './KnowledgeHubParts'
import { changedSettings, invalidSettingsSection, type KbSettings } from './knowledgeHubKbSettings'

export { FIELD_CLASS } from './KnowledgeHubKbSettingsFields'

const MODEL_FIELDS = ['embedding', 'chat', 'rerank'] as const
type ModelKind = typeof MODEL_FIELDS[number]
type ModelOption = { id: string; name: string; type: string; isDefault?: boolean }

type AdvancedSettings =
  | { kind: 'ready'; key: string; saved: KbSettings; draft: KbSettings; rerankModel: boolean }
  | { kind: 'unavailable'; key: string }
  | { kind: 'failed'; key: string; failure: KnowledgeHubFailure }

/**
 * Create or edit a knowledge base. One operation ID belongs to one submission: a retry after
 * an unknown outcome reuses it so the target reconciles instead of creating a second one.
 */
export function KnowledgeHubKbFormDialog({
  serverId,
  connection,
  capabilities,
  kb,
  supportsSettings = false,
  supportsModels = false,
  isCurrent,
  onClose,
  onSaved,
  onShowOperations,
}: {
  serverId: string
  connection: KnowledgeHubConnection
  capabilities: KnowledgeHubCapabilities | null
  /** Edit this knowledge base; absent to create one. */
  kb?: KnowledgeHubKnowledgeBase
  supportsSettings?: boolean
  supportsModels?: boolean
  isCurrent: () => boolean
  onClose: () => void
  onSaved: (kb: KnowledgeHubKnowledgeBase | null) => void
  onShowOperations: () => void
}) {
  const { t } = useTranslation('knowledgeHub')
  const [name, setName] = useState(kb?.name ?? '')
  const [description, setDescription] = useState(kb?.description ?? '')
  const [classification, setClassification] = useState(kb?.classification ?? 0)
  const [workspaceReadable, setWorkspaceReadable] = useState(kb?.workspaceReadable ?? false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const [advanced, setAdvanced] = useState<AdvancedSettings | null>(null)
  const [attempt, setAttempt] = useState(0)
  const operationId = useRef(newKnowledgeHubOperationId())
  const inFlight = useRef(false)
  // Raising is always offered; lowering an existing classification is left to the server.
  const levels = assignableLevels(capabilities, connection)
  const workspaceReadableLabel = useId()
  const workspaceReadableHint = useId()
  const supportsWorkspaceReadable = capabilities?.operations['kb.workspaceReadable']?.supported === true
  const changedWorkspaceReadable = supportsWorkspaceReadable && workspaceReadable !== (kb?.workspaceReadable ?? false)
  const chooseModels = !kb && supportsModels
  const [models, setModels] = useState<{ key: string; options: ModelOption[] } | null>(null)
  const [selection, setSelection] = useState<Partial<Record<ModelKind, string>>>({})
  const modelScope = JSON.stringify([serverId, connection.connectionId, connection.revision, connection.activeWorkspaceId])
  const modelOptions = models?.key === modelScope ? models.options : null
  const needsEmbedding = chooseModels && modelOptions && !modelOptions.some(model => model.type === 'embedding' && model.isDefault)
  const ready = name.trim().length > 0 && (!needsEmbedding || Boolean(selection.embedding))
  useEffect(() => {
    if (!chooseModels) return
    let active = true
    void knowledgeConsoleApi(serverId, connection).read<{ items: ModelOption[] }>('models').then(result => {
      if (active) setModels({ key: modelScope, options: result.items })
    }).catch(() => {
      // Older deployments can create using server defaults even when the model catalog is unavailable.
    })
    return () => { active = false }
  }, [chooseModels, modelScope, serverId, connection])
  const kbId = kb?.id
  const { connectionId, activeWorkspaceId } = connection
  const readKey = JSON.stringify([serverId, connectionId, activeWorkspaceId, kbId, attempt])
  const advancedView = advanced?.key === readKey && supportsSettings ? advanced : null
  const settings = advancedView?.kind === 'ready' ? changedSettings(advancedView.saved, advancedView.draft) : undefined
  const invalidSection = advancedView?.kind === 'ready' ? invalidSettingsSection(advancedView.draft, settings) : null
  const awaitingReceipt = failure !== null && (isUnknownOutcome(failure) || failure.kind === 'operationInProgress')
  const locked = pending || awaitingReceipt
  const changed =
    !kb ||
    name.trim() !== kb.name ||
    description.trim() !== (kb.description ?? '') ||
    classification !== kb.classification || changedWorkspaceReadable || settings !== undefined

  useEffect(() => {
    if (!supportsSettings || !kbId || !activeWorkspaceId || !isCurrent()) return
    const controller = new AbortController()
    void knowledgeHubApi.readKb(serverId, connectionId, kbId, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted || !isCurrent()) return
      const current = result.knowledgeBase
      if (result.connectionId !== connectionId || result.workspaceId !== activeWorkspaceId ||
          current.id !== kbId || current.workspaceId !== activeWorkspaceId) {
        setAdvanced({ kind: 'failed', key: readKey, failure: { kind: 'scopeChanged', error: null, message: '' } })
        return
      }
      if (current.access.canManage && current.settings) {
        setAdvanced({
          kind: 'ready', key: readKey, saved: current.settings, draft: current.settings,
          rerankModel: current.rerankModelConfigured === true,
        })
      } else {
        setAdvanced({ kind: 'unavailable', key: readKey })
      }
    }).catch(cause => {
      if (!controller.signal.aborted && isCurrent()) {
        setAdvanced({ kind: 'failed', key: readKey, failure: classifyKnowledgeHubFailure(cause) })
      }
    })
    return () => controller.abort()
  }, [activeWorkspaceId, connectionId, isCurrent, kbId, readKey, serverId, supportsSettings])

  const submit = async () => {
    if (!ready || !changed || invalidSection || inFlight.current || !isCurrent()) return
    inFlight.current = true
    setPending(true)
    setFailure(null)
    try {
      const base = { connectionId: connection.connectionId, operationId: operationId.current }
      const result = kb
        ? await knowledgeHubWriteApi.updateKb(serverId, {
            ...base,
            kbId: kb.id,
            label: kb.name,
            ...(name.trim() !== kb.name ? { name: name.trim() } : {}),
            ...(description.trim() !== (kb.description ?? '') ? { description: description.trim() } : {}),
            ...(classification !== kb.classification ? { classification } : {}),
            ...(changedWorkspaceReadable ? { workspaceReadable } : {}),
            ...(settings ? { settings } : {}),
          })
        : await knowledgeHubWriteApi.createKb(serverId, {
            ...base,
            name: name.trim(),
            ...(description.trim() ? { description: description.trim() } : {}),
            classification,
            ...(chooseModels && selection.embedding ? { embeddingModelId: selection.embedding } : {}),
            ...(chooseModels && selection.chat ? { chatModelId: selection.chat } : {}),
            ...(chooseModels && selection.rerank ? { rerankModelId: selection.rerank } : {}),
            ...(changedWorkspaceReadable ? { workspaceReadable } : {}),
          })
      if (!isCurrent()) return
      onSaved(result.knowledgeBase ?? null)
    } catch (cause) {
      if (!isCurrent()) return
      const classified = classifyKnowledgeHubFailure(cause)
      setFailure(classified)
      // A refused change may be corrected and sent as a new operation; an unknown one may not.
      if (!isUnknownOutcome(classified) && classified.kind !== 'operationInProgress')
        operationId.current = newKnowledgeHubOperationId()
    } finally {
      inFlight.current = false
      if (isCurrent()) setPending(false)
    }
  }

  return (
    <ModalDialog
      title={kb ? t('write.kb.editTitle') : t('write.kb.createTitle')}
      testId="knowledge-hub-kb-form"
      pending={pending}
      wide={Boolean(kb && supportsSettings)}
      onClose={onClose}
      closeLabel={t('actions.close')}
    >
      <form
        className="mt-4 space-y-4"
        noValidate
        onSubmit={event => {
          event.preventDefault()
          void submit()
        }}
      >
        <label className="block text-sm text-text-secondary">
          {t('write.kb.name')}
          <input
            data-testid="knowledge-hub-kb-name"
            className={FIELD_CLASS}
            value={name}
            maxLength={200}
            disabled={locked}
            autoFocus
            onChange={event => setName(event.target.value)}
          />
        </label>
        <label className="block text-sm text-text-secondary">
          {t('write.kb.description')}
          <textarea
            data-testid="knowledge-hub-kb-description"
            className={FIELD_CLASS}
            rows={3}
            value={description}
            maxLength={2000}
            disabled={locked}
            onChange={event => setDescription(event.target.value)}
          />
        </label>
        <div>
          <label htmlFor="knowledge-hub-kb-classification" className="block text-sm text-text-secondary">
            {t('write.kb.classification')}
          </label>
          <SettingsSelect
            id="knowledge-hub-kb-classification"
            data-testid="knowledge-hub-kb-classification"
            className="mt-1"
            value={String(classification)}
            disabled={locked}
            onChange={event => setClassification(Number(event.target.value))}
          >
            {kb && !levels.some(level => level.level === kb.classification) && (
              <option value={String(kb.classification)}>L{kb.classification}</option>
            )}
            {levels.map(level => (
              <option key={level.level} value={String(level.level)}>
                {level.label}
              </option>
            ))}
          </SettingsSelect>
          <p className="mt-1 text-xs text-text-muted">{t('write.kb.classificationHint')}</p>
        </div>
        {chooseModels && modelOptions && (
          <div className="grid gap-3 sm:grid-cols-2">
            {MODEL_FIELDS.map(kind => {
              const options = modelOptions.filter(model => model.type === kind)
              const required = kind === 'embedding' && needsEmbedding
              if (!options.length && !required) return null
              return (
                <label key={kind} className="min-w-0 text-sm text-text-secondary">
                  {t(`policyAdmin.${kind}`)}
                  <SettingsSelect className="mt-1" value={selection[kind] ?? ''} disabled={locked}
                    data-testid={`knowledge-hub-create-${kind}`}
                    onChange={event => setSelection({ ...selection, [kind]: event.target.value })}>
                    <option value="" disabled={Boolean(required)}>
                      {t(required ? 'policyAdmin.chooseEmbedding' : 'policyAdmin.modelDefault')}
                    </option>
                    {options.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
                  </SettingsSelect>
                  {!options.length && <span className="text-xs text-text-muted">{t('policyAdmin.noEmbedding')}</span>}
                </label>
              )
            })}
          </div>
        )}
        {supportsWorkspaceReadable && (
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p id={workspaceReadableLabel} className="text-sm text-text-secondary">{t('write.kb.workspaceReadable')}</p>
              <p id={workspaceReadableHint} className="mt-1 text-xs text-text-muted">{t('write.kb.workspaceReadableHint')}</p>
            </div>
            <Switch checked={workspaceReadable} disabled={locked} onCheckedChange={setWorkspaceReadable}
              aria-labelledby={workspaceReadableLabel} aria-describedby={workspaceReadableHint} />
          </div>
        )}
        {kb && !supportsSettings && <p className="text-sm text-text-secondary">{t('write.settings.upgrade')}</p>}
        {kb && supportsSettings && !advancedView && <LoadingLine label={t('write.settings.loading')} />}
        {advancedView?.kind === 'unavailable' && <p className="text-sm text-text-secondary">{t('write.settings.unavailable')}</p>}
        {advancedView?.kind === 'failed' && <KnowledgeHubFailureLine failure={advancedView.failure} onRetry={() => setAttempt(value => value + 1)} />}
        {advancedView?.kind === 'ready' && (
          <KnowledgeHubKbSettingsFields value={advancedView.draft} rerankModel={advancedView.rerankModel} disabled={locked}
            onChange={draft => setAdvanced({ ...advancedView, draft })} />
        )}
        {invalidSection && <p role="alert" className="text-sm text-destructive">{t(`write.settings.invalid.${invalidSection}`)}</p>}
        {failure &&
          (isUnknownOutcome(failure) ? (
            <KnowledgeHubUnknownOutcome onShowOperations={onShowOperations} />
          ) : (
            <KnowledgeHubFailureLine failure={failure} testId="knowledge-hub-kb-form-error" />
          ))}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>
            {t('actions.cancel')}
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="relative"
            data-testid="knowledge-hub-kb-save"
            disabled={pending || !ready || !changed || Boolean(invalidSection)}
          >
            <ButtonPendingContent pending={pending}>
              {kb ? t('write.kb.save') : t('write.kb.create')}
            </ButtonPendingContent>
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}

/** Deleting a knowledge base removes every document in it; the name must be typed exactly. */
export function KnowledgeHubKbDeleteDialog({
  serverId,
  connectionId,
  kb,
  isCurrent,
  onClose,
  onDeleted,
  onShowOperations,
}: {
  serverId: string
  connectionId: string
  kb: KnowledgeHubKnowledgeBase
  isCurrent: () => boolean
  onClose: () => void
  onDeleted: () => void
  onShowOperations: () => void
}) {
  const { t } = useTranslation('knowledgeHub')
  const [typed, setTyped] = useState('')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const operationId = useRef(newKnowledgeHubOperationId())
  const inFlight = useRef(false)
  const matches = typed.trim() === kb.name.trim()
  const submit = async () => {
    if (!matches || inFlight.current || !isCurrent()) return
    inFlight.current = true
    setPending(true)
    setFailure(null)
    try {
      await knowledgeHubWriteApi.deleteKb(serverId, {
        connectionId,
        operationId: operationId.current,
        kbId: kb.id,
        confirmName: typed.trim(),
      })
      if (isCurrent()) onDeleted()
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
      title={t('write.kb.deleteTitle')}
      testId="knowledge-hub-kb-delete"
      pending={pending}
      onClose={onClose}
      closeLabel={t('actions.close')}
    >
      <form
        className="mt-3 space-y-4"
        noValidate
        onSubmit={event => {
          event.preventDefault()
          void submit()
        }}
      >
        <p className="text-sm text-text-secondary">
          {t('write.kb.deleteDescription', { name: kb.name, count: kb.stats.documentCount })}
        </p>
        <label className="block text-sm text-text-secondary">
          {t('write.kb.deleteConfirmLabel', { name: kb.name })}
          <input
            data-testid="knowledge-hub-kb-delete-name"
            className={FIELD_CLASS}
            value={typed}
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            disabled={pending}
            autoFocus
            onChange={event => setTyped(event.target.value)}
          />
        </label>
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
          <Button
            type="submit"
            size="sm"
            variant="destructive"
            className="relative"
            data-testid="knowledge-hub-kb-delete-confirm"
            disabled={pending || !matches}
          >
            <ButtonPendingContent pending={pending}>{t('write.kb.delete')}</ButtonPendingContent>
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}
