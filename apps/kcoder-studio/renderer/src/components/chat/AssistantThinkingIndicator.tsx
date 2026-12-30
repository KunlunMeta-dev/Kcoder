import { useTranslation } from '@/hooks/useTranslation'
import { useVisibleNow } from '@/hooks/useVisibleNow'
import { formatTurnDuration } from './useTurnProcessTime'

export function AssistantThinkingIndicator({ thinking = false, waitingStartedAt }: {
  thinking?: boolean
  waitingStartedAt?: number
}) {
  const { t } = useTranslation('chat')

  return (
    <div
      className="process-summary-line flex items-center text-sm"
      data-testid="thinking-indicator"
    >
      <span className="waiting-thinking-text">{t(thinking ? 'thinking.running' : 'thinking.waiting')}</span>
      {waitingStartedAt !== undefined && <AssistantWaitingElapsed startedAt={waitingStartedAt} />}
    </div>
  )
}

const monotonicNow = () => performance.now()

function AssistantWaitingElapsed({ startedAt }: { startedAt: number }) {
  const now = useVisibleNow(true, 1000, Infinity, monotonicNow)
  return (
    <span data-testid="assistant-waiting-elapsed" aria-live="off" className="ml-1 shrink-0 tabular-nums text-xs text-text-muted">
      {formatTurnDuration(Math.max(0, now - startedAt))}
    </span>
  )
}
