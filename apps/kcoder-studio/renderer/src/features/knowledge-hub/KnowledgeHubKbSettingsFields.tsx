import { useId, useState } from 'react'
import { ListFilter, MessageSquareMore, Scissors } from 'lucide-react'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { DisclosureSection } from '@/components/ui/disclosure-section'
import { Switch } from '@/components/ui/switch'
import { useTranslation } from '@/hooks/useTranslation'
import { type KbSettings, formatSeparators, parseSeparators } from './knowledgeHubKbSettings'

export const FIELD_CLASS =
  'mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-text-primary shadow-sm outline-none transition-colors hover:border-text-muted/30 focus:border-focus/60 focus:ring-2 focus:ring-focus/15 disabled:cursor-not-allowed disabled:opacity-40'

const CHUNKING_STRATEGIES = ['auto', 'heading', 'heuristic', 'recursive']
const RETRIEVAL_MODES = ['hybrid', 'vector', 'keyword']
const GRID = 'grid gap-3 sm:grid-cols-2'
const FIELD = 'block text-sm text-text-secondary'

function NumericField({
  label, value, min, max, step = 1, allowDefault = false, onChange,
}: {
  label: string
  value?: number | null
  min: number
  max?: number
  step?: number | 'any'
  allowDefault?: boolean
  onChange: (value: number | null) => void
}) {
  const { t } = useTranslation('knowledgeHub')
  if (value === undefined) return null
  return (
    <label className={FIELD}>
      {label}
      <input
        className={FIELD_CLASS}
        type="number"
        value={typeof value === 'number' && Number.isFinite(value) ? value : ''}
        min={min}
        max={max}
        step={step}
        placeholder={allowDefault ? t('write.settings.serverDefault') : undefined}
        onChange={event => {
          const input = event.currentTarget
          onChange(allowDefault && !input.validity.badInput && input.value === '' ? null : input.valueAsNumber)
        }}
      />
    </label>
  )
}

function ToggleField({ label, value, onChange, disabled, hint }: {
  label: string
  value?: boolean | null
  onChange: (value: boolean) => void
  disabled?: boolean
  hint?: string
}) {
  if (typeof value !== 'boolean') return null
  return (
    <div>
      <label className="flex min-h-11 items-center justify-between gap-4 text-sm text-text-secondary">
        {label}
        <Switch aria-label={label} checked={value} disabled={disabled} onCheckedChange={onChange} />
      </label>
      {hint && <p className="text-xs text-text-muted">{hint}</p>}
    </div>
  )
}

function ChunkingFields({ value, onChange }: {
  value: NonNullable<KbSettings['chunking']>
  onChange: (value: NonNullable<KbSettings['chunking']>) => void
}) {
  const { t } = useTranslation('knowledgeHub')
  const label = (name: string) => t(`write.settings.${name}`)
  const strategyId = useId()
  const [separators, setSeparators] = useState(() => formatSeparators(value.separators ?? []))
  const pc = value.parentChild
  const update = (patch: Partial<typeof value>) => onChange({ ...value, ...patch })
  return (
    <div className="space-y-3">
      <div className={GRID}>
        {value.strategy && (
          <div>
            <label className={FIELD} htmlFor={strategyId}>{label('strategy')}</label>
            <SettingsSelect id={strategyId} value={value.strategy} onChange={event => update({ strategy: event.target.value })}>
              {!CHUNKING_STRATEGIES.includes(value.strategy) && <option value={value.strategy}>{value.strategy}</option>}
              {CHUNKING_STRATEGIES.map(strategy => <option key={strategy} value={strategy}>{label(`strategies.${strategy}`)}</option>)}
            </SettingsSelect>
          </div>
        )}
        <NumericField label={label('chunkSize')} value={value.chunkSize} min={100} max={10000} onChange={chunkSize => update({ chunkSize })} />
        <NumericField label={label('chunkOverlap')} value={value.chunkOverlap} min={0} max={Math.floor((value.chunkSize ?? 10000) / 2)} onChange={chunkOverlap => update({ chunkOverlap })} />
      </div>
      {Array.isArray(value.separators) && (
        <label className={FIELD}>
          {label('separators')}
          <textarea className={FIELD_CLASS} rows={3} spellCheck={false} value={separators} onChange={event => {
            setSeparators(event.target.value)
            update({ separators: parseSeparators(event.target.value) })
          }} />
          <span className="mt-1 block text-xs text-text-muted">{label('separatorsHint')}</span>
        </label>
      )}
      {pc && (
        <div>
          <ToggleField label={label('parentChild')} value={pc.enabled} onChange={enabled => update({ parentChild: { ...pc, enabled } })} />
          <div className={GRID}>
            <NumericField label={label('parentSize')} value={pc.parentChunkSize} min={200} max={20000} onChange={parentChunkSize => update({ parentChild: { ...pc, parentChunkSize } })} />
            <NumericField label={label('childSize')} value={pc.childChunkSize} min={50} max={(pc.parentChunkSize ?? 20000) - 1} onChange={childChunkSize => update({ parentChild: { ...pc, childChunkSize } })} />
          </div>
        </div>
      )}
    </div>
  )
}

