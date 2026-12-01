import type { ReactNode } from 'react'
import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import type { CallActivity, GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupEvidenceList, GroupMemberAvatar } from './GroupMemberBadge'
import type { GroupMeetingItem, GroupMessageRow } from './groupRoomPresentation'
import { Button } from '@/components/ui/button'

/**
 * One meeting item in full: the recorder's summary, the member's original submission and
 * the sources it cited. The modal provides one scrollable reading column.
 */
export function GroupMessageDetail({
  row,
  room,
  workHistory = [],
  onOpenProcess,
  onClose,
}: {
  row: GroupMessageRow & { item: GroupMeetingItem }
  room: GroupRoomState
  workHistory?: readonly CallActivity[]
  onOpenProcess?: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('groupChat')
  const progress = workHistory.findLast(update => update.plan?.length || update.caption)
  const { item } = row
  const memberIndex = room.members.findIndex(
    entry => entry.profile.memberId === item.memberId
  )
  const member = room.members[memberIndex]
  const name = item.speaker ?? member?.profile.displayName ?? t('unknownMember')
  const model = member?.profile.modelSelection
  return (
    <ModalDialog
      title={row.tag ? name + ' · ' + t(`feedTag.${row.tag}`) : name}
      testId="group-chat-detail"
      wide
      onClose={onClose}
      closeLabel={t('detail.close')}
      className="group-chat-reader"
    >
      <div data-sequence={row.sequence} className="mx-auto w-full max-w-3xl space-y-6 py-5 leading-relaxed">
        <div className="flex items-center gap-3">
          <GroupMemberAvatar name={name} model={model} color={memberIndex >= 0 ? memberIndex % 8 : undefined} />
          {model && <p className="min-w-0 break-words text-sm text-text-secondary">{model.model}</p>}
        </div>
      {item.summary !== undefined && (
        <Section title={t('detail.summary')} testId="group-chat-detail-summary">
          <AssistantMarkdown content={item.summary} />
        </Section>
      )}
      <Section title={t('detail.original')} testId="group-chat-detail-original">
        <GroupSubmissionContent submission={item.submission} reviewed={item.reviewed} room={room} />
      </Section>
      {onOpenProcess && <Button type="button" size="sm" variant="outline" onClick={onOpenProcess}>{t('process.title')}</Button>}
      {progress && <details className="rounded-lg border border-border px-3 py-2">
        <summary className="cursor-pointer font-medium">{t('work.history')}</summary>
        {progress.plan?.length ? <ol className="mt-2 list-decimal space-y-1 ps-5 text-sm">
          {progress.plan.map((step, index) => <li key={index} aria-current={index === progress.step ? 'step' : undefined}>
            {step}{index === progress.step && progress.caption && <p>{progress.caption}</p>}
          </li>)}
        </ol> : <p className="mt-2 text-sm">{progress.caption}</p>}
      </details>}
      <Section title={t('detail.sources')} testId="group-chat-detail-sources">
        {row.evidence?.length ? (
          <GroupEvidenceList evidence={row.evidence} />
        ) : (
          <p className="text-text-secondary">{t('detail.noSources')}</p>
        )}
      </Section>
      </div>
    </ModalDialog>
  )
}

function Section({
  title,
  testId,
  children,
}: {
  title: string
  testId: string
  children: ReactNode
}) {
  return (
    <section className="min-w-0 space-y-1" data-testid={testId}>
      <h4 className="font-medium">{title}</h4>
      <div className="min-w-0 break-words">{children}</div>
    </section>
  )
}

function Items({ title, items }: { title: string; items: readonly string[] }) {
  if (!items.length) return null
  return (
    <div className="space-y-1">
      <p className="text-text-secondary">{title}</p>
      <ul className="list-disc space-y-1 pl-5">
        {items.map((entry, index) => (
          <li key={index} className="whitespace-pre-wrap break-words">
            {entry}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The member's submission as it was accepted, laid out for its kind. */
function GroupSubmissionContent({ submission, reviewed, room }: {
  submission: GroupMeetingItem['submission']
  reviewed?: GroupMeetingItem['reviewed']
  room: GroupRoomState
}) {
  const { t } = useTranslation('groupChat')
  switch (submission.type) {
    case 'consult_answered':
      return <AssistantMarkdown content={submission.markdown} />
    case 'member_message':
      return (
        <div className="space-y-2">
          {submission.questionForUser && (
            <p className="text-text-secondary">{t('questionForUser')}</p>
          )}
          <AssistantMarkdown content={submission.content} />
        </div>
      )
    case 'proposal':
      return (
        <div className="space-y-2">
          <p className="font-medium">{submission.title}</p>
          {submission.summary && <p className="whitespace-pre-wrap">{submission.summary}</p>}
          <AssistantMarkdown content={submission.markdown} />
          <Items title={t('detail.assumptions')} items={submission.assumptions} />
          <Items title={t('detail.risks')} items={submission.risks} />
        </div>
      )
    case 'review':
      return (
        <div className="space-y-3">
          {submission.reviews.map((review, index) => {
            const title = reviewed?.[index]
            return (
              <div key={index} className="space-y-1">
                <p className="font-medium">
                  {title ? t('detail.reviewOf', { title }) : t('detail.reviewOfUnknown')}
                </p>
                <Items title={t('detail.strengths')} items={review.strengths} />
                <Items title={t('detail.problems')} items={review.problems} />
                <Items title={t('detail.questions')} items={review.questions} />
              </div>
            )
          })}
        </div>
      )
    case 'decisions_proposed':
      return (
        <div className="space-y-2">
          <Items title={t('detail.agreed')} items={submission.agreed} />
          {submission.decisions.map(decision => (
            <div key={decision.decisionId} className="space-y-1">
              <p className="font-medium">{decision.question}</p>
              <ul className="list-disc space-y-1 pl-5">
                {decision.options.map(option => (
                  <li key={option.optionId} className="break-words">
                    {option.label}
                    {option.detail && (
                      <span className="text-text-secondary"> · {option.detail}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )
    case 'plan_submitted':
      return (
        <div className="space-y-2">
          <p className="text-text-secondary">
            {t('plan.version', { version: submission.version })}
          </p>
          {!!submission.conclusion && (
            <p className="whitespace-pre-wrap break-words">
              <span className="font-medium">{t('plan.conclusion')}: </span>
              {submission.conclusion}
            </p>
          )}
          {!!submission.actions?.length && (
            <ol aria-label={t('plan.actions')} className="list-decimal space-y-1 ps-5">
              {submission.actions.map((action, index) => (
                <li key={index} className="break-words">
                  <span>{action.step}</span>
                  <span className="block text-text-secondary">
                    {t('plan.verification', { verification: action.verification })}
                  </span>
                </li>
              ))}
            </ol>
          )}
          <AssistantMarkdown content={submission.markdown} />
        </div>
      )
    case 'plan_audited':
      return (
        <div className="space-y-2">
          <p>{t(submission.faithful ? 'plan.auditPassed' : 'plan.auditIssues')}</p>
          <Items
            title={t('detail.problems')}
            items={submission.issues.map(issue => issue.problem)}
          />
        </div>
      )
    case 'decisions_arbitrated':
      return (
        <ul className="space-y-2">
          {submission.resolutions.map(resolution => {
            const decision = room.decisions.find(
              entry => entry.draft.decisionId === resolution.decisionId
            )
            const option = decision?.draft.options.find(
              entry => entry.optionId === resolution.chosen
            )
            return (
              <li key={resolution.decisionId} className="space-y-1">
                <p className="font-medium">
                  {decision?.draft.question ?? t('detail.unknownDecision')}
                </p>
                <p>
                  {t('decision.resolution', {
                    option: option?.label ?? t('decision.unknownOption'),
                  })}
                </p>
                {resolution.rationale && (
                  <p className="whitespace-pre-wrap text-text-secondary">{resolution.rationale}</p>
                )}
              </li>
            )
          })}
        </ul>
      )
    default:
      return null
  }
}
