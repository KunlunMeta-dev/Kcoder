import { useCallback, useEffect, useRef, useState } from 'react'
import { LoaderCircle, Scale } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import {
  knowledgeApi,
  type WikiConflictDecision,
  type WikiPageConflict,
} from '@/kcoder/knowledgeApi'
import { WikiError } from './WikiError'
import { wikiDecisionFailure, wikiRequestKey } from './wikiVerification'

interface WikiConflictsProps {
  serverId: string
  libraryId: string
  pageId: string
  /** The reader's displayed revision is the decision precondition. */
  expectedRevision: string
  isCurrent: () => boolean
  canDecide: boolean
  /** A decision changed the page's open conflicts; re-read the page. */
  onDecided?: (conflict: WikiPageConflict) => void
  /** The host rejected a decision because the page moved on; reload it. */
  onPageChanged?: () => void
}

const SEVERITY_STYLE: Record<WikiPageConflict['severity'], string> = {
  high: 'bg-destructive/10 text-destructive',
  medium: 'bg-warning/10 text-warning',
  low: 'bg-surface text-text-muted',
}

function wikiConflictLines(
  conflict: Pick<WikiPageConflict, 'firstLine' | 'lastLine'>,
  t: (key: string, options?: Record<string, unknown>) => string
) {
  return conflict.firstLine === conflict.lastLine
    ? t('conflicts.line', { first: conflict.firstLine })
    : t('conflicts.lines', { first: conflict.firstLine, last: conflict.lastLine })
}

/**
 * Unresolved source conflicts of the displayed revision. The page keeps both
 * claims; decisions are append-only records and never edit page content.
 * Failures are never retried automatically.
 */
export function WikiConflicts({
  serverId,
  libraryId,
  pageId,
  expectedRevision,
  isCurrent,
  canDecide,
  onDecided,
  onPageChanged,
}: WikiConflictsProps) {
  const { t } = useTranslation('knowledge')
  const [items, setItems] = useState<WikiPageConflict[]>([])
  const [loading, setLoading] = useState(true)
  const [deciding, setDeciding] = useState<{
    conflictId: string
    decision: WikiConflictDecision
  } | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reload, setReload] = useState(0)
  // A retry of the same decision reuses its key; any other decision gets a new one.
  const keys = useRef(new Map<string, { decision: WikiConflictDecision; key: string }>())
  const generation = useRef(0)
  const live = useCallback(
    (attempt: number) => isCurrent() && attempt === generation.current,
    [isCurrent]
  )
  const load = useCallback(async () => {
    const attempt = ++generation.current
    setLoading(true)
    try {
      const result = await knowledgeApi.conflicts(serverId, libraryId, { pageId })
      if (!live(attempt)) return
      setItems(
        result.supported === false
          ? []
          : result.items.filter(
              item => item.status === 'open' && item.revisionId === expectedRevision
            )
      )
    } catch (cause) {
      if (live(attempt)) setError(String(cause instanceof Error ? cause.message : cause))
    } finally {
      if (live(attempt)) setLoading(false)
    }
  }, [serverId, libraryId, pageId, expectedRevision, live])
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
  }, [load, reload])

  const decide = async (conflict: WikiPageConflict, decision: WikiConflictDecision) => {
    const previous = keys.current.get(conflict.conflictId)
    const key =
      previous?.decision === decision ? previous.key : wikiRequestKey(`conflict:${decision}`)
    keys.current.set(conflict.conflictId, { decision, key })
    const attempt = generation.current
    setDeciding({ conflictId: conflict.conflictId, decision })
    setError('')
    setNotice('')
    try {
      const decided = await knowledgeApi.decideConflict(
        serverId,
        libraryId,
        conflict,
        expectedRevision,
        decision,
        key
      )
      keys.current.delete(conflict.conflictId)
      if (!live(attempt)) return
      setItems(current => current.filter(item => item.conflictId !== decided.conflictId))
      setNotice(t(decision === 'resolve' ? 'conflicts.resolved' : 'conflicts.dismissed'))
      onDecided?.(decided)
    } catch (cause) {
      const failure = wikiDecisionFailure(cause)
      if (failure !== 'other') keys.current.delete(conflict.conflictId)
      if (!live(attempt)) return
      if (failure === 'pageChanged') {
        setNotice(t('conflicts.pageChanged'))
        setReload(value => value + 1)
        onPageChanged?.()
      } else if (failure === 'idempotencyConflict') {
        setNotice(t('conflicts.conflict'))
        setReload(value => value + 1)
      } else setError(String(cause instanceof Error ? cause.message : cause))
    } finally {
      if (live(attempt)) setDeciding(null)
    }
  }

  // Pages without conflicts show nothing; the panel stays after a decision so
  // its result remains visible.
  if (!items.length && !notice && !error) return null
  return (
    <section
      className="space-y-3 rounded-xl border border-border/60 bg-surface/30 p-4 text-sm"
      aria-label={t('conflicts.title')}
      aria-busy={loading || deciding !== null}
      data-testid="wiki-conflicts"
    >
      <div className="space-y-1">
        <h3 className="font-medium text-text-primary">{t('conflicts.title')}</h3>
        <p className="text-xs text-text-muted">{t('conflicts.hint')}</p>
      </div>
      {notice && (
        <p
          role="status"
          className="text-xs text-text-secondary"
          data-testid="wiki-conflicts-notice"
        >
          {notice}
        </p>
      )}
      {error && <WikiError error={error} />}
      {!loading && !items.length ? (
        <p className="text-text-muted" data-testid="wiki-conflicts-empty">
          {t('conflicts.empty')}
        </p>
      ) : (
        <ul className="divide-y divide-border/40">
          {items.map(conflict => (
            <li
              key={conflict.conflictId}
              className="flex flex-wrap items-start gap-x-3 gap-y-2 py-2"
              data-testid={`wiki-conflict-${conflict.conflictId}`}
              data-severity={conflict.severity}
            >
              <span className="min-w-0 flex-1 space-y-1">
                <span className="flex flex-wrap items-center gap-1.5 text-text-primary">
                  <Scale className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                  {t(`conflicts.type.${conflict.conflictType}`)}
                  <span
                    className={`rounded-full px-1.5 text-xs ${SEVERITY_STYLE[conflict.severity]}`}
                  >
                    {t(`conflicts.severity.${conflict.severity}`)}
                  </span>
                  <span className="text-text-muted">· {wikiConflictLines(conflict, t)}</span>
                </span>
                <blockquote className="border-l-2 border-border pl-2 text-xs text-text-secondary">
                  {conflict.anchor}
                </blockquote>
                <span className="block text-xs text-text-muted">{conflict.description}</span>
              </span>
              <span className="flex shrink-0 gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={!canDecide || deciding !== null}
                  data-testid={`wiki-conflict-resolve-${conflict.conflictId}`}
                  onClick={() => void decide(conflict, 'resolve')}
                >
                  {deciding?.conflictId === conflict.conflictId &&
                    deciding.decision === 'resolve' && <LoaderCircle className="animate-spin" />}
                  {t('conflicts.resolve')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  disabled={!canDecide || deciding !== null}
                  data-testid={`wiki-conflict-dismiss-${conflict.conflictId}`}
                  onClick={() => void decide(conflict, 'dismiss')}
                >
                  {deciding?.conflictId === conflict.conflictId &&
                    deciding.decision === 'dismiss' && <LoaderCircle className="animate-spin" />}
                  {t('conflicts.dismiss')}
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
