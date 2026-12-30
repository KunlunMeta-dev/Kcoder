import { useEffect, useRef, useState } from 'react'
import { Server, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import {
  captureAccountContextRevision,
  listenAccountContextChanges,
} from '@/kcoder/accountContextEvents'
import type { TeamGraph, TeamReply, TeamRoot } from '@/kcoder/gateway/runtime/teamWork'
import { projectActions } from '@/kcoder/gateway/runtime/teamPilotActions'
import { actionClass, fieldClass, Decision, Notice, TeamSelect } from './TeamUi'

interface Props {
  graph: TeamGraph
  root: TeamRoot
  current: () => boolean
  active: boolean
  archived?: boolean
  recoveryOnly?: boolean
}

export function TeamAssignments({
  graph,
  root,
  current,
  active,
  archived = false,
  recoveryOnly = false,
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const [task, setTask] = useState('text-metrics')
  const [node, setNode] = useState('')
  const [revision, setRevision] = useState(String(graph.graphRevision))
  const [view, setView] = useState<TeamReply['assignment']>()
  const [choice, setChoice] = useState<string>()
  const [operationPending, setOperationPending] = useState<string>()
  const busy = !!operationPending
  const [issue, setIssue] = useState<string>()
  const generation = useRef(0)
  const pending = useRef<string | undefined>(undefined)
  const version = Number(revision)
  const historical = graph.graphRevision !== version
  const allowed = (action: string) =>
    (!archived && !historical && !recoveryOnly) || ['inspect', 'stop', 'reconcile'].includes(action)
  const changed = () => {
    setView(undefined)
    setIssue(undefined)
    setChoice(undefined)
  }
  useEffect(() => {
    // Membership may be verified by another account target. Discard the
    // projection on every identity change, including an in-flight response.
    const invalidate = () => {
      generation.current++
    }
    const stop = listenAccountContextChanges(() => {
      invalidate()
      pending.current = undefined
      setOperationPending(undefined)
      setView(undefined)
      setChoice(undefined)
      setIssue(undefined)
    })
    return () => {
      invalidate()
      stop()
    }
  }, [])
  useEffect(() => {
    if (!view?.ticket && !view?.summary) return
    const timer = window.setTimeout(() => {
      setChoice(undefined)
      setView(undefined)
      setIssue('refresh')
    }, 45000)
    return () => window.clearTimeout(timer)
  }, [view])

  const request = async (action: string) => {
    const stopStarting = action === 'stop' && pending.current === 'run'
    if (!allowed(action) || !active || !current() || (pending.current && !stopStarting)) return
    const serial = ++generation.current
    const account = captureAccountContextRevision()
    const valid = () => generation.current === serial && current() && account(root.deviceId)
    pending.current = action
    setOperationPending(action)
    setChoice(undefined)
    setIssue(undefined)
    try {
      const api = projectActions(root, graph, valid)
      const previous = stopStarting ? await api.assignment('inspect', node, task, version) : view
      if (stopStarting && previous?.assignmentId !== view?.assignmentId)
        throw Error('TEAM_ASSIGNMENT_CHANGED')
      const value =
        stopStarting && !previous?.actions.includes('stop')
          ? previous
          : await api.assignment(action, node, task, version, previous)
      if (valid()) {
        setChoice(undefined)
        setView(value)
      }
    } catch {
      if (valid()) {
        setChoice(undefined)
        setView(undefined)
        setIssue(action === 'inspect' ? 'unavailable' : 'unknown')
      }
    } finally {
      if (serial === generation.current) {
        pending.current = undefined
        setOperationPending(undefined)
      }
    }
  }

  if (!root.workId.startsWith('team-project-')) return null
  const disabled = !active || busy || !!choice
  const canStop = active && operationPending === 'run'
  const summary = archived || recoveryOnly ? undefined : view?.summary
  const operation = t('team.assignment.' + task)
  return (
    <details
      open={recoveryOnly || undefined}
      className="min-w-0 space-y-3 text-sm"
      aria-busy={busy}
    >
      <summary className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium md:min-h-8">
        <Server aria-hidden="true" className="size-4" />
        {t('team.assignment.title')}
      </summary>
      <p className="text-xs text-text-secondary">{t('team.assignment.hint')}</p>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {graph.graphRevision > 1 && (
          <label className="inline-flex items-center gap-2 text-xs">
            {t('team.peer.version')}
            <input
              type="number"
              min={1}
              max={graph.graphRevision}
              value={revision}
              disabled={disabled}
              className={fieldClass + ' w-20'}
              onChange={event => {
                changed()
                setRevision(event.target.value)
                setNode('')
              }}
            />
          </label>
        )}
        <div className="min-w-0 max-w-full">
          {historical ? (
            <input
              className={fieldClass}
              value={node}
              disabled={disabled}
              maxLength={128}
              placeholder={t('team.assignment.oldNode')}
              aria-label={t('team.assignment.oldNode')}
              onChange={event => {
                changed()
                setNode(event.target.value)
              }}
            />
          ) : (
            <TeamSelect
              aria-label={t('team.assignment.node')}
              value={node}
              disabled={disabled}
              onChange={event => {
                changed()
                setNode(event.target.value)
              }}
            >
              <option value="">{t('team.assignment.node')}</option>
              {graph.nodes.map(n => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.title || n.nodeId}
                </option>
              ))}
            </TeamSelect>
          )}
        </div>
        <TeamSelect
          aria-label={t('team.assignment.task')}
          disabled={disabled}
          value={task}
          onChange={event => {
            changed()
            setTask(event.target.value)
          }}
        >
          {['text-metrics', 'json-audit'].map(kind => (
            <option key={kind} value={kind}>
              {t('team.assignment.' + kind)}
            </option>
          ))}
        </TeamSelect>
        <Button
          variant="outline"
          size="sm"
          className={actionClass}
          disabled={
            disabled ||
            !node ||
            !Number.isSafeInteger(version) ||
            version < 1 ||
            version > graph.graphRevision
          }
          onClick={() => void request('inspect')}
        >
          {t(busy ? 'team.assignment.busy' : 'team.assignment.inspect')}
        </Button>
      </div>
      {issue && <Notice alert>{t('team.assignment.' + issue)}</Notice>}
      {view && (
        <div className="min-w-0 space-y-2 [overflow-wrap:anywhere]">
          <p className="font-medium">
            {view.targetId} · {view.account} · {view.workspace}
          </p>
          <p role="status">
            {t('team.assignment.connections.' + view.connection)} ·{' '}
            {t('team.assignment.states.' + view.state)} ·{' '}
            {t('team.assignment.reasons.' + view.reason)}
          </p>
          {summary && (
            <p className="font-medium">{t('team.assignment.results.' + task, { ...summary })}</p>
          )}
          <details className="min-w-0 text-xs text-text-secondary">
            <summary className="min-h-8 cursor-pointer">
              {t('team.assignment.capacity', {
                available: view.available,
                queued: view.queued,
                held: view.held,
              })}
            </summary>
            <p>
              {t('team.assignment.pool', {
                slots: view.slots,
                idle: view.idle,
                failed: view.failed,
              })}
            </p>
            <p>
              {t('team.assignment.meter', {
                starts: view.starts ?? t('team.assignment.pending'),
                actual: view.actual ?? t('team.assignment.pending'),
                cost:
                  view.costMicros == null
                    ? t('team.assignment.pending')
                    : String(view.costMicros / 1000000),
              })}
            </p>
            <p>
              {t('team.assignment.reference')} · {view.workerId} · {node} · {view.assignmentId}
            </p>
            <p>
              {t('team.assignment.artifact')} · {view.artifact}
            </p>
            {view.receipt && (
              <p>
                {t('team.receipt')} · {view.receipt}
              </p>
            )}
          </details>
          {!choice && (
            <div className="flex flex-wrap gap-2">
              {view.actions.filter(allowed).map(action => (
                <Button
                  variant="outline"
                  size="sm"
                  className={actionClass}
                  key={action}
                  disabled={disabled && !(action === 'stop' && canStop)}
                  onClick={() => setChoice(action)}
                >
                  {t('team.assignment.actions.' + action)}
                </Button>
              ))}
            </div>
          )}
          {choice && allowed(choice) && (
            <Decision
              icon={ShieldCheck}
              label={t('team.confirm')}
              heading={t('team.assignment.actions.' + choice) + ' · ' + operation}
              disabled={!active || (busy && !(choice === 'stop' && canStop))}
              danger={choice === 'stop'}
              description={t('team.assignment.confirm.' + choice)}
              onCancel={() => setChoice(undefined)}
              onConfirm={() => void request(choice)}
            >
              <p className="min-w-0 select-text break-all text-xs">
                {view.targetId} · {view.workerId} · {view.account} · {view.workspace} ·{' '}
                {t('team.assignment.artifact')} · {view.artifact}
              </p>
            </Decision>
          )}
        </div>
      )}
    </details>
  )
}
