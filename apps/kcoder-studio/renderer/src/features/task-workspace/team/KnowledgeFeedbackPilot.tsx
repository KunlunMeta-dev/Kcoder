import { DailyReport } from './DailyReport'
import { References } from './ProjectProgress'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { createRandomUuid } from '@/lib/random-id'
import { projectActions } from '@/kcoder/gateway/runtime/teamPilotActions'
import type { TeamGraph, TeamReply, TeamRoot } from '@/kcoder/gateway/runtime/teamWork'
import {
  Check,
  CircleCheck,
  FileJson,
  FolderOpen,
  Link2,
  ListFilter,
  LockKeyhole,
  Search,
  ShieldAlert,
} from 'lucide-react'
import { AttachmentLogIcon, RoutingProofIcon } from './TeamIcons'
import { actionClass, fieldClass, Notice, OrderView, TeamSelect } from './TeamUi'
import styles from './TeamWorkbench.module.css'
import { feedbackGroups, followup, sampleRows, type FeedbackGroup } from './feedback'

export interface PilotProps {
  tab: 'overview' | 'check' | 'feedback' | 'knowledge'
  onOverview: () => void
  root: TeamRoot
  graph: TeamGraph
  isCurrent: () => boolean
  outputs?: TeamReply['outputs']
  active: boolean
  labels?: Map<string, string>
  knowledge?: boolean
  localCheck?: boolean
  onRefresh?: () => void
}
type Pending = {
  method: 'team/plan/save' | 'team/knowledge/set'
  requestId: string
  issue?: string
}
type Saved = Record<string, string>

