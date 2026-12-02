import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type {
  GroupEvidenceCheck,
  GroupModelSelection,
} from '../../../../shared/generated/contracts'
import { GROUP_BRAND_AVATARS, groupModelBrand } from './groupModelBrand'

/**
 * A member's avatar: the official image of its model's brand, or the name's first letter
 * for a model of unknown brand.
 */
export function GroupMemberAvatar({
  name,
  model,
  color,
  className,
}: {
  name?: string
  model?: GroupModelSelection
  color?: number
  className?: string
}) {
  const brand = groupModelBrand(model)
  const box = 'group-member-avatar flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md'
  if (brand) {
    return (
      <img
        src={GROUP_BRAND_AVATARS[brand]}
        alt=""
        aria-hidden="true"
        data-brand={brand}
        data-member-color={color}
        className={cn(box, 'bg-background object-cover', className)}
      />
    )
  }
  const initial = name ? ([...name.trim()][0] ?? '?') : '?'
  return (
    <span
      data-member-color={color}
      aria-hidden="true"
      className={cn(box, 'bg-text-primary/5 text-sm font-medium text-text-secondary', className)}
    >
      {initial.toLocaleUpperCase()}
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
