import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { workspaceStop } from './workspaceStop'
import {
  ArrowUpRight,
  CircleCheck,
  Clock,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  Square,
  TriangleAlert,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { createRandomUuid } from '@/lib/random-id'
import { useTranslation } from '@/hooks/useTranslation'
import { requestLocalExecutor } from '@/host/localExecutor'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { projectPrompt, type ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import type { TeamRoot, TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import type { RuntimeTaskAddress } from '@/types/api'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { StableStatus } from '@/components/ui/stable-content'
import { actionClass, Notice } from './TeamUi'
import styles from './TeamWorkbench.module.css'
import { PolicyLabel } from './NodePolicy'
import { WorkspacePolicy, WorkspaceQueue } from './WorkspaceProtection'
import { fromLayout, layoutReady, pickReady, proposedLayout, unprotected } from './workspaceLayout'
import { CoordinationAdvice } from './ProjectCoordination'
import { DeliveryEditor, DeliveryEvidence, DeliveryStatus } from './ProjectVerification'
import { deliveryIssue, deliveryRules, type DeliveryDraft } from './deliveryRules'
import { pausedEdit, type PausedEdit } from './draftEdit'

export type OpenExecution = (address: RuntimeTaskAddress) => Promise<void>
export type ProjectActivity = 'checking' | 'idle' | 'active' | 'submitted'

export function ProjectExecution({
  root,
  graph,
  active,
  open,
  current,
  onActivity,
  onEditable,
}: {
  root: TeamRoot
  graph: TeamGraph
  active: boolean
  open: OpenExecution
  current: () => boolean
  onEditable?: (edit: PausedEdit | undefined) => void
  onActivity?: (state: ProjectActivity) => void
}) {
  const { t, i18n } = useTranslation('taskWorkspace')
  const english = i18n.language.startsWith('en')
  const preview = projectPrompt(graph, english)
  const [result, setResult] = useState<ProjectTurn>()
  const [failed, setFailed] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [stopConfirm, setStopConfirm] = useState(false)
  const [strict, setStrict] = useState(false)
  const [protection, setProtection] = useState(unprotected)
  const [draft, setDraft] = useState<DeliveryDraft>(() => new Map())
  const [sync, setSync] = useState(0)
  const [sending, setSending] = useState(false)
  const [needsRefresh, setNeedsRefresh] = useState(false)
  const [openError, setOpenError] = useState(false)
  const busy = useRef(false)
  const mounted = useRef(false)
  const { deviceId, workspacePath, threadId, workId } = root
  const { graphId, graphRevision } = graph
  const stop = useMemo(
    () =>
      workspaceStop({
        deviceId,
        workspacePath,
        threadId,
        workId,
        graphId,
        graphRevision,
      }),
    [deviceId, workspacePath, threadId, workId, graphId, graphRevision]
  )
  const stopState = useSyncExternalStore(stop.subscribe, stop.status)
  const stopping = stopState === 'pending' || stopState === 'retry'
  const configure = result?.hosted && result.verificationSupported && !result.runId
  const checks = deliveryRules(graph.nodes, draft)
  const issues = result?.members.map(m => deliveryIssue(m.verification))
  const review = !!issues?.includes('review')
  const recheck = !!result?.runId && !!issues?.includes('recheck')
  const independent =
    result?.state === 'paused' && result.strict && result.canStart && review && !recheck
  const unavailable = result?.members.some(m => m.verification?.status === 'unverifiable')
  const changedFile = result?.members.some(m => m.verification?.status === 'file_changed')
  const canStart = !!result?.canStart && !failed && !sending && !stopping && active
  const showLayout = !!result?.hosted && !!result.layoutSupported && !result.runId
  const editing = pausedEdit(result)
  const reviseLayout =
    !!result?.layout && editing?.canReviseLayout && editing.locked.length < graph.nodes.length
  const retained = reviseLayout ? result.layout : undefined
  const editingLayout = showLayout || (confirm && !!retained)
  const layout = editingLayout ? proposedLayout(protection, graph, retained) : result?.layout
  const commands = new Set(checks.rules.filter(rule => !!rule.command).map(rule => rule.nodeId))
  const canConfirm =
    canStart &&
    !(configure && checks.errors.size) &&
    (!editingLayout || layoutReady(layout, protection, commands, retained))
  const cancelConfirmation = () => {
    setConfirm(false)
    setDraft(new Map())
    setProtection(unprotected())
  }
  const editKey = !sending && !failed && !stopping ? JSON.stringify(pausedEdit(result)) : undefined
  useEffect(() => {
    onEditable?.(editKey === undefined ? undefined : JSON.parse(editKey))
    return () => onEditable?.(undefined)
  }, [editKey, onEditable])
  const activity: ProjectActivity =
    !result || failed
      ? 'checking'
      : sending ||
          confirm ||
          result.scheduled ||
          (result.hosted && !!result.runId && !!result.canStop) ||
          result.legacy?.state === 'running' ||
          result.legacy?.state === 'unknown' ||
          result.members.some(m => m.state === 'running' || m.state === 'unknown')
        ? 'active'
        : result.legacy || result.members.some(m => m.turnId)
          ? 'submitted'
          : 'idle'
  useEffect(() => {
    onActivity?.(activity)
  }, [activity, onActivity])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    if (sending || confirm || stopConfirm || !active || needsRefresh) return
    const controller = new AbortController()
    const account = captureAccountContextRevision()
    let timer: ReturnType<typeof setTimeout>
    const valid = () => !controller.signal.aborted && !busy.current && account(deviceId)
    let reading = false
    let backoff = 1500
    const observe = async () => {
      if (!valid() || document.hidden || reading) return
      clearTimeout(timer)
      reading = true
      try {
        const value = await requestLocalExecutor<ProjectTurn>(
          'runtime.teamProjects',
          {
            action: 'executionStatus',
            deviceId,
            workspacePath,
            threadId,
            workId,
            graphId,
            graphRevision,
          },
          { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]) }
        )
        if (!valid()) return
        stop.observe(value)
        setResult(value)
        setFailed(false)
        backoff = 1500
        if (
          value.scheduled ||
          value.state === 'stopping' ||
          value.members.some(
            m =>
              m.state === 'running' ||
              (m.state === 'completed' &&
                m.verification?.status === 'pending' &&
                value.state === 'paused')
          ) ||
          value.legacy?.state === 'running'
        )
          timer = setTimeout(observe, 1300)
      } catch {
        if (valid()) {
          setFailed(true)
          timer = setTimeout(observe, backoff)
          backoff = Math.min(30000, backoff * 2)
        }
      } finally {
        reading = false
      }
    }
    // Another window may have accepted a pause, stop or dispatch while this
    // pane was hidden. Refresh the projection without reviving a writer.
    const visible = () => {
      if (!document.hidden) void observe()
    }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('focus', visible)
    window.addEventListener('online', visible)
    void observe()
    return () => {
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('focus', visible)
      window.removeEventListener('online', visible)
      controller.abort()
      clearTimeout(timer)
    }
  }, [
    deviceId,
    workspacePath,
    threadId,
    workId,
    graphId,
    graphRevision,
    sync,
    stop,
    stopping,
    needsRefresh,
    sending,
    confirm,
    stopConfirm,
    active,
  ])
  const visit = async (address: RuntimeTaskAddress) => {
    if (
      !mounted.current ||
      !current() ||
      !address.threadId ||
      address.deviceId !== deviceId ||
      ![threadId, ...(result?.members.map(m => m.address?.threadId) ?? [])].includes(
        address.threadId
      ) ||
      address.workspacePath !== workspacePath
    )
      return
    setOpenError(false)
    try {
      await open(address)
    } catch {
      if (mounted.current && current()) setOpenError(true)
    }
  }
  const change = async (action: 'execute' | 'pauseExecution' | 'stopExecution') => {
    if (busy.current || !current() || !active || !result) return
    if (action === 'execute' && (!confirm || !canConfirm)) return
    if (action === 'pauseExecution' && !result.scheduled) return
    if (stopping) return
    if (action === 'stopExecution') {
      if (!stopConfirm || !result.hosted || !result.canStop || !result.runId) return
      setStopConfirm(false)
      setNeedsRefresh(false)
      if (!stop.confirm(result.runId)) setFailed(true)
      return
    }
    busy.current = true
    setSending(true)
    setConfirm(false)
    setStopConfirm(false)
    try {
      const value = await requestLocalExecutor<ProjectTurn>(
        'runtime.teamProjects',
        {
          ...root,
          action,
          graphId,
          graphRevision,
          ...(result.hosted && {
            confirmed: true,
            runId: result.runId,
            ...(result.runRevision && { expectedRunRevision: result.runRevision }),
            requestId: createRandomUuid(),
            strict: result.runId ? result.strict : strict,
          }),
          ...(action === 'execute' && {
            english,
            preview,
            ...(configure && checks.rules.length > 0 && { verification: checks.rules }),
            ...(editingLayout && layout && { layout }),
            confirmed: true,
            legacyTurnId: result.legacy?.turnId,
          }),
        },
        { signal: AbortSignal.timeout(45000) }
      )
      if (mounted.current && current()) {
        if (value.runId) setDraft(new Map())
        setResult(value)
        // An unaccepted assignment has no receipt. An immediate reread would
        // erase the reason for the refusal before the user could see it.
        setNeedsRefresh(
          !value.hosted &&
            value.members.some(m => ['busy', 'expert', 'unavailable'].includes(m.state))
        )
        setFailed(false)
      }
    } catch {
      if (mounted.current && current()) {
        setNeedsRefresh(!result.hosted)
        setFailed(true)
      }
    } finally {
      busy.current = false
      if (mounted.current) setSending(false)
    }
  }
  const state = sending ? 'sending' : failed ? 'unavailable' : (result?.state ?? 'checking')
  const count = result?.members.filter(row => row.state === 'completed').length ?? 0
  const previousOnly = result?.state === 'legacy'
  const needsDecision =
    result?.state === 'paused' &&
    result.strict &&
    result.members.some(m => m.state === 'failed' || m.state === 'interrupted')
  const members = new Map(result?.members.map(m => [m.nodeId, m]))
  const priorityRank = { high: 0, normal: 1, low: 2 }
  const available = Math.max(
    0,
    4 - (result?.members.filter(m => m.state === 'running').length ?? 0)
  )
  const nextTasks = confirm
    ? pickReady(
        graph.nodes
          .filter(
            n =>
              members.get(n.nodeId)?.state === 'ready' &&
              n.dependsOn.every(id => {
                const prior = members.get(id)
                return (
                  prior?.state === 'completed' &&
                  (!prior.verification || prior.verification.status === 'verified')
                )
              })
          )
          .sort(
            (a, b) => priorityRank[a.priority ?? 'normal'] - priorityRank[b.priority ?? 'normal']
          ),
        available,
        layout,
        result?.members.filter(m => m.state === 'running').map(m => m.nodeId)
      )
    : []
  return (
    <section
      className={
        styles.execution + ' min-w-0 space-y-3 rounded-xl border border-border bg-surface p-4'
      }
      data-testid="project-execution"
    >
      <div className={styles.executionHeader}>
        <h3 className="min-w-0 text-base font-semibold">
          {t('team.workspaceRun.title')}{' '}
          <span className="ml-2 whitespace-nowrap text-sm font-normal tabular-nums text-text-secondary">
            {count} / {graph.nodes.length}
          </span>
        </h3>
        <div className={styles.executionActions}>
          {result?.legacy && (
            <Button size="sm" variant="outline" onClick={() => void visit(result.legacy!.address)}>
              {t('team.workspaceRun.oldChat')}
              <ArrowUpRight aria-hidden />
            </Button>
          )}
          {!sending && (!result?.scheduled || failed) && (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('team.workspaceRun.refresh')}
              disabled={!active}
              onClick={() => {
                setNeedsRefresh(false)
                setSync(v => v + 1)
              }}
            >
              <RefreshCw aria-hidden />
            </Button>
          )}
          {result?.scheduled && !stopping && (
            <Button
              size="sm"
              variant="outline"
              disabled={sending || !active}
              onClick={() => void change('pauseExecution')}
            >
              <Pause aria-hidden />
              {t('team.workspaceRun.pause')}
            </Button>
          )}
          {result?.canStop && !stopping && (
            <Button
              className={actionClass}
              variant="outline"
              size="sm"
              aria-haspopup="dialog"
              disabled={sending || !active}
              onClick={() => setStopConfirm(true)}
            >
              <Square aria-hidden />
              {t('team.workspaceRun.stop')}
            </Button>
          )}
          {canStart && (
            <Button
              className={actionClass}
              size="sm"
              aria-haspopup="dialog"
              onClick={() => {
                if (retained) setProtection(fromLayout(retained))
                setConfirm(true)
              }}
            >
              {recheck ? <RefreshCw aria-hidden /> : <Play aria-hidden />}
              {t(
                independent
                  ? 'team.deliveryChecks.continue'
                  : recheck
                    ? 'team.deliveryChecks.recheck'
                    : previousOnly
                      ? 'team.workspaceRun.rerun'
                      : result?.state === 'unknown'
                        ? 'team.workspaceRun.checkThenContinue'
                        : result?.state === 'paused'
                          ? 'team.workspaceRun.resume'
                          : 'team.workspaceRun.execute'
              )}
            </Button>
          )}
        </div>
        <StableStatus
          className="col-span-full min-w-0 text-sm text-text-secondary"
          reserve={['ready', 'running', 'rechecking', 'paused', 'completed'].map(key =>
            t('team.workspaceRun.' + key)
          )}
        >
          {!failed &&
          !sending &&
          (review || recheck) &&
          !['stopping', 'stopped', 'running'].includes(state)
            ? t('team.deliveryChecks.blocked')
            : t(
                'team.workspaceRun.' + (state === 'paused' && needsDecision ? 'policyPause' : state)
              )}
        </StableStatus>
        <p className="col-span-full truncate text-xs text-text-secondary" title={workspacePath}>
          {workspacePath}
        </p>
      </div>
      {stopping && (
        <Notice alert>
          {t('team.workspaceRun.stopPending')}
          {stopState === 'retry' && (
            <Button variant="outline" size="sm" className="ml-2" onClick={stop.retry}>
              {t('team.workspaceRun.stopRetry')}
            </Button>
          )}
        </Notice>
      )}
      {stopState === 'review' && <Notice alert>{t('team.workspaceRun.stopReview')}</Notice>}
      {result?.recoveryRequired && <Notice>{t('team.workspaceRun.recoverBeforeEdit')}</Notice>}
      {result && !failed && !sending && <CoordinationAdvice graph={graph} execution={result} />}
      {openError && (
        <p role="alert" className="text-sm text-destructive">
          {t('team.workspaceRun.openError')}
        </p>
      )}
      {!failed && !sending && (review || recheck) && (
        <Notice>
          {t(
            independent
              ? 'team.deliveryChecks.continueHint'
              : review && recheck && result?.canStart
                ? 'team.deliveryChecks.independent'
                : review
                  ? 'team.deliveryChecks.newDraft'
                  : changedFile
                    ? 'team.deliveryChecks.matchDigest'
                    : unavailable
                      ? 'team.deliveryChecks.unavailable'
                      : 'team.deliveryChecks.repair'
          )}
        </Notice>
      )}
      <ol className="divide-y divide-border" data-testid="workspace-members">
        {graph.nodes.map((node, index) => {
          const row = members.get(node.nodeId)
          const stage = row?.state ?? 'checking'
          const error = [
            'failed',
            'interrupted',
            'unknown',
            'unavailable',
            'busy',
            'expert',
          ].includes(stage)
          const Icon = row?.interaction
            ? TriangleAlert
            : stage === 'completed'
              ? CircleCheck
              : stage === 'running'
                ? LoaderCircle
                : error
                  ? TriangleAlert
                  : Clock
          return (
            <li key={node.nodeId} className={styles.executionRow} data-member-state={stage}>
              <span className="text-xs tabular-nums text-text-secondary">
                {String(index + 1).padStart(2, '0')}
              </span>
              <div className="min-w-0">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                  <span className="min-w-0 break-words text-sm font-medium">{node.title}</span>
                  <PolicyLabel node={node} />
                </div>
                <span className="block break-words text-xs text-text-secondary">
                  {row?.address?.threadId ?? t('team.workspaceRun.onDemand')}
                  {node.dependsOn.length > 0 &&
                    ' · ' +
                      t('team.depends') +
                      ' ' +
                      node.dependsOn
                        .map(id =>
                          String(graph.nodes.findIndex(n => n.nodeId === id) + 1).padStart(2, '0')
                        )
                        .join(', ')}
                </span>
              </div>
              <span
                className={
                  styles.executionState +
                  ' inline-flex items-center gap-1.5 text-xs text-text-secondary'
                }
              >
                <Icon
                  aria-hidden
                  className={
                    'size-3.5 ' +
                    (row?.interaction
                      ? 'text-warning'
                      : stage === 'running'
                        ? 'animate-spin motion-reduce:animate-none text-focus'
                        : stage === 'completed'
                          ? 'text-success'
                          : error
                            ? 'text-warning'
                            : '')
                  }
                />
                {t('team.workspaceRun.members.' + (row?.interaction ?? stage))}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={!row?.address}
                aria-label={t('team.workspaceRun.visit', { name: node.title })}
                onClick={() => row?.address && void visit(row.address)}
              >
                {t(row?.interaction ? 'team.workspaceRun.respond' : 'team.workspaceRun.open')}
                <ArrowUpRight aria-hidden />
              </Button>
              {row?.verification && !failed && (
                <DeliveryStatus nodeId={node.nodeId} check={row.verification} />
              )}
            </li>
          )
        })}
      </ol>
      {result?.layout && !failed && (
        <WorkspaceQueue
          graph={graph}
          root={root}
          result={result}
          active={active && !sending && !stopping && current()}
        />
      )}
      {stopConfirm && (
        <ModalDialog
          title={t('team.workspaceRun.stopTitle')}
          onClose={() => setStopConfirm(false)}
          testId="team-stop-confirm"
        >
          <p className="mt-3 text-sm text-text-secondary">{t('team.workspaceRun.stopHint')}</p>
          <div className="mt-4 flex justify-end gap-2">
            <Button
              className={actionClass}
              size="sm"
              variant="ghost"
              onClick={() => setStopConfirm(false)}
            >
              {t('team.cancel')}
            </Button>
            <Button
              className={actionClass}
              size="sm"
              disabled={!result?.canStop || sending}
              onClick={() => void change('stopExecution')}
            >
              {t('team.workspaceRun.confirmStop')}
            </Button>
          </div>
        </ModalDialog>
      )}
      {confirm && (
        <ModalDialog
          testId="team-execution-confirm"
          title={t(
            independent
              ? 'team.deliveryChecks.continue'
              : recheck
                ? 'team.deliveryChecks.recheck'
                : 'team.workspaceRun.confirm'
          )}
          wide
          onClose={cancelConfirmation}
        >
          <div className="mt-4 min-h-0 space-y-3 overflow-y-auto overscroll-contain pr-2 [scrollbar-gutter:stable]">
            {result?.runId && (
              <p className="text-sm font-medium [overflow-wrap:anywhere]">
                {graph.title} · {t('team.revision', { revision: graph.graphRevision })}
              </p>
            )}
            <p className="text-sm text-text-secondary">
              {t(
                independent
                  ? 'team.deliveryChecks.continueHint'
                  : recheck
                    ? 'team.deliveryChecks.recheckHint'
                    : 'team.workspaceRun.warning'
              )}
            </p>
            {result?.hosted && (
              <div className="space-y-2 text-sm">
                <p className="text-text-secondary">{t('team.workspaceRun.hosted')}</p>
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={result.runId ? result.strict : strict}
                    disabled={!!result.runId}
                    onChange={event => setStrict(event.currentTarget.checked)}
                  />
                  {t('team.workspaceRun.strict')}
                </label>
              </div>
            )}
            {needsDecision && <Notice alert>{t('team.workspaceRun.policyPause')}</Notice>}
            {review && recheck && <Notice>{t('team.deliveryChecks.independent')}</Notice>}
            {nextTasks.length > 0 && (
              <div className="space-y-1 text-sm">
                <p className="font-medium">{t('team.workspaceRun.nextTasks')}</p>
                <ul className="list-disc space-y-1 pl-5">
                  {nextTasks.map(n => (
                    <li key={n.nodeId} className="line-clamp-2 break-words">
                      {n.title}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {previousOnly && <Notice alert>{t('team.workspaceRun.duplicateWarning')}</Notice>}
            {editingLayout && (
              <WorkspacePolicy
                locked={retained ? new Set(editing?.locked) : undefined}
                root={root}
                graph={graph}
                value={protection}
                change={setProtection}
                commands={commands}
              />
            )}
            {result?.runId && layout && (
              <p className="text-sm">
                {t('team.protection.' + layout.mode)} ·{' '}
                {layout.baseCommit?.slice(0, 12) || root.workspacePath}
              </p>
            )}
            {configure && (
              <DeliveryEditor nodes={graph.nodes} draft={draft} setDraft={setDraft} plan={checks} />
            )}
            {result?.runId &&
              graph.nodes.map(node => {
                const check = members.get(node.nodeId)?.verification
                if (!check) return null
                const relevant =
                  deliveryIssue(check) === 'recheck' ||
                  (independent && deliveryIssue(check) === 'review') ||
                  nextTasks.some(
                    task => task.nodeId === node.nodeId || task.dependsOn.includes(node.nodeId)
                  )
                return relevant ? (
                  <div
                    key={node.nodeId}
                    className="min-w-0 rounded-lg bg-surface px-3 py-2 text-sm [overflow-wrap:anywhere]"
                  >
                    <p className="font-medium">
                      {node.title} · {t('team.deliveryChecks.status.' + check.status)}
                    </p>
                    <DeliveryEvidence check={check} />
                  </div>
                ) : null
              })}
            <div className="break-all text-sm text-text-secondary">{workspacePath}</div>
            {!recheck && !independent && (
              <p className="whitespace-pre-wrap break-words text-sm">{preview}</p>
            )}
          </div>
          <div className="mt-4 flex shrink-0 flex-wrap justify-end gap-2">
            <Button className={actionClass} variant="ghost" size="sm" onClick={cancelConfirmation}>
              {t('team.cancel')}
            </Button>
            <Button
              className={actionClass}
              size="sm"
              disabled={!canConfirm}
              onClick={() => void change('execute')}
            >
              {t(
                independent
                  ? 'team.deliveryChecks.confirmContinue'
                  : recheck
                    ? 'team.deliveryChecks.confirmRecheck'
                    : 'team.workspaceRun.send'
              )}
            </Button>
          </div>
        </ModalDialog>
      )}
    </section>
  )
}