export function KnowledgeFeedbackPilot({
  tab,
  onOverview,
  root,
  graph,
  isCurrent,
  outputs,
  active,
  knowledge,
  labels,
  localCheck,
  onRefresh,
}: PilotProps) {
  const { t } = useTranslation('taskWorkspace')
  const [groups, setGroups] = useState<FeedbackGroup[]>([])
  const [selected, setSelected] = useState<FeedbackGroup>()
  const [implementation, setImplementation] = useState('')
  const [review, setReview] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [check, setCheck] = useState<TeamReply['localCheck']>()
  const [revision, setRevision] = useState(String(graph.graphRevision))
  const targetRevision = Number(revision)
  const targetValid =
    Number.isSafeInteger(targetRevision) &&
    targetRevision > 0 &&
    targetRevision <= graph.graphRevision
  const previous = targetRevision !== graph.graphRevision
  const [unconfirmed, setUnconfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<Pending>()
  const [issue, setIssue] = useState<'bad' | 'error'>()
  const [saved, setSaved] = useState<Saved>({})
  const [references, setReferences] = useState<TeamReply['outputs']>()
  const [query, setQuery] = useState('')
  const lock = useRef(false)
  const file = useRef<HTMLInputElement>(null)
  const knowledgeOpen = useRef<HTMLFormElement>(null)
  const lifecycle = useRef(0)
  const nodeTitle = (id: string) =>
    labels?.get(id) || graph.nodes.find(n => n.nodeId === id)?.title || id
  const selections = graph.nodes.filter(n => n.scopeRef !== 'prepare')
  const first = selections.find(n => n.nodeId === implementation),
    second = selections.find(n => n.nodeId === review)
  const eligible = groups.filter(g => g.kind === 'bug' && !saved[g.issue]).length
  const count = groups.reduce((sum, g) => sum + g.reports.length, 0)
  const summary = t('feedback.summary', {
    reports: t('feedback.reports', { count }),
    groupCount: t('feedback.groupCount', { count: groups.length }),
    candidates: t('feedback.candidates', { count: eligible }),
  })
  const draft = [
    summary,
    ...groups.map(g => {
      if (g.kind === 'private') return t('feedback.kinds.private')
      const state = saved[g.issue]
        ? t('feedback.saved', { id: saved[g.issue] })
        : t('feedback.kinds.' + g.kind)
      return g.reports.map(r => r.id).join(', ') + ' · ' + state
    }),
  ].join('\n')
  const allowed = active && !busy && !pending
  useEffect(() => {
    const generation = lifecycle.current
    const hide = () => {
      if (document.hidden) setReferences(undefined)
    }
    document.addEventListener('visibilitychange', hide)
    return () => {
      lifecycle.current = generation + 1
      document.removeEventListener('visibilitychange', hide)
    }
  }, [])
  // Clear source text before a different tab can render it again.
  if (tab !== 'knowledge' && references) setReferences(undefined)
  const run = async (
    job: (actions: ReturnType<typeof projectActions>, current: () => boolean) => Promise<void>
  ) => {
    if (lock.current || !active || !isCurrent()) return
    const version = lifecycle.current
    const current = () => version === lifecycle.current && isCurrent()
    lock.current = true
    setBusy(true)
    setIssue(undefined)
    setReferences(undefined)
    try {
      await job(projectActions(root, graph, current), current)
    } catch {
      if (current()) setIssue('error')
    } finally {
      lock.current = false
      if (current()) setBusy(false)
    }
  }
  const verifyOrder = (action: 'run' | 'reconcile' | 'stop') =>
    void run(async (actions, current) => {
      setUnconfirmed(true)
      setCheck(undefined)
      const result = await actions.check(action, targetRevision)
      if (current()) {
        setCheck(result)
        setUnconfirmed(result.state !== 'released')
      }
    })
  const reset = () => {
    setSelected(undefined)
    setConfirmed(false)
    setImplementation('')
    setReview('')
  }
  const load = (value: unknown) => {
    try {
      setGroups(feedbackGroups(value))
      setIssue(undefined)
      reset()
    } catch {
      setGroups([])
      reset()
      setIssue('bad')
    }
  }
  const reconcile = async (next: Pending, body?: Record<string, unknown>) =>
    run(async (actions, current) => {
      if (body && !(next.method === 'team/knowledge/set' && body.action === 'revoke'))
        await actions.validate()
      if (!current()) return
      setPending(next)
      // On an explicit submission let Native compare the request digest. A
      // receipt lookup alone cannot prove that newly selected bindings match.
      const op = body
        ? await actions.write(next.method, body)
        : await actions.receipt(next.method, next.requestId)
      if (
        !current() ||
        !op ||
        op.method !== next.method ||
        op.requestId !== next.requestId ||
        op.state !== 'accepted'
      )
        return
      setPending(undefined)
      if (next.issue) {
        setSaved(old => ({ ...old, [next.issue!]: op.graphId }))
        reset()
      } else onRefresh?.()
    })
  const publish = (nodeId: string, action: 'publish' | 'revoke') => {
    const requestId = createRandomUuid()
    void reconcile(
      { method: 'team/knowledge/set', requestId },
      {
        requestId,
        nodeId,
        action,
        graphId: graph.graphId,
        graphRevision: graph.graphRevision,
        resultId: graph.resultId,
      }
    )
  }
  const save = () => {
    if (!selected || !first || !second || !confirmed || !allowed || first === second) return
    const body = followup(graph, selected, first, second)
    void reconcile(
      { method: 'team/plan/save', requestId: body.requestId, issue: selected.issue },
      body
    )
  }
  const filtered = references?.filter(row =>
    [row.nodeId, nodeTitle(row.nodeId), row.text].some(text =>
      text.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    )
  )
  const select = (key: 'implement' | 'review', value: string, change: (value: string) => void) => (
    <TeamSelect
      aria-label={t('feedback.' + key)}
      value={value}
      disabled={!allowed}
      onChange={e => {
        change(e.target.value)
        setConfirmed(false)
      }}
    >
      <option value="">{t('feedback.' + key)}</option>
      {selections.map(n => (
        <option key={n.nodeId} value={n.nodeId}>
          {nodeTitle(n.nodeId)}
        </option>
      ))}
    </TeamSelect>
  )
  const order = check?.order.map(index => graph.nodes[index].nodeId) ?? []
  return (
    <>
      {tab === 'check' && localCheck && (
        <section>
          <div className={styles.toolBody}>
            <p className="max-w-3xl text-sm leading-relaxed text-text-secondary">
              {t('feedback.limit', {
                count: graph.nodes.reduce((n, row) => n + row.dependsOn.length + 1, 0),
              })}
            </p>
            <div className={styles.inline}>
              {graph.graphRevision > 1 && (
                <label className="inline-flex min-w-0 items-center gap-2 text-sm text-text-secondary">
                  {t('feedback.revision')}
                  <input
                    className={fieldClass + ' max-w-24'}
                    type="number"
                    min={1}
                    max={graph.graphRevision}
                    disabled={!allowed}
                    value={revision}
                    onChange={e => {
                      setRevision(e.target.value)
                      setUnconfirmed(false)
                      setCheck(undefined)
                    }}
                  />
                </label>
              )}
              <Button
                className={actionClass}
                variant="outline"
                size="sm"
                disabled={!allowed || unconfirmed || previous}
                onClick={() => verifyOrder('run')}
              >
                <RoutingProofIcon aria-hidden="true" />
                {t('feedback.check')}
              </Button>
              <Button
                className={actionClass}
                variant="ghost"
                size="sm"
                disabled={!allowed || !targetValid}
                onClick={() => verifyOrder('reconcile')}
              >
                <AttachmentLogIcon aria-hidden="true" />
                {t('feedback.checkReceipt')}
              </Button>
              {unconfirmed && (
                <Button
                  className={actionClass}
                  variant="destructive"
                  size="sm"
                  disabled={!allowed}
                  onClick={() => verifyOrder('stop')}
                >
                  {t('feedback.stopCheck')}
                </Button>
              )}
            </div>
            {active && check?.state === 'released' && (
              <div className="min-w-0 space-y-3 rounded-xl bg-surface p-4" role="status">
                <div className={styles.toolbar}>
                  <span className="flex items-center gap-1.5 font-medium">
                    {check.starts === 1 && (
                      <CircleCheck className="size-4 text-success" aria-hidden="true" />
                    )}
                    {previous
                      ? t('feedback.earlier', { revision })
                      : check.starts === 1
                        ? t('feedback.ready')
                        : t('feedback.stopped')}
                  </span>
                  <span className="text-xs tabular-nums text-text-secondary">
                    {t('feedback.charge', { used: check.actual, left: check.available })}
                  </span>
                </div>
                {!previous && check.starts === 1 && (
                  <>
                    <p className="sr-only">{order.map(nodeTitle).join(' → ')}</p>
                    <OrderView
                      stages={order.map(id => [id])}
                      labels={new Map(order.map(id => [id, nodeTitle(id)]))}
                    />
                  </>
                )}
              </div>
            )}
            {unconfirmed && !busy && <Notice>{t('feedback.pendingCheck')}</Notice>}
          </div>
        </section>
      )}
      {tab === 'knowledge' && knowledge && graph.state === 'completed' && graph.resultId && (
        <section>
          <div className={styles.toolBody}>
            <p className="max-w-3xl text-sm leading-relaxed text-text-secondary">
              {t('feedback.scope')}
            </p>
            <form
              className={styles.inline}
              ref={knowledgeOpen}
              onSubmit={event => {
                event.preventDefault()
                if (!allowed) return
                const form = event.currentTarget
                void run(async (actions, current) => {
                  const rows = await actions.read()
                  if (current() && !document.hidden && knowledgeOpen.current === form)
                    setReferences(rows)
                })
              }}
            >
              <label className="relative min-w-0 flex-1 basis-52">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-text-muted"
                  aria-hidden="true"
                />
                <input
                  aria-label={t('feedback.search')}
                  placeholder={t('feedback.search')}
                  className={fieldClass + ' pl-9'}
                  value={query}
                  disabled={!allowed}
                  type="search"
                  onChange={e => {
                    setQuery(e.target.value)
                    setReferences(undefined)
                  }}
                />
              </label>
              <Button
                variant="outline"
                size="sm"
                className={actionClass + ' md:min-h-9'}
                disabled={!allowed}
                type="submit"
              >
                <Link2 aria-hidden="true" />
                {t('feedback.load')}
              </Button>
            </form>
            {active && references && (
              <>
                {!references.length ? (
                  <Notice>{t('feedback.private')}</Notice>
                ) : (
                  <>
                    {filtered?.length === 0 && <Notice>{t('feedback.none')}</Notice>}
                    {filtered?.map(row => (
                      <div
                        key={row.attemptId}
                        className="min-w-0 space-y-2 rounded-xl bg-surface px-4 py-3"
                      >
                        <div className={styles.toolbar}>
                          <h4 className="flex min-w-0 items-center gap-2 text-base font-medium">
                            {nodeTitle(row.nodeId)}
                          </h4>
                          <Button
                            className={actionClass + ' hover:text-destructive'}
                            variant="ghost"
                            size="sm"
                            disabled={!allowed}
                            onClick={() => publish(row.nodeId, 'revoke')}
                          >
                            {t('feedback.revoke')}
                          </Button>
                        </div>
                        <p className="max-h-80 select-text overflow-y-auto whitespace-pre-wrap text-base leading-relaxed [overflow-wrap:anywhere]">
                          {row.text}
                        </p>
                        <References
                          items={{
                            node: row.nodeId,
                            attempt: row.attemptId,
                            result: graph.resultId,
                          }}
                        />
                      </div>
                    ))}
                  </>
                )}
                {!outputs?.length && (
                  <div className={styles.toolbar}>
                    <p className="text-sm text-text-secondary">{t('feedback.inspect')}</p>
                    <Button variant="ghost" size="sm" className={actionClass} onClick={onOverview}>
                      {t('feedback.back')}
                    </Button>
                  </div>
                )}
                {outputs
                  ?.filter(row => !references.some(r => r.attemptId === row.attemptId))
                  .map(row => (
                    <div className={styles.toolbar} key={row.attemptId}>
                      <span className="min-w-0">{nodeTitle(row.nodeId)}</span>
                      <Button
                        className={actionClass}
                        variant="outline"
                        size="sm"
                        disabled={!allowed}
                        onClick={() => publish(row.nodeId, 'publish')}
                      >
                        {t('feedback.publish')}
                      </Button>
                    </div>
                  ))}
              </>
            )}
          </div>
        </section>
      )}
      {tab === 'feedback' && (
        <section>
          <div className={styles.toolBody}>
            <div className={styles.inline}>
              <Button
                className={actionClass}
                variant="outline"
                size="sm"
                disabled={!allowed}
                onClick={() => file.current?.click()}
              >
                <FolderOpen aria-hidden="true" />
                {t('feedback.file')}
              </Button>
              <input
                ref={file}
                type="file"
                hidden
                aria-label={t('feedback.file')}
                accept=".json,application/json"
                disabled={!allowed}
                onChange={event => {
                  const source = event.target.files?.[0]
                  event.target.value = ''
                  if (!source) return
                  void run(async (_, current) => {
                    if (source.size > 65536) {
                      load(undefined)
                      return
                    }
                    try {
                      const data = JSON.parse(await source.text())
                      if (current()) load(data)
                    } catch {
                      if (current()) load(undefined)
                    }
                  })
                }}
              />
              <Button
                className={actionClass}
                variant="ghost"
                size="sm"
                disabled={!allowed}
                onClick={() => load(sampleRows(i => t('feedback.samples.' + i)))}
              >
                <FileJson aria-hidden="true" />
                {t('feedback.source')}
              </Button>
            </div>
            <div className={styles.toolbar + ' text-xs text-text-secondary'}>
              <span className="flex min-w-0 items-center gap-2">
                <ShieldAlert aria-hidden="true" className="size-4 shrink-0" />
                {t('feedback.safety')}
              </span>
              <details className="max-w-full open:basis-full">
                <summary className="cursor-pointer">{t('feedback.format')}</summary>
                <p className="rounded-lg bg-surface p-3 leading-relaxed">{t('feedback.hint')}</p>
              </details>
            </div>
            {!!groups.length && (
              <>
                <p className="flex min-w-0 items-center gap-2 rounded-lg bg-surface px-3 py-2.5 text-base font-medium tabular-nums">
                  <ListFilter aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
                  {summary}
                </p>
                <ul className="min-w-0 divide-y divide-text-primary/10 border-b border-text-primary/10">
                  {groups.map(group => {
                    const ids = group.reports.map(r => r.id).join(' · ')
                    const isolated = group.kind === 'private'
                    return (
                      <li key={group.issue} className="min-w-0">
                        <div className={styles.feedbackRow}>
                          <div className="min-w-0">
                            {group.kind === 'bug' && !saved[group.issue] ? (
                              <Button
                                variant={selected === group ? 'secondary' : 'outline'}
                                size="sm"
                                className={actionClass + ' tabular-nums'}
                                disabled={!allowed}
                                aria-pressed={selected === group}
                                onClick={() => {
                                  reset()
                                  setSelected(selected === group ? undefined : group)
                                }}
                              >
                                {ids}
                              </Button>
                            ) : (
                              <span className="select-text text-sm tabular-nums text-text-secondary">
                                {ids}
                              </span>
                            )}
                          </div>
                          <div className="min-w-0 space-y-1">
                            {isolated ? (
                              <p className="flex items-center gap-1.5 text-sm text-text-muted">
                                <LockKeyhole className="size-3.5" aria-hidden="true" />
                                {t('feedback.confidential')}
                              </p>
                            ) : (
                              group.reports.map(r => (
                                <p
                                  className="min-w-0 text-sm first:font-medium [&:not(:first-child)]:text-text-secondary"
                                  key={r.id}
                                >
                                  {r.title}
                                </p>
                              ))
                            )}
                          </div>
                          {saved[group.issue] ? (
                            <References
                              items={{ graph: saved[group.issue] }}
                              label={t('feedback.savedShort')}
                            />
                          ) : (
                            <span className="inline-flex max-w-full items-center gap-1.5 text-xs text-text-secondary">
                              <span
                                className={
                                  'size-1.5 shrink-0 rounded-full ' +
                                  (group.kind === 'resolved'
                                    ? 'bg-success'
                                    : ['bug', 'missing'].includes(group.kind)
                                      ? 'bg-warning'
                                      : 'bg-text-muted')
                                }
                                aria-hidden="true"
                              />
                              {t('feedback.kinds.' + group.kind)}
                            </span>
                          )}
                        </div>
                        {selected === group && (
                          <div className="mb-3 min-w-0 space-y-3 rounded-xl bg-surface p-4">
                            <p className="text-sm text-text-secondary">{t('feedback.note')}</p>
                            <div className={styles.sourceRow}>
                              {select('implement', implementation, setImplementation)}
                              {select('review', review, setReview)}
                            </div>
                            {[first, second].map(
                              (n, index) =>
                                n && (
                                  <References
                                    key={index}
                                    items={{ thread: n.sourceThreadId, work: n.workId }}
                                    label={
                                      t('feedback.' + (index ? 'review' : 'implement')) +
                                      ' · ' +
                                      nodeTitle(n.nodeId)
                                    }
                                  />
                                )
                            )}
                            {first && first === second && (
                              <Notice alert>{t('feedback.different')}</Notice>
                            )}
                            <div className={styles.toolbar}>
                              <label className="flex min-h-8 min-w-0 cursor-pointer items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={confirmed}
                                  disabled={!allowed || !first || !second || first === second}
                                  onChange={e => setConfirmed(e.target.checked)}
                                />
                                {t('feedback.reviewed')}
                              </label>
                              <Button
                                size="sm"
                                className={actionClass}
                                disabled={
                                  !allowed || !confirmed || !first || !second || first === second
                                }
                                onClick={save}
                              >
                                <Check aria-hidden="true" />
                                {t('feedback.save')}
                              </Button>
                            </div>
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
                <DailyReport key={draft} text={draft} />
              </>
            )}
          </div>
        </section>
      )}
      {pending && !busy ? (
        <Notice>
          <div className={styles.toolbar}>
            <p>{t('feedback.unknown')}</p>
            <Button
              size="sm"
              variant="outline"
              disabled={!active}
              className={actionClass}
              onClick={() => void reconcile(pending)}
            >
              <AttachmentLogIcon aria-hidden="true" />
              {t('feedback.receipt')}
            </Button>
          </div>
        </Notice>
      ) : (
        issue && <Notice alert>{t('feedback.' + issue)}</Notice>
      )}
    </>
  )
}
