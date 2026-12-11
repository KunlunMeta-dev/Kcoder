import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ListChecks, ListTree, LoaderCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useTranslation } from '@/hooks/useTranslation'
import {
  captureAccountContextRevision,
  listenAccountContextChanges,
} from '@/kcoder/accountContextEvents'
import {
  knowledgeApi,
  type WikiJob,
  type WikiPendingUnit,
  type WikiSource,
} from '@/kcoder/knowledgeApi'
import { WikiError } from './WikiError'
import { wikiPendingReasonKey, wikiRequestKey } from './wikiVerification'

/** The host organizes at most this many units of one source revision per request. */
export const WIKI_PENDING_ORGANIZE_LIMIT = 64

interface WikiPendingUnitsProps {
  serverId: string
  libraryId: string
  isCurrent: () => boolean
  sources: WikiSource[]
  canOrganize: boolean
  refreshSignal: number
  /** Reports whether the target persists pending units at all. */
  onSupportChange?: (supported: boolean) => void
  onJobStarted?: (job: WikiJob) => void
  onShowJob?: (jobId: string) => void
}

const selectionKey = (ids: Iterable<string>) => JSON.stringify([...ids].sort())

interface PendingBatch {
  groups: string[][]
  next: number
  submitted: number
  key?: string
  language: string
  accountCurrent: (target: string) => boolean
}

function pendingGroups(units: Iterable<WikiPendingUnit>): string[][] {
  const byRevision = new Map<string, WikiPendingUnit[]>()
  for (const unit of units) {
    const identity = JSON.stringify([unit.sourceId, unit.sourceRevision])
    const group = byRevision.get(identity)
    if (group) group.push(unit)
    else byRevision.set(identity, [unit])
  }
  return [...byRevision.values()].flatMap(group => {
    group.sort((left, right) => left.firstLine - right.firstLine || left.lastLine - right.lastLine)
    const groups: string[][] = []
    for (let offset = 0; offset < group.length; offset += WIKI_PENDING_ORGANIZE_LIMIT) {
      groups.push(
        group.slice(offset, offset + WIKI_PENDING_ORGANIZE_LIMIT).map(unit => unit.pendingId)
      )
    }
    return groups
  })
}

/**
 * Required source units no published page organizes yet. They are organized
 * only after an explicit user action; the host never does it automatically.
 */
export function WikiPendingUnits({ serverId, libraryId, ...props }: WikiPendingUnitsProps) {
  const [accountRevision, setAccountRevision] = useState(0)
  useLayoutEffect(
    () =>
      listenAccountContextChanges(target => {
        if (target === serverId) setAccountRevision(previous => previous + 1)
      }),
    [serverId]
  )
  return (
    <ScopedWikiPendingUnits
      key={JSON.stringify([serverId, libraryId, accountRevision])}
      serverId={serverId}
      libraryId={libraryId}
      {...props}
    />
  )
}

