import { useEffect, useId, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { FIELD_CLASS } from './KnowledgeHubKbSettingsFields'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { LoadingLine } from './KnowledgeHubParts'

const MODEL_TYPES = ['chat', 'embedding', 'rerank', 'vlm'] as const
type ModelType = typeof MODEL_TYPES[number]
type Model = {
  id: string; name: string; type: ModelType; provider: string; model: string; baseUrl?: string | null;
  hasApiKey: boolean; dimension?: number | null; contextWindow?: number | null;
  supportsVision?: boolean; isDefault: boolean; extra?: Record<string, unknown> | null;
}
type Provider = {
  id: string; name: string; types: ModelType[]; defaultBaseUrl?: string; defaultBaseUrls?: Partial<Record<ModelType, string>>;
  models?: Array<{ id: string; name: string; type: ModelType; dimension?: number; contextWindow?: number; vision?: boolean }>;
}
const TEST_FAILURES = ['timeout', 'accessDenied', 'notFound', 'unreachable', 'dimensionMismatch', 'emptyVision'] as const
type TestResult = { ok: boolean; failure?: typeof TEST_FAILURES[number]; latencyMs?: number; dimension?: number | null }
type ModelForm = Omit<Model, 'id' | 'dimension' | 'contextWindow' | 'hasApiKey'> & {
  dimension: string; contextWindow: string; apiKey: string; clearKey: boolean; ocrPrompt: string;
}

const ocrOf = (model?: Model) => typeof model?.extra?.ocr_prompt === 'string' ? model.extra.ocr_prompt : ''
const validInteger = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))

function acceptableEndpoint(value: string) {
  if (!value) return true
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
  } catch {
    return false
  }
}

