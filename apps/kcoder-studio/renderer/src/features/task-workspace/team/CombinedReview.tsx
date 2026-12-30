import { useEffect, useEffectEvent, useRef, useState } from 'react'
import {
  BadgeCheck,
  CircleAlert,
  ClipboardCopy,
  Copy,
  FilePenLine,
  FileCheck2,
  GitCommitHorizontal,
  MessageSquarePlus,
} from 'lucide-react'
import {
  IntegrationCheckIcon,
  IntegrationMergeIcon,
  IntegrationPreviewIcon,
  IntegrationSourcesIcon,
} from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import type { TeamGraph, TeamReply, TeamMethod } from '@/kcoder/gateway/runtime/teamWork'
import { siteAttempts } from './projectProgressModel'
import { actionClass, fieldClass, Notice, Decision, TeamSelect } from './TeamUi'
import { References } from './ProjectProgress'
import styles from './CombinedReview.module.css'

type Candidate = NonNullable<TeamReply['candidate']>
type Source = Candidate['parts'][number]['source']
type IntegrationMethod = Extract<TeamMethod, `team/integration/${string}`>
export type IntegrationAction = (
  method: IntegrationMethod,
  body: Record<string, unknown>
) => Promise<TeamReply | undefined>
type Props = {
  graph: TeamGraph
  labels?: Map<string, string>
  active: boolean
  deviceId: string
  isCurrent: () => boolean
  perform: IntegrationAction
  deliveryDraft?: boolean
}
type Choice = { attempt: string; tree: string }
const empty = (): Choice => ({ attempt: '', tree: '' })
const short = (s: string) => s.slice(0, 10)

function ordered(graph: TeamGraph, sources: Source[]) {
  const pending = new Set(graph.nodes.map(n => n.nodeId))
  const rank = { high: 0, normal: 1, low: 2 }
  const order: string[] = []
  while (pending.size) {
    const ready = graph.nodes
      .filter(n => pending.has(n.nodeId) && n.dependsOn.every(k => !pending.has(k)))
      .sort(
        (a, b) =>
          rank[a.priority ?? 'normal'] - rank[b.priority ?? 'normal'] ||
          (a.nodeId < b.nodeId ? -1 : 1)
      )
    if (!ready.length) return []
    order.push(ready[0].nodeId)
    pending.delete(ready[0].nodeId)
  }
  return [...sources].sort((a, b) => order.indexOf(a.nodeId) - order.indexOf(b.nodeId))
}

