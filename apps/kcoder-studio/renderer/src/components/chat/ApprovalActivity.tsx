import { useCallback, useState, type ReactNode } from 'react'
import { ShieldEllipsis } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { PendingApprovals, RegisterApproval, type Approval } from './useApprovalActivity'

// Only a mounted permission card can provide a shortcut. Keep the actual
// response and all ownership checks in the original composer.
export function ApprovalActivityScope({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Approval[]>([])
  const register = useCallback((approval: Approval) => {
    setPending(current => [...current, approval])
    return () => setPending(current => current.filter(item => item !== approval))
  }, [])
  return (
    <RegisterApproval.Provider value={register}>
      <PendingApprovals.Provider value={pending}>{children}</PendingApprovals.Provider>
    </RegisterApproval.Provider>
  )
}

export function ApprovalActivity({ approval }: { approval: Approval }) {
  const { t } = useTranslation('common')
  const { kind, operation } = approval.value
  const key = kind !== 'file_change' ? 'waitingForTool'
    : operation === 'create' ? 'waitingForCreate'
      : operation === 'modify' ? 'waitingForModify'
        : operation === 'delete' ? 'waitingForDelete' : 'waitingForFile'
  return (
    <button
      type="button"
      data-testid="tool-awaiting-approval"
      onClick={approval.open}
      className="inline-flex min-h-11 items-center gap-1.5 rounded-md text-sm text-warning hover:underline md:min-h-7"
    >
      <ShieldEllipsis aria-hidden className="h-4 w-4 shrink-0" />
      {t(`approvalUi.${key}`)}
      <span className="text-xs text-text-secondary">{t('approvalUi.viewRequest')}</span>
    </button>
  )
}