function ScopedWikiPendingUnits({
  serverId,
  libraryId,
  isCurrent,
  sources,
  canOrganize,
  refreshSignal,
  onSupportChange,
  onJobStarted,
  onShowJob,
}: WikiPendingUnitsProps) {
  const { t, i18n } = useTranslation('knowledge')
  const [supported, setSupported] = useState(false)
  const [items, setItems] = useState<WikiPendingUnit[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [includeClosed, setIncludeClosed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [organizing, setOrganizing] = useState<'selected' | 'all' | null>(null)
  const [selectionUnconfirmed, setSelectionUnconfirmed] = useState(false)
  const [batchProgress, setBatchProgress] = useState<{
    submitted: number
    jobs: number
    remaining: number
  } | null>(null)
  const [started, setStarted] = useState<WikiJob | null>(null)
  const [error, setError] = useState('')
  // An explicit retry of the identical selection reuses the same request key.
  const request = useRef<{ selection: string; key: string } | null>(null)
  const pendingBatch = useRef<PendingBatch | null>(null)
  const organizingNow = useRef(false)
  const mounted = useRef(false)
  const organizationEnabled = useRef(canOrganize)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useLayoutEffect(() => {
    organizationEnabled.current = canOrganize
  }, [canOrganize])
  const generation = useRef(0)
  // Callers may pass inline callbacks; a ref keeps them out of the load identity.
  const supportChanged = useRef(onSupportChange)
  useEffect(() => {
    supportChanged.current = onSupportChange
  }, [onSupportChange])
  const live = useCallback(
    (attempt: number) => isCurrent() && attempt === generation.current,
    [isCurrent]
  )
  const load = useCallback(
    async (afterId?: string) => {
      const attempt = afterId ? generation.current : ++generation.current
      setLoading(true)
      try {
        const result = await knowledgeApi.pendingUnits(serverId, libraryId, {
          includeClosed,
          afterId,
        })
        if (!live(attempt)) return
        const available = result.supported !== false
        setSupported(available)
        supportChanged.current?.(available)
        const page = available ? result.items : []
        setItems(previous => (afterId ? [...previous, ...page] : page))
        setCursor(available ? (result.nextAfterId ?? null) : null)
        if (!afterId)
          setSelected(previous => {
            const open = new Set(
              page.filter(item => item.status === 'open').map(item => item.pendingId)
            )
            const kept = [...previous].filter(id => open.has(id))
            return kept.length === previous.size ? previous : new Set(kept)
          })
      } catch (cause) {
        if (live(attempt)) setError(String(cause instanceof Error ? cause.message : cause))
      } finally {
        if (live(attempt)) setLoading(false)
      }
    },
    [serverId, libraryId, includeClosed, live]
  )
  useEffect(() => {
    let active = true
    const lifetime = generation
    queueMicrotask(() => {
      if (active) void load()
    })
    return () => {
      active = false
      ++lifetime.current
    }
  }, [load, refreshSignal])

  // Pending ranges are absolute source lines; 0 means the host had no line map.
  const lines = (unit: WikiPendingUnit) =>
    unit.firstLine > 0
      ? t('sourceLines', { start: unit.firstLine, end: Math.max(unit.firstLine, unit.lastLine) })
      : t('pendingUnits.linesUnknown')
  const sourceFor = (unit: WikiPendingUnit) =>
    sources.find(source => source.sourceId === unit.sourceId)
  // A unit of an older source revision cannot be organized against the current one.
  const stale = (unit: WikiPendingUnit) => {
    const source = sourceFor(unit)
    return Boolean(source && (source.removed || source.revisionId !== unit.sourceRevision))
  }
  const anchor = items.find(item => selected.has(item.pendingId))
  const selectable = (unit: WikiPendingUnit) =>
    canOrganize &&
    unit.status === 'open' &&
    !stale(unit) &&
    (!anchor ||
      (anchor.sourceId === unit.sourceId && anchor.sourceRevision === unit.sourceRevision)) &&
    (selected.has(unit.pendingId) || selected.size < WIKI_PENDING_ORGANIZE_LIMIT)
  const toggle = (unit: WikiPendingUnit) =>
    setSelected(previous => {
      const next = new Set(previous)
      if (next.has(unit.pendingId)) next.delete(unit.pendingId)
      else next.add(unit.pendingId)
      return next
    })

  const organize = async () => {
    const pendingIds = [...selected]
    if (!canOrganize || organizingNow.current || pendingBatch.current || !pendingIds.length) return
    const accountCurrent = captureAccountContextRevision()
    const owned = () => mounted.current && isCurrent() && accountCurrent(serverId)
    if (!owned()) return
    const selection = selectionKey(pendingIds)
    if (request.current?.selection !== selection)
      request.current = { selection, key: wikiRequestKey('pending') }
    const key = request.current.key
    const attempt = generation.current
    organizingNow.current = true
    setOrganizing('selected')
    setError('')
    setStarted(null)
    setBatchProgress(null)
    try {
      const job = await knowledgeApi.organizePending(
        serverId,
        libraryId,
        pendingIds,
        key,
        i18n.language
      )
      request.current = null
      if (!owned()) return
      setSelectionUnconfirmed(false)
      setStarted(job)
      setSelected(new Set())
      onJobStarted?.(job)
      if (live(attempt)) void load()
    } catch (cause) {
      // No automatic retry: an unknown outcome keeps the key for an explicit retry.
      if (owned()) {
        setSelectionUnconfirmed(true)
        setError(String(cause instanceof Error ? cause.message : cause))
      }
    } finally {
      organizingNow.current = false
      if (owned()) setOrganizing(null)
    }
  }

  const organizeAll = async () => {
    if (!canOrganize || organizingNow.current || request.current) return
    const accountCurrent = pendingBatch.current?.accountCurrent ?? captureAccountContextRevision()
    const owned = () => mounted.current && isCurrent() && accountCurrent(serverId)
    if (!owned()) return
    organizingNow.current = true
    setOrganizing('all')
    setError('')
    let latest: WikiJob | undefined
    try {
      let batch = pendingBatch.current
      if (!batch) {
        setBatchProgress(null)
        setStarted(null)
        const units = new Map<string, WikiPendingUnit>()
        const seenCursors = new Set<string>()
        let afterId: string | undefined
        do {
          const result = await knowledgeApi.pendingUnits(serverId, libraryId, { afterId }, 100)
          if (!owned() || !organizationEnabled.current) return
          if (result.supported === false) {
            setSupported(false)
            supportChanged.current?.(false)
            return
          }
          for (const unit of result.items) {
            if (unit.status === 'open') units.set(unit.pendingId, unit)
          }
          afterId = result.nextAfterId ?? undefined
          if (afterId && seenCursors.has(afterId)) throw new Error(t('errorRequest'))
          if (afterId) seenCursors.add(afterId)
        } while (afterId)

        // The visible source catalog is paginated independently. Read until
        // every candidate source is found, or its absence is established.
        const remainingSources = new Set([...units.values()].map(unit => unit.sourceId))
        const revisions = new Map<string, string>()
        seenCursors.clear()
        afterId = undefined
        while (remainingSources.size) {
          const result = await knowledgeApi.sources(serverId, libraryId, afterId, 100)
          if (!owned() || !organizationEnabled.current) return
          for (const source of result.items) {
            if (remainingSources.delete(source.sourceId) && !source.removed) {
              revisions.set(source.sourceId, source.revisionId)
            }
          }
          afterId = result.nextAfterId ?? undefined
          if (!afterId) break
          if (seenCursors.has(afterId)) throw new Error(t('errorRequest'))
          seenCursors.add(afterId)
        }
        const groups = pendingGroups(
          [...units.values()].filter(unit => revisions.get(unit.sourceId) === unit.sourceRevision)
        )
        batch = { groups, next: 0, submitted: 0, language: i18n.language, accountCurrent }
        pendingBatch.current = batch
        setBatchProgress({ submitted: 0, jobs: 0, remaining: groups.length })
      }
      while (batch.next < batch.groups.length && owned() && organizationEnabled.current) {
        const ids = batch.groups[batch.next]
        // Keep this identity until the host acknowledges this exact group.
        batch.key ??= wikiRequestKey('pending')
        const job = await knowledgeApi.organizePending(
          serverId,
          libraryId,
          ids,
          batch.key,
          batch.language
        )
        if (!owned()) return
        latest = job
        batch.next++
        batch.submitted += ids.length
        batch.key = undefined
        setBatchProgress({
          submitted: batch.submitted,
          jobs: batch.next,
          remaining: batch.groups.length - batch.next,
        })
        setStarted(job)
        setSelected(new Set())
      }
      if (batch.next === batch.groups.length) pendingBatch.current = null
    } catch (cause) {
      if (owned()) setError(String(cause instanceof Error ? cause.message : cause))
    } finally {
      organizingNow.current = false
      if (owned()) {
        setOrganizing(null)
        if (latest) {
          onJobStarted?.(latest)
          void load()
        }
      }
    }
  }

  if (!supported || (!items.length && !includeClosed && !started && !batchProgress)) return null
  const active = items.filter(item => item.status === 'open' || item.status === 'organizing')
  const batchRemaining = (batchProgress?.remaining ?? 0) > 0
  const canStartBatch = Boolean(
    cursor || items.some(item => item.status === 'open' && !stale(item))
  )
  return (
    <details
      open
      className="group/pending rounded-xl border border-border/50 bg-surface/30 text-xs text-text-secondary"
      data-testid="wiki-pending-units"
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1 font-medium text-text-primary">
          {t('pendingUnits.title', { count: active.length })}
        </span>
        <ChevronDown
          className="size-4 shrink-0 text-text-muted transition-transform group-open/pending:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="space-y-2 px-3 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 text-text-muted">{t('pendingUnits.hint')}</p>
          {canOrganize && (canStartBatch || batchRemaining) && (
            <Button
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={Boolean(organizing) || selectionUnconfirmed}
              title={selectionUnconfirmed ? t('pendingUnits.confirmSelectionFirst') : undefined}
              data-testid="wiki-pending-organize-all"
              onClick={() => void organizeAll()}
            >
              {organizing === 'all' ? <LoaderCircle className="animate-spin" /> : <ListTree aria-hidden="true" />}
              {t(
                organizing === 'all'
                  ? 'pendingUnits.submitting'
                  : batchRemaining
                    ? 'pendingUnits.organizeAllContinue'
                    : 'pendingUnits.organizeAll'
              )}
            </Button>
          )}
        </div>
        {error && (
          <WikiError
            error={error}
            summary={batchRemaining ? t('pendingUnits.batchInterrupted') : undefined}
          />
        )}
        {(started || (batchProgress && !batchRemaining)) && (
          <p
            role="status"
            className="flex flex-wrap items-center gap-2"
            data-testid="wiki-pending-started"
          >
            {batchProgress
              ? batchProgress.jobs
                ? t('pendingUnits.batchStarted', {
                    count: batchProgress.submitted,
                    jobs: batchProgress.jobs,
                  })
                : t('pendingUnits.batchEmpty')
              : t('pendingUnits.started')}
            {onShowJob && started && (
              <Button
                size="sm"
                variant="ghost"
                className="max-md:min-h-11"
                data-testid="wiki-pending-show-job"
                onClick={() => onShowJob(started.id)}
              >
                {t('pendingUnits.showJob')}
              </Button>
            )}
          </p>
        )}
        <ul className="max-h-64 divide-y divide-border/40 overflow-y-auto pe-3 [scrollbar-gutter:stable]">
          {items.map(unit => {
            const source = sourceFor(unit)
            const id = `wiki-pending-${unit.pendingId}`
            return (
              <li
                key={unit.pendingId}
                className="flex min-w-0 items-start gap-3 py-2"
                data-testid={id}
                data-state={unit.status}
              >
                <Checkbox
                  id={`${id}-select`}
                  className="mt-0.5"
                  aria-label={t('pendingUnits.select', {
                    title: source?.title ?? unit.sourceId,
                    lines: lines(unit),
                  })}
                  data-testid={`${id}-select`}
                  checked={selected.has(unit.pendingId)}
                  disabled={Boolean(organizing) || batchRemaining || !selectable(unit)}
                  onChange={() => toggle(unit)}
                />
                <label htmlFor={`${id}-select`} className="min-w-0 flex-1 space-y-0.5">
                  <span className="block truncate text-text-primary" title={source?.title}>
                    {source?.title ?? unit.sourceId}
                    <span className="text-text-muted"> · {lines(unit)}</span>
                  </span>
                  <span className="block text-text-muted">
                    {t(wikiPendingReasonKey(unit.reasonCode))}
                  </span>
                  {stale(unit) && unit.status === 'open' && (
                    <span className="block text-text-muted">{t('pendingUnits.sourceChanged')}</span>
                  )}
                </label>
                <span className="flex shrink-0 flex-col items-end gap-1">
                  <span className="text-text-muted">{t(`pendingUnits.status.${unit.status}`)}</span>
                  {unit.organizeJobId && onShowJob && unit.status === 'organizing' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      data-testid={`${id}-job`}
                      onClick={() => onShowJob(unit.organizeJobId!)}
                    >
                      {t('pendingUnits.showJob')}
                    </Button>
                  )}
                </span>
              </li>
            )
          })}
        </ul>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            disabled={!canOrganize || Boolean(organizing) || batchRemaining || !selected.size}
            data-testid="wiki-pending-organize"
            onClick={() => void organize()}
          >
            {organizing === 'selected' ? <LoaderCircle className="animate-spin" /> : <ListChecks />}
            {t('pendingUnits.organize', { count: selected.size })}
          </Button>
          {cursor && (
            <Button
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              disabled={loading}
              data-testid="wiki-pending-more"
              onClick={() => void load(cursor)}
            >
              {t('more')}
            </Button>
          )}
          <label className="ml-auto flex min-h-11 items-center gap-2 text-text-muted">
            <Checkbox
              checked={includeClosed}
              data-testid="wiki-pending-include-closed"
              onChange={event => setIncludeClosed(event.target.checked)}
            />
            {t('pendingUnits.includeClosed')}
          </label>
        </div>
        {selected.size > 0 && <p className="text-text-muted">{t('pendingUnits.sameSourceHint')}</p>}
      </div>
    </details>
  )
}
