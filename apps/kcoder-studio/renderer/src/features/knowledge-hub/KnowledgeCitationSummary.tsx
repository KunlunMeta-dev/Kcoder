import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeCitationCount } from '../../../../shared/knowledgeCitationCounts'

export function KnowledgeCitationSummary({ counts }: { counts: readonly KnowledgeCitationCount[] }) {
  const { t } = useTranslation('knowledgeHub')
  if (!counts.length) return null
  return (
    <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-text-secondary"
      data-testid="knowledge-citation-summary">
      <span className="shrink-0 text-text-muted">{t('citationSummary.title')}</span>
      <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
        {counts.map(({ key, name, count }) => (
          <li key={key} className="min-w-0 break-words">
            {t('citationSummary.library', { name: name || t('citationSummary.unknownLibrary'), count })}
          </li>
        ))}
      </ul>
    </div>
  )
}
