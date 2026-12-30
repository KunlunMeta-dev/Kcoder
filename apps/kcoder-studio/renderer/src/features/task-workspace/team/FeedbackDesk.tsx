import { useEffect, useRef, useState } from 'react'
import { FileJson2, FolderOpen, History, LockKeyhole, ScanSearch } from 'lucide-react'
import {
  FeedbackFollowUpIcon,
  FeedbackGroupsIcon,
  FeedbackSourcesIcon,
  FeedbackTriageIcon,
} from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { createRandomUuid } from '@/lib/random-id'
import {
  captureAccountContextRevision,
  listenAccountContextChanges,
} from '@/kcoder/accountContextEvents'
import { projectActions } from '@/kcoder/gateway/runtime/teamPilotActions'
import type { TeamGraph, TeamReply, TeamRoot } from '@/kcoder/gateway/runtime/teamWork'
import { actionClass, Notice } from './TeamUi'
import { DailyReport } from './DailyReport'
import { FeedbackReview, type ReviewChoice } from './FeedbackReview'
import { FeedbackAssignment } from './FeedbackAssignment'
import { feedbackGroups, followupId, sampleRows, type FeedbackGroup } from './feedback'
import {
  emptySelection,
  feedbackAssignment,
  importReports,
  isFollowup,
  matchesIssue,
  readSignature,
  sourceSelection,
  stateOf,
  type Link,
  type Selection,
} from './feedbackEvidence'
import styles from './FeedbackDesk.module.css'

type Actions = ReturnType<typeof projectActions>
type Props = {
  root: TeamRoot
  graph: TeamGraph
  active: boolean
  open: boolean
  isCurrent: () => boolean
  labels?: Map<string, string>
  onRefresh?: () => void
}
type Pending = {
  method: 'team/feedback/assign' | 'team/feedback/review'
  requestId: string
  item?: FeedbackGroup
  graphId?: string
}
type Detail = { link: Link; outputs?: TeamReply['outputs'] }
function markUnconfirmed(link: Link): Link {
  return { ...link, view: { ...link.view, challenge: null, current: false } }
}
type Issue =
  'bad' | 'sourceError' | 'mismatch' | 'unavailable' | 'missing' | 'denied' | 'signatureError'

