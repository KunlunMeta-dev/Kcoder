import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import {
  ArrowDownToLine,
  CircleCheckBig,
  ListRestart,
  Power,
  SquareTerminal,
  Undo2,
} from 'lucide-react'
import { SiteChangesIcon, SiteHandoffIcon, SiteTakeoverIcon, VersionPathIcon } from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { TeamGraph, TeamReply } from '@/kcoder/gateway/runtime/teamWork'
import { createGatewayTerminalClient } from '@/kcoder/gatewayServiceBridge'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { actionClass, Decision, Notice, TeamSelect } from './TeamUi'
import { siteAttempts } from './projectProgressModel'
import styles from './ExecutionSite.module.css'
import { References } from './ProjectProgress'

const Terminal = lazy(() =>
  import('@/components/layout/workspace-panels/RemoteTerminal').then(module => ({
    default: module.RemoteTerminal,
  }))
)

type Action = 'team/site/read' | 'team/site/take' | 'team/site/return'
export type SiteAction = (
  method: Action,
  body: Record<string, unknown>
) => Promise<TeamReply | undefined>
type Snapshot = NonNullable<TeamReply['site']>
type TerminalSession = NonNullable<TeamReply['terminal']>
type Props = {
  graph: TeamGraph
  deviceId: string
  labels?: Map<string, string>
  active: boolean
  visible: boolean
  visit: number
  isCurrent: () => boolean
  perform: SiteAction
}

function diffColor(line: string) {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff '))
    return 'text-text-secondary'
  if (line.startsWith('+')) return 'text-success'
  if (line.startsWith('-')) return 'text-destructive'
  if (line.startsWith('@@')) return 'text-text-secondary'
  return ''
}

