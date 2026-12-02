import { Fragment, useEffect, useState, type ReactNode } from 'react'
import {
  Download,
  FileSearch,
  FolderOpen,
  Info,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { ActionMenu, type ActionMenuItem } from '@/components/common/ActionMenu'
import { Button } from '@/components/ui/button'
import type { LocalModelsController } from '@/features/local-models/useLocalModels'
import { isDownloadedStatus } from '@/features/local-models/localModelsState'
import type { LocalModelsSnapshot, LocalModelTopologyKind, LocalModelView } from '@/kcoder/localModels'
import { StatusChip } from '../settings-ui'
import { LocalModelDetails } from './LocalModelDetails'
import { AlertLine, LocalModelProgress, RequirementLine, WarningLine } from './LocalModelsParts'
import {
  backendLabel,
  formatBytes,
  formatContext,
  formatProgressBytes,
  formatRate,
  modelDescription,
  modelErrorKey,
  percent,
  planLine,
  type LocalModelsText,
} from './localModelsFormat'

export interface LocalModelsTableProps {
  controller: LocalModelsController
  snapshot: LocalModelsSnapshot
  text: LocalModelsText
  readOnly: boolean
  writeBlocked: boolean
  onDownload: (modelId: string) => void
  onDelete: (model: LocalModelView) => void
  onChooseDirectory: () => void
}

const BUSY_ACTIONS = [
  'download',
  'pause',
  'resume',
  'cancel',
  'start',
  'stop',
  'delete',
  'relocate',
  'verify',
  'register',
  'set-default',
  'unregister',
  'update',
]

function sourceLabel(source: 'huggingface' | 'modelscope' | null, text: LocalModelsText) {
  return source ? text.l(`source.${source}`) : null
}

/** Seconds since loading began; ticks locally between host events. */
function useLoadingSeconds(base: number | null, active: boolean): number | null {
  const [tick, setTick] = useState<{ base: number; at: number; now: number } | null>(null)
  useEffect(() => {
    if (!active || base === null) return
    const at = Date.now()
    const update = () => setTick({ base, at, now: Date.now() })
    const first = window.setTimeout(update, 0)
    const timer = window.setInterval(update, 1000)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
    }
  }, [active, base])
  if (base === null) return null
  const elapsed = tick && tick.base === base ? tick.now - tick.at : 0
  return Math.max(0, Math.floor((base + elapsed) / 1000))
}

function CapabilityChips({ model, text }: { model: LocalModelView; text: LocalModelsText }) {
  const chips: string[] = []
  if (model.capabilities.vision) chips.push(text.l('capability.vision'))
  if (model.capabilities.reasoning) chips.push(text.l('capability.reasoning'))
  if (model.catalogSupportsTools || (model.capabilities.tools && model.toolsVerified)) chips.push(text.l('capability.tools'))
  else if (model.capabilities.tools) chips.push(text.l('capability.toolsEnabledUnverified'))
  else if (!model.toolsVerified) chips.push(text.l('capability.toolsUnverified'))
  if (chips.length === 0) return null
  return (
    <span className="flex flex-wrap gap-1" data-testid={`local-models-capabilities-${model.id}`}>
      {chips.map(chip => (
        <StatusChip key={chip} variant="neutral">
          {chip}
        </StatusChip>
      ))}
    </span>
  )
}

/** Hardware recommendation badge; rows without host facts show none. */
function PlanBadge({ model, text }: { model: LocalModelView; text: LocalModelsText }) {
  const badge = model.plan.badge
  if (badge === 'unknown') return null
  const variant = badge === 'recommended' ? 'success' : badge === 'insufficient' ? 'destructive' : 'neutral'
  return (
    <StatusChip
      variant={variant}
      className="mt-1 whitespace-normal"
      data-testid={`local-models-badge-${model.id}`}
      data-badge={badge}
    >
      {text.l(`plan.badge.${badge}`)}
    </StatusChip>
  )
}