export function FeedbackDesk({ root, graph, active, open, isCurrent, labels, onRefresh }: Props) {
  const { t } = useTranslation('taskWorkspace')
  const file = useRef<HTMLInputElement>(null)
  const [owner] = useState(() => captureAccountContextRevision())
  const [groups, setGroups] = useState<FeedbackGroup[]>([])
  const [item, select] = useState<FeedbackGroup>()
  const [binding, setBinding] = useState<Selection>(emptySelection)
  const [approvedAt, setApprovedAt] = useState<number>()
  const yes = approvedAt === graph.graphRevision
  const [records, setRecords] = useState<Map<string, Link>>(new Map())
  const [detail, setDetail] = useState<Detail>()
  const [issue, setIssue] = useState<Issue>()
  const [pending, setPending] = useState<Pending>()
  const [busy, setBusy] = useState(false)
  const epoch = useRef(0)
  const lock = useRef(false)
  const own = () => isCurrent() && owner(root.deviceId)
  const reset = () => {
    setDetail(undefined)
    select(undefined)
    setBinding(emptySelection)
    setIssue(undefined)
    setApprovedAt(undefined)
  }
  useEffect(() => {
    const generation = epoch
    const stop = listenAccountContextChanges(device => {
      if (device !== root.deviceId) return
      generation.current++
      reset()
      setGroups([])
      setRecords(new Map())
      setPending(undefined)
    })
    const hide = () => {
      if (document.hidden) {
        generation.current++
        setBusy(false)
        setDetail(undefined)
        setBinding(emptySelection)
        setApprovedAt(undefined)
        setRecords(old => new Map([...old].map(([k, r]) => [k, markUnconfirmed(r)])))
      }
    }
    document.addEventListener('visibilitychange', hide)
    return () => {
      generation.current++
      stop()
      document.removeEventListener('visibilitychange', hide)
    }
  }, [root.deviceId])
  if (!open || !own()) return null
  const run = async (
    job: (api: Actions, current: () => boolean) => Promise<void>,
    error: Issue = 'unavailable'
  ) => {
    if (!active || lock.current || !own()) return
    const generation = epoch.current
    const current = () => generation === epoch.current && own() && !document.hidden
    lock.current = true
    setIssue(undefined)
    setBusy(true)
    try {
      await job(projectActions(root, graph, current), current)
    } catch {
      if (current()) setIssue(error)
    } finally {
      lock.current = false
      if (current()) setBusy(false)
    }
  }
  const disabled = !active || busy || !!pending
  const load = (rows: FeedbackGroup[]) => {
    reset()
    setRecords(new Map())
    setGroups(rows)
  }
  const update = (patch: Partial<Selection>) => {
    setApprovedAt(undefined)
    setIssue(undefined)
    setBinding(old => ({ ...old, ...patch }))
  }
  const remember = (link: Link, source?: FeedbackGroup) => {
    const a = link.view.record.assignment
    if (source ? !matchesIssue(link, graph, source) : link.graph.graphId !== graph.graphId) {
      setIssue('mismatch')
      return false
    }
    setRecords(old => new Map(old).set(a.spec.issue, link))
    return true
  }
  const pendingReceipt = async (api: Actions, next: Pending, graphId?: string) => {
    const id = graphId ?? (await api.receipt(next.method, next.requestId))?.graphId
    if (!id || (next.graphId && next.graphId !== id)) {
      setIssue('missing')
      return
    }
    const link = await api.feedback.inspect(id)
    setPending(undefined)
    reset()
    if (!remember(link, next.item)) return
    if (next.method === 'team/feedback/review') {
      setDetail({ link })
      if (!next.item) onRefresh?.()
    }
  }
  const inspect = (original?: FeedbackGroup) =>
    void run(async api => {
      reset()
      setRecords(
        old =>
          new Map(
            [...old].map(([k, r]) => [
              k,
              !original || original.issue === k ? markUnconfirmed(r) : r,
            ])
          )
      )
      let graphId = graph.graphId
      if (original) {
        const key = followupId(graph, original)
        const receipt = await api.receipt('team/feedback/assign', key)
        if (!receipt) {
          setIssue('missing')
          return
        }
        graphId = receipt.graphId
      }
      const link = await api.feedback.inspect(graphId)
      if (!remember(link, original)) return
      const outputs =
        link.view.current && ['completed', 'waiting_review'].includes(link.graph.state)
          ? await api.feedback.outputs(link.graph)
          : undefined
      setDetail({ link, outputs })
    })
  const save = () => {
    if (!item || !yes || disabled) return
    const body = feedbackAssignment(graph, item, binding)
    if (!body) return
    void run(async api => {
      await api.validate()
      const next: Pending = { method: 'team/feedback/assign', requestId: body.requestId, item }
      setPending(next)
      const op = await api.feedback.submit(next.method, body)
      setApprovedAt(undefined)
      if (!op) {
        setIssue('denied')
        setPending(undefined)
        return
      }
      await pendingReceipt(api, next, op.graphId)
    })
  }
  const sign = (choice: ReviewChoice, proof: File) => {
    if (!detail?.link.view.current || !detail.link.view.challenge || disabled) return
    const { graph: snapshot, view } = detail.link
    void run(async (api, current) => {
      const signature = await readSignature(proof)
      if (!current()) return
      const checked = await api.feedback.inspect(snapshot.graphId)
      if (
        !checked.view.current ||
        checked.view.challenge !== view.challenge ||
        !checked.graph.resultId ||
        checked.graph.graphRevision !== snapshot.graphRevision ||
        checked.graph.state !== 'waiting_review'
      ) {
        setDetail(undefined)
        setIssue('mismatch')
        return
      }
      const next: Pending = {
        method: 'team/feedback/review',
        requestId: createRandomUuid(),
        graphId: snapshot.graphId,
        item: groups.find(g => g.issue === view.record.assignment.spec.issue),
      }
      setPending(next)
      const op = await api.feedback.submit(next.method, {
        graphId: snapshot.graphId,
        graphRevision: snapshot.graphRevision,
        resultId: snapshot.resultId,
        requestId: next.requestId,
        head: view.head,
        signature,
        decision: choice,
      })
      if (!op) {
        setIssue('signatureError')
        setPending(undefined)
        return
      }
      await pendingReceipt(api, next, op.graphId)
    }, 'signatureError')
  }
  const follow = isFollowup(graph)
  const count = groups.reduce((n, row) => n + row.reports.length, 0)
  const candidates = groups.filter(g => g.kind === 'bug' && !records.has(g.issue)).length
  const saved = records.size
  const summary = t('feedback.summary', {
    reports: t('feedback.reports', { count }),
    groupCount: t('feedback.groupCount', { count: groups.length }),
    candidates: t('feedback.candidates', { count: candidates }),
  })
  const recordLine = (link: Link) => {
    const { spec } = link.view.record.assignment
    return [
      spec.sources.join(', '),
      spec.grade,
      t('feedback.desk.state.' + stateOf(link)),
      link.graph.graphId,
      ...(link.view.record.receipt ? [link.view.record.receipt.head.slice(0, 12)] : []),
    ].join(' · ')
  }
  const draft = follow
    ? [...records.values()].map(recordLine).join('\n')
    : [
        summary,
        ...groups.map(g => {
          if (g.kind === 'private') return t('feedback.kinds.private')
          const saved = records.get(g.issue)
          return saved
            ? recordLine(saved)
            : g.reports.map(r => r.id).join(', ') + ' · ' + t('feedback.kinds.' + g.kind)
        }),
      ].join('\n')
  const visibleDetail =
    detail && (!follow || detail.link.graph.graphRevision >= graph.graphRevision)
      ? detail
      : undefined
  const reviewState = visibleDetail ? stateOf(visibleDetail.link) : 'inspect'
  const reviewStep =
    reviewState === 'awaiting' &&
    (!visibleDetail?.link.view.challenge || visibleDetail.outputs?.length !== 2)
      ? 'pending'
      : reviewState
  const metrics = [
    ['sources', count, FeedbackSourcesIcon],
    ['issues', groups.length, FeedbackGroupsIcon],
    ['waiting', candidates, FeedbackTriageIcon],
    ['linkedCount', saved, FeedbackFollowUpIcon],
  ] as const
  return (
    <section data-testid="feedback-desk" aria-busy={busy} className={styles.desk}>
      <div className={styles.line}>
        <div className={styles.heading}>
          <h3 className="font-semibold text-base">
            {t('feedback.desk.' + (follow ? 'verification' : 'heading'))}
          </h3>
          <p className={styles.hint}>
            {t(follow ? 'feedback.desk.verificationSteps.' + reviewStep : 'feedback.desk.intro')}
          </p>
        </div>
        <div className={styles.buttons}>
          {follow ? (
            <Button
              className={actionClass}
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => inspect()}
            >
              <ScanSearch aria-hidden />
              {t('feedback.desk.inspect')}
            </Button>
          ) : (
            <>
              <Button
                className={actionClass}
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() => load(feedbackGroups(sampleRows(i => t('feedback.samples.' + i))))}
              >
                <FileJson2 aria-hidden />
                {t('feedback.source')}
              </Button>
              <Button
                className={actionClass}
                size="sm"
                disabled={disabled}
                onClick={() => file.current?.click()}
              >
                <FolderOpen aria-hidden />
                {t('feedback.desk.import')}
              </Button>
              <input
                hidden
                type="file"
                ref={file}
                data-testid="feedback-input-file"
                disabled={disabled}
                accept=".json,application/json"
                aria-label={t('feedback.file')}
                onChange={event => {
                  const picked = event.target.files?.[0]
                  event.target.value = ''
                  if (!picked) return
                  load([])
                  void run(async (_, current) => {
                    const groups = await importReports(picked)
                    if (current()) load(groups)
                  }, 'bad')
                }}
              />
            </>
          )}
        </div>
      </div>
      {issue && (
        <Notice alert>{t(issue === 'bad' ? 'feedback.bad' : 'feedback.desk.' + issue)}</Notice>
      )}
      {pending && !busy && (
        <Notice>
          <div className={styles.line}>
            {t('feedback.unknown')}
            <Button
              size="sm"
              variant="outline"
              className={actionClass}
              disabled={!active}
              onClick={() => void run(async api => pendingReceipt(api, pending))}
            >
              <History aria-hidden />
              {t('feedback.receipt')}
            </Button>
          </div>
        </Notice>
      )}
      {!follow && (
        <>
          <dl data-testid="feedback-metrics" className={styles.metrics}>
            {metrics.map(([name, value, Icon]) => (
              <div key={name}>
                <dt>
                  <Icon aria-hidden />
                  {t('feedback.desk.' + name)}
                </dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="sr-only" aria-live="polite">
            {summary}
          </p>
          {!count ? (
            <div className={styles.empty}>
              <p className="font-medium">{t('feedback.desk.empty')}</p>
              <p className={styles.hint}>{t('feedback.hint')}</p>
            </div>
          ) : (
            <ul className={styles.rows}>
              {groups.map(group => {
                const hidden = group.kind === 'private'
                const link = records.get(group.issue)
                const ids = group.reports.map(r => r.id).join(' · ')
                const selected = item === group
                const pick = group.kind === 'bug' && !link
                const opened = !!link && visibleDetail?.link.graph.graphId === link.graph.graphId
                return (
                  <li key={group.issue} data-selected={selected || opened}>
                    <div className={styles.issue}>
                      <div>
                        {pick ? (
                          <Button
                            className={actionClass}
                            size="sm"
                            variant={selected ? 'secondary' : 'outline'}
                            disabled={disabled}
                            aria-pressed={selected}
                            onClick={() => {
                              reset()
                              if (!selected) select(group)
                            }}
                          >
                            {ids}
                          </Button>
                        ) : hidden ? (
                          <span className={styles.tag}>
                            <LockKeyhole aria-hidden />
                            {t('feedback.kinds.private')}
                          </span>
                        ) : (
                          <span className="select-text tabular-nums">{ids}</span>
                        )}
                      </div>
                      <div className={styles.descriptions}>
                        {hidden ? (
                          <p className={styles.hint}>{t('feedback.confidential')}</p>
                        ) : (
                          group.reports.map((r, i) => (
                            <p className={i ? styles.hint : 'font-medium'} key={r.id}>
                              {r.title}
                            </p>
                          ))
                        )}
                      </div>
                      <div className={styles.right}>
                        {link ? (
                          <>
                            <span className={styles.pill} data-kind={stateOf(link)}>
                              {link.view.record.assignment.spec.grade} ·{' '}
                              {t('feedback.desk.state.' + stateOf(link))}
                            </span>
                            <Button
                              className={actionClass}
                              variant="ghost"
                              size="sm"
                              disabled={disabled}
                              aria-expanded={opened}
                              onClick={() => (opened ? setDetail(undefined) : inspect(group))}
                            >
                              {t(opened ? 'feedback.desk.close' : 'feedback.desk.inspect')}
                            </Button>
                          </>
                        ) : (
                          !hidden && (
                            <span className={styles.pill} data-kind={group.kind}>
                              {t('feedback.kinds.' + group.kind)}
                            </span>
                          )
                        )}
                      </div>
                    </div>
                    {selected && (
                      <div className={styles.inlineForm}>
                        <div className={styles.line}>
                          <h4 className="font-medium">{t('feedback.desk.route')}</h4>
                          <Button
                            className={actionClass}
                            variant="ghost"
                            size="sm"
                            disabled={disabled}
                            onClick={() => inspect(group)}
                          >
                            <ScanSearch aria-hidden />
                            {t('feedback.desk.restore')}
                          </Button>
                        </div>
                        <FeedbackAssignment
                          item={group}
                          graph={graph}
                          labels={labels}
                          value={binding}
                          disabled={disabled}
                          confirmed={yes}
                          confirm={choice =>
                            setApprovedAt(choice ? graph.graphRevision : undefined)
                          }
                          change={update}
                          submit={save}
                          choose={source => {
                            update({ file: undefined, path: '', line: '1' })
                            void run(async (_, current) => {
                              const file = await sourceSelection(source)
                              if (current()) update({ file, path: file.name, line: '1' })
                            }, 'sourceError')
                          }}
                        />
                      </div>
                    )}
                    {opened && visibleDetail && (
                      <FeedbackReview {...visibleDetail} disabled={disabled} submit={sign} />
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
      {follow && visibleDetail && (
        <FeedbackReview {...visibleDetail} disabled={disabled} submit={sign} />
      )}
      {draft && <DailyReport key={draft} text={draft} />}
    </section>
  )
}
