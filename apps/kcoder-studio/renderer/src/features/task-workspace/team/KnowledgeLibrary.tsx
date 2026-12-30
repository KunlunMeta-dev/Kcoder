import { useState, useEffect, useRef, useEffectEvent, type ReactNode } from 'react'
import { LockKeyhole, Search } from 'lucide-react'
import {
  LibraryAddIcon,
  LibraryApproveIcon,
  LibraryEntryIcon,
  LibraryRevokeIcon,
  ScopeProjectIcon,
  ScopeTeamIcon,
} from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import {
  captureAccountContextRevision,
  listenAccountContextChanges,
} from '@/kcoder/accountContextEvents'
import type { TeamGraph, TeamReply } from '@/kcoder/gateway/runtime/teamWork'
import { actionClass, fieldClass, Notice, Decision, TeamSelect } from './TeamUi'
import { References } from './ProjectProgress'
import styles from './KnowledgeLibrary.module.css'

type Page = NonNullable<TeamReply['library']>
type Audience = Page['audience']
type Hit = Page['hits'][number]
type Output = NonNullable<TeamReply['outputs']>[number]
export type LibraryAction = (
  method: 'team/library/read' | 'team/library/save' | 'team/result/read' | 'team/knowledge/set',
  body: Record<string, unknown>
) => Promise<TeamReply | undefined>
type Props = {
  graph: TeamGraph
  active: boolean
  labels?: Map<string, string>
  isCurrent: () => boolean
  deviceId: string
  perform: LibraryAction
  children?: ReactNode
}
const scopes = ['personal', 'project', 'team'] as const
const icons = { personal: LockKeyhole, project: ScopeProjectIcon, team: ScopeTeamIcon }
const valid = (s: string, n: number) =>
  !!s.trim() && new TextEncoder().encode(s.trim()).byteLength <= n && !/\p{Cc}/u.test(s)

function ScopeSelector({
  value,
  disabled,
  choose,
}: {
  value: Audience
  disabled: boolean
  choose: (scope: Audience) => void
}) {
  const { t } = useTranslation('taskWorkspace')
  return (
    <div role="group" className={styles.scopes} aria-label={t('team.library.audience')}>
      {scopes.map(scope => {
        const Icon = icons[scope]
        return (
          <button
            key={scope}
            type="button"
            disabled={disabled}
            aria-pressed={value === scope}
            onClick={() => choose(scope)}
          >
            <Icon className="size-4 shrink-0" aria-hidden />
            {t('team.library.scopes.' + scope)}
          </button>
        )
      })}
    </div>
  )
}