function DescriptionCell({
  model,
  text,
  topology,
}: {
  model: LocalModelView
  text: LocalModelsText
  topology: LocalModelTopologyKind | null
}) {
  const description = modelDescription(model, text.language)
  const meta = [
    model.architecture ? text.l(`architecture.${model.architecture}`) : null,
    model.quantization,
    formatBytes(model.totalBytes),
    model.license,
  ].filter(Boolean)
  // The plan line replaces the bare fit level: same plan as the badge and the launch.
  const line = planLine(model.plan, topology, text)
  const fitText =
    (line ?? text.l(`fit.${model.fit.level}`)) +
    (model.fit.confidence === 'low' || model.plan.confidence !== 'known' ? ` · ${text.l('requirement.estimated')}` : '')
  return (
    <div className="min-w-0 space-y-1">
      {description ? <p className="break-words text-sm text-text-primary">{description}</p> : null}
      {meta.length ? <p className="break-words text-xs text-text-secondary">{meta.join(' · ')}</p> : null}
      <RequirementLine fit={model.fit} text={text} testId={`local-models-requirements-${model.id}`} />
      <p className="text-xs text-text-secondary" data-testid={`local-models-fit-${model.id}`}>
        {fitText}
      </p>
      {!model.agentSuitable ? <p className="text-xs text-text-secondary">{text.l('agentUnsuitable')}</p> : null}
      <CapabilityChips model={model} text={text} />
    </div>
  )
}

function RegistrationLine({
  model,
  controller,
  text,
  readOnly,
}: {
  model: LocalModelView
  controller: LocalModelsController
  text: LocalModelsText
  readOnly: boolean
}) {
  if (!isDownloadedStatus(model.status)) return null
  const state = controller.registration[model.id]
  const profile = controller.providerProfile(model.id)
  const pending = controller.isPending('register', model.id)
  const link = (label: string, testId: string) => (
    <Button
      size="sm"
      variant="link"
      className="h-auto px-0"
      disabled={readOnly}
      pending={pending}
      data-testid={testId}
      onClick={() => void controller.actions.register(model.id)}
    >
      {label}
    </Button>
  )
  if (!controller.providerSettings && !controller.providerFailed) return null
  if (state === 'registered')
    return (
      <p className="text-xs text-text-secondary" data-testid={`local-models-registration-${model.id}`}>
        {profile?.isDefault ? text.l('registration.registeredDefault') : text.l('registration.registered')}
      </p>
    )
  if (state === 'conflict')
    return (
      <WarningLine testId={`local-models-registration-${model.id}`} className="text-xs">
        {text.l('registration.conflict')}
      </WarningLine>
    )
  if (state === 'stale-endpoint')
    return (
      <WarningLine testId={`local-models-registration-${model.id}`} className="text-xs">
        {text.l('registration.staleEndpoint')} {link(text.l('action.updateRegistration'), `local-models-reregister-${model.id}`)}
      </WarningLine>
    )
  if (state === 'unsupported')
    return (
      <p className="text-xs text-text-secondary" data-testid={`local-models-registration-${model.id}`}>
        {text.l('registration.unsupported')}
      </p>
    )
  return (
    <p className="text-xs text-text-secondary" data-testid={`local-models-registration-${model.id}`}>
      {pending ? text.l('registration.registering') : text.l('registration.unregistered')}{' '}
      {!pending
        ? link(
            model.registration.recorded ? text.l('action.reregister') : text.l('action.register'),
            `local-models-register-${model.id}`
          )
        : null}
    </p>
  )
}