function RetrievalFields({ value, rerankModel, onChange }: {
  value: NonNullable<KbSettings['retrieval']>
  rerankModel: boolean
  onChange: (value: NonNullable<KbSettings['retrieval']>) => void
}) {
  const { t } = useTranslation('knowledgeHub')
  const label = (name: string) => t(`write.settings.${name}`)
  const modeId = useId()
  const update = (patch: Partial<typeof value>) => onChange({ ...value, ...patch })
  const rerank = value.rerank
  const mmr = value.mmr
  return (
    <div className="space-y-3">
      <div className={GRID}>
        {value.mode && (
          <div>
            <label className={FIELD} htmlFor={modeId}>{t('search.mode')}</label>
            <SettingsSelect id={modeId} value={value.mode} onChange={event => update({ mode: event.target.value })}>
              {!RETRIEVAL_MODES.includes(value.mode) && <option value={value.mode}>{value.mode}</option>}
              {RETRIEVAL_MODES.map(mode => <option key={mode} value={mode}>{t(`search.modes.${mode}`)}</option>)}
            </SettingsSelect>
          </div>
        )}
        <NumericField label={t('search.topK')} value={value.topK} min={1} max={30} onChange={topK => update({ topK })} />
        <NumericField label={label('vectorThreshold')} value={value.vectorThreshold} min={0} max={1} step="any" onChange={vectorThreshold => update({ vectorThreshold })} />
        <NumericField label={label('keywordThreshold')} value={value.keywordThreshold} min={0} step="any" onChange={keywordThreshold => update({ keywordThreshold })} />
        <NumericField label={label('vectorWeight')} value={value.vectorWeight} min={0} max={1} step="any" onChange={vectorWeight => update({ vectorWeight })} />
        <NumericField label={label('keywordWeight')} value={value.keywordWeight} min={0} max={1} step="any" onChange={keywordWeight => update({ keywordWeight })} />
      </div>
      {rerank && (
        <div>
          <ToggleField
            label={t('search.rerank')}
            value={rerank.enabled}
            disabled={!rerankModel && !rerank.enabled}
            hint={rerankModel ? undefined : label('rerankNeedsModel')}
            onChange={enabled => update({ rerank: { ...rerank, enabled } })}
          />
          <div className={GRID}>
            <NumericField label={label('rerankTopK')} value={rerank.topK} min={1} max={30} onChange={topK => update({ rerank: { ...rerank, topK } })} />
            <NumericField label={label('rerankThreshold')} value={rerank.threshold} min={0} max={1} step="any" onChange={threshold => update({ rerank: { ...rerank, threshold } })} />
          </div>
        </div>
      )}
      {mmr && (
        <div>
          <ToggleField label={label('mmr')} value={mmr.enabled} onChange={enabled => update({ mmr: { ...mmr, enabled } })} />
          <NumericField label={label('mmrRelevance')} value={mmr.lambda} min={0} max={1} step="any" onChange={lambda => update({ mmr: { ...mmr, lambda } })} />
        </div>
      )}
      <ToggleField label={label('queryRewrite')} hint={label('queryRewriteHint')} value={value.queryRewrite} onChange={queryRewrite => update({ queryRewrite })} />
    </div>
  )
}

function QaFields({ value, onChange }: {
  value: NonNullable<KbSettings['qa']>
  onChange: (value: NonNullable<KbSettings['qa']>) => void
}) {
  const { t } = useTranslation('knowledgeHub')
  return (
    <div className="space-y-3">
      {value.systemPrompt !== undefined && (
        <label className={FIELD}>
          {t('write.settings.systemPrompt')}
          <textarea className={FIELD_CLASS} rows={3} maxLength={8000} value={value.systemPrompt ?? ''} onChange={event => onChange({ ...value, systemPrompt: event.target.value || null })} />
        </label>
      )}
      <div className={GRID}>
        <NumericField label={t('write.settings.temperature')} value={value.temperature} min={0} max={2} step="any" allowDefault onChange={temperature => onChange({ ...value, temperature })} />
        <NumericField label={t('write.settings.maxContextChunks')} value={value.maxContextChunks} min={1} max={30} onChange={maxContextChunks => onChange({ ...value, maxContextChunks })} />
      </div>
      {value.noMatchReply !== undefined && (
        <label className={FIELD}>
          {t('write.settings.noMatchReply')}
          <textarea className={FIELD_CLASS} rows={2} maxLength={2000} value={value.noMatchReply ?? ''} onChange={event => onChange({ ...value, noMatchReply: event.target.value || null })} />
        </label>
      )}
    </div>
  )
}

export function KnowledgeHubKbSettingsFields({ value, onChange, rerankModel, disabled }: {
  value: KbSettings
  onChange: (value: KbSettings) => void
  rerankModel: boolean
  disabled: boolean
}) {
  const { t } = useTranslation('knowledgeHub')
  return (
    <fieldset className="min-w-0 space-y-3" disabled={disabled}>
      {value.chunking && (
        <DisclosureSection tone="neutral" icon={<Scissors />} title={t('write.settings.chunking')}
          testId="knowledge-hub-kb-chunking" description={t('write.settings.chunkingHint')}>
          <ChunkingFields value={value.chunking} onChange={chunking => onChange({ ...value, chunking })} />
        </DisclosureSection>
      )}
      {value.retrieval && (
        <DisclosureSection tone="neutral" icon={<ListFilter />} title={t('write.settings.retrieval')} testId="knowledge-hub-kb-retrieval">
          <RetrievalFields value={value.retrieval} rerankModel={rerankModel} onChange={retrieval => onChange({ ...value, retrieval })} />
        </DisclosureSection>
      )}
      {value.qa && (
        <DisclosureSection tone="neutral" icon={<MessageSquareMore />} title={t('write.settings.qa')} testId="knowledge-hub-kb-qa">
          <QaFields value={value.qa} onChange={qa => onChange({ ...value, qa })} />
        </DisclosureSection>
      )}
    </fieldset>
  )
}