export function KnowledgeLibrary({
  graph,
  active,
  isCurrent,
  perform,
  deviceId,
  labels,
  children,
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const [audience, setAudience] = useState<Audience>('personal')
  const [scope, setScope] = useState<Audience>('personal')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<Page>()
  const [draft, setDraft] = useState<{ revision: number; rows: Output[] }>()
  const [index, setIndex] = useState(0)
  const [topic, setTopic] = useState('')
  const [version, setVersion] = useState('')
  const [days, setDays] = useState(7)
  const [decision, setDecision] = useState<'save' | Hit>()
  const [note, setNote] = useState<'saved' | 'revoked' | 'unavailable' | 'expired'>()
  const [legacy, setLegacy] = useState(false)
  const [account] = useState(() => captureAccountContextRevision())
  const epoch = useRef(0)
  const visible =
    page?.graphRevision === graph.graphRevision && page.audience === audience ? page : undefined
  const editing = draft?.revision === graph.graphRevision
  const selected = editing ? draft.rows[index] : undefined
  const ready = !!selected && valid(topic, 192) && valid(version, 64)
  const current = account(deviceId) && isCurrent()
  const allowed = active && current
  const root = { graphId: graph.graphId }
  const clear = () => {
    epoch.current++
    setDecision(undefined)
    setDraft(undefined)
    setPage(undefined)
    setNote(undefined)
  }
  useEffect(() => {
    const session = epoch
    const close = () => {
      clear()
      setQuery('')
      setTopic('')
      setVersion('')
      setLegacy(false)
    }
    const hide = () => {
      if (document.hidden) close()
    }
    const stop = listenAccountContextChanges(changed => {
      if (changed === deviceId) close()
    })
    document.addEventListener('visibilitychange', hide)
    return () => {
      session.current++
      stop()
      document.removeEventListener('visibilitychange', hide)
    }
  }, [deviceId])
  const request = async (method: Parameters<LibraryAction>[0], params: Record<string, unknown>) => {
    const token = ++epoch.current
    const owner = captureAccountContextRevision()
    const result = await perform(method, { ...root, ...params })
    if (epoch.current !== token || document.hidden || !owner(deviceId) || !isCurrent()) return
    if (
      !result?.graph ||
      result.refused ||
      result.graph.graphId !== graph.graphId ||
      result.graph.threadId !== graph.threadId ||
      result.graph.workId !== graph.workId
    ) {
      clear()
      setNote('unavailable')
      return
    }
    return result
  }
  const search = async (
    a: Audience,
    text: string,
    evidenceId?: string,
    revision = graph.graphRevision
  ) => {
    const response = await request('team/library/read', {
      audience: a,
      query: evidenceId ? '' : text.trim(),
      graphRevision: revision,
      ...(evidenceId ? { evidenceId } : {}),
    })
    if (!response) return
    const library = response.library
    if (
      !library ||
      library.graphRevision !== revision ||
      library.audience !== a ||
      (library.evidenceId ?? undefined) !== evidenceId
    ) {
      clear()
      setNote('unavailable')
      return
    }
    if (evidenceId && !library.hits.length) {
      clear()
      setNote('expired')
      return
    }
    setPage(library)
  }
  const reread = useEffectEvent(() => {
    if (!visible || !allowed || document.hidden) return
    void search(audience, query, visible.evidenceId ?? undefined)
  })
  useEffect(() => {
    if (!visible?.hits.length) return
    const deadline = Math.min(...visible.hits.map(row => row.citation.expiresAt)) * 1000
    const expiry = window.setTimeout(
      () => {
        clear()
        setNote('expired')
      },
      Math.min(2147483647, Math.max(0, deadline - Date.now()))
    )
    const poll = window.setInterval(reread, 5000)
    return () => {
      window.clearTimeout(expiry)
      window.clearInterval(poll)
    }
  }, [visible])
  if (!current) return null
  const start = async () => {
    clear()
    const response = await request('team/result/read', {})
    if (!response) return
    const rows = response.outputs
    if (
      !rows?.length ||
      rows.length !== graph.nodes.length ||
      response.graph?.graphRevision !== graph.graphRevision ||
      response.graph.resultId !== graph.resultId
    ) {
      setNote('unavailable')
      return
    }
    setDraft({ revision: graph.graphRevision, rows })
    setIndex(0)
    setTopic(graph.title)
    setVersion(graph.resultId?.slice(0, 12) ?? '')
    setDays(7)
    setScope('personal')
  }
  const commit = async () => {
    if (!allowed || !decision) return
    const intent = decision
    setDecision(undefined)
    if (intent === 'save') {
      if (!ready || !selected || !graph.resultId) return
      const saved = await request('team/library/save', {
        graphRevision: graph.graphRevision,
        resultId: graph.resultId,
        nodeId: selected.nodeId,
        attemptId: selected.attemptId,
        spec: { topic: topic.trim(), version: version.trim(), days, audience: scope },
      })
      if (!saved?.graph) return
      setDraft(undefined)
      setPage(undefined)
      setQuery('')
      setAudience(scope)
      setNote('saved')
      await search(scope, '', undefined, saved.graph.graphRevision)
    } else {
      const origin = intent.citation
      if (origin.graphId !== graph.graphId || origin.sourceRevision !== graph.graphRevision) return
      setPage(undefined)
      const revoked = await request('team/knowledge/set', {
        graphRevision: graph.graphRevision,
        nodeId: origin.nodeId,
        resultId: origin.resultId,
        action: 'revoke',
      })
      if (!revoked?.graph) return
      setNote('revoked')
      await search(audience, query, undefined, revoked.graph.graphRevision)
    }
  }
  const writable = graph.state === 'completed' && !!graph.resultId
  const hit = visible?.evidenceId ? visible.hits[0] : undefined
  const message = note && (
    <p role="status" className="text-xs text-text-secondary">
      {t('team.library.' + note)}
    </p>
  )
  return (
    <section className="min-w-0 space-y-4 text-sm" data-testid="team-library">
      <div className={styles.row}>
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-base font-semibold">
            {t(
              editing
                ? 'team.library.prepare'
                : hit
                  ? 'team.library.original'
                  : 'team.library.heading'
            )}
          </h3>
          <p className="text-xs text-text-secondary">{t('team.library.privacy')}</p>
        </div>
        {editing || hit ? (
          <Button
            className={actionClass}
            size="sm"
            variant="outline"
            disabled={!allowed || !!decision}
            onClick={() => {
              clear()
              void search(audience, query)
            }}
          >
            {t('team.library.return')}
          </Button>
        ) : (
          writable && (
            <Button
              className={actionClass}
              size="sm"
              variant="outline"
              disabled={!allowed}
              onClick={() => void start()}
            >
              <LibraryAddIcon aria-hidden />
              {t('team.library.add')}
            </Button>
          )
        )}
      </div>
      {message}
      {editing && selected ? (
        <div className={styles.compose}>
          <div className={styles.source}>
            <label className={styles.field}>
              <span>{t('team.library.source')}</span>
              <TeamSelect
                aria-label={t('team.library.source')}
                disabled={!allowed || !!decision}
                value={index}
                onChange={e => setIndex(Number(e.target.value))}
              >
                {draft.rows.map((row, i) => (
                  <option value={i} key={row.attemptId}>
                    {labels?.get(row.nodeId) ?? row.nodeId}
                  </option>
                ))}
              </TeamSelect>
            </label>
            <p className={styles.proof}>{selected.text}</p>
            <References items={{ attempt: selected.attemptId, result: graph.resultId }} />
          </div>
          <div className={styles.form}>
            <label className={styles.field}>
              <span>{t('team.library.topic')}</span>
              <input
                className={fieldClass}
                disabled={!allowed || !!decision}
                value={topic}
                onChange={e => setTopic(e.target.value)}
              />
            </label>
            <div className={styles.dates}>
              <label className={styles.field}>
                <span>{t('team.library.version')}</span>
                <input
                  className={fieldClass}
                  disabled={!allowed || !!decision}
                  value={version}
                  onChange={e => setVersion(e.target.value)}
                />
              </label>
              <label className={styles.field}>
                <span>{t('team.library.duration')}</span>
                <TeamSelect
                  aria-label={t('team.library.duration')}
                  disabled={!allowed || !!decision}
                  value={days}
                  onChange={e => setDays(Number(e.target.value))}
                >
                  {[1, 7, 30].map(n => (
                    <option key={n} value={n}>
                      {t('team.library.days', { n })}
                    </option>
                  ))}
                </TeamSelect>
              </label>
            </div>
            <ScopeSelector value={scope} choose={setScope} disabled={!allowed || !!decision} />
            <p className="text-xs text-text-secondary">{t('team.library.bounds.' + scope)}</p>
            {!decision && (
              <Button
                className={actionClass + ' justify-self-end'}
                size="sm"
                disabled={!allowed || !ready}
                onClick={() => setDecision('save')}
              >
                <LibraryApproveIcon aria-hidden />
                {t('team.library.review')}
              </Button>
            )}
          </div>
        </div>
      ) : hit ? (
        <div className={styles.evidence}>
          <div className={styles.row}>
            <h4 className="font-semibold">{hit.citation.spec.topic}</h4>
            <span className="text-xs text-text-secondary">
              {hit.citation.spec.version} · {t('team.library.scopes.' + audience)}
            </span>
          </div>
          {hit.conflicting && <Notice alert>{t('team.library.different')}</Notice>}
          <p className={styles.proof}>{hit.text}</p>
          <References
            primary
            items={{
              citation: hit.citation.id,
              author: hit.citation.author,
              graph: hit.citation.graphId,
              work: hit.citation.workId,
              thread: hit.citation.threadId,
              node: hit.citation.nodeId,
              attempt: hit.citation.attemptId,
              result: hit.citation.resultId,
            }}
          />
          {writable && hit.citation.graphId === graph.graphId && !decision && (
            <Button
              className={actionClass + ' justify-self-end text-destructive'}
              size="sm"
              variant="ghost"
              disabled={!allowed}
              onClick={() => setDecision(hit)}
            >
              <LibraryRevokeIcon aria-hidden />
              {t('team.library.revoke')}
            </Button>
          )}
        </div>
      ) : (
        <>
          <div className={styles.row}>
            <ScopeSelector
              value={audience}
              disabled={!allowed}
              choose={a => {
                clear()
                setAudience(a)
              }}
            />
            <form
              className={styles.search}
              onSubmit={e => {
                e.preventDefault()
                if (allowed) {
                  clear()
                  void search(audience, query)
                }
              }}
            >
              <input
                className={fieldClass}
                type="search"
                value={query}
                aria-label={t('team.library.searchHint')}
                placeholder={t('team.library.searchHint')}
                onChange={e => {
                  clear()
                  setQuery(e.target.value)
                }}
                disabled={!allowed}
              />
              <Button
                variant="outline"
                className={actionClass}
                size="sm"
                type="submit"
                disabled={!allowed || new TextEncoder().encode(query.trim()).length > 256}
              >
                <Search aria-hidden />
                {t('team.library.search')}
              </Button>
            </form>
          </div>
          <p className="text-xs text-text-secondary">{t('team.library.bounds.' + audience)}</p>
          {visible?.partial && <Notice>{t('team.library.partial')}</Notice>}
          {visible && visible.hits.length === 0 && (
            <p className={styles.empty}>{t('team.library.none')}</p>
          )}
          {visible && (
            <div className={styles.grid} data-testid="team-library-cards">
              {visible.hits.map(row => (
                <article key={row.citation.id} className={styles.card}>
                  <div className={styles.row}>
                    <h4 className="font-semibold">{row.citation.spec.topic}</h4>
                    <span className="text-xs text-text-secondary">{row.citation.spec.version}</span>
                  </div>
                  <p className="select-text whitespace-pre-wrap">{row.text}</p>
                  <p
                    className={
                      row.conflicting ? 'text-xs text-warning' : 'text-xs text-text-secondary'
                    }
                  >
                    {row.conflicting
                      ? t('team.library.different')
                      : t('team.library.bound', { id: row.citation.attemptId.slice(0, 10) })}
                  </p>
                  <div className={styles.row}>
                    <span className="text-xs text-text-secondary">
                      {t('team.library.expires', {
                        date: new Date(row.citation.expiresAt * 1000).toISOString().slice(0, 10),
                      })}
                    </span>
                    <Button
                      className={actionClass}
                      variant="outline"
                      size="sm"
                      disabled={!allowed}
                      onClick={() => {
                        clear()
                        void search(audience, '', row.citation.id)
                      }}
                    >
                      {t('team.library.evidence')}
                    </Button>
                  </div>
                </article>
              ))}
            </div>
          )}
          {!visible && !note && (
            <div className={styles.empty}>
              <LibraryEntryIcon className="mx-auto mb-2 size-6" aria-hidden />
              {t('team.library.before')}
            </div>
          )}
        </>
      )}
      {decision && (decision === 'save' ? editing : !!hit) && (
        <Decision
          label={t('team.confirm')}
          heading={t(decision === 'save' ? 'team.library.confirm' : 'team.library.confirmRevoke')}
          description={
            decision === 'save'
              ? t('team.library.confirmation', {
                  scope: t('team.library.scopes.' + scope),
                  days,
                  version,
                })
              : t('team.library.withdraw')
          }
          icon={decision === 'save' ? LibraryApproveIcon : LibraryRevokeIcon}
          danger={decision !== 'save'}
          confirmLabel={t(
            decision === 'save' ? 'team.library.confirm' : 'team.library.confirmRevoke'
          )}
          disabled={!allowed}
          onCancel={() => setDecision(undefined)}
          onConfirm={() => void commit()}
        />
      )}
      {children && !editing && !hit && (
        <details onToggle={event => setLegacy(event.currentTarget.open)}>
          <summary className="min-h-11 cursor-pointer content-center text-xs text-text-secondary">
            {t('team.library.legacy')}
          </summary>
          {legacy && children}
        </details>
      )}
    </section>
  )
}
