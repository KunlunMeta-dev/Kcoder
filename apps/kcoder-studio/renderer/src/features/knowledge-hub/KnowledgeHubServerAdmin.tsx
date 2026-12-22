import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { FIELD_CLASS } from './KnowledgeHubKbSettingsFields'
import { classifyKnowledgeHubFailure, knowledgeHubFailureText, type KnowledgeHubFailureKind } from './knowledgeHubErrors'
import { formatBytes, formatDate } from './knowledgeHubFormat'
import { LoadingLine } from './KnowledgeHubParts'

type Check = { ok?: boolean }
type SystemStatus = {
  version?: string
  database?: Check
  queue?: Check & { mode?: 'redis' | 'inline'; pending?: number; active?: number; failed?: number; deadLetters?: number }
  docreader?: Check & { configured?: boolean }
  storage?: Check & { kind?: 'local' | 's3' }
  limits?: { maxUploadBytes?: number; maxSearchTopK?: number; maxPageSize?: number }
  supportedFileTypes?: string[]
}

const AUDIT_PAGE_SIZE = 50
const FILTER_KEYS = ['action', 'actorId', 'workspaceId', 'since', 'until'] as const
const EMPTY_FILTERS = { action: '', actorId: '', workspaceId: '', since: '', until: '' }
type FilterDraft = typeof EMPTY_FILTERS
type AuditFilters = Partial<FilterDraft>
type AuditQuery = { filters: AuditFilters }
type Outcome = 'success' | 'failure' | 'denied'
type AuditRow = {
  id: string; at: string | null; actor: string; action: string; targetType: string; targetId: string;
  workspaceId: string; outcome: Outcome | null;
}
type AuditPage = { items: AuditRow[]; nextCursor: string | null }
type AuditLoad = {
  api: KnowledgeConsoleApi; query: AuditQuery; page?: AuditPage; cursors: string[];
  error?: KnowledgeHubFailureKind; moreError?: KnowledgeHubFailureKind; loadingMore?: boolean;
}

const number = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
const text = (value: unknown): string => typeof value === 'string' ? value.trim().slice(0, 160) : ''

function readAuditRows(value: unknown): AuditPage {
  if (!value || typeof value !== 'object') throw new Error('Invalid audit page')
  const { items, nextCursor } = value as { items?: unknown; nextCursor?: unknown }
  if (!Array.isArray(items)) throw new Error('Invalid audit page')
  const rows: AuditRow[] = []
  const seen = new Set<string>()
  for (const value of items) {
    if (!value || typeof value !== 'object') continue
    const row = value as Record<string, unknown>
    const id = number(row.id)?.toString() ?? text(row.id)
    const action = text(row.action)
    if (!id || !action || seen.has(id)) continue
    seen.add(id)
    const at = text(row.at)
    const outcome = row.outcome === 'success' || row.outcome === 'failure' || row.outcome === 'denied'
      ? row.outcome : null
    // Project only the fields displayed in Studio. Upstream metadata can contain credentials.
    rows.push({
      id, action, outcome, at: Number.isFinite(Date.parse(at)) ? at : null,
      actor: text(row.actorName) || text(row.actorId),
      targetType: text(row.targetType), targetId: text(row.targetId), workspaceId: text(row.workspaceId),
    })
  }
  return { items: rows, nextCursor: typeof nextCursor === 'string' && nextCursor ? nextCursor : null }
}

function toAuditFilters(draft: FilterDraft): AuditFilters | null {
  const since = draft.since ? Date.parse(draft.since) : undefined
  const until = draft.until ? Date.parse(draft.until) : undefined
  if ((since !== undefined && !Number.isFinite(since)) || (until !== undefined && !Number.isFinite(until)) ||
    (since !== undefined && until !== undefined && since > until)) return null
  const filters: AuditFilters = {}
  for (const key of ['action', 'actorId', 'workspaceId'] as const) {
    const value = draft[key].trim()
    if (value) filters[key] = value
  }
  if (since !== undefined) filters.since = new Date(since).toISOString()
  if (until !== undefined) filters.until = new Date(until).toISOString()
  return filters
}

export function KnowledgeHubServerAdmin({ api, section }: { api: KnowledgeConsoleApi; section: 'system' | 'audit' }) {
  return section === 'system' ? <ServerStatus api={api} /> : <AuditLog api={api} />
}

function ReadFailure({ kind, retry }: { kind: KnowledgeHubFailureKind; retry: () => void }) {
  const { t } = useTranslation('knowledgeHub')
  return (
    <div role="alert" className="flex items-start justify-between gap-3 rounded-lg bg-destructive/5 px-3 py-2 text-sm text-destructive">
      <p>{knowledgeHubFailureText(t, { kind, error: null, message: '' })}</p>
      <Button type="button" size="sm" variant="ghost" onClick={retry}>{t('actions.retry')}</Button>
    </div>
  )
}

