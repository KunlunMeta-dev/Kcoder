import { useEffect, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { GroupAvatarMention } from './GroupAvatarMention'
import { GroupMemberAvatar } from './GroupMemberBadge'
import { ModalDialog } from '@/components/ui/modal-dialog'
import type { MemberWork } from './groupThinking'

export function GroupWorkBubble({ work, color, onOpen }: { work: MemberWork; color?: number; onOpen?: () => void }) {
  const { t } = useTranslation('groupChat')
  const { call, name, instruction } = work
  const applied = instruction && work.update?.instructionSequence === instruction.sequence
  // Hide the superseded snapshot as soon as a newer addressed instruction arrives.
  const update = instruction && !applied ? undefined : work.update
  const carried = !instruction && !update?.plan?.length ? work.previousPlan : undefined
  const reported = carried?.plan ?? update?.plan ?? []
  const plan = reported
  const current = carried?.step ?? update?.step ?? 0
  const start = Math.max(0, Math.min(current - 1, plan.length - 4))
  // A member can report its own work. Only a finalized room offers execution to the user.
  const phase = call.snapshot.phase
  const caption = work.outcome === 'submitted' ? undefined : (update?.caption || carried?.caption)
  const prematureHandoff = phase && phase !== 'finalized' && caption && (
    /(?:等待|等候|等着|请)(?:你|您|用户|房主).{0,12}(?:点(?:击)?|确认|开始|批准).{0,8}执行/u.test(caption) ||
    /(?:waiting for|awaiting|please)\s+(?:(?:the )?(?:user|owner)|you|your)?\s*.{0,18}(?:click|approv\w*|start|confirm)\s+(?:the\s+)?(?:run|execut\w*)\b/i.test(caption)
  )
  const line = prematureHandoff ? t('work.roomPhase', { phase: t(`phase.${phase}`) }) : caption || t(`work.${update?.activity ?? 'preparing'}`)
  const steps = plan.map((step, i) => i >= start && i < start + 4 &&
    <li key={i} aria-current={!work.outcome && i === current ? 'step' : undefined}
      className={work.outcome !== 'submitted' && i === current ? 'font-medium' : 'text-text-secondary'}>
      {i + 1}. {step} {i < current ? '✓' : !work.outcome && i === current ? '←' : ''}{i === current && !prematureHandoff && caption && <p className="mt-1 font-normal text-text-secondary">{caption}</p>}
    </li>)
  const liveStatus = useWorkStatus(work)
  const showCaption = !!caption && (!plan.length || !!prematureHandoff)
  const [waiting, setWaiting] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setWaiting(true), 1500)
    return () => window.clearTimeout(timer)
  }, [])
  if (!waiting && !work.outcome && !instruction && !update?.caption && !plan.length && !call.retryOf) return null
  return <article className="flex items-start gap-3 py-1.5" data-testid={work.outcome ? "group-chat-work-record" : "group-chat-thinking"} data-member-color={color}>
    <GroupAvatarMention name={name} memberId={call.memberId} channel="meeting" steer={work.canSteer} body={<div className="min-w-0 max-w-prose">
      <p className="group-chat-member-name mb-1 text-xs">{name}</p>
      <div className="group-work-content space-y-2 rounded-xl border border-border bg-background px-4 py-3">
        {work.advanced ? <p className="text-xs text-text-secondary">{t('work.chairAdvanced')}</p> :
          work.chairCheckIn && <p className="text-xs text-text-secondary">{t('work.chairCheckIn', { name })}</p>}
        {instruction && <p role="status" className="text-xs text-text-secondary">{t(applied ? 'work.applied' : 'work.received')}</p>}
        {call.retryOf && !work.outcome && <p className="text-xs text-text-secondary">{t(carried ? 'work.retryPlan' : 'work.retry')}</p>}
        {work.outcome ? <p className="text-xs text-text-secondary">{t('advanced.purpose.' + call.purpose.type)} · {(work.advanced ? t('work.previousPhase') : t('advanced.outcome.' + work.outcome))}</p> : showCaption &&
          <p className="line-clamp-2 break-words" title={line}>{line}</p>}
        {work.outcome && !plan.length && caption && <p className="text-sm">{caption}</p>}
        {plan.length > 0 && <ol className="space-y-1 break-words text-sm">{steps}</ol>}
        {liveStatus && <p className="text-xs text-text-secondary" data-testid="group-work-status">{t(liveStatus)}</p>}
        {work.result && <p className="line-clamp-2 text-sm">{work.result}</p>}
        <div className="flex flex-wrap items-start gap-x-4 gap-y-1 text-xs text-text-secondary">
          {onOpen && <button type="button" onClick={onOpen} className="hover:underline">{t('work.history')}</button>}
        </div>
      </div>
    </div>}><GroupMemberAvatar name={name} model={call.modelSelection} /></GroupAvatarMention>
  </article>
}

