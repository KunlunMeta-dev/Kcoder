// "Local models (Beta)" card of the Gateway Model & API page. It renders only on
// full local desktop windows for a local target; the Electron main process owns
// files, downloads and processes, and the target owns the Provider declaration.
import { useState, type ReactNode } from 'react'
import { FileUp, PackageSearch, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DisclosureSection } from '@/components/ui/disclosure-section'
import { useLocalModels } from '@/features/local-models/useLocalModels'
import type { GatewayServer } from '@/kcoder/gatewayRpc'
import {
  localModelsBridge,
  type LocalModelDeletePreview,
  type LocalModelDownloadPreview,
  type LocalModelImportPreview,
  type LocalModelView,
} from '@/kcoder/localModels'
import type { ProviderSettings } from '@/kcoder/providerSettings'
import { StatusChip } from './settings-ui'
import { CustomModelDialog, ImportModelDialog } from './local-models/LocalModelAddDialogs'
import { DeleteConfirmDialog, DirectoryDialog, DownloadConfirmDialog, ResidueDialog } from './local-models/LocalModelDialogs'
import { LocalModelsHostFacts } from './local-models/LocalModelsHostFacts'
import { LocalModelMarketDialog } from './local-models/LocalModelMarketDialog'
import { AlertLine, WarningLine } from './local-models/LocalModelsParts'
import { LocalModelsTable } from './local-models/LocalModelsTable'
import { modelErrorKey, useLocalModelsText, type LocalModelsText } from './local-models/localModelsFormat'

export interface LocalModelsSectionProps {
  /** The page's selected target id. */
  serverId: string
  /** The page's selected target; undefined while target identity is unresolved. */
  target: GatewayServer | undefined
  /** The page's Provider settings revision; a change re-reads registrations. */
  providerRevision?: string
  /** Called after every Provider mutation so the page refreshes its list and apply prompt. */
  onProviderSettingsChanged?: (settings: ProviderSettings) => void
}

type DialogState =
  | { kind: 'download'; preview: LocalModelDownloadPreview; model?: LocalModelView }
  | {
      kind: 'delete'
      preview: LocalModelDeletePreview
      model: LocalModelView
      candidates: string[] | null
      blocked: 'default' | null
    }
  | { kind: 'directory'; resumeModelId: string | null }
  | { kind: 'residue'; residue: { path: string; bytes: number } }
  | { kind: 'custom' }
  | { kind: 'market' }
  | { kind: 'import'; preview: LocalModelImportPreview }
  | null

