import { useEffect, useRef, useState } from 'react'
import {
  ArrowRightCircle,
  Box,
  CalendarClock,
  CirclePause,
  CircleStop,
  CornerUpRight,
  History,
  PlugZap,
  Redo2,
  ShieldCheck,
} from 'lucide-react'
import {
  RunScheduleIcon,
  WorkerArtifactIcon,
  WorkerBudgetIcon,
  WorkerPreviewIcon,
  WorkerSequenceIcon,
  WorkerSlotsIcon,
} from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import type { TeamGraph, TeamReply, TeamRoot } from '@/kcoder/gateway/runtime/teamWork'
import { projectActions } from '@/kcoder/gateway/runtime/teamPilotActions'
import { actionClass, fieldClass, Decision, Notice } from './TeamUi'
import { References } from './ProjectProgress'
import styles from './WorkerHost.module.css'

type Props = {
  root: TeamRoot
  graph: TeamGraph
  labels?: Map<string, string>
  active: boolean
  isCurrent: () => boolean
}
type Status = NonNullable<TeamReply['peerCheck']>
const icons = {
  prepare: Box,
  run: ArrowRightCircle,
  pause: CirclePause,
  resume: CornerUpRight,
  stop: CircleStop,
  retry: Redo2,
  reconcile: History,
}

