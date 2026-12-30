import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { WeightStableText } from '@/components/ui/stable-content'
import { useTranslation } from '@/hooks/useTranslation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { cn } from '@/lib/utils'

/** Compact segmented tabs with roving focus, matching the Wiki section tabs. */
export function KnowledgeHubTabs<T extends string>({
  label,
  idPrefix,
  value,
  options,
  onChange,
  className,
}: {
  label: string
  idPrefix: string
  value: T
  options: Array<{ value: T; label: string }>
  onChange: (value: T) => void
  className?: string
}) {
  const values = options.map(option => option.value)
  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn('inline-flex shrink-0 gap-1 self-start rounded-xl bg-surface/70 p-1', className)}
    >
      {options.map(option => {
        const selected = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${option.value}`}
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel-${option.value}`}
            tabIndex={selected ? 0 : -1}
            data-testid={`${idPrefix}-${option.value}`}
            className={cn(
              'h-8 rounded-lg px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 max-md:h-11',
              selected
                ? 'bg-background font-medium text-text-primary shadow-sm ring-1 ring-border/40'
                : 'text-text-secondary hover:text-text-primary'
            )}
            onClick={() => onChange(option.value)}
            onKeyDown={event => {
              const index = values.indexOf(option.value)
              const next =
                event.key === 'ArrowRight'
                  ? values[(index + 1) % values.length]
                  : event.key === 'ArrowLeft'
                    ? values[(index + values.length - 1) % values.length]
                    : event.key === 'Home'
                      ? values[0]
                      : event.key === 'End'
                        ? values.at(-1)
                        : undefined
              if (!next) return
              event.preventDefault()
              onChange(next)
              document.getElementById(`${idPrefix}-tab-${next}`)?.focus()
            }}
          >
            <WeightStableText text={option.label} />
          </button>
        )
      })}
    </div>
  )
}

/** Copy a `kh1:` citation handle; feedback keeps the control's geometry. */
export function CopyCitationButton({ handle }: { handle: string }) {
  const { t } = useTranslation('knowledgeHub')
  const [copied, setCopied] = useState(false)
  const label = copied ? t('citation.copied') : t('citation.copy')
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className="h-7 shrink-0 px-2 text-xs max-md:min-h-11"
      aria-label={label}
      title={handle}
      data-testid="knowledge-hub-copy-citation"
      onClick={async () => {
        try {
          await copyTextToClipboard(handle)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {
          setCopied(false)
        }
      }}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {t('citation.copy')}
    </Button>
  )
}
