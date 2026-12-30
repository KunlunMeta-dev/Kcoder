import { ArrowDown } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'

export function ScrollToBottomButton({ onClick, className }: { onClick: () => void; className?: string }) {
  const { t } = useTranslation('common')
  return (
    <button
      type="button"
      data-testid="scroll-to-bottom-button"
      onClick={onClick}
      className={cn(
        'absolute bottom-4 left-1/2 z-10 flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-surface text-text-primary shadow-sm hover:bg-muted',
        className
      )}
      aria-label={t('workbench.scroll_to_bottom', '下拉到底')}
    >
      <ArrowDown className="h-4 w-4" aria-hidden="true" />
    </button>
  )
}