export function KnowledgeHubModelAdmin({ api }: { api: KnowledgeConsoleApi }) {
  const { t } = useTranslation('knowledgeHub')
  const [type, setType] = useState<ModelType>('chat')
  const [load, setLoad] = useState<{ api: KnowledgeConsoleApi; models: Model[]; providers: Provider[] }>()
  const [failure, setFailure] = useState<{ api: KnowledgeConsoleApi; value: KnowledgeHubFailure }>()
  const [revision, refresh] = useState(0)
  const [editing, setEditing] = useState<{ api: KnowledgeConsoleApi; model?: Model }>()
  const [deleting, setDeleting] = useState<{ api: KnowledgeConsoleApi; model: Model }>()
  const [pending, setPending] = useState(false)
  const [tested, setTested] = useState<{ api: KnowledgeConsoleApi; id: string; result: TestResult }>()
  const flight = useRef<KnowledgeConsoleApi | null>(null)
  const active = useRef<KnowledgeConsoleApi | null>(null)
  useEffect(() => {
    active.current = api
    return () => { active.current = null }
  }, [api])
  useEffect(() => {
    let current = true
    void Promise.all([api.read<{ items: Model[] }>('models'), api.read<{ items: Provider[] }>('modelProviders')])
      .then(([models, providers]) => {
        if (!current) return
        setLoad({ api, models: models.items, providers: providers.items })
        setFailure(undefined)
      }, cause => {
        if (current) setFailure({ api, value: classifyKnowledgeHubFailure(cause) })
      })
    return () => { current = false }
  }, [api, revision])

  const act = async (action: () => Promise<unknown>, after?: () => void) => {
    if (flight.current || active.current !== api) return
    flight.current = api
    setPending(true)
    setFailure(undefined)
    try {
      await action()
      if (active.current === api) after?.()
    } catch (cause) {
      if (active.current === api) setFailure({ api, value: classifyKnowledgeHubFailure(cause) })
    } finally {
      if (flight.current === api) {
        flight.current = null
        setPending(false)
      }
    }
  }
  const changed = () => refresh(current => current + 1)
  const data = load?.api === api ? load : undefined
  const models = data?.models.filter(model => model.type === type) ?? []
  const error = failure?.api === api ? failure.value : null

  return (
    <section className="space-y-3" data-testid="knowledge-hub-model-admin">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SettingsSelect aria-label={t('modelAdmin.type')} value={type} onChange={event => setType(event.target.value as ModelType)}>
          {MODEL_TYPES.map(value => <option key={value} value={value}>{t(`modelAdmin.types.${value}`)}</option>)}
        </SettingsSelect>
        <Button type="button" size="sm" disabled={!data || pending}
          onClick={() => setEditing({ api })}><Plus aria-hidden="true" />{t('modelAdmin.add')}</Button>
      </div>
      {error && <KnowledgeHubFailureLine failure={error} onRetry={changed} />}
      {!data && !error && <LoadingLine label={t('modelAdmin.loading')} />}
      {data && models.length === 0 && <p className="text-sm text-text-secondary">{t('modelAdmin.empty')}</p>}
      <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
        {models.map(model => (
          <li key={model.id} className="space-y-2 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{model.name}</span>
              {model.isDefault && <span className="text-xs text-text-muted">{t('modelAdmin.default')}</span>}
            </div>
            <p className="break-all text-sm text-text-muted">{model.model} · {model.provider}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={pending} onClick={() => setEditing({ api, model })}>{t('modelAdmin.edit')}</Button>
              <Button size="sm" variant="outline" disabled={pending} onClick={() => void act(async () => {
                const result = await api.write<TestResult>('testModel', { modelId: model.id })
                if (active.current === api) setTested({ api, id: model.id, result })
              })}>{t('modelAdmin.test')}</Button>
              {!model.isDefault && <Button size="sm" variant="ghost" disabled={pending}
                onClick={() => void act(() => api.write('updateModel', { modelId: model.id, body: { isDefault: true } }), changed)}>
                {t('modelAdmin.setDefault')}
              </Button>}
              <Button size="sm" variant="ghost" disabled={pending} onClick={() => setDeleting({ api, model })}>{t('modelAdmin.delete')}</Button>
            </div>
            {tested?.api === api && tested.id === model.id && <ModelTestStatus result={tested.result} />}
          </li>
        ))}
      </ul>
      {editing?.api === api && data && <ModelEditor api={api} model={editing.model} initialType={type}
        providers={data.providers} onClose={() => setEditing(undefined)} onSaved={() => {
          setEditing(undefined)
          changed()
        }} />}
      {deleting?.api === api && <ModalDialog title={t('modelAdmin.deleteTitle')} pending={pending}
        onClose={() => setDeleting(undefined)} testId="knowledge-hub-model-delete-dialog">
        <p className="my-3 text-sm text-text-secondary">{t('modelAdmin.deleteDescription', { name: deleting.model.name })}</p>
        {error && <KnowledgeHubFailureLine failure={error} />}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={pending} onClick={() => setDeleting(undefined)}>{t('actions.cancel')}</Button>
          <Button type="button" variant="destructive" disabled={pending}
            onClick={() => void act(() => api.write('deleteModel', { modelId: deleting.model.id }), () => {
              setDeleting(undefined)
              changed()
            })}>{t('modelAdmin.delete')}</Button>
        </div>
      </ModalDialog>}
    </section>
  )
}

