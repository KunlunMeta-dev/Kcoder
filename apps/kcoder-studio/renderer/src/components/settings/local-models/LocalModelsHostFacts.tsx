import { useId, useState, type ReactNode } from 'react'
import {
  CircleGauge,
  Download,
  FolderInput,
  FolderOpen,
  Info,
  Microchip,
  PackageCheck,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  X,
} from 'lucide-react'
import { ActionMenu, type ActionMenuItem } from '@/components/common/ActionMenu'
import { Button } from '@/components/ui/button'
import { DisclosureSection } from '@/components/ui/disclosure-section'
import type { LocalModelsController } from '@/features/local-models/useLocalModels'
import type {
  LocalModelBackend,
  LocalModelHostFacts,
  LocalModelRuntimeState,
  LocalModelSettingsView,
  LocalModelsSnapshot,
} from '@/kcoder/localModels'
import { SettingsSelect } from '../SettingsSelect'
import { InputWithIcon, SectionHeader, SettingsGroup, SettingsRow, StatusChip } from '../settings-ui'
import { BackendDetailsDialog, BackendFacts } from './LocalModelsBackendFacts'
import { getBackendFacts } from './localModelsBackendDetection'
import { AlertLine, FactRow, LocalModelProgress, WarningLine } from './LocalModelsParts'
import {
  MAX_RUNTIME_MIRRORS,
  backendLabel,
  formatBytes,
  formatProgressBytes,
  formatRate,
  modelErrorKey,
  percent,
  readinessNote,
  recommendationSummary,
  requirementKey,
  validMirror,
  type LocalModelsText,
} from './localModelsFormat'

interface HostFactsProps {
  controller: LocalModelsController
  snapshot: LocalModelsSnapshot
  text: LocalModelsText
  readOnly: boolean
  onChangeLocation: () => void
  onDeleteResidue: (residue: { path: string; bytes: number }) => void
}

function memoryText(host: LocalModelHostFacts, text: LocalModelsText): string {
  const total = formatBytes(host.unifiedMemoryTotalBytes ?? host.memory.totalBytes)
  if (!total || host.memory.confidence === 'unknown') return text.l('host.unknown')
  return host.memory.confidence === 'estimated' ? `${total} · ${text.l('requirement.estimated')}` : total
}

function GpuRows({ host, text }: { host: LocalModelHostFacts; text: LocalModelsText }) {
  if (host.gpus.length === 0) return <span>{text.l('host.gpuUnknown')}</span>
  const counts = new Map<string, number>()
  for (const gpu of host.gpus) {
    const size = formatBytes(gpu.vramBytes)
    const label = [
      gpu.name,
      size && gpu.confidence !== 'unknown' ? size : text.l('host.unknown'),
      gpu.integrated ? text.l('host.integrated') : null,
      gpu.confidence === 'estimated' && size ? text.l('requirement.estimated') : null,
    ].filter(Boolean).join(' · ')
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1">
      {[...counts].map(([label, count], index) => (
        <li key={label} data-testid={`local-models-gpu-${index}`} className="inline-flex max-w-full flex-wrap items-center gap-1.5 break-words">
          <span>{label}</span>
          {count > 1 ? <StatusChip>×{count}</StatusChip> : null}
        </li>
      ))}
    </ul>
  )
}

/** One-line hardware recommendation; the per-row plan lives in each row's details. */
function RecommendationRow({ snapshot, text }: { snapshot: LocalModelsSnapshot; text: LocalModelsText }) {
  const summary = recommendationSummary(snapshot, text)
  if (!summary) return null
  const topology = snapshot.recommendation?.topology
  const estimated = topology && topology.confidence !== 'known'
  return (
    <FactRow testId="local-models-recommendation" label={text.l('host.recommendation')}>
      <span className="break-words font-medium">{summary}</span>
      <span className="block text-xs text-text-secondary">
        {estimated ? `${text.l('requirement.estimated')} · ` : ''}
        {text.l('plan.summary.estimate')}
      </span>
    </FactRow>
  )
}

