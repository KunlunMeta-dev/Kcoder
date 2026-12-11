import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { GroupEvidenceCheck } from '../../../../shared/generated/contracts'

const graphemes = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined

/** Render a member's monogram from their display name. */
export function GroupMemberAvatar({
  name,
  color,
  className,
}: {
  name?: string
  color?: number
  className?: string
}) {
  const displayName = name?.trim().normalize() ?? ''
  const initial = graphemes?.segment(displayName)[Symbol.iterator]().next().value?.segment
    ?? displayName[Symbol.iterator]().next().value
    ?? '?'
  return (
    <span
      data-member-color={color}
      aria-hidden="true"
      className={cn('group-member-avatar flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-text-primary/5 text-sm font-medium text-text-primary', className)}
    >
      {initial.toUpperCase()}
    </span>
  )
}

/** The workspace evidence a member cited, with whether the host could verify each excerpt. */
export function GroupEvidenceList({ evidence }: { evidence: readonly GroupEvidenceCheck[] }) {
  const { t } = useTranslation('groupChat')
  return (
    <ul className="min-w-0 space-y-1">
      {evidence.map((item, index) => (
        <li className="break-words text-text-secondary" key={index}>
          {item.reference.path}:{item.reference.startLine} · {t(`evidence.${item.status}`)}
        </li>
      ))}
    </ul>
  )
}
