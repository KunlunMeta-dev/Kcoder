import { useState, type ReactNode } from 'react'
import { FolderInput, FolderSearch } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { ModalDialog } from '@/components/ui/modal-dialog'
import type { LocalModelsController } from '@/features/local-models/useLocalModels'
import type {
  LocalModelDeletePreview,
  LocalModelDirectoryPreview,
  LocalModelDownloadPreview,
  LocalModelView,
} from '@/kcoder/localModels'
import type { ProviderProfile } from '@/kcoder/providerSettings'
import { RuntimeTargetConfirmDialog } from '../RuntimeTargetConfirmDialog'
import { IconSelect } from '../settings-ui'
import { AlertLine, RequirementLine, WarningLine } from './LocalModelsParts'
import { backendLabel, formatBytes, type LocalModelsText } from './localModelsFormat'

const LIST_LIMIT = 50

function DialogFooter({ children }: { children: ReactNode }) {
  return <div className="mt-6 flex flex-wrap justify-end gap-2">{children}</div>
}

export function DownloadConfirmDialog({
  preview,
  model,
  controller,
  text,
  onCancel,
  onConfirm,
  onChangeLocation,
}: {
  preview: LocalModelDownloadPreview
  model: LocalModelView | undefined
  controller: LocalModelsController
  text: LocalModelsText
  onCancel: () => void
  onConfirm: (acknowledgeRequirements: boolean) => void
  onChangeLocation: () => void
}) {
  const [acknowledged, setAcknowledged] = useState(false)
  const pending = controller.isPending('download', preview.modelId)
  const free = formatBytes(preview.freeBytes) ?? text.l('host.unknown')
  const need = formatBytes(preview.requiredBytes) ?? '0 B'
  const diskShort = preview.freeBytes !== null && preview.freeBytes < preview.requiredBytes
  const needsAcknowledgement = !preview.requirementsMet
  const error = controller.errors[preview.modelId]
  return (
    <ModalDialog
      title={text.l('download.title', { name: model?.displayName ?? preview.modelId })}
      testId="local-models-download-dialog"
      pending={pending}
      closeLabel={text.l('action.close')}
      onClose={onCancel}
    >
      <div className="mt-4 space-y-3 text-sm">
        <p data-testid="local-models-download-target" className="break-words text-text-primary">
          {text.l(preview.firstDownload ? 'firstDownloadConfirm' : 'download.target', {
            path: preview.directory,
            free,
            need,
          })}
        </p>
        <Button
          size="sm"
          variant="outline"
          data-testid="local-models-download-change-location"
          disabled={pending}
          onClick={onChangeLocation}
        >
          <FolderInput aria-hidden="true" />
          {text.l('action.changeLocation')}
        </Button>
        {preview.firstDownload ? <p className="text-xs text-text-secondary">{text.l('download.firstPinned')}</p> : null}
        {preview.pathTooLong ? <WarningLine>{text.l('directory.pathTooLong')}</WarningLine> : null}
        {diskShort ? <AlertLine testId="local-models-download-disk">{text.l('download.diskShort', { free, need })}</AlertLine> : null}
        {preview.runtimeNeeded ? (
          <p className="text-text-secondary" data-testid="local-models-download-runtime">
            {text.l('download.runtimeNeeded', {
              backend: backendLabel(controller.snapshot?.runtime, preview.runtimeNeeded.backend),
              size: formatBytes(preview.runtimeNeeded.totalBytes) ?? '',
            })}
          </p>
        ) : null}
        {needsAcknowledgement ? (
          <div className="space-y-2 rounded-lg bg-surface/60 p-3" data-testid="local-models-download-requirements">
            <WarningLine>{text.l('download.requirementsUnmet')}</WarningLine>
            <RequirementLine fit={preview.fit} text={text} testId="local-models-download-requirement-line" />
            <label className="checkbox-option text-sm">
              <Checkbox
                checked={acknowledged}
                data-testid="local-models-download-acknowledge"
                onChange={event => setAcknowledged(event.target.checked)}
              />
              {text.l('download.acknowledge')}
            </label>
          </div>
        ) : null}
        {error ? <AlertLine testId="local-models-download-error">{text.errorText(error)}</AlertLine> : null}
      </div>
      <DialogFooter>
        <Button variant="secondary" size="sm" disabled={pending} onClick={onCancel} data-testid="local-models-download-cancel">
          {text.l('action.cancel')}
        </Button>
        <Button
          size="sm"
          className="min-w-24"
          pending={pending}
          disabled={diskShort || (needsAcknowledgement && !acknowledged)}
          data-testid="local-models-download-confirm"
          onClick={() => onConfirm(needsAcknowledgement && acknowledged)}
        >
          {text.l('action.download')}
        </Button>
      </DialogFooter>
    </ModalDialog>
  )
}

