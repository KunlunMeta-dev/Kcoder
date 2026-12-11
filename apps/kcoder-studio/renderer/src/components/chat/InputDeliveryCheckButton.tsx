import { useRef, useState } from 'react'
import type { InputDeliveryCheckResult } from '@/features/workbench/inputDelivery'
import { useTranslation } from '@/hooks/useTranslation'

interface InputDeliveryCheckButtonProps {
  onCheck: () => Promise<InputDeliveryCheckResult>
  className: string
  testId?: string
  disabled?: boolean
}

export function InputDeliveryCheckButton({
  onCheck,
  className,
  testId,
  disabled,
}: InputDeliveryCheckButtonProps) {
  const { t } = useTranslation('common')
  const checking = useRef(false)
  const [state, setState] = useState<InputDeliveryCheckResult | 'checking'>()

  const check = async () => {
    if (checking.current) return
    checking.current = true
    setState('checking')
    try {
      setState(await onCheck())
    } catch {
      setState('unavailable')
    } finally {
      checking.current = false
    }
  }

  return (
    <div className="flex flex-col items-end">
      <button
        type="button"
        data-testid={testId}
        onClick={check}
        disabled={disabled || state === 'checking'}
        aria-busy={state === 'checking'}
        className={className}
      >
        {t(state === 'checking' ? 'input_delivery.checking' : 'workbench.subagent_detail_check')}
      </button>
      <span role="status" className="max-w-[8rem] text-right text-xs text-text-muted sm:max-w-[10rem]">
        {state && state !== 'checking' ? t(`input_delivery.check_${state}`) : ''}
      </span>
    </div>
  )
}
