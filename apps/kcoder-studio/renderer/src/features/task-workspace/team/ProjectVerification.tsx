import { useId, type Dispatch, type SetStateAction } from 'react'
import { ChevronDown } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import { fieldClass } from './TeamUi'
import {
  deliveryIssue,
  type deliveryRules,
  type DeliveryDraft,
  type DeliveryObservation,
} from './deliveryRules'

interface EditorProps {
  nodes: TeamGraph['nodes']
  draft: DeliveryDraft
  setDraft: Dispatch<SetStateAction<DeliveryDraft>>
  plan: ReturnType<typeof deliveryRules>
}

export function DeliveryEditor({ nodes, draft, setDraft, plan }: EditorProps) {
  const { t } = useTranslation('taskWorkspace')
  const id = useId()
  return (
    <details className="group/checks min-w-0 rounded-lg border border-border text-sm">
      <summary
        className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 py-2 font-medium"
        data-testid="team-verification-toggle"
      >
        <ChevronDown
          aria-hidden
          className="size-4 shrink-0 -rotate-90 group-open/checks:rotate-0"
        />
        {t('team.deliveryChecks.title')}
        <span className="ml-auto text-xs font-normal text-text-secondary">
          {plan.errors.size > 0
            ? t('team.deliveryChecks.invalid')
            : plan.rules.length
              ? t('team.deliveryChecks.count', { count: plan.rules.length })
              : t('team.deliveryChecks.optional')}
        </span>
      </summary>
      <div className="space-y-3 px-3 pb-3">
        <p className="text-text-secondary">{t('team.deliveryChecks.help')}</p>
        {nodes.map(({ nodeId, title }, index) => {
          const name = title || t('team.nodeNumber', { index: index + 1 })
          const errors = plan.errors.get(nodeId)
          return (
            <fieldset className="min-w-0 space-y-2 border-t border-border pt-1" key={nodeId}>
              <legend className="max-w-full pr-2 font-medium [overflow-wrap:anywhere]">
                {index + 1} · {name}
              </legend>
              <div className="grid min-w-0 gap-3 md:grid-cols-2">
                {(['file', 'command'] as const).map(field => {
                  const fieldId = id + '-' + index + '-' + field
                  const invalid = errors?.[field]
                  return (
                    <div className="min-w-0 space-y-1" key={field}>
                      <label htmlFor={fieldId} className="block text-xs text-text-secondary">
                        {t('team.deliveryChecks.' + field)}
                      </label>
                      <textarea
                        id={fieldId}
                        data-testid={'team-verification-' + field + '-' + nodeId}
                        className={fieldClass + ' block resize-y'}
                        aria-label={t('team.deliveryChecks.' + field + 'For', { name })}
                        aria-invalid={!!invalid}
                        aria-describedby={invalid ? fieldId + '-error' : undefined}
                        spellCheck={false}
                        autoCapitalize="none"
                        rows={1}
                        value={draft.get(nodeId)?.[field] ?? ''}
                        onChange={event => {
                          const value = event.currentTarget.value
                          setDraft(previous =>
                            new Map(previous).set(nodeId, {
                              ...previous.get(nodeId),
                              [field]: value,
                            })
                          )
                        }}
                      />
                      {invalid && (
                        <p id={fieldId + '-error'} className="text-xs text-destructive">
                          {t('team.deliveryChecks.' + field + 'Error')}
                        </p>
                      )}
                    </div>
                  )
                })}
              </div>
            </fieldset>
          )
        })}
      </div>
    </details>
  )
}

export function DeliveryStatus({ check, nodeId }: { check: DeliveryObservation; nodeId: string }) {
  const { t } = useTranslation('taskWorkspace')
  return (
    <details
      data-testid={'team-delivery-' + nodeId}
      data-verification-status={check.status}
      className="col-start-2 col-end-[-1] min-w-0 text-xs text-text-secondary [overflow-wrap:anywhere]"
    >
      <summary
        className="min-h-11 cursor-pointer py-2 md:min-h-7 md:py-1"
        data-testid={'team-delivery-summary-' + nodeId}
      >
        <span className={deliveryIssue(check) ? 'font-medium text-text-primary' : undefined}>
          {t('team.deliveryChecks.status.' + check.status, {
            defaultValue: t('team.deliveryChecks.status.unverifiable'),
          })}
        </span>
        {check.status === 'command_failed' &&
          check.exitCode != null &&
          ' · ' + t('team.deliveryChecks.exitCode', { code: check.exitCode })}
      </summary>
      <DeliveryEvidence check={check} />
    </details>
  )
}

export function DeliveryEvidence({ check }: { check: DeliveryObservation }) {
  const { t } = useTranslation('taskWorkspace')
  return (
    <div className="min-w-0 space-y-1 py-1 text-text-secondary [overflow-wrap:anywhere]">
      {check.status === 'command_missing' && <p>{t('team.deliveryChecks.missingCommand')}</p>}
      {check.status === 'file_changed' && <p>{t('team.deliveryChecks.matchDigest')}</p>}
      {check.status === 'unverifiable' && <p>{t('team.deliveryChecks.unavailable')}</p>}
      <dl className="min-w-0 space-y-1">
        {check.exitCode != null && (
          <div>
            <dt>{t('team.deliveryChecks.exitStatus')}</dt>
            <dd className="select-text font-mono text-text-primary">{check.exitCode}</dd>
          </div>
        )}
        {(['file', 'command', 'digest'] as const).map(
          field =>
            check[field] && (
              <div key={field}>
                <dt>{t('team.deliveryChecks.' + field)}</dt>
                <dd className="select-text whitespace-pre-wrap font-mono text-text-primary">
                  {check[field]}
                </dd>
              </div>
            )
        )}
      </dl>
    </div>
  )
}
