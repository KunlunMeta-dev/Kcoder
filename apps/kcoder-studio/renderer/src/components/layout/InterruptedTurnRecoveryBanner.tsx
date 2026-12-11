import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkbenchPaneSession } from './useWorkbenchPaneSession'

type RecoverySession = Pick<WorkbenchPaneSession,
  'interruptedTurnRecovery' | 'canContinueInterruptedTurn' |
  'interruptedTurnRecoveryNeedsReceipt' | 'continueInterruptedTurn'>

export function InterruptedTurnRecoveryBanner({ session, disabled }: {
  session: RecoverySession
  disabled: boolean
}) {
  const { t } = useTranslation('chat')
  if (!session.interruptedTurnRecovery) return null
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2">
      <p role="status" className="min-w-0 flex-1 text-sm text-text-secondary">
        {t(`interrupted_turn.${session.interruptedTurnRecovery.recovery.reason}`)}
      </p>
      <Button
        variant="outline"
        size="sm"
        className="min-h-11 shrink-0 sm:min-h-0"
        data-testid="continue-interrupted-turn"
        disabled={disabled || !session.canContinueInterruptedTurn}
        onClick={() => void session.continueInterruptedTurn()}
      >
        {t(session.interruptedTurnRecoveryNeedsReceipt
          ? 'interrupted_turn.check_receipt' : 'interrupted_turn.continue')}
      </Button>
    </div>
  )
}