function ServerStatus({ api }: { api: KnowledgeConsoleApi }) {
  const { t, i18n } = useTranslation('knowledgeHub')
  const [revision, setRevision] = useState(0)
  const [response, setResponse] = useState<{
    api: KnowledgeConsoleApi; revision: number; status?: SystemStatus; error?: KnowledgeHubFailureKind;
  }>()
  const current = response?.api === api && response.revision === revision ? response : undefined
  const status = current?.status
  const reload = () => setRevision(value => value + 1)
  useEffect(() => {
    let active = true
    void api.read<SystemStatus>('system').then(status => {
      if (!status || typeof status !== 'object') throw new Error('Invalid server status')
      if (active) setResponse({ api, revision, status })
    }).catch(cause => {
      if (active) setResponse({ api, revision, error: classifyKnowledgeHubFailure(cause).kind })
    })
    return () => { active = false }
  }, [api, revision])

  const unknown = t('serverAdmin.unknown')
  const formatCount = (value: unknown) => {
    const count = number(value)
    return count === null ? unknown : new Intl.NumberFormat(i18n.language).format(count)
  }
  const health = (ok: boolean | undefined) => ok === true ? t('serverAdmin.healthy') : ok === false ? t('serverAdmin.unavailable') : unknown
  const queueMode = status?.queue?.mode
  const storageKind = status?.storage?.kind
  const uploadLimit = number(status?.limits?.maxUploadBytes)
  const topKLimit = number(status?.limits?.maxSearchTopK)
  const pageSizeLimit = number(status?.limits?.maxPageSize)
  const version = typeof status?.version === 'string' && /^[\w.+-]{1,80}$/.test(status.version) ? status.version : unknown
  const fileTypes = Array.isArray(status?.supportedFileTypes)
    ? [...new Set(status.supportedFileTypes.filter(value => typeof value === 'string' && /^[a-z0-9]{1,16}$/.test(value)))].slice(0, 100)
    : []
  return (
    <section className="space-y-3" aria-label={t('serverAdmin.system')} data-testid="knowledge-hub-server-system">
      <div className="flex justify-end">
        <Button type="button" variant="outline" size="sm" disabled={!current} onClick={reload}>{t('actions.refresh')}</Button>
      </div>
      {!current && <LoadingLine label={t('serverAdmin.loadingSystem')} />}
      {current?.error && <ReadFailure kind={current.error} retry={reload} />}
      {status && (
        <dl className="divide-y divide-border/60 rounded-lg border border-border/60 text-sm">
          <StatusItem label={t('serverAdmin.version')} value={version} />
          <StatusItem label={t('serverAdmin.database')} value={health(status.database?.ok)} />
          <StatusItem label={t('serverAdmin.queue')} value={queueMode === 'redis' || queueMode === 'inline'
            ? `${t(`serverAdmin.queueMode.${queueMode}`)} · ${health(status.queue?.ok)}` : health(status.queue?.ok)}
            description={t('serverAdmin.queueCounts', {
              pending: formatCount(status.queue?.pending), active: formatCount(status.queue?.active),
              failed: formatCount(status.queue?.failed), dead: formatCount(status.queue?.deadLetters),
            })} />
          <StatusItem label={t('serverAdmin.docreader')} value={status.docreader?.configured === false
            ? t('serverAdmin.notConfigured') : health(status.docreader?.ok)} />
          <StatusItem label={t('serverAdmin.storage')} value={storageKind === 'local' || storageKind === 's3'
            ? `${t(`serverAdmin.storageKind.${storageKind}`)} · ${health(status.storage?.ok)}` : health(status.storage?.ok)} />
          {uploadLimit !== null && <StatusItem label={t('serverAdmin.uploadLimit')} value={formatBytes(uploadLimit, i18n.language)} />}
          {topKLimit !== null && <StatusItem label={t('serverAdmin.searchLimit')} value={formatCount(topKLimit)} />}
          {pageSizeLimit !== null && <StatusItem label={t('serverAdmin.pageLimit')} value={formatCount(pageSizeLimit)} />}
          {fileTypes.length > 0 && <StatusItem label={t('serverAdmin.fileTypes')} value={fileTypes.join(', ')} />}
        </dl>
      )}
    </section>
  )
}

function StatusItem({ label, value, description }: { label: string; value: string; description?: string }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2 px-3 py-2">
      <dt className="text-text-secondary">{label}</dt>
      <dd className="min-w-0 break-words text-right">
        <span className="tabular-nums">{value}</span>
        {description && <p className="mt-1 text-xs text-text-muted">{description}</p>}
      </dd>
    </div>
  )
}

