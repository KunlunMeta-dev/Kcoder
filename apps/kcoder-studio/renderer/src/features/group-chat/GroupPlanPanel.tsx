import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type {
  GroupRoomState,
  PlanVersion,
  WorkspaceBaseline,
} from '../../../../shared/generated/contracts'

export function GroupPlanPanel({
  room,
  baselineChanged,
  writable,
  waitingForRecord = false,
  onShowSource,
  onFinalize,
}: {
  room: GroupRoomState
  baselineChanged: boolean
  writable: boolean
  waitingForRecord?: boolean
  /** Scrolls the chat feed to the submission that delivered this plan version. */
  onShowSource?: () => void
  onFinalize: (version: number, markdown?: string) => void
}) {
  if (!room.plan) return null
  return (
    <Plan
      key={room.plan.version}
      plan={room.plan}
      baseline={room.baseline}
      baselineChanged={baselineChanged}
      finalized={room.phase === 'finalized'}
      canFinalize={writable && !waitingForRecord && !room.paused && room.phase === 'awaiting_final'}
      waitingForRecord={waitingForRecord && room.phase === 'awaiting_final'}
      onShowSource={onShowSource}
      onFinalize={onFinalize}
    />
  )
}

function Plan({
  plan,
  baseline,
  baselineChanged,
  finalized,
  canFinalize,
  waitingForRecord,
  onShowSource,
  onFinalize,
}: {
  plan: PlanVersion
  baseline: WorkspaceBaseline
  baselineChanged: boolean
  finalized: boolean
  canFinalize: boolean
  waitingForRecord: boolean
  onShowSource?: () => void
  onFinalize: (version: number, markdown?: string) => void
}) {
  const { t } = useTranslation('groupChat')
  const [edit, setEdit] = useState<string | null>(null)
  return (
    <section
      aria-labelledby="group-plan-heading"
      data-testid="group-chat-plan"
      className="space-y-2 rounded-lg border border-border p-3"
    >
      <h3 className="heading-sm" id="group-plan-heading" tabIndex={-1}>
        {t('plan.heading')}
      </h3>
      <p className="text-text-secondary">
        {t(finalized ? 'plan.finalized' : 'plan.version', { version: plan.version })}
      </p>
      {waitingForRecord && <p role="status" className="text-text-secondary">{t('plan.recordingPending')}</p>}
      {!finalized && !plan.editedByUserAfterAudit && plan.audits.length === 0 &&
        <p role="status" className="text-amber-700 dark:text-amber-300">{t('plan.missingAudit')}</p>}
      {!!plan.audits.length && (
        <details open={plan.audits.some(audit => !audit.report.faithful)} className="space-y-1">
          <summary id="group-plan-audits" className="cursor-pointer">{t('plan.audits')}</summary>
          <ul className="space-y-1">
            {plan.audits.map(audit => (
              <li key={audit.callId}>
                {t(audit.report.faithful ? 'plan.auditPassed' : 'plan.auditIssues')}
                {audit.report.issues.map((issue, index) => (
                  <p key={index} className="break-words">
                    {issue.problem}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        </details>
      )}
      {!!plan.conclusion && (
        <div className="space-y-1" data-testid="group-chat-plan-conclusion">
          <h4 className="font-medium">{t('plan.conclusion')}</h4>
          <p className="whitespace-pre-wrap break-words">{plan.conclusion}</p>
        </div>
      )}
      {!!plan.actions?.length && (
        <div className="space-y-1">
          <h4 className="font-medium" id="group-plan-actions-heading">
            {t('plan.actions')}
          </h4>
          <ol
            aria-labelledby="group-plan-actions-heading"
            className="list-decimal space-y-1 ps-5"
            data-testid="group-chat-plan-actions"
          >
            {plan.actions.map((action, index) => (
              <li key={index} className="break-words">
                <span>{action.step}</span>
                <span className="block text-text-secondary">
                  {t('plan.verification', { verification: action.verification })}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {edit === null || finalized ? (
        <p className="whitespace-pre-wrap break-words">{plan.markdown}</p>
      ) : (
        <label className="block space-y-1">
          <span>{t('plan.content')}</span>
          <textarea
            value={edit}
            onChange={event => setEdit(event.target.value)}
            rows={8}
            className="w-full rounded-lg border border-border bg-background px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus/60"
          />
        </label>
      )}
      {baselineChanged && <p role="status">{t('plan.baselineChanged')}</p>}
      <details className="space-y-1 text-text-secondary">
        <summary className="cursor-pointer">{t('plan.baseline')}</summary>
        {baseline.kind === 'git' ? (
          <dl className="space-y-1 break-words">
            <div>
              <dt>{t('plan.baselineHead')}</dt>
              <dd>{baseline.head ?? t('plan.baselineUnborn')}</dd>
            </div>
            <div>
              <dt>{t('plan.baselineBranch')}</dt>
              <dd>{baseline.branch ?? t('plan.baselineDetached')}</dd>
            </div>
            <div>
              <dt>{t('plan.baselineDirty')}</dt>
              <dd>{baseline.dirtyFileCount}</dd>
            </div>
            {baseline.dirtyDiffSha256 && (
              <div>
                <dt>{t('plan.baselineDiff')}</dt>
                <dd>{baseline.dirtyDiffSha256}</dd>
              </div>
            )}
          </dl>
        ) : (
          <p>{t('plan.baselineNoRepository')}</p>
        )}
      </details>
      {plan.editedByUserAfterAudit && (
        <p className="text-text-secondary">{t('plan.editedAfterAudit')}</p>
      )}
      {onShowSource && (
        <Button type="button" variant="link" size="sm" onClick={onShowSource}>
          {t('record.showInChat')}
        </Button>
      )}
      {(canFinalize || waitingForRecord) && (
        <div className="flex flex-wrap gap-2">
          {edit === null ? (
            <Button type="button" variant="outline" disabled={!canFinalize} onClick={() => setEdit(plan.markdown)}>
              {t('plan.edit')}
            </Button>
          ) : (
            <Button type="button" variant="outline" onClick={() => setEdit(null)}>
              {t('plan.cancelEdit')}
            </Button>
          )}
          <Button
            type="button"
            disabled={!canFinalize || (edit !== null && !edit.trim())}
            onClick={() => onFinalize(plan.version, edit ?? undefined)}
          >
            {t('plan.finalize')}
          </Button>
        </div>
      )}
    </section>
  )
}