export function ExecutionSite({
  graph,
  deviceId,
  labels,
  visible,
  visit,
  active,
  isCurrent,
  perform,
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const [selected, setSelected] = useState('')
  const [tree, setTree] = useState('workspace')
  const [options, setOptions] = useState<Snapshot['options']>([])
  const [preview, setPreview] = useState<Snapshot>()
  const [confirmation, setConfirmation] = useState<{
    action: 'take' | 'return'
    visit: number
    revision: number
  }>()
  const intent =
    visible && confirmation?.visit === visit && confirmation.revision === graph.graphRevision
      ? confirmation.action
      : undefined
  const setIntent = (action: 'take' | 'return' | undefined) =>
    setConfirmation(action ? { action, visit, revision: graph.graphRevision } : undefined)
  const [terminal, setTerminal] = useState<TerminalSession>()
  const [notice, setNotice] = useState<
    'closed' | 'unconfirmed' | 'returned' | 'needsCheck' | 'changed'
  >()
  const [closing, setClosing] = useState(false)
  const live = useRef<ReturnType<typeof createGatewayTerminalClient> | undefined>(undefined)
  const alive = useRef(0)
  useEffect(() => {
    const id = ++alive.current
    return () => {
      alive.current = id + 1
      const owned = live.current
      live.current = undefined
      if (owned) void owned.close().catch(() => {})
    }
  }, [])
  const attempts = siteAttempts(graph)
  const attempt = attempts.find(a => a.attemptId === selected)
  const view =
    preview &&
    preview.graphId === graph.graphId &&
    preview.graphRevision === graph.graphRevision &&
    preview.attemptId === selected &&
    preview.nodeId === attempt?.nodeId &&
    preview.worktreeId === tree
      ? preview
      : undefined
  const last = view?.history.at(-1)
  const held = last && last.changed == null ? last : undefined
  const returning = !!held && selected === held.attemptId && tree === held.worktreeId
  const canTake = !held && ['paused', 'waiting_review', 'failed'].includes(graph.state)
  const ready = active && visible && !terminal && !closing
  const reset = () => {
    setPreview(undefined)
    setIntent(undefined)
    setNotice(undefined)
  }
  const act = async (action: 'read' | 'take' | 'return') => {
    if (!attempt || !ready || !isCurrent()) return
    if (
      action !== 'read' &&
      (!view || action !== intent || (action === 'take' ? !canTake : !returning))
    )
      return
    const id = alive.current
    const owns = captureAccountContextRevision()
    const body = {
      graphId: graph.graphId,
      graphRevision: graph.graphRevision,
      nodeId: attempt.nodeId,
      attemptId: attempt.attemptId,
      worktreeId: tree,
      ...(action !== 'read' ? { expectedToken: view?.token } : {}),
    }
    reset()
    const reply = await perform(`team/site/${action}`, body)
    if (id !== alive.current || !owns(deviceId) || !isCurrent()) {
      if (reply?.terminal)
        try {
          await createGatewayTerminalClient(reply.terminal.sessionId).close()
        } catch {
          /* The original host owns cleanup. */
        }
      return
    }
    if (!reply || reply.refused) return
    if (action === 'read' && reply.site) {
      setOptions(reply.site.options)
      setPreview(reply.site)
    } else if (action === 'take') {
      if (!reply.terminal) {
        setNotice('needsCheck')
        return
      }
      try {
        live.current = createGatewayTerminalClient(reply.terminal.sessionId)
        setTerminal(reply.terminal)
      } catch {
        setNotice('unconfirmed')
      }
    } else if (action === 'return')
      setNotice(reply.graph?.state === 'stopped' ? 'changed' : 'returned')
  }
  const close = async () => {
    const owner = live.current
    if (!owner || closing) return
    setClosing(true)
    try {
      await owner.close()
      if (owner === live.current) {
        live.current = undefined
        setTerminal(undefined)
        setNotice('closed')
      }
    } catch {
      setNotice('unconfirmed')
    } finally {
      setClosing(false)
    }
  }
  const title = attempt && (labels?.get(attempt.nodeId) ?? attempt.nodeId)
  const chooseHeld = () => {
    if (!held) return
    reset()
    setSelected(held.attemptId)
    setTree(held.worktreeId)
  }
  const pending = !!view && !!intent
  return (
    <div hidden={!visible} className="min-w-0" data-testid="team-execution-site">
      <div className={styles.site + ' text-sm'}>
        <section className="flex min-w-0 flex-col gap-3">
          <div className={styles.heading}>
            {terminal ? <SquareTerminal aria-hidden /> : <SiteChangesIcon aria-hidden />}
            <h3 className="text-base font-semibold">
              {t(terminal ? 'team.site.terminal' : 'team.site.changes')}
            </h3>
            {view && (
              <span className={styles.chip + ' text-xs'}>
                {t(view.dirty ? 'team.site.dirty' : 'team.site.clean')}
              </span>
            )}
          </div>
          {terminal ? (
            <div className={styles.terminal}>
              <Suspense fallback={<p className="p-3 text-sm">{t('team.site.opening')}</p>}>
                <Terminal
                  active={visible}
                  sessionId={terminal.sessionId}
                  clientFactory={createGatewayTerminalClient}
                  onExit={() => void close()}
                  title={title}
                  showWorkbenchBackground
                />
              </Suspense>
            </div>
          ) : view ? (
            <div className={styles.preview}>
              <div className={styles.repo}>
                <VersionPathIcon aria-hidden className="size-4 shrink-0" />
                <span className="font-medium">{view.branch}</span>
                <code className="select-all text-xs text-text-secondary" title={view.head}>
                  {view.head.slice(0, 12)}
                </code>
              </div>
              {view.files.length > 0 && (
                <ul className={styles.files} aria-label={t('team.site.files')}>
                  {view.files.map((file, i) => (
                    <li key={i} className="flex items-start gap-3">
                      <code className="min-w-5 shrink-0 text-text-secondary">
                        {file.slice(0, 2).trim()}
                      </code>
                      <span className="min-w-0 select-text">{file.slice(3)}</span>
                    </li>
                  ))}
                </ul>
              )}
              {view.diff ? (
                <pre
                  className={styles.code + ' text-code'}
                  tabIndex={0}
                  aria-label={t('team.site.difference')}
                >
                  {view.diff.split('\n').map((line, i) => (
                    <span className={diffColor(line)} key={i}>
                      {line}
                      {'\n'}
                    </span>
                  ))}
                </pre>
              ) : (
                <div className={styles.blank}>
                  {!view.dirty && <CircleCheckBig className="size-6 text-success" aria-hidden />}
                  <p>{t(view.dirty ? 'team.site.noText' : 'team.site.noChanges')}</p>
                </div>
              )}
              {view.truncated && <Notice>{t('team.site.truncated')}</Notice>}
            </div>
          ) : (
            <div className={styles.blank}>
              <ListRestart aria-hidden className="size-6" />
              <p>{t('team.site.previewHint')}</p>
            </div>
          )}
          {notice && <Notice alert={notice === 'unconfirmed'}>{t('team.site.' + notice)}</Notice>}
        </section>
        <aside className="flex min-w-0 flex-col gap-3">
          <div className={styles.heading}>
            <SiteHandoffIcon aria-hidden />
            <h3 className="text-base font-semibold">{t('team.site.control')}</h3>
          </div>
          <div className={styles.controls}>
            <label className="grid min-w-0 gap-1.5">
              <span className="text-xs font-medium text-text-secondary">
                {t('team.site.attempt')}
              </span>
              <TeamSelect
                aria-label={t('team.site.attempt')}
                value={selected}
                disabled={!ready || pending}
                onChange={e => {
                  reset()
                  setSelected(e.target.value)
                }}
              >
                <option value="">{t('team.site.choose')}</option>
                {attempts.map(a => (
                  <option key={a.attemptId} value={a.attemptId}>
                    {t('team.attempt', { generation: a.generation })} ·{' '}
                    {labels?.get(a.nodeId) ?? a.nodeId}
                  </option>
                ))}
              </TeamSelect>
            </label>
            <label className="grid min-w-0 gap-1.5">
              <span className="text-xs font-medium text-text-secondary">
                {t('team.site.checkout')}
              </span>
              <TeamSelect
                aria-label={t('team.site.checkout')}
                disabled={!ready || pending || options.length <= 1}
                value={tree}
                onChange={e => {
                  reset()
                  setTree(e.target.value)
                }}
              >
                <option value="workspace">{t('team.site.workspace')}</option>
                {options
                  .filter(o => o.worktreeId !== 'workspace')
                  .map(o => (
                    <option value={o.worktreeId} key={o.worktreeId}>
                      {o.label} · {o.worktreeId}
                    </option>
                  ))}
              </TeamSelect>
            </label>
            {terminal ? (
              <div className="space-y-2 text-xs text-text-secondary">
                <p>{t('team.site.port', { port: terminal.testPort })}</p>
                <p>{t('team.site.isolation')}</p>
              </div>
            ) : (
              view && (
                <div className="min-w-0 border-t border-text-primary/10 pt-2">
                  <References
                    label={t('team.site.details')}
                    items={{
                      attempt: attempt?.attemptId,
                      worktree: view.worktreeId === 'workspace' ? undefined : view.worktreeId,
                      head: view.head,
                      baseline: view.baseCommit,
                    }}
                  />
                  {view.history.length > 0 && (
                    <details className="group/minilog min-w-0 text-xs text-text-secondary">
                      <summary className="flex min-h-9 cursor-pointer list-none items-center justify-between gap-2 hover:text-text-primary">
                        {t('team.site.activity', { count: view.history.length })}
                        <span className={styles.accordion} aria-hidden />
                      </summary>
                      <ol className="max-h-72 space-y-3 overflow-y-auto border-l border-text-primary/15 pl-3">
                        {[...view.history].reverse().map(v => (
                          <li key={v.requestId}>
                            <p className="text-sm font-medium text-text-primary">
                              {labels?.get(v.nodeId) ?? v.nodeId}
                            </p>
                            <p>
                              {t(
                                v.changed == null
                                  ? 'team.site.held'
                                  : v.changed
                                    ? 'team.site.changedRecord'
                                    : 'team.site.cleanRecord'
                              )}
                            </p>
                            <References
                              items={{
                                attempt: v.attemptId,
                                request: v.requestId,
                                worktree: v.worktreeId,
                              }}
                            />
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                </div>
              )
            )}
            {view && last && last.changed != null && (
              <p className="text-xs text-text-secondary">
                {t(last.changed ? 'team.site.changed' : 'team.site.returned')}
              </p>
            )}
            <div className="mt-auto space-y-3 pt-1">
              {terminal ? (
                <Button
                  className={actionClass + ' w-full'}
                  variant="outline"
                  disabled={closing}
                  onClick={() => void close()}
                >
                  <Power aria-hidden />
                  {t('team.site.close')}
                </Button>
              ) : pending && view ? (
                <Decision
                  label={t('team.confirm')}
                  heading={title + ' · ' + view.branch}
                  description={t(intent === 'take' ? 'team.site.takeHint' : 'team.site.returnHint')}
                  disabled={!ready}
                  icon={SiteTakeoverIcon}
                  onCancel={() => setIntent(undefined)}
                  confirmLabel={t(
                    intent === 'take' ? 'team.site.confirmTake' : 'team.site.confirmReturn'
                  )}
                  onConfirm={() => intent && void act(intent)}
                />
              ) : (
                <>
                  {view && held && !returning && (
                    <Button
                      className={actionClass + ' w-full'}
                      variant="outline"
                      onClick={chooseHeld}
                      disabled={!ready}
                    >
                      {t('team.site.locate')}
                    </Button>
                  )}
                  {view && !held && graph.state === 'running' && (
                    <Notice>{t('team.site.pause')}</Notice>
                  )}
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <Button
                      className={actionClass}
                      disabled={!ready || !attempt}
                      variant={view ? 'outline' : 'default'}
                      onClick={() => void act('read')}
                    >
                      {t('team.site.inspect')}
                    </Button>
                    {view && (returning || canTake) && (
                      <Button
                        className={actionClass}
                        disabled={!ready}
                        onClick={() => setIntent(returning ? 'return' : 'take')}
                      >
                        {returning ? <Undo2 aria-hidden /> : <ArrowDownToLine aria-hidden />}
                        {t(returning ? 'team.site.giveBack' : 'team.site.take')}
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  )
}
