import { useEffect, useRef, useState } from 'react'
import { Database } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useEscapeKey } from '@/hooks/useEscapeKey'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeHubKnowledgeBase } from '@/kcoder/knowledgeHubApi'
import { cn } from '@/lib/utils'
import { KNOWLEDGE_HUB_MAX_TURN_KBS } from '../../../../shared/knowledgeHubLogic'

/** Select readable knowledge bases in the current workspace. */
export function KnowledgeHubKbPicker({
  kbs,
  selection,
  onChange,
  disabled,
  testId,
  below = false,
}: {
  kbs: KnowledgeHubKnowledgeBase[]
  selection: string[]
  onChange: (selection: string[]) => void
  disabled: boolean
  testId: string
  below?: boolean
}) {
  const { t } = useTranslation('knowledgeHub')
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useEscapeKey(() => setOpen(false), open)
  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [open])
  const names = kbs.filter(item => selection.includes(item.id)).map(item => item.name)
  const label = names.length === 1 ? names[0] : t('picker.count', { count: names.length })
  return (
    <div ref={root} className="relative min-w-0">
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7 max-w-64 px-2 text-text-secondary max-md:h-11"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={t('picker.label', { selection: names.join(', ') })}
        data-testid={`${testId}-kbs`}
        disabled={disabled || !kbs.length}
        onClick={() => setOpen(value => !value)}
      >
        <Database aria-hidden="true" />
        <span className="min-w-0 truncate font-normal">{label}</span>
      </Button>
      {open && (
        <div
          role="group"
          aria-label={t('picker.title')}
          data-testid={`${testId}-kb-menu`}
          className={cn(
            'absolute left-0 z-popover max-h-72 w-72 max-w-[calc(100vw-3rem)] overflow-y-auto rounded-xl border border-border/60 bg-popover p-1 shadow-card',
            below ? 'top-full mt-2' : 'bottom-full mb-2'
          )}
        >
          <p className="px-2 py-1.5 text-xs text-text-muted">
            {t('picker.hint', { count: KNOWLEDGE_HUB_MAX_TURN_KBS })}
          </p>
          <ul>
            {kbs.map(item => {
              const checked = selection.includes(item.id)
              const last = checked && selection.length === 1
              return (
                <li key={item.id}>
                  <label className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-lg px-2 hover:bg-muted has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 max-md:min-h-11">
                    <Checkbox
                      data-testid={`${testId}-kb-${item.id}`}
                      checked={checked}
                      disabled={disabled || last || (!checked && selection.length >= KNOWLEDGE_HUB_MAX_TURN_KBS)}
                      onChange={event =>
                        onChange(
                          event.target.checked
                            ? [...selection, item.id]
                            : selection.filter(id => id !== item.id)
                        )
                      }
                    />
                    <span className="min-w-0 flex-1 truncate text-sm">{item.name}</span>
                  </label>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