function Evidence({
  candidate: c,
  labels,
  historical,
}: {
  candidate: Candidate
  labels?: Map<string, string>
  historical?: boolean
}) {
  const { t } = useTranslation('taskWorkspace')
  return (
    <section className="min-w-0 space-y-3">
      <div className={styles.row}>
        <span className="flex min-w-0 items-center gap-2 font-medium">
          {!historical && <IntegrationMergeIcon className="size-4 shrink-0" aria-hidden />}
          {c.base} · <code>{short(c.baseCommit)}</code>
        </span>
        <span className={styles.status} data-status={c.state}>
          {t('team.combine.states.' + c.state)}
        </span>
      </div>
      <div className={styles.checks} data-testid="team-combined-evidence">
        {[...c.parts.map(p => p.branch), t('team.combine.combined')].map((label, index) => {
          const result = c.checks[index]
          const part = c.parts[index]
          return (
            <div className={styles.check} key={index}>
              <div className="text-xs text-text-secondary">
                {part
                  ? (labels?.get(part.source.nodeId) ?? part.source.nodeId)
                  : t('team.combine.tree')}
              </div>
              <strong className="min-w-0 font-semibold">{label}</strong>
              <code className="text-xs text-text-secondary">
                {short(part ? part.commit : c.tree)}
              </code>
              {result && (
                <div className="mt-auto space-y-1.5 border-t border-text-primary/10 pt-2">
                  <p className={result.passed ? 'text-success' : 'text-destructive'}>
                    {result.failures
                      ? t('team.combine.failedCount', { n: result.failures })
                      : t('team.combine.reasons.' + result.reason)}
                    {result.failedLines?.length
                      ? ' · ' + t('team.combine.line', { n: result.failedLines.join(', ') })
                      : null}
                  </p>
                  <p className="text-xs text-text-secondary">
                    {t('team.combine.counts', {
                      n: result.matched,
                      skip: result.skipped ?? '—',
                      exit: result.exitCode ?? '—',
                    })}
                  </p>
                </div>
              )}
            </div>
          )
        })}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className="text-text-secondary">{t('team.combine.file')}</span>
        <code className="select-text break-all">{c.test}</code>
      </div>
      {c.conflicts.length > 0 && (
        <div className="space-y-1 rounded-lg bg-warning/10 p-3">
          <p>{t('team.combine.conflicts')}</p>
          {c.conflicts.map((path, i) => (
            <p key={i} className="select-text break-all font-mono text-code">
              {path}
            </p>
          ))}
        </div>
      )}
      <details className="min-w-0 text-xs">
        <summary className={styles.disclosure}>{t('team.combine.provenance')}</summary>
        <div className="space-y-3 rounded-lg border border-text-primary/10 p-3">
          <References
            items={{
              candidate: c.id,
              tree: c.tree,
              baseline: c.baseCommit,
              request: c.requestId,
              approval: c.approvalId,
            }}
          />
          {c.checks.map((r, i) => (
            <div className="space-y-1" key={i}>
              <p>{c.parts[i]?.branch ?? t('team.combine.combined')}</p>
              <p>
                {t('team.combine.failures', {
                  failed: r.failures ?? '—',
                  todo: r.todo ?? '—',
                  cancelled: r.cancelled ?? '—',
                })}
              </p>
              {!!r.events?.length && (
                <details>
                  <summary className={styles.disclosure}>
                    {t('team.combine.events', { shown: r.events.length, total: r.matched })}
                  </summary>
                  <ol className="grid gap-1.5 pb-2 font-mono text-code">
                    {r.events.map((event, n) => (
                      <li className="flex flex-wrap gap-x-2" key={n}>
                        <span
                          className={event.kind === 'test:fail' ? 'text-destructive' : undefined}
                        >
                          {event.kind}
                        </span>
                        <span className="select-text break-all">
                          {c.test}:{event.line}
                        </span>
                      </li>
                    ))}
                  </ol>
                </details>
              )}
              <References
                items={{
                  head: r.revision,
                  attempt: c.parts[i]?.source.attemptId,
                  stdout: r.outputSha256,
                  stderr: r.diagnosticSha256,
                }}
              />
            </div>
          ))}
        </div>
      </details>
      {c.notes.map(note => (
        <blockquote className={styles.note} key={note.requestId}>
          <p className="text-xs text-text-secondary">
            {note.path} · {t('team.combine.line', { n: note.line })}
          </p>
          <p className="select-text">{note.text}</p>
          <References items={{ attempt: note.attemptId, request: note.requestId }} />
        </blockquote>
      ))}
    </section>
  )
}