export function DeleteConfirmDialog({
  preview,
  model,
  profile,
  candidates,
  blocked,
  controller,
  text,
  onCancel,
  onConfirm,
}: {
  preview: LocalModelDeletePreview
  model: LocalModelView
  profile: ProviderProfile | undefined
  candidates: string[] | null
  blocked: 'default' | null
  controller: LocalModelsController
  text: LocalModelsText
  onCancel: () => void
  onConfirm: (replacementModel?: string) => void
}) {
  const [replacement, setReplacement] = useState('')
  const pending = controller.isPending('delete', model.id) || controller.isPending('unregister', model.id)
  const referenced = preview.ownership === 'referenced' || preview.files.length === 0
  const isDefault = blocked === 'default' || profile?.isDefault === true
  const error = controller.errors[model.id]
  return (
    <RuntimeTargetConfirmDialog
      testId="local-models-delete-dialog"
      title={text.l('delete.title', { name: model.displayName })}
      description={
        referenced
          ? text.l('deleteReferencedNote')
          : text.l('delete.ownedFiles', { total: formatBytes(preview.totalBytes) ?? '0 B' })
      }
      cancelLabel={text.l('action.cancel')}
      closeLabel={text.l('action.close')}
      confirmLabel={referenced ? text.l('action.removeRecord') : text.l('action.delete')}
      destructive
      pending={pending}
      confirmDisabled={isDefault || (candidates !== null && !replacement)}
      error={error ? (text.errorText(error) ?? undefined) : undefined}
      onCancel={onCancel}
      onConfirm={() => onConfirm(replacement || undefined)}
    >
      {!referenced ? (
        <ul className="max-h-40 space-y-0.5 overflow-auto font-mono text-xs text-text-secondary" data-testid="local-models-delete-files">
          {preview.files.slice(0, LIST_LIMIT).map(file => (
            <li key={file.path} className="break-all">
              {file.path} · {formatBytes(file.size)}
            </li>
          ))}
          {preview.files.length > LIST_LIMIT ? (
            <li>{text.l('list.more', { n: preview.files.length - LIST_LIMIT })}</li>
          ) : null}
        </ul>
      ) : null}
      {preview.running ? <p className="text-sm text-text-secondary">{text.l('delete.running')}</p> : null}
      {profile ? <p className="text-sm text-text-secondary">{text.l('delete.providerNote')}</p> : null}
      {isDefault ? <AlertLine testId="local-models-delete-default">{text.l('delete.defaultBlocked')}</AlertLine> : null}
      {candidates && !isDefault ? (
        <label className="block text-sm">
          {text.l('delete.replacementLabel')}
          <IconSelect
            icon={<FolderSearch className="size-4" />}
            textSize="sm"
            value={replacement}
            data-testid="local-models-delete-replacement"
            onChange={event => setReplacement(event.target.value)}
          >
            <option value="" disabled>
              {text.l('delete.replacementPlaceholder')}
            </option>
            {candidates.map(candidate => (
              <option key={candidate} value={candidate}>
                {candidate}
              </option>
            ))}
          </IconSelect>
        </label>
      ) : null}
    </RuntimeTargetConfirmDialog>
  )
}

