import { useState, type FormEvent } from 'react'
import { FileUp, Link, ListEnd, ScanText, Tag } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { ModalDialog } from '@/components/ui/modal-dialog'
import type { LocalModelsController } from '@/features/local-models/useLocalModels'
import type {
  LocalModelCapabilities,
  LocalModelCustomResolution,
  LocalModelImportPreview,
  LocalModelView,
} from '@/kcoder/localModels'
import { IconSelect, InputWithIcon } from '../settings-ui'
import { AlertLine, WarningLine } from './LocalModelsParts'
import { formatBytes, validLimits, type LocalModelsText } from './localModelsFormat'

const MODEL_ID = /^[A-Za-z0-9._-]{1,96}$/
const DEFAULT_CONTEXT = 32768
const DEFAULT_MAX_OUTPUT = 8192

interface Spec {
  modelId: string
  contextTokens: number
  maxOutputTokens: number
  capabilities: LocalModelCapabilities
}

/** Text on; tools, reasoning and structured output stay off until the user opts in. */
function conservative(vision: boolean): LocalModelCapabilities {
  return { text: true, tools: false, vision, reasoning: false, structured_output: false }
}

function suggestedId(fileName: string): string {
  return fileName
    .replace(/\.gguf$/i, '')
    .replace(/-\d{5}-of-\d{5}$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96)
}

function specProblem(spec: Spec, existing: readonly string[], text: LocalModelsText, allowAutomaticContext = false): string | null {
  if (!MODEL_ID.test(spec.modelId)) return text.l('form.idInvalid')
  if (existing.includes(spec.modelId)) return text.l('form.idExists')
  const context = allowAutomaticContext && spec.contextTokens === 0 ? DEFAULT_CONTEXT : spec.contextTokens
  if (!validLimits(context, spec.maxOutputTokens)) return text.l('form.limitsInvalid')
  return null
}

/** Fields shared by custom downloads and local imports, modelled on the Provider editor. */
function SpecFields({
  spec,
  onChange,
  text,
  visionAvailable,
  toolsSuggested,
  testId,
  allowAutomaticContext = false,
  onContextChange,
}: {
  spec: Spec
  onChange: (spec: Spec) => void
  text: LocalModelsText
  visionAvailable: boolean
  toolsSuggested: boolean
  testId: string
  allowAutomaticContext?: boolean
  onContextChange?: () => void
}) {
  return (
    <div className="space-y-3" data-testid={testId}>
      <label className="block text-sm">
        {text.l('form.modelId')}
        <InputWithIcon
          icon={<Tag className="size-4" />}
          textSize="sm"
          value={spec.modelId}
          maxLength={96}
          data-testid={`${testId}-id`}
          aria-describedby={`${testId}-id-help`}
          onChange={event => onChange({ ...spec, modelId: event.target.value })}
        />
        <span id={`${testId}-id-help`} className="mt-1 block text-xs text-text-secondary">
          {text.l('form.modelIdHelp')}
        </span>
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
              data-testid={`${testId}-${field}`}
              placeholder={field === 'contextTokens' && allowAutomaticContext ? text.l('form.contextAutomatic') : undefined}
              value={spec[field] > 0 ? spec[field] : ''}
              onChange={event => {
                if (field === 'contextTokens') onContextChange?.()
                onChange({ ...spec, [field]: Number(event.target.value) })
              }}
            />
          </label>
        ))}
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm">{text.l('form.capabilities')}</legend>
        <div className="flex flex-wrap gap-2">
          {(['text', 'tools', 'vision', 'reasoning', 'structured_output'] as const).map(capability => (
            <label key={capability} className="checkbox-option text-sm">
              <Checkbox
                checked={spec.capabilities[capability]}
                disabled={capability === 'text' || (capability === 'vision' && !visionAvailable)}
                data-testid={`${testId}-capability-${capability}`}
                onChange={event =>
                  onChange({ ...spec, capabilities: { ...spec.capabilities, [capability]: event.target.checked } })
                }
              />
              {text.l(`capability.${capability}`)}
            </label>
          ))}
        </div>
        <p className="text-xs text-text-secondary">
          {toolsSuggested ? text.l('form.toolsSuggested') : text.l('form.toolsHelp')}
          {visionAvailable ? '' : ` ${text.l('form.visionNeedsMmproj')}`}
        </p>
      </fieldset>
    </div>
  )
}