export function WorkerHost({ root, graph, labels, active, isCurrent }: Props) {
  const { t } = useTranslation('taskWorkspace')
  const [revision, setRevision] = useState(String(graph.graphRevision))
  const [result, setResult] = useState<Status>()
  const [busy, setBusy] = useState(false)
  const [choice, setChoice] = useState<string>()
  const [issue, setIssue] = useState<'unavailable' | 'unknown'>()
  const [stale, setStale] = useState(false)
  const gate = useRef(false)
  const sequence = useRef(0)
  const valid =
    Number.isSafeInteger(Number(revision)) &&
    Number(revision) > 0 &&
    Number(revision) <= graph.graphRevision
  const version = Number(revision)
  const historical = version !== graph.graphRevision
  const view = result?.graphRevision === version ? result : undefined
  useEffect(
    () => () => {
      sequence.current++
    },
    []
  )
  useEffect(() => {
    if (!result?.ticket) return
    const timer = window.setTimeout(() => {
      setStale(true)
      setChoice(undefined)
    }, 45000)
    return () => window.clearTimeout(timer)
  }, [result])
  const request = async (action: string) => {
    if (gate.current || !active || !valid || !isCurrent() || (action !== 'inspect' && stale)) return
    const seq = ++sequence.current
    const account = captureAccountContextRevision()
    const current = () => seq === sequence.current && isCurrent() && account(root.deviceId)
    gate.current = true
    setBusy(true)
    setChoice(undefined)
    setIssue(undefined)
    try {
      const value = await projectActions(root, graph, current).peer(action, version, view)
      if (current()) {
        setStale(false)
        setResult(value)
      }
    } catch {
      if (current()) {
        setResult(undefined)
        setIssue(action === 'inspect' ? 'unavailable' : 'unknown')
      }
    } finally {
      if (seq === sequence.current) {
        gate.current = false
        setBusy(false)
      }
    }
  }
  const CardIcon = icons[choice as keyof typeof icons] ?? ShieldCheck
  const actions = view?.actions.filter(a => !historical || a === 'reconcile' || a === 'stop') ?? []
  return (
    <section className="min-w-0 space-y-4 text-sm" data-testid="team-worker-host" aria-busy={busy}>
      <div className={styles.row}>
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-base font-semibold">{t('team.peer.heading')}</h3>
          <p className="text-xs text-text-secondary">{t('team.peer.hint')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {graph.graphRevision > 1 && (
            <label className="inline-flex items-center gap-2 whitespace-nowrap text-xs text-text-secondary">
              {t('team.peer.version')}
              <input
                type="number"
                min={1}
                max={graph.graphRevision}
                className={fieldClass + ' w-20 max-w-20'}
                value={revision}
                disabled={busy || !!choice}
                onChange={e => {
                  setRevision(e.target.value)
                  setResult(undefined)
                  setIssue(undefined)
                }}
              />
            </label>
          )}
          <Button
            className={actionClass}
            variant="outline"
            size="sm"
            disabled={!active || busy || !valid || !!choice}
            onClick={() => void request('inspect')}
          >
            <PlugZap aria-hidden />
            {t('team.peer.inspect')}
          </Button>
        </div>
      </div>
      {issue && <Notice alert>{t('team.peer.' + issue)}</Notice>}
      {!view && !issue && (
        <div className={styles.blank}>
          <WorkerPreviewIcon aria-hidden className="size-7 text-text-secondary" />
          <h4 className="font-medium">{t(busy ? 'team.peer.connecting' : 'team.peer.before')}</h4>
          <p className="max-w-lg text-xs text-text-secondary">{t('team.peer.privacy')}</p>
        </div>
      )}
      {view && (
        <>
          <div className={styles.row}>
            <div className="flex flex-wrap items-center gap-2">
              <strong className="font-semibold">{view.targetId}</strong>
              <span className="text-xs text-text-secondary">SSH · Linux</span>
              <span className={styles.badge} data-connection={view.connection}>
                {t('team.peer.connection.' + view.connection)}
              </span>
            </div>
            <span className="text-xs text-text-secondary">
              {t('team.peer.worker', { id: view.workerId, epoch: view.epoch })}
            </span>
          </div>
          <div className={styles.cards} data-testid="team-worker-tiles">
            <div>
              <span>
                <WorkerSlotsIcon aria-hidden />
                {t('team.peer.slots')}
              </span>
              <strong className="text-xl font-semibold tabular-nums">
                {view.availableSlots == null ? '—' : view.availableSlots + ' / 1'}
              </strong>
              <p className="text-xs">
                {view.expiresAt
                  ? t('team.peer.expiration', {
                      at: new Date(view.expiresAt * 1000)
                        .toISOString()
                        .slice(0, 16)
                        .replace('T', ' '),
                    })
                  : t('team.peer.offline')}
              </p>
            </div>
            <div>
              <span>
                <WorkerBudgetIcon aria-hidden />
                {t('team.peer.units')}
              </span>
              <strong className="text-xl font-semibold tabular-nums">{view.available}</strong>
              <p className="text-xs">
                {view.actual == null
                  ? t('team.peer.planned', { n: view.units })
                  : t('team.peer.charged', { n: view.actual })}
              </p>
            </div>
            <div>
              <span>
                <CalendarClock aria-hidden />
                {t('team.peer.job')}
              </span>
              <strong className="text-xl font-semibold tabular-nums">
                {view.paused ? t('team.peer.paused') : t('team.peer.states.' + view.state)}
              </strong>
              <p>{t('team.peer.generation', { n: view.generation, starts: view.starts ?? '—' })}</p>
            </div>
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <WorkerArtifactIcon className="size-4 shrink-0 text-text-secondary" aria-hidden />
              {t('team.peer.artifact')}
              <code className="select-text text-code">{view.artifact.slice(0, 12)}</code>
            </div>
            <p className="text-xs text-text-secondary">{t('team.peer.privacy')}</p>
            <References
              items={{
                artifact: view.artifact,
                assignment: view.assignmentId,
                bill: view.receipt,
                registration: view.registration?.toString(),
                controlEpoch: String(view.controlEpoch),
              }}
            />
          </div>
          {view.order.length > 0 && !historical && (
            <div className={styles.result}>
              <h4 className="flex items-center gap-2 font-medium">
                <WorkerSequenceIcon className="size-4" aria-hidden />
                {t('team.peer.result')}
              </h4>
              <ol>
                {view.order.map((i, order) => {
                  const node = graph.nodes[i]
                  return (
                    <li key={node.nodeId}>
                      <span className="font-mono text-xs text-text-secondary">
                        {String(order + 1).padStart(2, '0')}
                      </span>
                      {labels?.get(node.nodeId) ?? node.nodeId}
                    </li>
                  )
                })}
              </ol>
            </div>
          )}
          {choice ? (
            <Decision
              label={t('team.confirm')}
              heading={t('team.peer.confirm.' + choice)}
              description={t('team.peer.questions.' + choice, { n: view.units })}
              icon={CardIcon}
              danger={choice === 'stop'}
              disabled={!active || busy || stale}
              confirmLabel={t('team.peer.confirm.' + choice)}
              onCancel={() => setChoice(undefined)}
              onConfirm={() => void request(choice)}
            >
              <p className="text-xs text-text-secondary">
                {view.targetId} · {t('team.revision', { revision: version })} ·{' '}
                {view.artifact.slice(0, 12)}
              </p>
            </Decision>
          ) : (
            <div className={styles.footer}>
              <p role="status" className="min-w-0 flex-1 text-xs text-text-secondary">
                {t(
                  stale
                    ? 'team.peer.stale'
                    : historical
                      ? 'team.peer.historical'
                      : view.recovery === 'ready' && !actions.length
                        ? 'team.peer.noSlot'
                        : 'team.peer.reasons.' + view.recovery
                )}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {actions.map((a, i) => {
                  const Icon = icons[a as keyof typeof icons] ?? RunScheduleIcon
                  return (
                    <Button
                      key={a}
                      size="sm"
                      className={actionClass}
                      variant={a === 'stop' ? 'ghost' : i ? 'outline' : 'default'}
                      disabled={busy || stale || !active}
                      onClick={() => setChoice(a)}
                    >
                      <Icon aria-hidden />
                      {t('team.peer.actions.' + a)}
                    </Button>
                  )
                })}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}