function engineState(runtime: LocalModelRuntimeState, backend: LocalModelBackend | null) {
  if (!backend) return 'notInstalled' as const
  const build = runtime.options.find(option => option.backend === backend)?.build ?? runtime.build
  const install = runtime.installs.find(item => item.backend === backend && item.build === build)
  if (!install && runtime.installs.some(item => item.backend === backend)) return 'needsReinstall' as const
  if (!install || install.state === 'missing') return install ? ('needsReinstall' as const) : ('notInstalled' as const)
  if (install.state === 'corrupt') return 'needsReinstall' as const
  return 'installed' as const
}

function HostCard({ title, icon, actions, testId, children }: {
  title: string
  icon: ReactNode
  actions?: ReactNode
  testId: string
  children: ReactNode
}) {
  const headingId = useId()
  return (
    <SettingsGroup role="region" aria-labelledby={headingId} data-testid={testId}>
      <header className="studio-card-inset flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <SectionHeader id={headingId} icon={icon} title={title} className="min-w-0" />
        {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
      </header>
      <div className="studio-card-inset flex min-w-0 flex-1 flex-col gap-3">{children}</div>
    </SettingsGroup>
  )
}

function EngineCard({ controller, snapshot, text, readOnly }: Omit<HostFactsProps, 'onChangeLocation' | 'onDeleteResidue'>) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const { runtime } = snapshot
  const { actions, isPending, errors } = controller
  const facts = getBackendFacts(snapshot.host, runtime, text)
  const details = facts?.details
  const selected = runtime.selectedBackend ?? runtime.recommendedBackend
  const state = engineState(runtime, selected)
  const recommended = runtime.recommendedBackend
  const cudaInstall = recommended?.startsWith('cuda-') && engineState(runtime, recommended) !== 'installed' ? recommended : null
  const installTarget = cudaInstall ?? (state === 'notInstalled' ? selected : null)
  const modelActive = snapshot.models.some(model => ['starting', 'running', 'stopping'].includes(model.status))
  const activity = runtime.activity
  const selectedOption = runtime.options.find(option => option.backend === selected)
  const update = runtime.update?.backend === selected ? runtime.update : null
  const items: ActionMenuItem[] = runtime.options.map(option => {
    const installed = engineState(runtime, option.backend) === 'installed'
    const note = [
      option.recommended ? text.l('engine.recommended') : null,
      option.experimental ? text.l('engine.experimental') : null,
      readinessNote(option, text),
      option.requirement ? text.t(requirementKey(option.requirement)) : null,
    ]
      .filter(Boolean)
      .join(' · ')
    const name = note ? text.l('engine.optionWithNote', { label: option.label, note }) : option.label
    return {
      label: installed
        ? text.l('engine.use', { backend: name })
        : text.l('engine.install', { backend: name, size: formatBytes(option.totalBytes) ?? '' }),
      icon: installed ? Microchip : Download,
      testId: `local-models-engine-${installed ? 'select' : 'install'}-${option.backend}`,
      checked: option.backend === runtime.selectedBackend && installed,
      disabled: readOnly || activity !== null || (installed && option.backend === runtime.selectedBackend),
      onSelect: () => void (installed ? actions.selectRuntime(option.backend) : actions.installRuntime(option.backend)),
    }
  })
  if (selected && runtime.update !== undefined) {
    items.push({
      label: text.l('engine.checkUpdate'), icon: PackageCheck,
      testId: 'local-models-engine-check-update',
      disabled: readOnly || activity !== null || isPending('runtime-update-check', 'runtime'),
      onSelect: () => void actions.checkRuntimeUpdate(selected),
    })
    for (const install of runtime.installs) {
      if (install.backend !== selected || install.state !== 'ready' || !install.selectable || install.build === runtime.build) continue
      items.push({
        label: text.l('engine.useVersion', { build: install.build }), icon: Microchip,
        testId: `local-models-engine-use-version-${install.build}`,
        disabled: readOnly || activity !== null,
        onSelect: () => void actions.selectRuntimeVersion(selected, install.build),
      })
    }
  }
  if (activity)
    items.push({
      label: text.l('engine.cancelInstall'),
      icon: X,
      testId: 'local-models-engine-cancel',
      onSelect: () => void actions.cancelRuntimeInstall(activity.backend),
    })
  if (selected && state !== 'notInstalled')
    items.push({
      label: modelActive ? text.l('engine.removeBlocked') : text.l('engine.remove'),
      icon: Trash2,
      testId: 'local-models-engine-remove',
      danger: true,
      disabled: readOnly || modelActive || activity !== null,
      onSelect: () => void actions.removeRuntime(selected),
    })
  items.push(
    {
      label: text.l('action.openRuntimeFolder'),
      icon: FolderOpen,
      testId: 'local-models-engine-open-folder',
      onSelect: () => void actions.openFolder('runtimes'),
    },
    {
      label: text.l('action.refreshHardware'),
      icon: RefreshCw,
      testId: 'local-models-refresh-hardware',
      disabled: controller.isPending('hardware', 'host'),
      onSelect: () => void actions.refreshHardware(),
    }
  )
  const phaseText = activity
    ? [
        text.l(`engine.phase.${activity.phase}`, { backend: backendLabel(runtime, activity.backend) }),
        activity.totalBytes > 0
          ? text.l('progressBytes', formatProgressBytes(activity.receivedBytes, activity.totalBytes))
          : null,
        formatRate(activity.bytesPerSecond),
        activity.source ? text.l('progressSource', { source: activity.source }) : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  const runtimeError = errors.runtime
  return (
    <HostCard
      testId="local-models-engine"
      icon={<Microchip />}
      title={text.l('host.engine')}
      actions={
        <>
          {details?.length ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-haspopup="dialog"
              className="max-md:min-h-11"
              data-testid="local-models-backend-details-toggle"
              onClick={() => setDetailsOpen(true)}
            >
              <Info aria-hidden="true" />
              {text.l('backend.details')}
            </Button>
          ) : null}
          <ActionMenu
            testId="local-models-engine-actions"
            ariaLabel={text.l('engine.actions')}
            placement="bottom-end"
            items={items}
          />
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="local-models-engine-summary">
        {selected ? (
          <>
            <span className="text-base font-medium text-text-primary">{backendLabel(runtime, selected)}</span>
            <StatusChip variant={state === 'installed' ? 'success' : state === 'needsReinstall' ? 'destructive' : 'neutral'}>
              {text.l(`engine.state.${state}`)}
            </StatusChip>
            <span className="break-words font-mono text-sm text-text-secondary">llama.cpp {runtime.build}</span>
          </>
        ) : text.l('engine.none')}
      </div>
      {selectedOption?.requirement ? (
        <p className="text-xs text-text-secondary">{text.t(requirementKey(selectedOption.requirement))}</p>
      ) : null}
      {facts ? <BackendFacts facts={facts} /> : null}
      {detailsOpen && details?.length ? (
        <BackendDetailsDialog details={details} text={text} onClose={() => setDetailsOpen(false)} />
      ) : null}
      {activity ? (
        <LocalModelProgress
          testId="local-models-engine-progress"
          value={activity.phase === 'downloading' ? percent(activity.receivedBytes, activity.totalBytes) : null}
          label={text.l('engine.progressLabel')}
          valueText={phaseText}
        />
      ) : null}
      {runtime.warning ? (
        <WarningLine testId="local-models-engine-warning">
          {text.l(`engine.warning.${runtime.warning.code}`, { backend: backendLabel(runtime, runtime.warning.backend) })}
        </WarningLine>
      ) : null}
      {runtime.error ? (
        <AlertLine
          testId="local-models-engine-error"
          actions={
            selected ? (
              <Button
                size="sm"
                variant="outline"
                disabled={readOnly}
                pending={isPending('runtime-install', 'runtime')}
                data-testid="local-models-engine-retry"
                onClick={() => void actions.installRuntime(selected)}
              >
                {text.l('action.retry')}
              </Button>
            ) : null
          }
        >
          {text.t(modelErrorKey(runtime.error))}
          {runtime.error.detail ? ` (${runtime.error.detail})` : ''}
        </AlertLine>
      ) : null}
      {runtimeError ? <AlertLine testId="local-models-engine-action-error">{text.errorText(runtimeError)}</AlertLine> : null}
      {update && !activity ? (
        update.available ? (
          <Button size="sm" variant="outline" className="self-start" disabled={readOnly}
            pending={isPending('runtime-install', 'runtime')} data-testid="local-models-engine-install-update"
            onClick={() => void actions.installRuntime(update.backend, update.build)}>
            <Download aria-hidden="true" />
            {text.l('engine.installUpdate', { version: update.semver, build: update.build, size: formatBytes(update.totalBytes) ?? '' })}
          </Button>
        ) : (
          <p className="text-xs text-text-secondary" role="status" data-testid="local-models-engine-up-to-date">
            {text.l('engine.stableCurrent', { version: update.semver, build: update.build })}
          </p>
        )
      ) : null}
      {installTarget && !activity && !runtime.error ? (
        <div className="mt-auto pt-2">
          <Button
            size="sm"
            variant="outline"
            className="h-auto min-h-[var(--control-height-md)] max-w-full whitespace-normal max-md:min-h-11"
            disabled={readOnly}
            pending={isPending('runtime-install', 'runtime')}
            data-testid="local-models-engine-install"
            onClick={() => void actions.installRuntime(installTarget)}
          >
            <Download aria-hidden="true" />
            {text.l('engine.installSelected', { backend: backendLabel(runtime, installTarget) })}
          </Button>
        </div>
      ) : null}
    </HostCard>
  )
}

function ModelDirectoryIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 18V7a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      <path d="m12 9.5 3.5 2v4l-3.5 2-3.5-2v-4l3.5-2Z M8.5 11.5l3.5 2 3.5-2M12 13.5v4" />
    </svg>
  )
}