export function CustomModelDialog({
  controller,
  text,
  existingIds,
  onClose,
  onAdded,
}: {
  controller: LocalModelsController
  text: LocalModelsText
  existingIds: readonly string[]
  onClose: () => void
  onAdded: (model: LocalModelView) => void
}) {
  const [url, setUrl] = useState('')
  const [resolution, setResolution] = useState<LocalModelCustomResolution | null>(null)
  const [file, setFile] = useState('')
  const [mmproj, setMmproj] = useState('')
  const [spec, setSpec] = useState<Spec>({
    modelId: '',
    contextTokens: 0,
    maxOutputTokens: DEFAULT_MAX_OUTPUT,
    capabilities: conservative(false),
  })
  const [touched, setTouched] = useState(false)
  const resolving = controller.isPending('custom-resolve', 'custom')
  const adding = controller.isPending('custom-add', 'custom')
  const error = controller.errors.custom
  const resolve = async (event: FormEvent) => {
    event.preventDefault()
    if (!url.trim()) return
    const next = await controller.actions.resolveCustom(url.trim())
    if (!next) return
    setResolution(next)
    const first = next.selected ?? ''
    setFile(next.candidates.some(item => item.name === first && item.role === 'model') ? first : '')
    setMmproj('')
    if (first) setSpec(value => ({ ...value, modelId: suggestedId(first) }))
  }
  const models = resolution?.candidates.filter(item => item.role === 'model') ?? []
  const projectors = resolution?.candidates.filter(item => item.role === 'mmproj') ?? []
  const problem = file ? specProblem(spec, existingIds, text, true) : text.l('form.fileRequired')
  const submit = async () => {
    setTouched(true)
    if (!resolution || problem) return
    const view = await controller.actions.addCustom({
      token: resolution.token,
      file,
      mmproj: mmproj || null,
      modelId: spec.modelId,
      capabilities: { ...spec.capabilities, vision: Boolean(mmproj) && spec.capabilities.vision },
      ...(spec.contextTokens > 0 ? { contextTokens: spec.contextTokens } : {}),
      maxOutputTokens: spec.maxOutputTokens,
    })
    if (view) onAdded(view)
  }
  return (
    <ModalDialog
      title={text.l('custom.title')}
      testId="local-models-custom-dialog"
      pending={resolving || adding}
      closeLabel={text.l('action.close')}
      onClose={onClose}
    >
      <form className="mt-4 flex items-end gap-2 max-sm:flex-col max-sm:items-stretch" onSubmit={event => void resolve(event)}>
        <label className="min-w-0 flex-1 text-sm">
          {text.l('custom.url')}
          <InputWithIcon
            icon={<Link className="size-4" />}
            textSize="sm"
            type="url"
            value={url}
            placeholder="https://huggingface.co/owner/repo"
            data-testid="local-models-custom-url"
            onChange={event => setUrl(event.target.value)}
          />
        </label>
        <Button type="submit" size="sm" variant="outline" pending={resolving} disabled={!url.trim()} data-testid="local-models-custom-resolve">
          {text.l('custom.resolve')}
        </Button>
      </form>
      <p className="mt-1 text-xs text-text-secondary">{text.l('custom.urlHelp')}</p>
      {resolution ? (
        <div className="mt-4 space-y-4" data-testid="local-models-custom-resolution">
          <p className="break-all text-xs text-text-secondary">
            {text.l('custom.repo', { repo: resolution.repo, revision: resolution.revision })}
            {resolution.license ? ` · ${resolution.license}` : ''}
          </p>
          {models.length === 0 ? (
            <AlertLine>{text.l('custom.noFiles')}</AlertLine>
          ) : (
            <fieldset className="space-y-1">
              <legend className="text-sm">{text.l('custom.file')}</legend>
              <div className="max-h-48 space-y-1 overflow-auto" role="radiogroup">
                {models.map(item => (
                  <label key={item.name} className="flex min-h-9 items-center gap-2 rounded-lg px-2 text-sm hover:bg-surface/60 max-md:min-h-11">
                    <input
                      type="radio"
                      name="local-models-custom-file"
                      value={item.name}
                      checked={file === item.name}
                      data-testid={`local-models-custom-file-${item.name}`}
                      onChange={() => {
                        setFile(item.name)
                        setSpec(value => ({ ...value, modelId: suggestedId(item.name) }))
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs" title={item.name}>
                      {item.name}
                    </span>
                    <span className="shrink-0 text-xs text-text-secondary">
                      {formatBytes(item.size)}
                      {item.shards > 1 ? ` · ${text.l('custom.shards', { n: item.shards })}` : ''}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {projectors.length ? (
            <label className="block text-sm">
              {text.l('custom.mmproj')}
              <IconSelect
                icon={<FileUp className="size-4" />}
                textSize="sm"
                value={mmproj}
                data-testid="local-models-custom-mmproj"
                onChange={event => {
                  const value = event.target.value
                  setMmproj(value)
                  setSpec(current => ({ ...current, capabilities: { ...current.capabilities, vision: Boolean(value) } }))
                }}
              >
                <option value="">{text.l('custom.noMmproj')}</option>
                {projectors.map(item => (
                  <option key={item.name} value={item.name}>
                    {item.name} · {formatBytes(item.size)}
                  </option>
                ))}
              </IconSelect>
            </label>
          ) : null}
          {file ? (
            <SpecFields
              spec={spec}
              onChange={setSpec}
              text={text}
              visionAvailable={Boolean(mmproj)}
              toolsSuggested={false}
              testId="local-models-custom-spec"
              allowAutomaticContext
            />
          ) : null}
        </div>
      ) : null}
      {touched && problem && resolution ? <AlertLine testId="local-models-custom-problem">{problem}</AlertLine> : null}
      {error ? <AlertLine testId="local-models-custom-error">{text.errorText(error)}</AlertLine> : null}
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="secondary" size="sm" disabled={adding} onClick={onClose}>
          {text.l('action.cancel')}
        </Button>
        <Button
          size="sm"
          className="min-w-24"
          pending={adding}
          disabled={!resolution || !file}
          data-testid="local-models-custom-add"
          onClick={() => void submit()}
        >
          {text.l('custom.add')}
        </Button>
      </div>
    </ModalDialog>
  )
}

function importDefaults(preview: LocalModelImportPreview): Spec {
  const known = preview.metadata.contextLength
  const contextTokens = preview.metadata.suggestedContextTokens
    ?? (known && known >= 1024 ? Math.min(known, DEFAULT_CONTEXT) : DEFAULT_CONTEXT)
  return {
    modelId: preview.suggestedId,
    contextTokens,
    maxOutputTokens: Math.min(DEFAULT_MAX_OUTPUT, Math.floor(contextTokens / 2)),
    capabilities: conservative(Boolean(preview.mmproj)),
  }
}

export function ImportModelDialog({
  initial,
  controller,
  text,
  existingIds,
  onClose,
  onImported,
}: {
  initial: LocalModelImportPreview
  controller: LocalModelsController
  text: LocalModelsText
  existingIds: readonly string[]
  onClose: () => void
  onImported: (model: LocalModelView) => void
}) {
  const [preview, setPreview] = useState(initial)
  const [spec, setSpec] = useState<Spec>(() => importDefaults(initial))
  const [manualContext, setManualContext] = useState(false)
  const [touched, setTouched] = useState(false)
  const attaching = controller.isPending('import-mmproj', 'import')
  const confirming = controller.isPending('import-confirm', 'import')
  const error = controller.errors.import
  const problem = specProblem(spec, existingIds, text)
  const attach = async () => {
    const next = await controller.actions.pickImportMmproj(preview.token)
    if (!next) return
    setPreview(next)
    const previousDefaults = importDefaults(preview)
    const nextDefaults = importDefaults(next)
    setSpec(value => ({ ...value,
      ...(!manualContext && value.contextTokens === previousDefaults.contextTokens && value.maxOutputTokens === previousDefaults.maxOutputTokens
        ? { contextTokens: nextDefaults.contextTokens, maxOutputTokens: nextDefaults.maxOutputTokens } : {}),
      capabilities: { ...value.capabilities, vision: Boolean(next.mmproj) },
    }))
  }
  const confirm = async () => {
    setTouched(true)
    if (problem) return
    const view = await controller.actions.confirmImport({
      token: preview.token,
      modelId: spec.modelId,
      capabilities: { ...spec.capabilities, vision: Boolean(preview.mmproj) && spec.capabilities.vision },
      contextTokens: spec.contextTokens,
      automaticContext: !manualContext,
      maxOutputTokens: spec.maxOutputTokens,
    })
    if (view) onImported(view)
  }
  const { metadata } = preview
  return (
    <ModalDialog
      title={text.l('import.title')}
      testId="local-models-import-dialog"
      pending={attaching || confirming}
      closeLabel={text.l('action.close')}
      onClose={onClose}
    >
      <div className="mt-4 space-y-4 text-sm">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          <dt className="text-text-secondary">{text.l('import.file')}</dt>
          <dd className="break-all font-mono text-xs" data-testid="local-models-import-path">
            {preview.path} · {formatBytes(preview.size)}
          </dd>
          <dt className="text-text-secondary">{text.l('import.architecture')}</dt>
          <dd>{metadata.architecture ?? text.l('host.unknown')}</dd>
          <dt className="text-text-secondary">{text.l('import.contextLength')}</dt>
          <dd>{metadata.contextLength ?? text.l('host.unknown')}</dd>
          <dt className="text-text-secondary">{text.l('import.mmproj')}</dt>
          <dd className="break-all font-mono text-xs">
            {preview.mmproj ? `${preview.mmproj.path} · ${formatBytes(preview.mmproj.size)}` : text.l('custom.noMmproj')}
          </dd>
        </dl>
        <p className="text-xs text-text-secondary">{text.l('import.referenceNote')}</p>
        {!metadata.hasChatTemplate ? <WarningLine>{text.l('import.noChatTemplate')}</WarningLine> : null}
        <Button size="sm" variant="outline" pending={attaching} data-testid="local-models-import-attach-mmproj" onClick={() => void attach()}>
          <FileUp aria-hidden="true" />
          {text.l('import.attachMmproj')}
        </Button>
        <SpecFields
          spec={spec}
          onChange={setSpec}
          onContextChange={() => setManualContext(true)}
          text={text}
          visionAvailable={Boolean(preview.mmproj)}
          toolsSuggested={metadata.toolsSuggested}
          testId="local-models-import-spec"
        />
        {touched && problem ? <AlertLine testId="local-models-import-problem">{problem}</AlertLine> : null}
        {error ? <AlertLine testId="local-models-import-error">{text.errorText(error)}</AlertLine> : null}
      </div>
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="secondary" size="sm" disabled={confirming} onClick={onClose}>
          {text.l('action.cancel')}
        </Button>
        <Button size="sm" className="min-w-24" pending={confirming} data-testid="local-models-import-confirm" onClick={() => void confirm()}>
          {text.l('import.confirm')}
        </Button>
      </div>
    </ModalDialog>
  )
}
