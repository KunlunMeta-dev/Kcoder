import { References } from './ProjectProgress'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@/components/ui/button'
import { requestLocalExecutor } from '@/host/localExecutor'
import { createRandomUuid } from '@/lib/random-id'
import type { TeamRoot } from '@/kcoder/gateway/runtime/teamWork'
import type { ContinuousWorkView } from '../../../../../shared/generated/contracts'
import type { WorkInputReadResult, WorkInputSubmitResult } from '../workControlClient'
import { Send, ReceiptText } from 'lucide-react'
import { TaskQueueIcon } from './TeamIcons'
import { actionClass, fieldClass, SectionSummary } from './TeamUi'
import styles from './TeamWorkbench.module.css'

export function WorkRequirement({
  root,
  work,
  isCurrent,
}: {
  root: TeamRoot
  work: ContinuousWorkView
  isCurrent: () => boolean
}) {
  const { t } = useTranslation('taskWorkspace')
  const [draft, setDraft] = useState('')
  const [receipt, setReceipt] = useState<{ inputId: string; requestId: string; state: string }>()
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const lock = useRef(false)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const submit = async (check: boolean) => {
    if (
      !isCurrent() ||
      lock.current ||
      (check && !receipt) ||
      (!check && (!draft.trim() || receipt?.state === 'unknown'))
    )
      return
    const ids =
      check && receipt
        ? { requestId: receipt.requestId, inputId: receipt.inputId }
        : { requestId: createRandomUuid(), inputId: createRandomUuid() }
    lock.current = true
    setBusy(true)
    try {
      const result = await requestLocalExecutor<WorkInputSubmitResult | WorkInputReadResult>(
        'runtime.continuousWork.input',
        {
          ...root,
          ...ids,
          check,
          ...(check ? {} : { expectedRevision: work.revision, text: draft }),
        }
      )
      if (!active.current || !isCurrent()) return
      if (
        (result.status === 'sent' || result.status === 'read') &&
        result.receipt?.requestId === ids.requestId &&
        result.receipt.inputId === ids.inputId
      ) {
        setReceipt({ ...ids, state: result.receipt.state })
        if (!check && result.receipt.state !== 'rejected') setDraft('')
      } else
        setReceipt({
          ...ids,
          state:
            result.status === 'invalid' || result.status === 'unsupported' ? 'rejected' : 'unknown',
        })
    } catch {
      if (active.current && isCurrent()) setReceipt({ ...ids, state: 'unknown' })
    } finally {
      lock.current = false
      if (active.current && isCurrent()) setBusy(false)
    }
  }
  if (['stopped', 'completed'].includes(work.phase)) return null
  return (
    <div className={styles.tools}>
      <details>
        <SectionSummary icon={TaskQueueIcon}>{t('team.queue')}</SectionSummary>
        <div className={styles.toolBody}>
          <textarea
            rows={3}
            placeholder={t('team.queueHint')}
            aria-label={t('team.queue')}
            className={fieldClass}
            disabled={busy}
            value={draft}
            onChange={e => setDraft(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              className={actionClass}
              size="sm"
              disabled={busy || !draft.trim() || receipt?.state === 'unknown'}
              onClick={() => void submit(false)}
            >
              <Send aria-hidden="true" />
              {t('team.send')}
            </Button>
            {receipt && (
              <>
                <Button
                  className={actionClass}
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void submit(true)}
                >
                  <ReceiptText aria-hidden="true" />
                  {t('team.checkText')}
                </Button>
                <span role="status">
                  {t('team.states.' + receipt.state, { defaultValue: t('team.states.unknown') })}
                </span>
                <References items={{ input: receipt.inputId, request: receipt.requestId }} />
              </>
            )}
          </div>
        </div>
      </details>
    </div>
  )
}
