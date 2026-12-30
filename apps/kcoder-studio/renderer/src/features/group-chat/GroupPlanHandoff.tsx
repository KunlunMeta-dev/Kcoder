import { useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { GROUP_CHAT_PLAN_TASK_CAPABILITY } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import {
  discardPendingPlanTask,
  groupPlanTaskPrompt,
  handOffPlan,
  planTaskAddress,
  PlanTaskStorageError,
  PlanTaskUnconfirmedError,
  readPendingPlanTask,
  recordedPlanTasks,
  useGroupPlanTaskTarget,
} from './groupPlanTask'

type Failure = 'unconfirmed' | 'rejected' | 'storageUnavailable'

/**
 * After finalization the user can hand the plan to one ordinary agent task. The task runs
 * with ordinary task permissions; the room keeps a link to every task it was handed to.
 */
export function GroupPlanHandoff({
  client,
  room,
  snapshot,
  ready,
  refresh,
  compact = false,
}: {
  client: GatewayClient | null
  room: GroupRoomState
  snapshot: GroupRoomFeedSnapshot
  ready: boolean
  compact?: boolean
  refresh: () => void
}) {
  const { t } = useTranslation('groupChat')
  const target = useGroupPlanTaskTarget()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [, setRevision] = useState(0)
  const running = useRef(false)
  const plan = room.plan
  if (room.phase !== 'finalized' || !plan || !target) return null
  if (plan.conclusion && !plan.actions?.length) return null
  const supported = client?.supportsExperimental?.(GROUP_CHAT_PLAN_TASK_CAPABILITY) === true
  const synchronized = ready && snapshot.cursor === snapshot.observedThrough
  const writable = synchronized && !snapshot.readOnly
  const tasks = snapshot.planTasks ?? recordedPlanTasks(snapshot.events)
  const source = room.charter.source
  const alreadySentToSource = !!source && tasks.some(task => task.taskThreadId === source.threadId && task.planVersion === plan.version)
  const pending = readPendingPlanTask(target.scopeKey, room.roomId, target.legacyScopeKey)
  const stuck =
    !busy &&
    writable &&
    !!pending &&
    !pending.threadId &&
    !tasks.some(task => task.clientRequestId === pending.clientRequestId)

  async function handOff() {
    if (!client || !plan || !target || running.current || !writable || !supported) return
    running.current = true
    setBusy(true)
    setFailure(null)
    try {
      if (source && alreadySentToSource && !pending) {
        await target.service.openTask(planTaskAddress(target, source.threadId))
        return
      }
      await handOffPlan({
        target,
        client,
        room,
        plan,
        recorded: tasks,
        title: t('handoff.title', { topic: room.charter.topic || t('title') }),
        prompt: groupPlanTaskPrompt(room, plan, {
          intro: (topic, version) => t('handoff.intro', { topic, version }),
          conclusion: t('plan.conclusion'),
          actions: t('plan.actions'),
          verification: verification => t('plan.verification', { verification }),
          plan: t('handoff.plan'),
          instructions: t('handoff.instructions'),
        }),
      })
    } catch (error) {
      setFailure(error instanceof PlanTaskUnconfirmedError ? 'unconfirmed' :
        error instanceof PlanTaskStorageError ? 'storageUnavailable' : 'rejected')
    } finally {
      running.current = false
      setBusy(false)
      refresh()
    }
  }

  return (
    <section
      aria-label={t('handoff.heading')}
      data-testid="group-chat-plan-handoff"
      data-ready={writable}
      className={compact ? "space-y-2" : "space-y-2 rounded-lg border border-border p-3"}
    >
      {!compact && <>
      <h3 className="heading-sm" id="group-plan-handoff-heading">
        {t('handoff.heading')}
      </h3>
      <p className="text-text-secondary">{t(source ? 'handoff.sourceDescription' : 'handoff.description')}</p>
      </>}
      {!compact && !!tasks.length && (
        <ul aria-label={t('handoff.tasks')} className="space-y-1">
          {tasks.map((task, index) => (
            <li key={task.clientRequestId}>
              <Button
                type="button"
                variant="link"
                className="h-auto p-0"
                onClick={() =>
                  void target.service.openTask(planTaskAddress(target, task.taskThreadId))
                }
              >
                {t('handoff.openTask', { number: index + 1 })}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {stuck ? (
        <div role="alert" className="space-y-2">
          <p>{t('handoff.stuck')}</p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              discardPendingPlanTask(target.scopeKey, room.roomId, target.legacyScopeKey)
              setRevision(value => value + 1)
            }}
          >
            {t('handoff.checked')}
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          data-testid="group-chat-plan-handoff-start"
          disabled={!supported || !writable || busy}
          onClick={() => void handOff()}
        >
          {busy ? t('handoff.starting') : pending ? t('handoff.resume') : source ? t(alreadySentToSource ? 'handoff.openSource' : 'runInSource') : t(tasks.length ? 'handoff.again' : 'handoff.start')}
        </Button>
      )}
      {snapshot.readOnly ? (
        <p role="status" className="text-text-secondary">{t('handoff.readOnly')}</p>
      ) : !synchronized ? (
        <p role="status" className="text-text-secondary">{t('handoff.notReady')}</p>
      ) : !supported && <p className="text-text-secondary">{t('handoff.unsupported')}</p>}
      {failure && (
        <p role="alert">
          {t(`handoff.${failure}`)}
        </p>
      )}
    </section>
  )
}