function Report({
  candidate: c,
  title,
  retention,
}: {
  candidate: Candidate
  title: string
  retention: TeamReply['retention']
}) {
  const { t } = useTranslation('taskWorkspace')
  const [copied, setCopied] = useState<'manual' | 'done'>()
  const summary = t('team.combine.acceptedSummary', {
    count: c.checks.reduce((total, r) => total + r.matched, 0),
  })
  const report = [
    title,
    t('team.combine.report'),
    summary,
    t('team.combine.acceptedProof'),
    t('team.combine.localOnly'),
    t('team.refs.candidate') + ' ' + c.id,
    t('team.refs.baseline') + ' ' + c.base + ' ' + c.baseCommit,
    t('team.combine.file') + ' ' + c.test,
    ...c.checks.map((r, i) =>
      [
        c.parts[i]?.branch ?? t('team.combine.combined'),
        r.revision,
        t('team.combine.counts', { n: r.matched, skip: r.skipped ?? '—', exit: r.exitCode ?? '—' }),
        t('team.refs.stdout') + ' ' + r.outputSha256,
        t('team.refs.stderr') + ' ' + r.diagnosticSha256,
        ...(c.parts[i] ? [t('team.refs.attempt') + ' ' + c.parts[i].source.attemptId] : []),
      ].join(' · ')
    ),
    t('team.refs.approval') + ' ' + c.approvalId,
    ...(retention?.commit
      ? [
          t('team.combine.retention.' + retention.state),
          retention.branch + ' ' + retention.commit,
          t('team.refs.request') + ' ' + retention.requestId,
        ]
      : []),
  ].join('\n')
  return (
    <section className={styles.report}>
      <div className={styles.row}>
        <h4 className="font-medium">{t('team.combine.report')}</h4>
        <Button
          className={actionClass}
          variant="outline"
          size="sm"
          onClick={async () => {
            try {
              await copyTextToClipboard(report)
              setCopied('done')
            } catch {
              setCopied('manual')
            }
          }}
        >
          <Copy aria-hidden />
          {t(copied === 'done' ? 'team.copied' : 'team.combine.copy')}
        </Button>
      </div>
      <p className="font-medium">{summary}</p>
      <p className="text-xs text-text-secondary">{t('team.combine.localOnly')}</p>
      <p className="text-xs text-text-secondary">{t('team.combine.acceptedProof')}</p>
      <details open={copied === 'manual' ? true : undefined}>
        <summary className={styles.disclosure}>
          {t(copied === 'manual' ? 'team.combine.manual' : 'team.combine.completeReport')}
        </summary>
        <textarea
          aria-label={t('team.combine.report')}
          rows={9}
          readOnly
          value={report}
          onFocus={e => e.target.select()}
          className={fieldClass + ' resize-y font-mono text-code'}
        />
      </details>
    </section>
  )
}

function LocalDraft({
  draft,
  candidate: c,
  projectTitle,
  retention,
  active,
  isCurrent,
}: {
  draft: NonNullable<TeamReply['deliveryDraft']>
  candidate: Candidate
  projectTitle: string
  retention: NonNullable<TeamReply['retention']>
  active: boolean
  isCurrent: () => boolean
}) {
  const { t } = useTranslation('taskWorkspace')
  const [title, setTitle] = useState(
    draft.title === 'KCoder local integration ' + c.id ? projectTitle.slice(0, 240) : draft.title
  )
  const [body, setBody] = useState(() =>
    [
      '## ' + t('team.combine.draftChanges'),
      '',
      projectTitle,
      '',
      '## ' + t('team.combine.report'),
      '',
      t('team.combine.acceptedSummary', { count: c.checks.reduce((sum, r) => sum + r.matched, 0) }),
      '- ' + t('team.combine.file') + ' `' + c.test + '`',
      '- ' + t('team.combine.integrationCommit') + ' `' + retention.commit + '`',
      '- ' + t('team.refs.baseline') + ' `' + c.baseCommit + '`',
      '',
      '## ' + t('team.combine.inputCommits'),
      '',
      ...c.parts.map(p => '- `' + p.commit + '`'),
      '- ' + t('team.refs.tree') + ' `' + c.tree + '`',
    ].join('\n')
  )
  const [status, setStatus] = useState<'done' | 'manual'>()
  return (
    <section className={styles.report}>
      <div className={styles.row}>
        <h4 className="font-medium">{t('team.combine.draft')}</h4>
        <span className="select-text break-all font-mono text-xs text-text-secondary">
          {draft.repository}
        </span>
      </div>
      <p className="text-xs text-text-secondary">{t('team.combine.draftHint')}</p>
      <label className="grid min-w-0 gap-1.5 pt-2">
        <span className="text-xs text-text-secondary">{t('team.combine.draftTitle')}</span>
        <input
          className={fieldClass}
          value={title}
          maxLength={240}
          onChange={event => {
            setTitle(event.target.value)
            setStatus(undefined)
          }}
        />
      </label>
      <label className="grid min-w-0 gap-1.5 pt-2">
        <span className="text-xs text-text-secondary">{t('team.combine.draftBody')}</span>
        <textarea
          className={fieldClass + ' resize-y font-mono text-code'}
          rows={10}
          value={body}
          onChange={event => {
            setBody(event.target.value)
            setStatus(undefined)
          }}
        />
      </label>
      <details className="min-w-0 text-xs">
        <summary className={styles.disclosure}>{t('team.combine.originalDraft')}</summary>
        <pre className="max-h-64 select-text overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface p-3 font-mono text-code">
          {draft.body}
        </pre>
      </details>
      <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
        {status === 'manual' && (
          <span role="status" className="text-xs text-text-secondary">
            {t('team.combine.copyManually')}
          </span>
        )}
        <Button
          size="sm"
          className={actionClass}
          variant="outline"
          disabled={!active || !title.trim() || !body.trim()}
          onClick={async () => {
            if (!isCurrent()) return
            try {
              await copyTextToClipboard(title + '\n\n' + body)
              setStatus('done')
            } catch {
              setStatus('manual')
            }
          }}
        >
          <ClipboardCopy aria-hidden />
          {t(status === 'done' ? 'team.copied' : 'team.combine.copyDraft')}
        </Button>
      </div>
    </section>
  )
}