function useWorkStatus(work: MemberWork) {
  const lastReport = work.updatedAt ?? work.startedAt
  const [quietSince, setQuietSince] = useState<number>()
  useEffect(() => {
    if (work.outcome || work.advanced || !Number.isFinite(lastReport)) return
    const timer = window.setTimeout(() => setQuietSince(lastReport), Math.max(0, lastReport + 30_000 - Date.now()))
    return () => window.clearTimeout(timer)
  }, [lastReport, work.outcome, work.advanced])
  if (work.advanced) return
  if (work.providerFailure) return 'advanced.providerFailure.' + work.providerFailure
  if (work.outcome) return
  const activity = work.update?.activity ?? 'preparing'
  if (quietSince === lastReport) {
    return ['reading', 'searching', 'checking'].includes(activity) ? 'work.waitingForTool' : 'work.noRecentReport'
  }
  if (activity === 'preparing' && work.update?.caption) return
  return 'work.' + activity
}

export function GroupWorkReader({ work, outcome, onClose, showResult = true }: {
  work: MemberWork
  outcome?: string
  showResult?: boolean
  onClose: () => void
}) {
  const { t } = useTranslation('groupChat')
  const prior = !work.instruction && !work.update?.plan?.length ? work.previousPlan : undefined
  const status = useWorkStatus(work)
  const progress = work.instruction && work.update?.instructionSequence !== work.instruction.sequence ? undefined : prior ?? work.update
  return <ModalDialog wide title={work.name + ' · ' + t('work.history')} testId="group-work-reader"
    onClose={onClose} closeLabel={t('detail.close')} className="group-chat-reader">
    <div className="mx-auto max-w-2xl space-y-4 px-3 py-4">
      <p className="text-sm text-text-secondary">{t(`advanced.purpose.${work.call.purpose.type}`)}</p>
      {status && <p className="text-xs text-text-secondary">{t(status)}</p>}
      {work.call.retryOf && <p className="text-xs text-text-secondary">{t(prior ? 'work.retryPlan' : 'work.retry')}</p>}
      {!!progress?.plan?.length && <ol className="list-decimal space-y-1 ps-5">{progress.plan.map((step,i) =>
        <li key={i} aria-current={outcome !== 'submitted' && i === progress.step ? 'step' : undefined}
          className={outcome !== 'submitted' && i === progress.step ? 'font-semibold' : undefined}>{step}{i < progress.step && ' ✓'}{outcome !== 'submitted' && i === progress.step && progress.caption && <p className="mt-1 font-normal text-text-secondary">{progress.caption}</p>}</li>)}</ol>}
      {showResult && work.result && <p className="text-sm">{work.result}</p>}
      {outcome !== 'submitted' && !progress?.plan?.length && progress?.caption && <p>{progress.caption}</p>}
      {outcome && <p role="status" className="text-sm font-medium">{work.advanced ? t('work.previousPhase') : t('advanced.outcome.' + outcome)}</p>}
    </div>
  </ModalDialog>
}
