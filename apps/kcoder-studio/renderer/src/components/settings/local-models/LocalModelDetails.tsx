import { useEffect, useState } from 'react'
import { Cpu, FolderOpen, Gauge, Gpu, ListEnd, MemoryStick, RefreshCw, ScanText, SquareFunction } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import type { LocalModelsController } from '@/features/local-models/useLocalModels'
import {
  LOCAL_PROVIDER_ID,
  type LocalModelDiagnostics,
  type LocalModelLaunchOptions,
  type LocalModelTopologyKind,
  type LocalModelView,
} from '@/kcoder/localModels'
import { IconSelect, InputWithIcon } from '../settings-ui'
import { AlertLine } from './LocalModelsParts'
import { formatBytes, formatContext, placementLabel, planLine, validLimits, type LocalModelsText } from './localModelsFormat'

const DEFAULT_LAUNCH_OPTIONS: LocalModelLaunchOptions = {
  threads: null, gpuLayers: null, nCpuMoe: null, fit: null, flashAttn: null,
}
const SPECULATIVE_MODES = ['none', 'ngram-simple', 'draft-mtp'] as const

function validOptionalInteger(value: number | null, min: number, max: number) {
  return value === null || (Number.isInteger(value) && value >= min && value <= max)
}

function SpecEditor({
  model,
  controller,
  text,
  readOnly,
  onSaved,
}: {
  model: LocalModelView
  controller: LocalModelsController
  text: LocalModelsText
  readOnly: boolean
  onSaved: () => void
}) {
  const savedValues = {
    contextTokens: model.contextTokens,
    maxOutputTokens: model.maxOutputTokens,
    capabilities: model.capabilities,
    automaticContext: model.automaticContext === true,
    launchOptions: model.launchOptions ?? DEFAULT_LAUNCH_OPTIONS,
  }
  const [draft, setDraft] = useState<typeof savedValues | null>(null)
  const values = draft ?? savedValues
  const hasMmproj = model.files.some(file => file.role === 'mmproj')
  const valid = validLimits(values.contextTokens, values.maxOutputTokens)
  const launch = values.launchOptions
  const launchValid = validOptionalInteger(launch.threads, 1, 1024) && validOptionalInteger(launch.nCpuMoe, 0, 4096) &&
    (typeof launch.gpuLayers !== 'number' || validOptionalInteger(launch.gpuLayers, 0, 4096))
  const update = (patch: Partial<typeof values>) => setDraft({ ...values, ...patch })
  const updateLaunch = (patch: Partial<LocalModelLaunchOptions>) => update({ launchOptions: { ...launch, ...patch } })
  const gpuMode = typeof launch.gpuLayers === 'number' ? 'count' : launch.gpuLayers ?? ''
  const suggested = model.suggestedContextTokens ?? null
  const [saving, setSaving] = useState(false)
  const save = async (restart = false) => {
    if (!draft || !valid || !launchValid || saving) return
    setSaving(true)
    try {
      const saved = await controller.actions.updateModel(model.id, draft, restart)
      if (saved) {
        setDraft(null)
        onSaved()
      }
    } finally { setSaving(false) }
  }
  return (
    <fieldset disabled={readOnly || saving} className="space-y-3" data-testid={`local-models-spec-${model.id}`}>
      <legend className="text-sm font-medium text-text-primary">{text.l('details.limits')}</legend>
      <label className="checkbox-option text-sm">
        <Checkbox checked={values.automaticContext} data-testid={`local-models-context-auto-${model.id}`}
          onChange={event => update({ automaticContext: event.target.checked })} />
        {text.l('form.useAutomaticContext')}
      </label>
      <div className="grid gap-3 md:grid-cols-2">
        {(['contextTokens', 'maxOutputTokens'] as const).map(field => (
          <label key={field} className="text-sm">
            {text.l(`form.${field}`)}
            <InputWithIcon
              icon={field === 'contextTokens' ? <ScanText className="size-4" /> : <ListEnd className="size-4" />}
              textSize="sm"
              type="number"
              min={field === 'contextTokens' ? 1024 : 1}
              disabled={readOnly || (field === 'contextTokens' && values.automaticContext)}
              aria-invalid={!valid || undefined}
              data-testid={`local-models-spec-${field}-${model.id}`}
              value={values[field] > 0 ? values[field] : ''}
              onChange={event => update({ [field]: Number(event.target.value) })}
            />
          </label>
        ))}
      </div>
      {suggested !== null ? (
        <div className="flex flex-wrap items-center gap-2" data-testid={`local-models-context-suggestion-${model.id}`}>
          <p className="text-xs text-text-secondary">{text.l('form.contextSuggestion', { context: formatContext(suggested) })}</p>
          <Button size="sm" variant="outline" disabled={readOnly || (values.contextTokens === suggested && !values.automaticContext)}
            onClick={() => update({ automaticContext: false, contextTokens: suggested, maxOutputTokens: Math.min(values.maxOutputTokens, suggested - 1) })}>
            {text.l('form.useContextSuggestion')}
          </Button>
        </div>
      ) : null}
      {!valid ? <p className="text-xs text-destructive">{text.l('form.limitsInvalid')}</p> : null}
      <div className="flex flex-wrap gap-2">
        {(['vision', 'reasoning', 'structured_output'] as const).map(capability => (
          <label key={capability} className="checkbox-option text-sm">
            <Checkbox
              checked={values.capabilities[capability]}
              disabled={readOnly || (capability === 'vision' && !hasMmproj)}
              data-testid={`local-models-spec-capability-${capability}-${model.id}`}
              onChange={event => update({ capabilities: { ...values.capabilities, [capability]: event.target.checked } })}
            />
            {text.l(`capability.${capability}`)}
          </label>
        ))}
      </div>
      {!hasMmproj ? <p className="text-xs text-text-secondary">{text.l('form.visionNeedsMmproj')}</p> : null}
      <details className="space-y-2" data-testid={`local-models-launch-options-${model.id}`}>
        <summary className="cursor-pointer text-sm font-medium text-text-primary">{text.l('details.launchEditor')}</summary>
        <div className="grid gap-3 md:grid-cols-2">
          {(['threads', 'nCpuMoe'] as const).map(key => (
            <label className="text-sm" key={key}>
              {text.l(`launch.${key}`)}
              <InputWithIcon icon={<Cpu className="size-4" />} textSize="sm" type="number"
                min={key === 'threads' ? 1 : 0} max={key === 'threads' ? 1024 : 4096}
                placeholder={text.l('launch.default')} value={launch[key] ?? ''}
                data-testid={`local-models-launch-${key}-${model.id}`}
                onChange={event => updateLaunch({ [key]: event.target.value === '' ? null : Number(event.target.value) })} />
            </label>
          ))}
          <label className="text-sm">
            {text.l('launch.gpuLayers')}
            <IconSelect icon={<Gpu className="size-4" />} textSize="sm" value={gpuMode}
              data-testid={`local-models-launch-gpuLayers-${model.id}`}
              onChange={event => {
                const mode = event.target.value
                updateLaunch({ gpuLayers: mode === 'count' ? 0 : mode === 'auto' || mode === 'all' ? mode : null })
              }}>
              <option value="">{text.l('launch.default')}</option>
              <option value="auto">{text.l('launch.auto')}</option>
              <option value="all">{text.l('launch.allLayers')}</option>
              <option value="count">{text.l('launch.layerCount')}</option>
            </IconSelect>
          </label>
          {typeof launch.gpuLayers === 'number' ? (
            <label className="text-sm">
              {text.l('launch.layerCount')}
              <InputWithIcon icon={<Gpu className="size-4" />} textSize="sm" type="number" min={0} max={4096}
                data-testid={`local-models-launch-layerCount-${model.id}`} value={launch.gpuLayers}
                onChange={event => updateLaunch({ gpuLayers: Number(event.target.value) })} />
            </label>
          ) : null}
          {(['fit', 'flashAttn'] as const).map(key => (
            <label className="text-sm" key={key}>
              {text.l(`launch.${key}`)}
              <IconSelect icon={key === 'fit' ? <MemoryStick className="size-4" /> : <Gauge className="size-4" />} textSize="sm" value={launch[key] ?? ''}
                data-testid={`local-models-launch-${key}-${model.id}`}
                onChange={event => {
                  const value = event.target.value
                  if (key === 'flashAttn' && value === 'auto') updateLaunch({ flashAttn: 'auto' })
                  else if (value === 'on' || value === 'off' || value === '') updateLaunch({ [key]: value || null })
                }}>
                <option value="">{text.l('launch.default')}</option>
                {key === 'flashAttn' ? <option value="auto">{text.l('launch.auto')}</option> : null}
                <option value="on">{text.l('launch.on')}</option>
                <option value="off">{text.l('launch.off')}</option>
              </IconSelect>
            </label>
          ))}
          <label className="text-sm">
            {text.l('launch.speculativeDecoding')}
            <IconSelect icon={<SquareFunction className="size-4" />} textSize="sm"
              value={launch.speculativeDecoding ?? 'none'}
              aria-describedby={`local-models-speculative-help-${model.id}`}
              data-testid={`local-models-launch-speculativeDecoding-${model.id}`}
              onChange={event => {
                const mode = SPECULATIVE_MODES.find(value => value === event.target.value)
                if (mode) updateLaunch({ speculativeDecoding: mode })
              }}>
              {SPECULATIVE_MODES.map(mode => <option key={mode} value={mode}>{text.l(`launch.speculativeMode.${mode}`)}</option>)}
            </IconSelect>
          </label>
        </div>
        <p id={`local-models-speculative-help-${model.id}`} className="text-xs text-text-secondary">
          {text.l('launch.speculativeHint')}
        </p>
        {!launchValid ? <p className="text-xs text-destructive">{text.l('launch.invalid')}</p> : null}
      </details>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!draft || !valid || !launchValid} pending={saving}
          data-testid={`local-models-spec-save-${model.id}`} onClick={() => void save()}>
          {text.l('action.save')}
        </Button>
        <Button size="sm" variant="outline" disabled={!draft || !valid || !launchValid} pending={saving}
          data-testid={`local-models-spec-save-restart-${model.id}`} onClick={() => void save(true)}>
          {text.l('action.saveRestart')}
        </Button>
      </div>
    </fieldset>
  )
}

