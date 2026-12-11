import { useTranslation } from '@/hooks/useTranslation'

export function AssistantThinkingIndicator({ thinking = false }: { thinking?: boolean }) {
  const { t } = useTranslation('chat')

  return (
    <div
      className="process-summary-line flex items-center text-sm"
      data-testid="thinking-indicator"
    >
      <span className="waiting-thinking-text">{t(thinking ? 'thinking.running' : 'thinking.waiting')}</span>
    </div>
  )
}
