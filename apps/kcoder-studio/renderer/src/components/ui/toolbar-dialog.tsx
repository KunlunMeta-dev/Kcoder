import type { ComponentProps, ReactNode, Ref } from 'react'
import { X, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from './button'
import { ModalDialog } from './modal-dialog'

type Props = Omit<ComponentProps<typeof ModalDialog>, 'header' | 'hideHeader'> & {
  icon: LucideIcon
  subtitle?: ReactNode
  toolbar?: ReactNode
  footer?: ReactNode
  bodyClassName?: string
  bodyTestId?: string
  bodyRef?: Ref<HTMLDivElement>
  closeTestId?: string
}

/** Use the same focus/escape boundary as every other workbench editor. */
export function ToolbarDialog({
  title,
  testId,
  icon: Icon,
  subtitle,
  toolbar,
  footer,
  bodyClassName,
  bodyTestId,
  bodyRef,
  closeTestId,
  closeLabel,
  onClose,
  pending,
  className,
  children,
  wide,
  ...rest
}: Props) {
  return (
    <ModalDialog
      {...rest}
      title={title}
      testId={testId}
      wide={wide}
      pending={pending}
      onClose={onClose}
      className={cn(
        'flex min-h-0 flex-col overflow-hidden border-text-primary/10 p-0 [scrollbar-gutter:auto] [overflow-wrap:anywhere]',
        wide ? 'max-w-[52rem]' : 'max-w-[34rem]',
        className
      )}
      header={
        <div className="flex shrink-0 items-center gap-3 border-b border-text-primary/10 px-4 py-3 sm:px-5 sm:py-4">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-text-primary/5 text-text-primary">
            <Icon aria-hidden="true" className="size-5" strokeWidth={1.7} />
          </span>
          <div className="min-w-0 flex-1">
            <h2
              id={testId + '-title'}
              className="text-lg font-semibold leading-snug text-text-primary"
            >
              {title}
            </h2>
            {subtitle && (
              <div className="mt-1 text-sm leading-snug text-text-secondary">{subtitle}</div>
            )}
          </div>
          {closeLabel && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="-mr-2 size-9 shrink-0 max-md:size-11"
              disabled={pending}
              aria-label={closeLabel}
              title={closeLabel}
              data-testid={closeTestId ?? testId + '-close'}
              onClick={onClose}
            >
              <X aria-hidden="true" />
            </Button>
          )}
        </div>
      }
    >
      {toolbar && (
        <div className="min-w-0 shrink-0 border-b border-text-primary/10 px-4 py-3 sm:px-5">
          {toolbar}
        </div>
      )}
      <div
        ref={bodyRef}
        data-testid={bodyTestId}
        className={cn(
          'min-h-0 min-w-0 flex-auto space-y-4 overflow-y-auto overscroll-contain px-4 py-4 text-sm text-text-primary sm:px-5',
          bodyClassName
        )}
      >
        {children}
      </div>
      {footer && (
        <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-3 border-t border-text-primary/10 bg-surface/50 px-4 py-3 sm:px-5">
          {footer}
        </div>
      )}
    </ModalDialog>
  )
}
