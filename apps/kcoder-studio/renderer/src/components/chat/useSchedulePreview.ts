import { useEffect, useReducer, useState } from 'react'
import { operationFeedback } from '@/lib/operation-feedback'
import { useTranslation } from '@/hooks/useTranslation'
import {
  requestAutomation,
  type AutomationProjectAddress,
  type ScheduledJob,
} from '@/kcoder/gatewayAutomationApi'

export function useSchedulePreview(
  address: AutomationProjectAddress | undefined,
  schedule: ScheduledJob['schedule'] | null,
  scope: object | undefined,
  ready: boolean
) {
  const [revision, retry] = useReducer(value => value + 1, 0)
  const { t } = useTranslation('common')
  const [preview, setPreview] = useState<{
    key: string
    scope?: object
    next?: string
    error?: string
    field?: { index: string; name: string; min: string; max: string }
    reason?: 'previewHorizon' | 'previewImpossible'
  } | null>(null)
  const deviceId = address?.deviceId
  const workspacePath = address?.workspacePath
  const serialized = JSON.stringify(schedule)
  const key = `${deviceId}\0${workspacePath}\0${serialized}`
  useEffect(() => {
    let cancelled = false
    if (!ready || !deviceId || !workspacePath || serialized === 'null') return
    const timer = window.setTimeout(() => {
      void requestAutomation<{ nextRunAt: string }>({ deviceId, workspacePath }, 'cron/preview', {
        schedule: JSON.parse(serialized),
      })
        .then(result => {
          if (!cancelled) {
            if (!Number.isFinite(Date.parse(result.nextRunAt)))
              throw new Error('Invalid schedule preview')
            setPreview({ key, scope, next: result.nextRunAt })
          }
        })
        .catch(error => {
          if (cancelled) return
          const match =
            error instanceof Error &&
            /cron field ([1-5]) \((minute|hour|day|month|weekday), (\d+)-(\d+)\):/.exec(
              error.message
            )
          setPreview({
            key,
            scope,
            field: match
              ? { index: match[1], name: match[2], min: match[3], max: match[4] }
              : undefined,
            reason:
              error instanceof Error &&
              error.message.includes('cron expression has no trigger in the next 366 days')
                ? 'previewHorizon'
                : error instanceof Error &&
                    error.message.includes('cron day does not exist in the selected months')
                  ? 'previewImpossible'
                  : undefined,
            error: operationFeedback(error, 'read').message,
          })
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [deviceId, workspacePath, serialized, scope, ready, key, revision])
  const current = ready && preview?.key === key && preview.scope === scope ? preview : null
  const field = current?.field
  const error = field
    ? t('automations.previewField', { ...field, name: t(`automations.cronField_${field.name}`) })
    : current?.reason
      ? t(`automations.${current.reason}`)
      : current?.error
  return {
    ...current,
    error,
    invalid: Boolean(field || current?.reason === 'previewImpossible'),
    retry,
  }
}
