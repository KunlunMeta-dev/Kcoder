import { useEffect, useId, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { InputWithIcon } from '@/components/settings/settings-ui'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { Switch } from '@/components/ui/switch'
import { useTranslation } from '@/hooks/useTranslation'
import {
  knowledgeHubApi,
  type KnowledgeHubCapabilities,
  type KnowledgeHubFeatures,
  type KnowledgeHubKnowledgeBase,
  type KnowledgeHubSearchMode,
  type KnowledgeHubSearchTestResult,
} from '@/kcoder/knowledgeHubApi'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { useKnowledgeHubReadFence, type KnowledgeHubRequestFence } from './knowledgeHubScope'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { CopyCitationButton } from './KnowledgeHubTabs'
import { clampTopK, searchTopKLimit } from './knowledgeHubFormat'
import type { KnowledgeHubRefreshState, RefreshKnowledgeHubCapabilities } from './useKnowledgeHubCapabilityRefresh'
import { knowledgeHubSelection } from '../../../../shared/knowledgeHubLogic'
import { KnowledgeHubKbPicker } from './KnowledgeHubKbPicker'

const MODES: KnowledgeHubSearchMode[] = ['hybrid', 'vector', 'keyword']

export function KnowledgeHubSearchTest({
  serverId,
  connectionId,
  kb,
  kbs,
  selectedKbIds,
  onSelectionChange,
  capabilities,
  features,
  kbCapabilities,
  capabilityReadFailed,
  refreshState,
  onRefreshCapabilities,
  fence: parentFence,
  targetName,
  onFailure,
}: {
  serverId: string
  connectionId: string
  kb: KnowledgeHubKnowledgeBase
  kbs: KnowledgeHubKnowledgeBase[]
  selectedKbIds?: readonly string[]
  onSelectionChange: (ids: string[]) => void
  capabilities: KnowledgeHubCapabilities | null
  features: KnowledgeHubFeatures | null
  kbCapabilities: KnowledgeHubCapabilities | null
  capabilityReadFailed: boolean
  refreshState: KnowledgeHubRefreshState
  onRefreshCapabilities: RefreshKnowledgeHubCapabilities
  fence: () => KnowledgeHubRequestFence
  targetName: string
  onFailure: (failure: KnowledgeHubFailure) => void
}) {
  const fence = useKnowledgeHubReadFence(parentFence)
  const { t, i18n } = useTranslation('knowledgeHub')
  const { readable, selection } = knowledgeHubSelection(kb, kbs, selectedKbIds)
  const limit = searchTopKLimit(capabilities)
  const rewriteHintId = useId()
  const rewrite = kbCapabilities?.operations['search.queryRewrite']
  const canSearch = kb.access.canRead && kbCapabilities?.operations.search?.supported === true
  const supportsQueryRewrite = features?.queryRewrite === true && canSearch && rewrite?.supported === true
  const needsDeploymentCheck = features?.queryRewrite === true && canSearch &&
    (!rewrite || (!rewrite.supported && rewrite.reason === 'serverFeatureDisabled'))
  useEffect(() => {
    if (needsDeploymentCheck) void onRefreshCapabilities(true)
  }, [needsDeploymentCheck, onRefreshCapabilities])
  const checking = refreshState.pending || (needsDeploymentCheck && !refreshState.failure && refreshState.generation === 0)
  let rewriteHint = t('search.queryRewriteUnknown')
  if (!kb.access.canRead || rewrite?.reason === 'roleRequired') rewriteHint = t('capabilityReason.roleRequired')
  else if (rewrite?.reason === 'sessionExpired') rewriteHint = t('capabilityReason.sessionExpired')
  else if (features && !features.queryRewrite) rewriteHint = t('search.queryRewriteUpgrade')
  else if (checking) rewriteHint = t('search.queryRewriteChecking')
  else if (refreshState.failure || capabilityReadFailed) rewriteHint = t('search.queryRewriteReadFailed')
  else if (rewrite?.reason) rewriteHint = t(`capabilityReason.${rewrite.reason}`)
  else if (needsDeploymentCheck) rewriteHint = t('capabilityReason.serverFeatureDisabled')
  const canRetry = needsDeploymentCheck ||
    (kb.access.canRead && capabilityReadFailed && (!features || features.queryRewrite === true))
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<KnowledgeHubSearchMode>(
    MODES.includes(kb.retrieval?.mode as KnowledgeHubSearchMode)
      ? (kb.retrieval!.mode as KnowledgeHubSearchMode)
      : 'hybrid'
  )
  const [topK, setTopK] = useState(() => clampTopK(kb.retrieval?.topK ?? 10, limit))
  const [rerank, setRerank] = useState(kb.retrieval?.rerankEnabled ?? true)
  const [queryRewrite, setQueryRewrite] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const [result, setResult] = useState<KnowledgeHubSearchTestResult | null>(null)
  const ticket = useRef(0)
  const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 3 })
  const rewrites = result?.queryRewrites?.length
    ? result.queryRewrites
    : result?.rewrittenQuery ? [result.rewrittenQuery] : []
  const rewriteOutcome = result?.diagnostics?.queryRewriteOutcome
  const diagnostics = result?.diagnostics
  const rerankOutcome = diagnostics?.rerankOutcome ?? (
    diagnostics?.rerankError === 'rerank_failed' ? 'model_error' :
      diagnostics?.rerankError === 'no_model' ? 'no_model' : undefined
  )

  const run = async () => {
    const text = query.trim()
    if (!text || pending || !selection.length) return
    const request = ++ticket.current
    const scope = fence()
    setPending(true)
    setFailure(null)
    try {
      const response = await knowledgeHubApi.searchTest(serverId, {
        connectionId,
        kbIds: selection,
        query: text,
        mode,
        topK: clampTopK(topK, limit),
        rerank,
        ...(supportsQueryRewrite && queryRewrite ? { queryRewrite: true } : {}),
      })
      if (request !== ticket.current || !scope.accept(response)) return
      setResult(response)
    } catch (cause) {
      if (request !== ticket.current || !scope.current()) return
      const classified = classifyKnowledgeHubFailure(cause)
      if (classified.kind === 'scopeChanged') return
      setFailure(classified)
      onFailure(classified)
    } finally {
      // The response may be stale after a capability refresh. Its local submission still settled.
      if (request === ticket.current) setPending(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="knowledge-hub-search">
      <form
        className="flex flex-wrap items-end gap-3"
        noValidate
        onSubmit={event => {
          event.preventDefault()
          void run()
        }}
      >
        <div className="min-w-0 flex-1 basis-72">
          <label htmlFor="knowledge-hub-search-query" className="block text-sm text-text-secondary">
            {t('search.query')}
          </label>
          <InputWithIcon
            icon={<Search className="size-4" />}
            id="knowledge-hub-search-query"
            data-testid="knowledge-hub-search-query"
            maxLength={2000}
            placeholder={t('search.queryPlaceholder')}
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
        </div>
        <div>
          <label htmlFor="knowledge-hub-search-mode" className="mb-1 block text-sm text-text-secondary">
            {t('search.mode')}
          </label>
          <SettingsSelect
            id="knowledge-hub-search-mode"
            data-testid="knowledge-hub-search-mode"
            value={mode}
            onChange={event => setMode(event.target.value as KnowledgeHubSearchMode)}
          >
            {MODES.map(value => (
              <option key={value} value={value}>
                {t(`search.modes.${value}`)}
              </option>
            ))}
          </SettingsSelect>
        </div>
        <div className="w-24">
          <label htmlFor="knowledge-hub-search-topk" className="block text-sm text-text-secondary">
            {t('search.topK')}
          </label>
          <input
            id="knowledge-hub-search-topk"
            data-testid="knowledge-hub-search-topk"
            type="number"
            min={1}
            max={limit}
            step={1}
            value={topK}
            onChange={event => setTopK(Number(event.target.value))}
            onBlur={() => setTopK(value => clampTopK(value, limit))}
            className="mt-1 h-10 w-full rounded-xl border border-border bg-background px-3 text-base text-text-primary shadow-sm outline-none focus:border-focus/60 focus:ring-2 focus:ring-focus/15 max-md:h-11"
          />
        </div>
        <label className="flex h-10 items-center gap-2 text-sm text-text-secondary max-md:h-11">
          <Switch
            checked={rerank}
            onCheckedChange={setRerank}
            aria-label={t('search.rerank')}
            data-testid="knowledge-hub-search-rerank"
          />
          {t('search.rerank')}
        </label>
        <label className="flex h-10 items-center gap-2 text-sm text-text-secondary max-md:h-11" title={t('search.queryRewriteHint')}>
          <Switch
            checked={supportsQueryRewrite && queryRewrite}
            disabled={!supportsQueryRewrite}
            onCheckedChange={setQueryRewrite}
            aria-label={t('search.queryRewrite')}
            aria-description={t('search.queryRewriteHint')}
            aria-describedby={supportsQueryRewrite ? undefined : rewriteHintId}
            data-testid="knowledge-hub-search-query-rewrite"
          />
          {t('search.queryRewrite')}
        </label>
        <div className="flex h-10 items-center max-md:h-11">
          <KnowledgeHubKbPicker
            testId="knowledge-hub-search"
            below
            kbs={readable}
            selection={selection}
            disabled={pending}
            onChange={ids => {
              onSelectionChange(ids)
              setResult(null)
              setFailure(null)
            }}
          />
        </div>
        <Button
          type="submit"
          variant="primary"
          className="relative"
          data-testid="knowledge-hub-search-run"
          disabled={pending || !query.trim() || !selection.length}
        >
          <ButtonPendingContent pending={pending} pendingLabel={t('search.running')}>
            {t('search.run')}
          </ButtonPendingContent>
        </Button>
      </form>
      {!supportsQueryRewrite && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
          <span id={rewriteHintId} role="status">{rewriteHint}</span>
          {canRetry && (
            <Button type="button" size="sm" variant="ghost" disabled={refreshState.pending}
              data-testid="knowledge-hub-search-refresh" onClick={() => void onRefreshCapabilities()}>
              {t('connection.refreshCapabilities')}
            </Button>
          )}
        </div>
      )}
      {failure && <KnowledgeHubFailureLine failure={failure} target={targetName} onRetry={() => void run()} />}
      {result && (
        <section aria-live="polite" className="min-h-0 flex-1 overflow-y-auto" data-testid="knowledge-hub-search-results">
          <p className="mb-2 text-xs text-text-muted">
            {t('search.summary', { count: result.hits.length })}
            {typeof result.tookMs === 'number' ? ` · ${t('search.took', { ms: result.tookMs })}` : ''}
          </p>
          {rewrites.length > 0 && (
            <div className="mb-3 space-y-1 break-words text-sm text-text-secondary" data-testid="knowledge-hub-search-rewrites">
              <p>{t('search.rewrittenQueries')}</p>
              <ol className="list-decimal space-y-1 pl-5">
                {rewrites.map((rewrite, index) => <li key={`${index}:${rewrite}`}>{rewrite}</li>)}
              </ol>
            </div>
          )}
          {rewriteOutcome && rewriteOutcome !== 'ok' && (
            <p className="mb-3 text-sm text-text-secondary" data-testid="knowledge-hub-search-rewrite-outcome">
              {t(`search.queryRewriteOutcome.${rewriteOutcome}`)}
            </p>
          )}
          {result.hits.length === 0 ? (
            <p className="py-8 text-center text-sm text-text-secondary">{t('search.noHits')}</p>
          ) : (
            <ol className="space-y-2">
              {result.hits.map((hit, index) => (
                <li
                  key={`${hit.chunkId}:${index}`}
                  className="rounded-lg border border-border/60 p-3"
                  data-testid="knowledge-hub-search-hit"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-text-primary">{hit.docTitle}</p>
                      <p className="text-xs text-text-muted">
                        {selection.length > 1 && hit.kbName && `${hit.kbName} · `}
                        {t('search.score', { score: number.format(hit.score) })} ·{' '}
                        {t(`search.matchType.${hit.matchType}`, { defaultValue: hit.matchType })} ·{' '}
                        {t('documents.chunkIndex', { index: hit.index + 1 })}
                      </p>
                    </div>
                    <CopyCitationButton handle={hit.citationHandle} />
                  </div>
                  <p className="mt-2 line-clamp-4 whitespace-pre-wrap break-words text-sm leading-6 text-text-secondary">
                    {hit.snippet?.text || hit.content}
                  </p>
                </li>
              ))}
            </ol>
          )}
          {(rerankOutcome || diagnostics?.vectorSkipped || diagnostics?.keywordSkipped) && (
            <details className="mt-3 text-xs text-text-secondary">
              <summary className="cursor-pointer text-text-muted">{t('details.toggle')}</summary>
              <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
                {rerankOutcome && (
                  <>
                    <dt className="text-text-muted">{t('search.rerankOutcome')}</dt>
                    <dd>{t(`search.rerankStatuses.${rerankOutcome}`, { defaultValue: t('search.rerankStatuses.unknown') })}</dd>
                  </>
                )}
                {diagnostics?.vectorSkipped && (
                  <>
                    <dt className="text-text-muted">{t('search.vectorSkipped')}</dt>
                    <dd>{t('search.yes')}</dd>
                  </>
                )}
                {diagnostics?.keywordSkipped && (
                  <>
                    <dt className="text-text-muted">{t('search.keywordSkipped')}</dt>
                    <dd>{t('search.yes')}</dd>
                  </>
                )}
              </dl>
            </details>
          )}
        </section>
      )}
    </div>
  )
}