/** Progressive disclosure of the estimated fit on the selected device. */
function PlanFacts({ model, text, topology }: { model: LocalModelView; text: LocalModelsText; topology: LocalModelTopologyKind | null }) {
  const plan = model.plan
  if (plan.badge === 'unknown') return null
  const rows: Array<[string, string]> = [[text.l('plan.details.placement'), placementLabel(plan, topology, text)]]
  if (plan.placement !== 'none') {
    if (plan.speed) rows.push([text.l('plan.details.speed'), text.l(`plan.speed.${plan.speed}`)])
    if (plan.contextTokens) rows.push([text.l('plan.details.context'), formatContext(plan.contextTokens)])
    if (plan.gpuBytes > 0) rows.push([text.l(topology === 'unified' ? 'plan.details.unified' : 'plan.details.gpu'), formatBytes(plan.gpuBytes) ?? '—'])
    if (plan.ramBytes > 0) rows.push([text.l('plan.details.ram'), formatBytes(plan.ramBytes) ?? '—'])
    const layers =
      plan.gpuLayers === 'auto'
        ? text.l('plan.details.autoLayers')
        : plan.gpuLayers === 'all'
          ? text.l('plan.details.allLayers')
          : String(plan.gpuLayers)
    rows.push([text.l('plan.details.gpuLayers'), layers])
    if (plan.nCpuMoe !== null) rows.push([text.l('plan.details.nCpuMoe'), String(plan.nCpuMoe)])
  } else if (plan.shortfallBytes !== null) {
    rows.push([text.l('plan.details.shortfall'), planLine(plan, topology, text) ?? '—'])
  }
  rows.push([text.l('plan.details.confidence'), text.l(`plan.confidence.${plan.confidence}`)])
  rows.push([
    text.l('plan.details.layout'),
    plan.layoutSource === 'measured' ? text.l('plan.details.layoutMeasured') : text.l('plan.details.layoutEstimated'),
  ])
  return (
    <section className="space-y-1" aria-label={text.l('plan.details.title')} data-testid={`local-models-plan-${model.id}`}>
      <h4 className="text-sm font-medium text-text-primary">{text.l('plan.details.title')}</h4>
      <dl className="grid grid-cols-[minmax(6rem,12rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs max-sm:grid-cols-1">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-text-secondary">{label}</dt>
            <dd className="break-words tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-text-secondary">{text.l('plan.summary.estimate')}</p>
    </section>
  )
}