function StatusCell({
  model,
  snapshot,
  controller,
  text,
  readOnly,
  writeBlocked,
  onDownload,
  onChooseDirectory,
  onViewLog,
}: Omit<LocalModelsTableProps, 'onDelete'> & { model: LocalModelView; onViewLog: () => void }) {
  const loadingSeconds = useLoadingSeconds(model.run?.loadingSinceMs ?? null, model.status === 'starting')
  const { actions, isPending } = controller
  const download = model.download
  const progressText = download
    ? [
        text.l('progressBytes', formatProgressBytes(download.receivedBytes, download.totalBytes)),
        formatRate(download.bytesPerSecond),
        sourceLabel(download.source, text) ? text.l('progressSource', { source: sourceLabel(download.source, text) }) : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  const downloadPercent = download ? percent(download.receivedBytes, download.totalBytes) : null
  const runtimeActivity = snapshot.runtime.activity
  const recovery = (action: NonNullable<NonNullable<LocalModelView['error']>['action']>) => {
    const files = model.files.length > 0 && model.files.every(file => file.present)
    switch (action) {
      case 'retry':
        return files ? actions.start(model.id) : onDownload(model.id)
      case 'redownload':
        return onDownload(model.id)
      case 'reinstall-runtime': {
        const backend = snapshot.runtime.selectedBackend ?? snapshot.runtime.recommendedBackend
        return backend ? actions.installRuntime(backend) : undefined
      }
      case 'relocate':
        return actions.relocate(model.id)
      case 'verify':
        return actions.verify(model.id)
      case 'choose-directory':
        return onChooseDirectory()
      case 'free-space':
        return actions.openFolder('models')
      case 'view-log':
        return onViewLog()
    }
  }
  let body: ReactNode
  switch (model.status) {
    case 'not-downloaded':
      body = (
        <Button
          size="sm"
          variant="link"
          className="h-auto px-0"
          disabled={writeBlocked}
          title={writeBlocked ? text.l('readOnly.blocked') : undefined}
          pending={isPending('download', model.id)}
          data-testid={`local-models-download-${model.id}`}
          onClick={() => onDownload(model.id)}
        >
          <Download aria-hidden="true" />
          {text.l('action.download')}
        </Button>
      )
      break
    case 'waiting-runtime': {
      const value = runtimeActivity ? percent(runtimeActivity.receivedBytes, runtimeActivity.totalBytes) : null
      body = (
        <LocalModelProgress
          testId={`local-models-progress-${model.id}`}
          value={value}
          label={text.l('progressLabel', { name: model.displayName })}
          valueText={text.l('status.waitingRuntime', { percent: value ?? 0 })}
        />
      )
      break
    }
    case 'downloading':
      body = (
        <LocalModelProgress
          testId={`local-models-progress-${model.id}`}
          value={downloadPercent}
          label={text.l('progressLabel', { name: model.displayName })}
          valueText={progressText || text.l('status.downloading')}
        />
      )
      break
    case 'paused':
      body = (
        <LocalModelProgress
          testId={`local-models-progress-${model.id}`}
          value={downloadPercent}
          label={text.l('progressLabel', { name: model.displayName })}
          valueText={text.l('status.paused', { percent: downloadPercent ?? 0 })}
        />
      )
      break
    case 'verifying':
      body = download ? (
        <LocalModelProgress
          testId={`local-models-progress-${model.id}`}
          value={downloadPercent}
          label={text.l('progressLabel', { name: model.displayName })}
          valueText={`${text.l('status.verifying')} · ${downloadPercent ?? 0}%`}
        />
      ) : (
        <p className="text-sm text-text-secondary">{text.l('status.verifying')}</p>
      )
      break
    case 'downloaded':
      body = <p className="text-sm text-text-secondary">{text.l('status.downloaded')}</p>
      break
    case 'starting':
      body = (
        <p className="text-sm tabular-nums text-text-secondary">
          {loadingSeconds === null
            ? text.l('status.startingPlain')
            : text.l('status.starting', { seconds: loadingSeconds })}
        </p>
      )
      break
    case 'running':
      body = (
        <p className="flex items-center gap-1.5 text-sm text-text-primary" data-testid={`local-models-running-${model.id}`}>
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />
          <span className="min-w-0 truncate">
            {text.l('status.running', {
              backend: model.run ? backendLabel(snapshot.runtime, model.run.backend) : '',
              context: formatContext(model.run?.contextTokens ?? model.contextTokens),
            })}
          </span>
        </p>
      )
      break
    case 'stopping':
      body = <p className="text-sm text-text-secondary">{text.l('status.stopping')}</p>
      break
    case 'failed':
    case 'file-changed':
    case 'missing': {
      const action = model.error?.action ?? null
      const fallback =
        model.status === 'file-changed' ? (['relocate', 'verify'] as const) : model.status === 'missing' ? (['relocate'] as const) : []
      const recoveries = Array.from(new Set([...(action ? [action] : []), ...fallback]))
      body = (
        <AlertLine
          testId={`local-models-error-${model.id}`}
          actions={recoveries.map(item => (
            <Button
              key={item}
              size="sm"
              variant="outline"
              disabled={readOnly && item !== 'view-log' && item !== 'free-space'}
              data-testid={`local-models-recover-${item}-${model.id}`}
              onClick={() => void recovery(item)}
            >
              {text.l(`recovery.${item}`)}
            </Button>
          ))}
        >
          {(() => {
            const status =
              model.status === 'failed'
                ? text.l('status.failed')
                : text.l(`status.${model.status === 'missing' ? 'missing' : 'fileChanged'}`)
            return model.error
              ? text.l('status.withReason', { status, reason: text.t(modelErrorKey(model.error)) })
              : status
          })()}
          {model.error?.detail ? ` (${model.error.detail})` : ''}
        </AlertLine>
      )
      break
    }
  }
  const rowError = controller.errors[model.id]
  return (
    <div className="min-w-0 space-y-1" data-testid={`local-models-status-${model.id}`} data-status={model.status}>
      {body}
      <RegistrationLine model={model} controller={controller} text={text} readOnly={readOnly} />
      {rowError ? <AlertLine testId={`local-models-action-error-${model.id}`}>{text.errorText(rowError)}</AlertLine> : null}
    </div>
  )
}

function rowMenu(
  model: LocalModelView,
  props: LocalModelsTableProps,
  detailsOpen: boolean,
  toggleDetails: () => void
): ActionMenuItem[] {
  const { controller, text, readOnly, writeBlocked, onDownload, onDelete } = props
  const { actions } = controller
  const items: ActionMenuItem[] = []
  const downloadId = model.download?.downloadId
  const add = (item: ActionMenuItem) => items.push(item)
  const id = model.id
  if (model.status === 'not-downloaded')
    add({ label: text.l('action.download'), icon: Download, testId: `local-models-menu-download-${id}`, disabled: writeBlocked, onSelect: () => onDownload(id) })
  if (model.status === 'downloading' && downloadId)
    add({ label: text.l('action.pause'), icon: Pause, testId: `local-models-menu-pause-${id}`, disabled: readOnly, onSelect: () => void actions.pauseDownload(id, downloadId) })
  if (model.status === 'paused' && downloadId)
    add({ label: text.l('action.resume'), icon: Play, testId: `local-models-menu-resume-${id}`, disabled: readOnly, onSelect: () => void actions.resumeDownload(id, downloadId) })
  if (['downloading', 'paused', 'waiting-runtime'].includes(model.status) && downloadId)
    add({ label: text.l('action.cancel'), icon: X, testId: `local-models-menu-cancel-${id}`, disabled: readOnly, onSelect: () => void actions.cancelDownload(id, downloadId) })
  if (model.status === 'downloaded' || (model.status === 'failed' && model.files.length > 0 && model.files.every(file => file.present)))
    add({ label: text.l('action.start'), icon: Play, testId: `local-models-menu-start-${id}`, disabled: readOnly, onSelect: () => void actions.start(id) })
  if (model.status === 'starting' || model.status === 'running')
    add({ label: text.l('action.stop'), icon: Square, testId: `local-models-menu-stop-${id}`, onSelect: () => void actions.stop(id) })
  if (isDownloadedStatus(model.status)) {
    const state = controller.registration[id]
    const profile = controller.providerProfile(id)
    if (!profile?.isDefault)
      add({
        label: text.l('action.setDefault'),
        icon: Star,
        testId: `local-models-menu-default-${id}`,
        disabled: readOnly || state === 'conflict' || state === 'unsupported',
        onSelect: () => void actions.setDefault(id),
      })
  }
  if (model.status === 'file-changed' || model.status === 'missing') {
    add({ label: text.l('recovery.relocate'), icon: FileSearch, testId: `local-models-menu-relocate-${id}`, disabled: readOnly, onSelect: () => void actions.relocate(id) })
    add({ label: text.l('recovery.verify'), icon: ShieldCheck, testId: `local-models-menu-verify-${id}`, disabled: readOnly, onSelect: () => void actions.verify(id) })
  }
  if (model.status === 'failed' && model.error?.code === 'LOCAL_MODEL_CHECKSUM_MISMATCH')
    add({ label: text.l('recovery.redownload'), icon: RefreshCw, testId: `local-models-menu-redownload-${id}`, disabled: writeBlocked, onSelect: () => onDownload(id) })
  add({
    label: detailsOpen ? text.l('action.hideDetails') : text.l('action.details'),
    icon: Info,
    testId: `local-models-menu-details-${id}`,
    onSelect: toggleDetails,
  })
  if (model.files.some(file => file.present))
    add({ label: text.l('action.openContainingFolder'), icon: FolderOpen, testId: `local-models-menu-folder-${id}`, onSelect: () => void actions.openFolder('model', id) })
  if (model.status !== 'not-downloaded' || model.source !== 'catalog') {
    const blocked = ['downloading', 'verifying', 'starting', 'stopping'].includes(model.status)
    add({
      label: model.ownership === 'referenced' || model.status === 'missing' ? text.l('action.removeRecord') : text.l('action.delete'),
      icon: Trash2,
      testId: `local-models-menu-delete-${id}`,
      danger: true,
      disabled: readOnly || blocked,
      onSelect: () => onDelete(model),
    })
  }
  return items
}

export function LocalModelsTable(props: LocalModelsTableProps) {
  const { snapshot, text, controller } = props
  const [details, setDetails] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = (id: string, open?: boolean) =>
    setDetails(previous => {
      const next = new Set(previous)
      if (open ?? !next.has(id)) next.add(id)
      else next.delete(id)
      return next
    })
  if (snapshot.models.length === 0)
    return <p className="px-3 py-4 text-sm text-text-secondary">{text.l('empty')}</p>
  const topology = snapshot.recommendation?.topology.kind ?? null
  return (
    <table className="w-full table-fixed border-collapse text-left text-sm max-md:block" data-testid="local-models-table">
      <colgroup className="max-md:hidden">
        <col className="w-[26%]" />
        <col />
        <col className="w-60" />
        <col className="w-12" />
      </colgroup>
      <thead className="max-md:sr-only">
        <tr className="border-b border-border/60 text-xs text-text-secondary">
          <th scope="col" className="px-3 py-2 font-normal">{text.l('table.name')}</th>
          <th scope="col" className="px-3 py-2 font-normal">{text.l('table.description')}</th>
          <th scope="col" className="px-3 py-2 font-normal">{text.l('table.status')}</th>
          <th scope="col" className="px-3 py-2 font-normal"><span className="sr-only">{text.l('table.actions')}</span></th>
        </tr>
      </thead>
      <tbody className="max-md:block">
        {snapshot.models.map(model => {
          const open = details.has(model.id)
          const busy = BUSY_ACTIONS.some(action => controller.isPending(action, model.id))
          return (
            <Fragment key={model.id}>
              <tr
                data-testid={`local-models-row-${model.id}`}
                aria-busy={busy || undefined}
                className="border-b border-border/40 align-top max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-2 max-md:py-2"
              >
                <td className="px-3 py-3 max-md:col-start-1 max-md:px-0 max-md:py-1">
                  <p className="truncate font-medium text-text-primary" title={model.displayName}>
                    {model.displayName}
                  </p>
                  <p className="truncate font-mono text-xs text-text-secondary" title={model.id}>
                    {model.id}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    <PlanBadge model={model} text={text} />
                    {model.source !== 'catalog' ? (
                      <StatusChip variant="neutral" className="mt-1">
                        {text.l(`source.model.${model.source}`)}
                      </StatusChip>
                    ) : null}
                  </div>
                </td>
                <td className="px-3 py-3 max-md:col-span-2 max-md:row-start-2 max-md:px-0 max-md:py-1">
                  <DescriptionCell model={model} text={text} topology={topology} />
                </td>
                <td className="px-3 py-3 max-md:col-span-2 max-md:row-start-3 max-md:px-0 max-md:py-1">
                  <StatusCell {...props} model={model} onViewLog={() => toggle(model.id, true)} />
                </td>
                <td className="px-1 py-2 text-right max-md:col-start-2 max-md:row-start-1 max-md:px-0">
                  <ActionMenu
                    testId={`local-models-actions-${model.id}`}
                    ariaLabel={text.l('table.actionsFor', { name: model.displayName })}
                    placement="bottom-end"
                    disabled={busy}
                    triggerClassName="ml-auto flex size-7 shrink-0 items-center justify-center rounded-lg text-text-muted hover:bg-surface hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus max-md:size-11"
                    items={rowMenu(model, props, open, () => toggle(model.id))}
                  />
                </td>
              </tr>
              {open ? (
                <tr className="border-b border-border/40 max-md:block" data-testid={`local-models-details-row-${model.id}`}>
                  <td colSpan={4} className="px-3 pb-4 pt-1 max-md:block max-md:px-0">
                    <LocalModelDetails
                      model={model}
                      controller={controller}
                      text={text}
                      readOnly={props.readOnly}
                      topology={topology}
                    />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}