export function CombinedReview({
  graph,
  labels,
  active,
  perform,
  deviceId,
  isCurrent,
  deliveryDraft,
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const [worktrees, setWorktrees] = useState<TeamReply['worktrees']>()
  const [history, setHistory] = useState<Candidate[]>([])
  const [selected, setSelected] = useState([empty(), empty()])
  const [view, setView] = useState<{
    revision: number
    candidate: Candidate
    retention?: TeamReply['retention']
    draft?: TeamReply['deliveryDraft']
    draftUnavailable?: boolean
  }>()
  const [decision, setDecision] = useState<'check' | 'accept' | 'feedback' | 'retain'>()
  const [anchor, setAnchor] = useState('')
  const [line, setLine] = useState('')
  const [text, setText] = useState('')
  const [unreadable, setUnreadable] = useState(false)
  const alive = useRef(0)
  useEffect(() => {
    const epoch = ++alive.current
    return () => {
      alive.current = epoch + 1
    }
  }, [])
  const candidate = view?.revision === graph.graphRevision ? view.candidate : undefined
  const retention =
    candidate?.state === 'accepted' && graph.state === 'completed' ? view?.retention : undefined
  const canRetain = active && retention?.state === 'ready'
  const waiting = candidate?.state === 'checking'
  const canChange = graph.state === 'waiting_review' && active && !waiting
  const options = siteAttempts(graph).filter(a => a.state === 'verified')
  const sources = ordered(
    graph,
    selected.flatMap(sel => {
      const a = options.find(v => v.attemptId === sel.attempt)
      return a && sel.tree
        ? [{ nodeId: a.nodeId, attemptId: a.attemptId, worktreeId: sel.tree }]
        : []
    })
  )
  const distinct =
    sources.length === 2 &&
    sources[0].attemptId !== sources[1].attemptId &&
    sources[0].worktreeId !== sources[1].worktreeId
  const ranges =
    candidate?.parts.flatMap(p =>
      p.ranges.map(r => ({ ...r, branch: p.branch, attemptId: p.source.attemptId }))
    ) ?? []
  const target = anchor ? ranges[Number(anchor)] : undefined
  const validLine =
    !!target &&
    Number.isSafeInteger(Number(line)) &&
    Number(line) >= target.line &&
    Number(line) < target.line + target.count
  const validNote =
    validLine &&
    !!text.trim() &&
    new TextEncoder().encode(text.trim()).length <= 1024 &&
    !/\p{Cc}/u.test(text)
  const reset = () => {
    setDecision(undefined)
    setText('')
    setAnchor('')
    setLine('')
  }
  const change = (i: number, patch: Partial<Choice>) => {
    setSelected(items => items.map((item, n) => (i === n ? { ...item, ...patch } : item)))
    setView(undefined)
    reset()
  }
  const invoke = async (method: IntegrationMethod, params: Record<string, unknown>) => {
    if (!active || !isCurrent()) return
    const epoch = alive.current
    const owner = captureAccountContextRevision()
    setDecision(undefined)
    const response = await perform(method, { ...params, graphId: graph.graphId })
    if (epoch !== alive.current || !owner(deviceId) || !isCurrent()) return
    if (!response?.graph || response.refused) {
      setView(undefined)
      setUnreadable(true)
      return
    }
    setUnreadable(false)
    if (response.worktrees) setWorktrees(response.worktrees)
    if (response.history) setHistory(response.history)
    const current = response.candidate ?? response.history?.at(-1)
    if (current?.requestId)
      setHistory(prev => [...prev.filter(item => item.requestId !== current.requestId), current])
    setView(
      current
        ? {
            revision: response.graph.graphRevision,
            candidate: current,
            retention: response.retention,
            draft: response.deliveryDraft,
            draftUnavailable: response.draftUnavailable,
          }
        : undefined
    )
    if (current)
      setSelected(
        current.parts.map(p => ({ attempt: p.source.attemptId, tree: p.source.worktreeId }))
      )
    reset()
  }
  const load = () => invoke('team/integration/read', {})
  const observe = useEffectEvent(() => {
    if (active && isCurrent() && !document.hidden) void load()
  })
  useEffect(() => {
    if (!waiting) return
    const poll = window.setInterval(observe, 1500)
    return () => clearInterval(poll)
  }, [waiting])
  const confirm = () => {
    if (!candidate || !decision) return
    const body = { graphRevision: graph.graphRevision, candidateId: candidate.id }
    if (decision === 'retain' && canRetain && retention) {
      void invoke('team/integration/retain', {
        ...body,
        checkRequestId: candidate.requestId,
        approvalId: candidate.approvalId,
        token: retention.token,
      })
      return
    }
    if (!canChange) return
    if (decision === 'check' && !candidate.requestId)
      void invoke('team/integration/check', {
        ...body,
        sources: candidate.parts.map(p => p.source),
      })
    if (decision === 'accept' && candidate.state === 'verified' && !candidate.notes.length)
      void invoke('team/integration/accept', { ...body, checkRequestId: candidate.requestId })
    if (decision === 'feedback' && validNote && target)
      void invoke('team/integration/feedback', {
        ...body,
        checkRequestId: candidate.requestId,
        path: target.path,
        attemptId: target.attemptId,
        line: Number(line),
        text: text.trim(),
      })
  }
  const past = history.filter(item => item.requestId !== candidate?.requestId).reverse()
  const canCheck =
    candidate && !candidate.requestId && ['preview', 'conflict'].includes(candidate.state)
  return (
    <div className="min-w-0 space-y-4 text-sm" data-testid="team-combined-review">
      <div className={styles.row}>
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-base font-semibold">
            {t(graph.state === 'completed' ? 'team.combine.acceptedTitle' : 'team.combine.heading')}
          </h3>
          <p className="text-xs text-text-secondary">
            {t(
              graph.state === 'completed' ? 'team.combine.acceptedHint' : 'team.combine.description'
            )}
          </p>
        </div>
        <Button
          className={actionClass}
          variant="outline"
          size="sm"
          disabled={!active || !!decision}
          onClick={() => void load()}
        >
          <IntegrationSourcesIcon aria-hidden />
          {t(worktrees ? 'team.combine.reload' : 'team.combine.load')}
        </Button>
      </div>
      {unreadable && <Notice alert>{t('team.combine.reread')}</Notice>}
      {worktrees && worktrees.length < 2 && <Notice>{t('team.combine.missing')}</Notice>}
      {worktrees && graph.state === 'waiting_review' && worktrees.length >= 2 && (
        <div className={styles.sources} data-testid="team-combined-sources">
          {selected.map((row, index) => (
            <fieldset className={styles.source} key={index} disabled={!canChange || !!decision}>
              <legend className="sr-only">{t('team.combine.source', { n: index + 1 })}</legend>
              <div className="flex items-center gap-2">
                <span className="rounded-md bg-surface px-2 py-1 font-mono text-xs">
                  0{index + 1}
                </span>
                <span className="font-medium">{t('team.combine.source', { n: index + 1 })}</span>
              </div>
              <label className="grid min-w-0 gap-1.5">
                <span className="text-xs text-text-secondary">{t('team.site.attempt')}</span>
                <TeamSelect
                  aria-label={t('team.site.attempt')}
                  value={row.attempt}
                  onChange={e => change(index, { attempt: e.target.value })}
                >
                  <option value="">{t('team.site.choose')}</option>
                  {options.map(a => (
                    <option
                      key={a.attemptId}
                      value={a.attemptId}
                      disabled={selected[1 - index].attempt === a.attemptId}
                    >
                      {labels?.get(a.nodeId) ?? a.nodeId} ·{' '}
                      {t('team.attempt', { generation: a.generation })}
                    </option>
                  ))}
                </TeamSelect>
              </label>
              <label className="grid min-w-0 gap-1.5">
                <span className="text-xs text-text-secondary">{t('team.site.checkout')}</span>
                <TeamSelect
                  aria-label={t('team.site.checkout')}
                  value={row.tree}
                  onChange={e => change(index, { tree: e.target.value })}
                >
                  <option value="">{t('team.combine.choose')}</option>
                  {worktrees.map(tree => (
                    <option
                      key={tree.worktreeId}
                      value={tree.worktreeId}
                      disabled={selected[1 - index].tree === tree.worktreeId}
                    >
                      {tree.label} · {tree.worktreeId}
                    </option>
                  ))}
                </TeamSelect>
              </label>
            </fieldset>
          ))}
        </div>
      )}
      {worktrees && worktrees.length >= 2 && !decision && graph.state === 'waiting_review' && (
        <div className={styles.row}>
          <span className="text-xs text-text-secondary">{t('team.combine.previewOnly')}</span>
          <Button
            className={actionClass}
            size="sm"
            variant="outline"
            disabled={!distinct || !canChange}
            onClick={() =>
              void invoke('team/integration/preview', {
                sources,
                graphRevision: graph.graphRevision,
              })
            }
          >
            <IntegrationPreviewIcon aria-hidden />
            {t('team.combine.preview')}
          </Button>
        </div>
      )}
      {candidate && (
        <>
          <Evidence candidate={candidate} labels={labels} />
          {candidate.state === 'accepted' && (
            <Report
              key={retention?.state}
              candidate={candidate}
              title={graph.title}
              retention={retention}
            />
          )}
          {retention && (
            <section className={styles.report}>
              <div className={styles.row}>
                <h4 className="font-medium">{t('team.combine.retention.' + retention.state)}</h4>
                {retention.state === 'stored' && deliveryDraft && !view?.draft && (
                  <Button
                    className={actionClass}
                    disabled={!active}
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void invoke('team/integration/draft', {
                        graphRevision: graph.graphRevision,
                        candidateId: candidate.id,
                        token: retention.token,
                      })
                    }
                  >
                    <FilePenLine aria-hidden />
                    {t('team.combine.prepareDraft')}
                  </Button>
                )}
                {retention.state === 'ready' && !decision && (
                  <Button
                    className={actionClass}
                    disabled={!canRetain}
                    size="sm"
                    variant="outline"
                    onClick={() => setDecision('retain')}
                  >
                    <GitCommitHorizontal aria-hidden />
                    {t('team.combine.keep')}
                  </Button>
                )}
              </div>
              <p className="select-text break-all font-mono text-code">
                {retention.branch}
                {retention.commit && ' · ' + retention.commit}
              </p>
              <p className="text-xs text-text-secondary">
                {t('team.combine.scope', { base: retention.base })}
              </p>
              {retention.requestId && <References items={{ request: retention.requestId }} />}
            </section>
          )}
          {view?.draftUnavailable && <Notice alert>{t('team.combine.noDraft')}</Notice>}
          {deliveryDraft && view?.draft && retention?.state === 'stored' && (
            <LocalDraft
              key={view.draft.deliveryId}
              draft={view.draft}
              candidate={candidate}
              projectTitle={graph.title}
              retention={retention}
              active={active}
              isCurrent={isCurrent}
            />
          )}
          {waiting && <Notice>{t('team.combine.wait')}</Notice>}
          {candidate.notes.length > 0 && <Notice alert>{t('team.combine.blocked')}</Notice>}
          {['verified', 'failed'].includes(candidate.state) &&
            ranges.length > 0 &&
            graph.state === 'waiting_review' && (
              <details className="min-w-0">
                <summary className={styles.disclosure}>{t('team.combine.note')}</summary>
                <fieldset
                  disabled={!canChange || !!decision}
                  className="grid min-w-0 gap-3 rounded-xl border border-text-primary/10 p-3"
                >
                  <label className="grid min-w-0 gap-1.5">
                    {t('team.combine.location')}
                    <TeamSelect
                      aria-label={t('team.combine.location')}
                      value={anchor}
                      onChange={e => {
                        const value = e.target.value
                        setAnchor(value)
                        setLine(value ? String(ranges[Number(value)].line) : '')
                      }}
                    >
                      <option value="">{t('team.combine.chooseLine')}</option>
                      {ranges.map((row, i) => (
                        <option key={i} value={i}>
                          {row.branch} · {row.path} · {row.line}–{row.line + row.count - 1}
                        </option>
                      ))}
                    </TeamSelect>
                  </label>
                  <label className="grid min-w-0 gap-1.5">
                    {t('team.combine.lineLabel')}
                    <input
                      type="number"
                      className={fieldClass}
                      value={line}
                      min={target?.line}
                      max={target ? target.line + target.count - 1 : undefined}
                      onChange={e => setLine(e.target.value)}
                    />
                  </label>
                  <label className="grid min-w-0 gap-1.5">
                    {t('team.combine.feedback')}
                    <input
                      type="text"
                      className={fieldClass}
                      value={text}
                      maxLength={512}
                      onChange={e => setText(e.target.value)}
                    />
                  </label>
                  <Button
                    size="sm"
                    variant="outline"
                    className={actionClass + ' justify-self-end'}
                    disabled={!validNote}
                    onClick={() => setDecision('feedback')}
                  >
                    <MessageSquarePlus aria-hidden />
                    {t('team.combine.saveNote')}
                  </Button>
                </fieldset>
              </details>
            )}
          {decision ? (
            <Decision
              label={t('team.confirm')}
              heading={t('team.combine.decision.' + decision)}
              description={t('team.combine.question.' + decision, { branch: retention?.branch })}
              icon={
                decision === 'retain'
                  ? GitCommitHorizontal
                  : decision === 'check'
                    ? IntegrationCheckIcon
                    : decision === 'accept'
                      ? BadgeCheck
                      : CircleAlert
              }
              confirmLabel={t('team.combine.decision.' + decision)}
              onCancel={() => setDecision(undefined)}
              disabled={decision === 'retain' ? !canRetain : !canChange}
              onConfirm={confirm}
            >
              <p className="text-xs text-text-secondary">
                {candidate.parts.map(p => p.branch + ' ' + short(p.commit)).join(' + ')} ·{' '}
                {candidate.test}
              </p>
            </Decision>
          ) : (
            <div className="flex flex-wrap justify-end gap-2">
              {canCheck && (
                <Button
                  size="sm"
                  className={actionClass}
                  disabled={!canChange}
                  onClick={() => setDecision('check')}
                >
                  <IntegrationCheckIcon aria-hidden />
                  {t(
                    candidate.state === 'conflict'
                      ? 'team.combine.recordConflict'
                      : 'team.combine.run'
                  )}
                </Button>
              )}
              {candidate.state === 'verified' &&
                !candidate.notes.length &&
                graph.state === 'waiting_review' && (
                  <Button
                    size="sm"
                    className={actionClass}
                    disabled={!canChange}
                    onClick={() => setDecision('accept')}
                  >
                    <FileCheck2 aria-hidden />
                    {t('team.combine.accept')}
                  </Button>
                )}
            </div>
          )}
        </>
      )}
      {past.length > 0 && (
        <details>
          <summary className={styles.disclosure}>
            {t('team.combine.history', { count: past.length })}
          </summary>
          <div className="space-y-5">
            {past.map(old => (
              <article key={old.id} className="space-y-2 border-t border-text-primary/10 pt-3">
                <p className="text-xs text-text-secondary">
                  {t('team.combine.older')} · {short(old.id)}
                </p>
                <Evidence candidate={old} labels={labels} historical />
              </article>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}