export function LocalModelDetails({
  model,
  controller,
  text,
  readOnly,
  topology = null,
}: {
  model: LocalModelView
  controller: LocalModelsController
  text: LocalModelsText
  readOnly: boolean
  topology?: LocalModelTopologyKind | null
}) {
  const [diagnostics, setDiagnostics] = useState<LocalModelDiagnostics | null>(null)
  const [reads, setReads] = useState(0)
  const { actions } = controller
  useEffect(() => {
    let active = true
    void Promise.resolve().then(async () => {
      if (!active) return
      const next = await actions.diagnostics(model.id)
      if (active && next && next.modelId === model.id) setDiagnostics(next)
    })
    return () => {
      active = false
    }
  }, [actions, model.id, reads])
  const diagnosticsError = controller.errors[`${model.id}:diagnostics`]
  const editable = model.ownership !== null && model.status !== 'verifying'
  return (
    <div className="space-y-4 rounded-xl bg-surface/40 p-4" data-testid={`local-models-details-${model.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-sm text-text-primary">
          <Switch
            size="sm"
            checked={model.capabilities.tools}
            disabled={readOnly || controller.isPending('update', model.id)}
            aria-describedby={`local-models-tools-help-${model.id}`}
            data-testid={`local-models-tools-toggle-${model.id}`}
            onCheckedChange={checked =>
              void actions.updateModel(model.id, { capabilities: { ...model.capabilities, tools: checked } })
            }
          />
          {text.l('details.enableTools')}
        </label>
        <Button
          size="sm"
          variant="outline"
          data-testid={`local-models-open-logs-${model.id}`}
          onClick={() => void actions.openFolder('logs')}
        >
          <FolderOpen aria-hidden="true" />
          {text.l('action.openLogs')}
        </Button>
      </div>
      <p id={`local-models-tools-help-${model.id}`} className="text-xs text-text-secondary">
        {model.toolsVerified ? text.l('details.toolsVerified') : text.l('details.toolsUnverified')}{' '}
        {text.l('details.toolProfileHint')} {text.l('details.queueNote')}
      </p>
      <dl className="grid grid-cols-[minmax(6rem,9rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs max-sm:grid-cols-1">
        <dt className="text-text-secondary">{text.l('details.provider')}</dt>
        <dd className="break-all font-mono">{`${LOCAL_PROVIDER_ID} · ${model.id}`}</dd>
        {model.origin ? (
          <>
            <dt className="text-text-secondary">{text.l('details.origin')}</dt>
            <dd className="break-all font-mono">{model.origin}</dd>
          </>
        ) : null}
        {model.files.map(file => (
          <div key={`${file.role}-${file.name}`} className="contents">
            <dt className="text-text-secondary">{text.l(`details.file.${file.role}`)}</dt>
            <dd className="break-all font-mono" title={file.path ?? undefined}>
              {file.path ?? file.name} · {formatBytes(file.size)}
              {file.present ? '' : ` · ${text.l('details.fileMissing')}`}
            </dd>
          </div>
        ))}
      </dl>
      <PlanFacts model={model} text={text} topology={topology} />
      {editable ? <SpecEditor model={model} controller={controller} text={text} readOnly={readOnly} onSaved={() => setReads(value => value + 1)} /> : null}
      <section className="space-y-2" aria-label={text.l('details.diagnostics')}>
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-medium text-text-primary">{text.l('details.diagnostics')}</h4>
          <Button
            size="sm"
            variant="ghost"
            pending={controller.isPending('diagnostics', `${model.id}:diagnostics`)}
            data-testid={`local-models-diagnostics-refresh-${model.id}`}
            onClick={() => setReads(value => value + 1)}
          >
            <RefreshCw aria-hidden="true" />
            {text.l('action.refresh')}
          </Button>
        </div>
        {diagnosticsError ? <AlertLine>{text.errorText(diagnosticsError)}</AlertLine> : null}
        {model.run?.speculativeDecoding ? (
          <p className="text-xs text-text-secondary">
            {text.l('details.runningSpeculativeMode', { mode: text.l(`launch.speculativeMode.${model.run.speculativeDecoding}`) })}
          </p>
        ) : null}
        {diagnostics ? (
          <div className="space-y-2 text-xs">
            {diagnostics.draftAcceptance ? (
              <p className="text-text-secondary">{text.l('details.draftAcceptance', diagnostics.draftAcceptance)}</p>
            ) : null}
            <p className="text-text-secondary">{text.l('details.launchArgs')}</p>
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-background p-2 font-mono text-code">
              {diagnostics.launchArgs?.join(' ') ?? text.l('details.none')}
            </pre>
            {diagnostics.lastExit ? (
              <p className="text-text-secondary">
                {text.l('details.lastExit', {
                  code: diagnostics.lastExit.code ?? '—',
                  signal: diagnostics.lastExit.signal ?? '—',
                  at: diagnostics.lastExit.at,
                })}
              </p>
            ) : null}
            {diagnostics.devices?.length ? (
              <ul className="space-y-0.5 text-text-secondary">
                {diagnostics.devices.map(device => (
                  <li key={device.name} className="break-words">
                    {device.name} · {device.description}
                    {device.totalBytes !== null ? ` · ${formatBytes(device.totalBytes)}` : ''}
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="text-text-secondary">{text.l('details.logTail')}</p>
            <pre
              className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-background p-2 font-mono text-code"
              data-testid={`local-models-log-${model.id}`}
            >
              {diagnostics.logTail.length ? diagnostics.logTail.join('\n') : text.l('details.none')}
            </pre>
          </div>
        ) : null}
      </section>
    </div>
  )
}