function AuditLog({ api }: { api: KnowledgeConsoleApi }) {
  const { t, i18n } = useTranslation('knowledgeHub')
  const [draft, setDraft] = useState<FilterDraft>(EMPTY_FILTERS)
  const [query, setQuery] = useState<AuditQuery>({ filters: {} })
  const [invalid, setInvalid] = useState(false)
  const [result, setResult] = useState<AuditLoad>()
  const owner = useRef<object | null>(null)
  const inFlight = useRef<object | null>(null)
  const current = result?.api === api && result.query === query ? result : undefined
  const restart = () => setQuery(previous => ({ filters: previous.filters }))
  useEffect(() => {
    const active = {}
    owner.current = active
    const first = { api, query, cursors: [] }
    void api.read('audit', { ...query.filters, limit: AUDIT_PAGE_SIZE }).then(value => {
      if (owner.current === active) setResult({ ...first, page: readAuditRows(value) })
    }).catch(cause => {
      if (owner.current === active) setResult({ ...first, error: classifyKnowledgeHubFailure(cause).kind })
    })
    return () => {
      if (owner.current === active) owner.current = null
      if (inFlight.current === active) inFlight.current = null
    }
  }, [api, query])

  const loadMore = async () => {
    const active = owner.current
    const cursor = current?.page?.nextCursor
    if (!active || !current?.page || !cursor || inFlight.current === active) return
    inFlight.current = active
    setResult({ ...current, loadingMore: true, moreError: undefined })
    try {
      const next = readAuditRows(await api.read('audit', { ...query.filters, limit: AUDIT_PAGE_SIZE, cursor }))
      if (owner.current !== active) return
      const cursors = [...current.cursors, cursor]
      const seen = new Set(current.page.items.map(item => item.id))
      const items = [...current.page.items, ...next.items.filter(item => !seen.has(item.id))]
      setResult({ api, query, cursors, page: { items, nextCursor: next.nextCursor && !cursors.includes(next.nextCursor) ? next.nextCursor : null } })
    } catch (cause) {
      if (owner.current !== active) return
      const error = classifyKnowledgeHubFailure(cause).kind
      if (error === 'forbidden' || error === 'sessionExpired' || error === 'clearanceRequired' || error === 'scopeChanged') {
        setResult({ api, query, cursors: [], error })
      } else {
        setResult({ ...current, loadingMore: false, moreError: error })
      }
    } finally {
      if (inFlight.current === active) inFlight.current = null
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const filters = toAuditFilters(draft)
    setInvalid(!filters)
    if (filters) setQuery({ filters })
  }
  const rows = current?.page?.items ?? []
  const unavailable = t('serverAdmin.unknown')
  return (
    <section className="space-y-3" aria-label={t('serverAdmin.audit')} data-testid="knowledge-hub-server-audit">
      <form className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-3" onSubmit={submit}>
        {FILTER_KEYS.map(key => (
          <label key={key} className="text-sm text-text-secondary">
            {t(`serverAdmin.${key}`)}
            <input className={FIELD_CLASS} type={key === 'since' || key === 'until' ? 'datetime-local' : 'text'}
              value={draft[key]} onChange={event => {
                setDraft(previous => ({ ...previous, [key]: event.target.value }))
                setInvalid(false)
              }} />
          </label>
        ))}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm">{t('serverAdmin.apply')}</Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => {
            setDraft(EMPTY_FILTERS)
            setInvalid(false)
            setQuery({ filters: {} })
          }}>{t('serverAdmin.clear')}</Button>
        </div>
      </form>
      {invalid && <p role="alert" className="text-sm text-destructive">{t('serverAdmin.invalidRange')}</p>}
      {!current && <LoadingLine label={t('serverAdmin.loadingAudit')} />}
      {current?.error && <ReadFailure kind={current.error} retry={restart} />}
      {current?.page && (rows.length === 0 ? <p className="text-sm text-text-secondary">{t('serverAdmin.auditEmpty')}</p> : (
        <div className="overflow-x-auto rounded-lg border border-border/60">
          <table className="w-full min-w-[42rem] text-left text-sm">
            <thead className="border-b border-border/60 bg-surface text-text-secondary">
              <tr>{(['time', 'actor', 'action', 'target', 'workspaceId', 'outcome'] as const).map(key => (
                <th key={key} scope="col" className="px-3 py-2 font-medium">{t(`serverAdmin.${key}`)}</th>
              ))}</tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {rows.map(row => (
                <tr key={row.id}>
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums">{row.at ? formatDate(row.at, i18n.language) : unavailable}</td>
                  <td className="break-all px-3 py-2">{row.actor || unavailable}</td>
                  <td className="break-all px-3 py-2 font-mono text-xs">{row.action}</td>
                  <td className="break-all px-3 py-2">{[row.targetType, row.targetId].filter(Boolean).join(' · ') || unavailable}</td>
                  <td className="break-all px-3 py-2">{row.workspaceId || unavailable}</td>
                  <td className="px-3 py-2">{row.outcome ? t(`serverAdmin.outcomes.${row.outcome}`) : unavailable}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {current?.moreError && <ReadFailure kind={current.moreError} retry={() => void loadMore()} />}
      {current?.page?.nextCursor && !current.moreError && (
        <Button type="button" variant="outline" size="sm" disabled={current.loadingMore} onClick={() => void loadMore()}>
          <ButtonPendingContent pending={current.loadingMore === true}>{t('actions.loadMore')}</ButtonPendingContent>
        </Button>
      )}
    </section>
  )
}