function LocalModelsCard({
  serverId,
  providerRevision,
  onProviderSettingsChanged,
  text,
}: Omit<LocalModelsSectionProps, 'target'> & { text: LocalModelsText }) {
  const controller = useLocalModels({ serverId, enabled: true, providerRevision, onProviderSettingsChanged })
  const [dialog, setDialog] = useState<DialogState>(null)
  const { snapshot, actions, loadState } = controller
  const directory = snapshot?.settings.modelsDirectory
  const readOnly = directory?.locked === true
  const writeBlocked = readOnly || directory?.writable === false
  const existingIds = snapshot?.models.map(model => model.id) ?? []
  const bridge = localModelsBridge()
  const marketAvailable = typeof bridge?.searchMarket === 'function' && typeof bridge?.prepareMarketDownload === 'function'

  const startDownload = async (modelId: string) => {
    if (writeBlocked) return
    const preview = await actions.previewDownload(modelId)
    if (preview) setDialog({ kind: 'download', preview })
  }
  const confirmDownload = async (preview: LocalModelDownloadPreview, acknowledgeRequirements: boolean) => {
    const started = await actions.download(preview.modelId, preview.token, acknowledgeRequirements)
    if (started) setDialog(current => (current?.kind === 'download' && current.preview.token === preview.token ? null : current))
  }
  const startDelete = async (model: LocalModelView) => {
    const preview = await actions.previewDelete(model.id)
    if (preview) setDialog({ kind: 'delete', preview, model, candidates: null, blocked: null })
  }
  const confirmDelete = async (preview: LocalModelDeletePreview, replacementModel?: string) => {
    const result = await actions.deleteModel(preview.modelId, preview.token, replacementModel)
    setDialog(current => {
      if (current?.kind !== 'delete' || current.preview.token !== preview.token) return current
      if (result.ok) return null
      if (result.reason === 'default') return { ...current, blocked: 'default' }
      if (result.reason === 'replacement-required') return { ...current, candidates: result.candidates ?? [] }
      return current
    })
  }
  const startImport = async () => {
    const preview = await actions.pickImport()
    if (preview) setDialog({ kind: 'import', preview })
  }

  let body: ReactNode
  if (!snapshot) {
    body =
      loadState === 'error' ? (
        <AlertLine
          testId="local-models-load-error"
          actions={
            <Button size="sm" variant="outline" data-testid="local-models-reload" onClick={actions.reload}>
              {text.l('action.retry')}
            </Button>
          }
        >
          {text.l('loadFailed')}
        </AlertLine>
      ) : (
        <p role="status" className="text-sm text-text-secondary" data-testid="local-models-loading">
          {text.l('loading')}
        </p>
      )
  } else if (!snapshot.supported) {
    body = (
      <p className="text-sm text-text-secondary" data-testid="local-models-unsupported">
        {text.l(`unsupported.${snapshot.unsupportedReason ?? 'platform'}`)}
      </p>
    )
  } else {
    const endpoint = snapshot.endpoint
    body = (
      <>
        {readOnly ? <WarningLine testId="local-models-read-only">{text.l('readOnly.locked')}</WarningLine> : null}
        <LocalModelsHostFacts
          controller={controller}
          snapshot={snapshot}
          text={text}
          readOnly={readOnly}
          onChangeLocation={() => setDialog({ kind: 'directory', resumeModelId: null })}
          onDeleteResidue={residue => setDialog({ kind: 'residue', residue })}
        />
        {endpoint.state === 'failed' ? (
          <AlertLine testId="local-models-endpoint-error">
            {text.l('endpoint.failed')}
            {endpoint.error ? ` ${text.t(modelErrorKey(endpoint.error))}` : ''}
          </AlertLine>
        ) : endpoint.state === 'starting' ? (
          <p className="text-xs text-text-secondary">{text.l('endpoint.starting')}</p>
        ) : null}
        {controller.providerFailed ? (
          <WarningLine testId="local-models-provider-read-failed">
            {text.l('registration.readFailed')}{' '}
            <Button size="sm" variant="link" className="h-auto px-0" onClick={actions.reloadProvider}>
              {text.l('action.retry')}
            </Button>
          </WarningLine>
        ) : null}
        <LocalModelsTable
          controller={controller}
          snapshot={snapshot}
          text={text}
          readOnly={readOnly}
          writeBlocked={writeBlocked}
          onDownload={modelId => void startDownload(modelId)}
          onDelete={model => void startDelete(model)}
          onChooseDirectory={() => setDialog({ kind: 'directory', resumeModelId: null })}
        />
        <div className="flex flex-wrap items-center gap-2" data-testid="local-models-footer">
          {marketAvailable ? (
            <Button size="sm" data-testid="local-models-market-open" onClick={() => setDialog({ kind: 'market' })}>
              <PackageSearch aria-hidden="true" />
              {text.l('market.title')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={writeBlocked}
            data-testid="local-models-add-custom"
            onClick={() => setDialog({ kind: 'custom' })}
          >
            <Plus aria-hidden="true" />
            {text.l('action.addCustom')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={readOnly}
            pending={controller.isPending('import-pick', 'import')}
            data-testid="local-models-import"
            onClick={() => void startImport()}
          >
            <FileUp aria-hidden="true" />
            {text.l('action.importLocal')}
          </Button>
          {controller.errors.import && dialog?.kind !== 'import' ? (
            <AlertLine testId="local-models-import-pick-error">{text.errorText(controller.errors.import)}</AlertLine>
          ) : null}
        </div>
      </>
    )
  }

  return (
    <DisclosureSection
      testId="provider-local-models"
      title={text.l('title')}
      description={text.l('subtitle')}
      icon={
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3" y="3.5" width="18" height="13" rx="2" />
          <path d="M12 16.5V20m-3.5 0h7M11.35 8.15l-2.2 3.7m3.5-3.7 2.2 3.7M9.75 13h4.5" />
          <circle cx="12" cy="7" r="1.25" />
          <circle cx="8.5" cy="13" r="1.25" />
          <circle cx="15.5" cy="13" r="1.25" />
        </svg>
      }
      status={<StatusChip variant="neutral">{text.l('beta')}</StatusChip>}
      tone="neutral"
      defaultOpen
    >
      <div
        role="region"
        aria-label={text.l('title')}
        aria-busy={controller.refreshing || undefined}
        className="space-y-4 border-t border-border/60 pt-3"
        data-testid="local-models-body"
      >
        {body}
      </div>
      {dialog?.kind === 'download' ? (
        <DownloadConfirmDialog
          preview={dialog.preview}
          model={snapshot?.models.find(model => model.id === dialog.preview.modelId) ?? dialog.model}
          controller={controller}
          text={text}
          onCancel={() => setDialog(null)}
          onConfirm={acknowledge => void confirmDownload(dialog.preview, acknowledge)}
          onChangeLocation={() => setDialog({ kind: 'directory', resumeModelId: dialog.preview.modelId })}
        />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <DeleteConfirmDialog
          preview={dialog.preview}
          model={dialog.model}
          profile={controller.providerProfile(dialog.model.id)}
          candidates={dialog.candidates}
          blocked={dialog.blocked}
          controller={controller}
          text={text}
          onCancel={() => setDialog(null)}
          onConfirm={replacement => void confirmDelete(dialog.preview, replacement)}
        />
      ) : null}
      {dialog?.kind === 'directory' ? (
        <DirectoryDialog
          controller={controller}
          text={text}
          onClose={() => setDialog(null)}
          onApplied={() => {
            const resume = dialog.resumeModelId
            setDialog(null)
            if (resume) void startDownload(resume)
          }}
        />
      ) : null}
      {dialog?.kind === 'residue' ? (
        <ResidueDialog residue={dialog.residue} controller={controller} text={text} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'custom' ? (
        <CustomModelDialog
          controller={controller}
          text={text}
          existingIds={existingIds}
          onClose={() => setDialog(null)}
          onAdded={model => {
            setDialog(null)
            void startDownload(model.id)
          }}
        />
      ) : null}
      {dialog?.kind === 'market' ? (
        <LocalModelMarketDialog
          controller={controller}
          text={text}
          writeBlocked={writeBlocked}
          onClose={() => setDialog(null)}
          onPreview={(preview, model) => setDialog({ kind: 'download', preview, model })}
        />
      ) : null}
      {dialog?.kind === 'import' ? (
        <ImportModelDialog
          initial={dialog.preview}
          controller={controller}
          text={text}
          existingIds={existingIds}
          onClose={() => setDialog(null)}
          onImported={() => setDialog(null)}
        />
      ) : null}
    </DisclosureSection>
  )
}

/**
 * Visibility (design §3.6): full card only with the desktop bridge and a local
 * target; a one-line notice for SSH/HTTP targets; nothing without the bridge.
 */
export function LocalModelsSection({ serverId, target, providerRevision, onProviderSettingsChanged }: LocalModelsSectionProps) {
  const text = useLocalModelsText()
  if (!localModelsBridge() || !serverId || !target || target.id !== serverId) return null
  if (target.transport !== 'local')
    return (
      <p
        role="note"
        data-testid="local-models-remote-notice"
        className="studio-card rounded-2xl border border-border/60 px-5 py-3 text-sm text-text-secondary"
      >
        {text.l('remoteTargetNotice')}
      </p>
    )
  return (
    <LocalModelsCard
      key={serverId}
      serverId={serverId}
      providerRevision={providerRevision}
      onProviderSettingsChanged={onProviderSettingsChanged}
      text={text}
    />
  )
}