function ModelEditor({ api, model, initialType, providers, onClose, onSaved }: {
  api: KnowledgeConsoleApi; model?: Model; initialType: ModelType; providers: Provider[];
  onClose: () => void; onSaved: () => void;
}) {
  const { t } = useTranslation('knowledgeHub')
  const [value, setValue] = useState<ModelForm>(() => ({
    name: model?.name ?? '', type: model?.type ?? initialType,
    provider: model?.provider ?? (providers.find(item => item.types.includes(initialType))?.id ?? ''),
    model: model?.model ?? '', baseUrl: model?.baseUrl ?? '',
    dimension: model?.dimension?.toString() ?? '', contextWindow: model?.contextWindow ? String(model.contextWindow) : '',
    supportsVision: model?.supportsVision ?? false, isDefault: model?.isDefault ?? false,
    apiKey: '', clearKey: false, ocrPrompt: ocrOf(model),
  }))
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const [testingResult, setTestingResult] = useState<TestResult>()
  const [pending, setPending] = useState<'save' | 'test' | null>(null)
  const guard = useRef(false)
  const active = useRef(false)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  const id = useId()
  const set = <K extends keyof ModelForm>(key: K, next: ModelForm[K]) => {
    setValue(previous => ({ ...previous, [key]: next }))
    setTestingResult(undefined)
    setFailure(null)
  }
  const available = providers.filter(provider => provider.types.includes(value.type))
  const provider = providers.find(item => item.id === value.provider)
  const endpoint = value.baseUrl?.trim() ?? ''
  const sameEndpoint = model?.provider === value.provider &&
    (model.baseUrl ?? '').replace(/\/+$/, '') === endpoint.replace(/\/+$/, '')
  const sameConfiguration = sameEndpoint && model?.model === value.model.trim() &&
    (model?.dimension ?? 0) === Number(value.dimension) && (model?.contextWindow ?? 0) === Number(value.contextWindow) &&
    (model?.supportsVision ?? false) === value.supportsVision && ocrOf(model) === value.ocrPrompt.trim() && !value.apiKey && !value.clearKey
  const valid = Boolean(value.name.trim() && value.model.trim() && (available.some(item => item.id === value.provider) || model?.provider === value.provider)) &&
    acceptableEndpoint(endpoint) && (value.type !== 'embedding' || validInteger(value.dimension)) &&
    (!value.contextWindow || validInteger(value.contextWindow))
  const canTestDraft = api.supports('models.testDraft')
  const needsDraftKey = Boolean(model?.hasApiKey && !sameEndpoint && !value.apiKey && !value.clearKey)
  const body = () => ({
    name: value.name.trim(), type: value.type, provider: value.provider, model: value.model.trim(),
    ...(endpoint || model?.baseUrl ? { baseUrl: endpoint } : {}),
    ...(value.clearKey ? { apiKey: '' } : value.apiKey ? { apiKey: value.apiKey } : {}),
    ...(value.type === 'embedding' ? { dimension: Number(value.dimension) } : {}),
    ...(value.contextWindow || model?.contextWindow ? { contextWindow: Number(value.contextWindow) } : {}),
    ...(value.type === 'chat' ? { supportsVision: value.supportsVision } : {}),
    ...(value.type === 'vlm' && value.ocrPrompt.trim() !== ocrOf(model) ? {
      extra: { ...model?.extra, ocr_prompt: value.ocrPrompt.trim() },
    } : {}),
    isDefault: value.isDefault,
  })
  const perform = async (action: 'save' | 'test') => {
    if (guard.current || !valid || (action === 'test' && !sameConfiguration && (!canTestDraft || needsDraftKey))) return
    guard.current = true
    setPending(action)
    setFailure(null)
    setTestingResult(undefined)
    try {
      if (action === 'save') {
        await (model ? api.write('updateModel', { modelId: model.id, body: body() }) : api.write('createModel', { body: body() }))
        if (active.current) onSaved()
      } else {
        const result = model && (sameConfiguration || sameEndpoint)
          ? await api.write<TestResult>('testModel', { modelId: model.id, ...(sameConfiguration ? {} : { body: body() }) })
          : await api.write<TestResult>('testModelDraft', { body: body() })
        if (active.current) setTestingResult(result)
      }
    } catch (cause) {
      if (active.current) setFailure(classifyKnowledgeHubFailure(cause))
    } finally {
      guard.current = false
      if (active.current) setPending(null)
    }
  }

  return (
    <ModalDialog title={t(model ? 'modelAdmin.edit' : 'modelAdmin.add')} pending={pending !== null}
      onClose={onClose} testId="knowledge-hub-model-editor">
      <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); void perform('save') }}>
        <fieldset disabled={pending !== null} className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">{t('modelAdmin.type')}
            <SettingsSelect aria-label={t('modelAdmin.type')} value={value.type} disabled={Boolean(model)} onChange={event => {
              const type = event.target.value as ModelType
              setValue(previous => ({ ...previous, type, provider: providers.find(item => item.types.includes(type))?.id ?? '', model: '' }))
              setTestingResult(undefined)
            }}>{MODEL_TYPES.map(type => <option key={type} value={type}>{t(`modelAdmin.types.${type}`)}</option>)}</SettingsSelect>
          </label>
          <label className="text-sm">{t('modelAdmin.provider')}
            <SettingsSelect aria-label={t('modelAdmin.provider')} value={value.provider} onChange={event => set('provider', event.target.value)}>
              {!available.some(item => item.id === value.provider) && <option value={value.provider}>{value.provider}</option>}
              {available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </SettingsSelect>
          </label>
          <label className="text-sm">{t('modelAdmin.name')}<input className={FIELD_CLASS} value={value.name}
            onChange={event => set('name', event.target.value)} /></label>
          <label className="text-sm">{t('modelAdmin.model')}<input className={FIELD_CLASS} value={value.model} list={id}
            onChange={event => set('model', event.target.value)} />
            <datalist id={id}>{provider?.models?.filter(item => item.type === value.type).map(item => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}</datalist>
          </label>
          <label className="text-sm sm:col-span-2">{t('modelAdmin.endpoint')}<input className={FIELD_CLASS} type="url"
            placeholder={provider?.defaultBaseUrls?.[value.type] ?? provider?.defaultBaseUrl} value={value.baseUrl ?? ''}
            onChange={event => set('baseUrl', event.target.value)} /></label>
          {value.type === 'embedding' && <label className="text-sm">{t('modelAdmin.dimension')}
            <input className={FIELD_CLASS} type="number" min={1} value={value.dimension} onChange={event => set('dimension', event.target.value)} />
          </label>}
          <label className="text-sm">{t('modelAdmin.contextWindow')}<input className={FIELD_CLASS} type="number" min={1}
            value={value.contextWindow} onChange={event => set('contextWindow', event.target.value)} /></label>
          {value.type === 'vlm' && <label className="text-sm sm:col-span-2">{t('modelAdmin.ocrPrompt')}
            <input className={FIELD_CLASS} value={value.ocrPrompt} onChange={event => set('ocrPrompt', event.target.value)} />
          </label>}
          <label className="space-y-1 text-sm sm:col-span-2">{t('modelAdmin.apiKey')}<input className={FIELD_CLASS} type="password"
            autoComplete="new-password" value={value.apiKey} disabled={value.clearKey} onChange={event => set('apiKey', event.target.value)} />
            {model?.hasApiKey && <span className="block text-xs text-text-muted">{t('modelAdmin.keepKey')}</span>}
          </label>
          {model?.hasApiKey && <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={value.clearKey} onChange={event => set('clearKey', event.target.checked)} />{t('modelAdmin.clearKey')}
          </label>}
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={value.isDefault}
            onChange={event => set('isDefault', event.target.checked)} />{t('modelAdmin.setDefault')}</label>
          {value.type === 'chat' && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={value.supportsVision ?? false}
            onChange={event => set('supportsVision', event.target.checked)} />{t('modelAdmin.vision')}</label>}
        </fieldset>
        {needsDraftKey && <p className="text-xs text-text-muted">{t('modelAdmin.draftKeyRequired')}</p>}
        {failure && <KnowledgeHubFailureLine failure={failure} />}
        {testingResult && <ModelTestStatus result={testingResult} />}
        <div className="flex flex-wrap justify-end gap-2">
          {(canTestDraft || sameConfiguration) && <Button type="button" variant="outline" disabled={Boolean(pending) || !valid || needsDraftKey}
            onClick={() => void perform('test')}><ButtonPendingContent pending={pending === 'test'}>{t('modelAdmin.test')}</ButtonPendingContent></Button>}
          <Button type="button" variant="ghost" disabled={pending !== null} onClick={onClose}>{t('actions.cancel')}</Button>
          <Button type="submit" disabled={Boolean(pending) || !valid}><ButtonPendingContent pending={pending === 'save'}>{t('modelAdmin.save')}</ButtonPendingContent></Button>
        </div>
      </form>
    </ModalDialog>
  )
}

function ModelTestStatus({ result }: { result: TestResult }) {
  const { t } = useTranslation('knowledgeHub')
  const failure = result.failure && TEST_FAILURES.includes(result.failure) ? result.failure : null
  return <p role="status" className={result.ok ? 'text-sm text-text-secondary' : 'text-sm text-destructive'}>
    {t(result.ok ? 'modelAdmin.testPassed' : failure ? `modelAdmin.failures.${failure}` : 'modelAdmin.testFailed')}
    {result.ok && typeof result.latencyMs === 'number' && ` · ${t('modelAdmin.latency', { ms: result.latencyMs })}`}
    {typeof result.dimension === 'number' && ` · ${t('modelAdmin.reportedDimension', { count: result.dimension })}`}
  </p>
}