function DirectoryCard({
  controller,
  settings,
  text,
  readOnly,
  onChangeLocation,
  onDeleteResidue,
}: {
  controller: LocalModelsController
  settings: LocalModelSettingsView
  text: LocalModelsText
  readOnly: boolean
  onChangeLocation: () => void
  onDeleteResidue: HostFactsProps['onDeleteResidue']
}) {
  const directory = settings.modelsDirectory
  const usage = text.l('directory.usage', {
    used: formatBytes(directory.usedBytes) ?? '0 B',
    free: formatBytes(directory.freeBytes) ?? text.l('host.unknown'),
  })
  const directoryError = controller.errors.directory
  return (
    <HostCard testId="local-models-directory" icon={<ModelDirectoryIcon />} title={text.l('host.directory')}>
      <p className="select-all break-words font-mono text-base font-medium text-text-primary" title={directory.path} data-testid="local-models-directory-path">
        {directory.path}
      </p>
      <p className="text-sm text-text-secondary">
        {usage}
        {settings.runtimeCacheBytes > 0
          ? ` · ${text.l('directory.runtimeCache', { size: formatBytes(settings.runtimeCacheBytes) })}`
          : ''}
      </p>
      {directory.locked ? <WarningLine testId="local-models-directory-locked">{text.l('directory.locked')}</WarningLine> : null}
      {directory.writable === false ? (
        <WarningLine testId="local-models-directory-unwritable">{text.l('directory.unwritable')}</WarningLine>
      ) : null}
      {directory.pathTooLong ? <WarningLine>{text.l('directory.pathTooLong')}</WarningLine> : null}
      {directory.outsideDefault ? (
        <p className="text-sm text-text-secondary" data-testid="local-models-directory-outside">
          {text.l('directory.outsideDefault')}
        </p>
      ) : null}
      {directory.residue ? (
        <WarningLine testId="local-models-directory-residue">
          {text.l('directory.residue', {
            path: directory.residue.path,
            size: formatBytes(directory.residue.bytes) ?? '0 B',
          })}{' '}
          <Button
            size="sm"
            variant="link"
            className="h-auto px-0"
            disabled={readOnly}
            data-testid="local-models-directory-residue-delete"
            onClick={() => directory.residue && onDeleteResidue(directory.residue)}
          >
            {text.l('directory.deleteResidue')}
          </Button>
        </WarningLine>
      ) : null}
      {directoryError ? <AlertLine testId="local-models-directory-error">{text.errorText(directoryError)}</AlertLine> : null}
      <div className="mt-auto flex flex-wrap items-center gap-2 pt-2">
        <Button
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          data-testid="local-models-directory-open"
          pending={controller.isPending('open-folder', 'directory')}
          onClick={() => void controller.actions.openFolder('models')}
        >
          <FolderOpen aria-hidden="true" />
          {text.l('action.openFolder')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          data-testid="local-models-directory-change"
          disabled={readOnly}
          title={readOnly ? text.l('readOnly.locked') : undefined}
          onClick={onChangeLocation}
        >
          <FolderInput aria-hidden="true" />
          {text.l('action.changeLocation')}
        </Button>
      </div>
    </HostCard>
  )
}

function MirrorsEditor({
  controller,
  settings,
  text,
  readOnly,
}: {
  controller: LocalModelsController
  settings: LocalModelSettingsView
  text: LocalModelsText
  readOnly: boolean
}) {
  const [draft, setDraft] = useState<string[] | null>(null)
  const values = draft ?? settings.runtimeMirrors
  const cleaned = values.map(value => value.trim()).filter(Boolean)
  const invalid = values.map(value => value.trim() !== '' && !validMirror(value))
  const duplicate = new Set(cleaned).size !== cleaned.length
  const canSave = draft !== null && !invalid.some(Boolean) && !duplicate && cleaned.length <= MAX_RUNTIME_MIRRORS
  const save = async () => {
    if (!canSave) return
    const saved = await controller.actions.updateSettings({ runtimeMirrors: cleaned })
    if (saved) setDraft(null)
  }
  return (
    <fieldset className="space-y-2" data-testid="local-models-mirrors">
      <legend className="text-sm text-text-primary">{text.l('mirrors.title')}</legend>
      <p className="text-xs text-text-secondary">{text.l('mirrors.help')}</p>
      {values.map((value, index) => (
        <div key={index} className="flex items-center gap-2">
          <label className="min-w-0 flex-1">
            <span className="sr-only">{text.l('mirrors.entry', { index: index + 1 })}</span>
            <InputWithIcon
              icon={<Server className="size-4" />}
              textSize="sm"
              value={value}
              disabled={readOnly}
              aria-invalid={invalid[index] || undefined}
              aria-describedby={invalid[index] ? `local-models-mirror-error-${index}` : undefined}
              data-testid={`local-models-mirror-${index}`}
              placeholder="https://mirror.example/llama.cpp"
              onChange={event => {
                const next = [...values]
                next[index] = event.target.value
                setDraft(next)
              }}
            />
          </label>
          <Button
            variant="ghost"
            size="icon"
            aria-label={text.l('mirrors.remove', { index: index + 1 })}
            title={text.l('mirrors.remove', { index: index + 1 })}
            disabled={readOnly}
            className="max-md:min-h-11 max-md:min-w-11"
            data-testid={`local-models-mirror-remove-${index}`}
            onClick={() => setDraft(values.filter((_, position) => position !== index))}
          >
            <X aria-hidden="true" />
          </Button>
          {invalid[index] ? (
            <span id={`local-models-mirror-error-${index}`} className="sr-only">
              {text.l('mirrors.invalid')}
            </span>
          ) : null}
        </div>
      ))}
      {invalid.some(Boolean) ? <p className="text-xs text-destructive">{text.l('mirrors.invalid')}</p> : null}
      {duplicate ? <p className="text-xs text-destructive">{text.l('mirrors.duplicate')}</p> : null}
      <div className="flex flex-wrap gap-1.5">
        <Button
          size="sm"
          variant="outline"
          disabled={readOnly || values.length >= MAX_RUNTIME_MIRRORS}
          data-testid="local-models-mirror-add"
          onClick={() => setDraft([...values, ''])}
        >
          <Plus aria-hidden="true" />
          {text.l('mirrors.add')}
        </Button>
        <Button
          size="sm"
          disabled={readOnly || !canSave}
          pending={controller.isPending('settings', 'settings')}
          data-testid="local-models-mirror-save"
          onClick={() => void save()}
        >
          {text.l('action.save')}
        </Button>
        {draft !== null ? (
          <Button size="sm" variant="ghost" data-testid="local-models-mirror-reset" onClick={() => setDraft(null)}>
            {text.l('action.discard')}
          </Button>
        ) : null}
      </div>
    </fieldset>
  )
}

const IDLE_OPTIONS = [0, 5, 15, 30, 60] as const
const SOURCE_OPTIONS = ['auto', 'huggingface', 'modelscope'] as const

function AdvancedSettings({
  controller,
  settings,
  text,
  readOnly,
}: {
  controller: LocalModelsController
  settings: LocalModelSettingsView
  text: LocalModelsText
  readOnly: boolean
}) {
  const settingsError = controller.errors.settings
  const pending = controller.isPending('settings', 'settings')
  return (
    <DisclosureSection testId="local-models-advanced" title={text.l('advanced.title')} icon={<CircleGauge />} tone="neutral">
      <div className="space-y-4 border-t border-border/60 pt-4">
        <SettingsGroup>
          <SettingsRow
            label={text.l('advanced.idleUnload')}
            control={
              <SettingsSelect
                aria-label={text.l('advanced.idleUnload')}
                value={String(settings.idleUnloadMinutes)}
                disabled={readOnly || pending}
                data-testid="local-models-idle-unload"
                onChange={event =>
                  void controller.actions.updateSettings({
                    idleUnloadMinutes: Number(event.target.value) as LocalModelSettingsView['idleUnloadMinutes'],
                  })
                }
              >
                {IDLE_OPTIONS.map(minutes => (
                  <option key={minutes} value={minutes}>
                    {minutes === 0 ? text.l('advanced.idleOff') : text.l('advanced.idleMinutes', { n: minutes })}
                  </option>
                ))}
              </SettingsSelect>
            }
          />
          <SettingsRow
            label={text.l('advanced.downloadSource')}
            description={settings.downloadSource === 'auto' ? text.l('source.autoOrder') : undefined}
            control={
              <SettingsSelect
                aria-label={text.l('advanced.downloadSource')}
                value={settings.downloadSource}
                disabled={readOnly || pending}
                data-testid="local-models-download-source"
                onChange={event =>
                  void controller.actions.updateSettings({
                    downloadSource: event.target.value as LocalModelSettingsView['downloadSource'],
                  })
                }
              >
                {SOURCE_OPTIONS.map(source => (
                  <option key={source} value={source}>
                    {text.l(`source.${source}`)}
                  </option>
                ))}
              </SettingsSelect>
            }
          />
        </SettingsGroup>
        <MirrorsEditor controller={controller} settings={settings} text={text} readOnly={readOnly} />
        {settingsError ? <AlertLine testId="local-models-settings-error">{text.errorText(settingsError)}</AlertLine> : null}
      </div>
    </DisclosureSection>
  )
}

export function LocalModelsHostFacts(props: HostFactsProps) {
  const { snapshot, text, controller, readOnly } = props
  const host = snapshot.host
  const unifiedMemory = (host?.memoryArchitecture ?? snapshot.recommendation?.topology.kind) === 'unified'
  const hostError = controller.errors.host
  return (
    <div className="space-y-3">
      <dl className="divide-y divide-border/60" data-testid="local-models-host">
        <FactRow testId="local-models-system" label={text.l('host.system')}>
          {host ? `${host.osLabel}, ${host.arch}` : text.l('host.unknown')}
        </FactRow>
        <FactRow testId="local-models-cpu" label={text.l('host.cpu')}>
          {host?.cpu ? (
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="break-words">{host.cpu.model ?? text.l('host.unknown')}</span>
              <StatusChip data-testid="local-models-cpu-threads">
                {text.l('host.cpuThreads', { count: host.cpu.logicalProcessors })}
              </StatusChip>
            </span>
          ) : text.l('host.unknown')}
        </FactRow>
        <FactRow testId="local-models-memory" label={text.l(unifiedMemory ? 'host.unifiedMemory' : 'host.systemMemory')}>
          {host ? memoryText(host, text) : text.l('host.unknown')}
        </FactRow>
        <FactRow testId="local-models-vram" label={text.l(unifiedMemory ? 'host.gpuSharedMemory' : 'host.vram')}>
          {host ? <GpuRows host={host} text={text} /> : text.l('host.unknown')}
        </FactRow>
        <RecommendationRow snapshot={snapshot} text={text} />
      </dl>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,25rem),1fr))] gap-4" data-testid="local-models-configuration">
        <EngineCard controller={controller} snapshot={snapshot} text={text} readOnly={readOnly} />
        <DirectoryCard
          controller={controller}
          settings={snapshot.settings}
          text={text}
          readOnly={readOnly}
          onChangeLocation={props.onChangeLocation}
          onDeleteResidue={props.onDeleteResidue}
        />
      </div>
      {hostError ? <AlertLine testId="local-models-host-error">{text.errorText(hostError)}</AlertLine> : null}
      <AdvancedSettings controller={controller} settings={snapshot.settings} text={text} readOnly={readOnly} />
    </div>
  )
}