export function DirectoryDialog({
  controller,
  text,
  onClose,
  onApplied,
}: {
  controller: LocalModelsController
  text: LocalModelsText
  onClose: () => void
  onApplied: () => void
}) {
  const [preview, setPreview] = useState<LocalModelDirectoryPreview | null>(null)
  const choosing = controller.isPending('directory-preview', 'directory')
  const applying = controller.isPending('directory-apply', 'directory')
  const choose = async (mode: 'move' | 'repoint') => {
    const next = await controller.actions.previewModelsDirectory(mode)
    if (next) setPreview(next)
  }
  const apply = async () => {
    if (!preview) return
    const saved = await controller.actions.applyModelsDirectory(preview.token)
    if (saved) onApplied()
  }
  const error = controller.errors.directory
  const diskShort =
    preview?.mode === 'move' && preview.freeBytes !== null && preview.freeBytes < preview.requiredBytes
  const blocked = Boolean(preview && (diskShort || (preview.mode === 'move' && preview.conflicts.length > 0)))
  return (
    <ModalDialog
      title={text.l('directoryDialog.title')}
      testId="local-models-directory-dialog"
      pending={choosing || applying}
      closeLabel={text.l('action.close')}
      onClose={onClose}
    >
      {!preview ? (
        <div className="mt-4 space-y-3">
          {(['move', 'repoint'] as const).map(mode => (
            <div key={mode} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface/60 p-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-text-primary">{text.l(`directoryDialog.${mode}`)}</p>
                <p className="text-xs text-text-secondary">{text.l(`directoryDialog.${mode}Help`)}</p>
              </div>
              <Button
                size="sm"
                variant="outline"
                pending={choosing}
                data-testid={`local-models-directory-${mode}`}
                onClick={() => void choose(mode)}
              >
                {text.l('directoryDialog.choose')}
              </Button>
            </div>
          ))}
          {error ? <AlertLine>{text.errorText(error)}</AlertLine> : null}
        </div>
      ) : (
        <div className="mt-4 space-y-3 text-sm" data-testid="local-models-directory-preview">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
            <dt className="text-text-secondary">{text.l('directoryDialog.from')}</dt>
            <dd className="break-all font-mono text-xs">{preview.from}</dd>
            <dt className="text-text-secondary">{text.l('directoryDialog.to')}</dt>
            <dd className="break-all font-mono text-xs">{preview.to}</dd>
            <dt className="text-text-secondary">{text.l('directoryDialog.space')}</dt>
            <dd>
              {text.l('directoryDialog.spaceValue', {
                need: formatBytes(preview.requiredBytes) ?? '0 B',
                free: formatBytes(preview.freeBytes) ?? text.l('host.unknown'),
              })}
            </dd>
          </dl>
          <p className="text-text-secondary">
            {text.l(preview.mode === 'move' ? 'directoryDialog.matchedMove' : 'directoryDialog.matchedRepoint', {
              n: preview.matched.length,
            })}
          </p>
          {preview.matched.length ? (
            <ul className="max-h-32 space-y-0.5 overflow-auto font-mono text-xs text-text-secondary">
              {preview.matched.slice(0, LIST_LIMIT).map(item => (
                <li key={`${item.modelId}-${item.name}`} className="break-all">
                  {item.name} · {formatBytes(item.size)}
                </li>
              ))}
            </ul>
          ) : null}
          {preview.missing.length ? (
            <WarningLine>
              {text.l('directoryDialog.missing', {
                n: preview.missing.length,
                names: preview.missing.slice(0, 5).map(item => item.name).join(', '),
              })}
            </WarningLine>
          ) : null}
          {preview.conflicts.length ? (
            <WarningLine>
              {text.l('directoryDialog.conflicts', {
                n: preview.conflicts.length,
                names: preview.conflicts.slice(0, 5).map(item => item.name).join(', '),
              })}
            </WarningLine>
          ) : null}
          {preview.pathTooLong ? <WarningLine>{text.l('directory.pathTooLong')}</WarningLine> : null}
          {diskShort ? <AlertLine>{text.l('directoryDialog.diskShort')}</AlertLine> : null}
          {preview.mode === 'move' ? <p className="text-xs text-text-secondary">{text.l('directoryDialog.residueNote')}</p> : null}
          {error ? <AlertLine>{text.errorText(error)}</AlertLine> : null}
          <DialogFooter>
            <Button variant="secondary" size="sm" disabled={applying} onClick={() => setPreview(null)}>
              {text.l('action.back')}
            </Button>
            <Button
              size="sm"
              className="min-w-24"
              pending={applying}
              disabled={blocked}
              data-testid="local-models-directory-apply"
              onClick={() => void apply()}
            >
              {text.l(preview.mode === 'move' ? 'directoryDialog.applyMove' : 'directoryDialog.applyRepoint')}
            </Button>
          </DialogFooter>
        </div>
      )}
    </ModalDialog>
  )
}

export function ResidueDialog({
  residue,
  controller,
  text,
  onClose,
}: {
  residue: { path: string; bytes: number }
  controller: LocalModelsController
  text: LocalModelsText
  onClose: () => void
}) {
  const error = controller.errors.directory
  return (
    <RuntimeTargetConfirmDialog
      testId="local-models-residue-dialog"
      title={text.l('residueDialog.title')}
      description={text.l('residueDialog.description', {
        path: residue.path,
        size: formatBytes(residue.bytes) ?? '0 B',
      })}
      cancelLabel={text.l('action.cancel')}
      closeLabel={text.l('action.close')}
      confirmLabel={text.l('action.delete')}
      destructive
      pending={controller.isPending('directory-residue', 'directory')}
      error={error ? (text.errorText(error) ?? undefined) : undefined}
      onCancel={onClose}
      onConfirm={() =>
        void controller.actions.deleteResidue(residue.path).then(saved => {
          if (saved) onClose()
        })
      }
    />
  )
}
