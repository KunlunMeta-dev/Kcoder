import { Check, ChevronDown } from 'lucide-react'
import {
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
} from 'react'
import { createPortal } from 'react-dom'
import { ReserveText } from '@/components/ui/stable-content'
import { cn } from '@/lib/utils'

// The popup never starts narrower than this, so short triggers still show readable options.
const POPUP_MIN_WIDTH = { standard: 240, compact: 260 } as const
const VIEWPORT_MARGIN = 8

function readSelection(element: HTMLSelectElement) {
  return Array.from(element.selectedOptions, option => ({
    value: option.value,
    label: option.textContent ?? '',
  }))
}

// Keep the real select as the form/accessibility boundary. The desktop popup is
// a presentation layer, so labels, validation and existing change handlers survive.
// Layout stability: a standard trigger reserves the width of its longest option
// (like a native select), so choosing another option never reflows its row, and
// the popup sizes to its options' natural width instead of the trigger width.
export function SettingsSelect({
  icon,
  density = 'standard',
  className = '',
  surfaceClassName,
  placeholder,
  triggerLabel,
  children,
  ref,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement> & {
  icon?: ReactNode
  density?: 'standard' | 'compact'
  surfaceClassName?: string
  placeholder?: string
  /** Optional condensed text for the closed control. The menu keeps full option labels. */
  triggerLabel?: string
  ref?: Ref<HTMLSelectElement>
}) {
  const select = useRef<HTMLSelectElement>(null)
  useImperativeHandle(ref, () => select.current!, [])
  const popup = useRef<HTMLDivElement>(null)
  const id = useId()
  const [menu, setMenu] = useState<{
    anchor: DOMRect
    left: number
    top?: number
    bottom?: number
    minWidth: number
    maxWidth: number
    height: number
  } | null>(null)
  const [options, setOptions] = useState<{ value: string; label: string; disabled: boolean }[]>([])
  const [selection, setSelection] = useState<ReturnType<typeof readSelection>>([])
  const current = props.value ?? props.defaultValue
  const selectedValues = new Set(selection.map(option => option.value))
  const selectedLabel = selection.map(option => option.label).join(', ')
  // Read labels before paint so the first frame already has its final width.
  useLayoutEffect(() => {
    const element = select.current
    if (!element) return
    const update = () => {
      setSelection(readSelection(element))
      setOptions(
        Array.from(element.options)
          .filter(option => !option.hidden)
          .map(option => ({
            value: option.value,
            label: option.textContent ?? '',
            disabled: option.disabled,
          }))
      )
    }
    update()
    const observer = new MutationObserver(update)
    observer.observe(element, { childList: true, subtree: true, characterData: true })
    return () => observer.disconnect()
  }, [children, current])
  const close = (restore = false) => {
    setMenu(null)
    if (restore) select.current?.focus()
  }
  // The popup is `max-content` wide; keep its measured box inside the viewport.
  useLayoutEffect(() => {
    const element = popup.current
    if (!menu || !element) return
    const limit = window.innerWidth - VIEWPORT_MARGIN - element.offsetWidth
    if (menu.left > limit) element.style.left = `${Math.max(VIEWPORT_MARGIN, limit)}px`
  }, [menu])
  useEffect(() => {
    if (!menu) return
    const active =
      popup.current?.querySelector<HTMLElement>('[aria-selected="true"]:not(:disabled)') ??
      popup.current?.querySelector<HTMLElement>('button:not(:disabled)')
    active?.focus({ preventScroll: true })
    const outside = (event: PointerEvent) => {
      if (!popup.current?.contains(event.target as Node) && event.target !== select.current)
        setMenu(null)
    }
    const dismissOnScroll = (event: Event) => {
      if (popup.current?.contains(event.target as Node)) return
      const rect = select.current?.getBoundingClientRect()
      if (!rect || Math.abs(rect.top - menu.anchor.top) > 1 ||
          Math.abs(rect.left - menu.anchor.left) > 1) setMenu(null)
    }
    const dismissOnResize = () => setMenu(null)
    document.addEventListener('pointerdown', outside)
    window.addEventListener('resize', dismissOnResize)
    window.addEventListener('scroll', dismissOnScroll, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('resize', dismissOnResize)
      window.removeEventListener('scroll', dismissOnScroll, true)
    }
  }, [menu])
  function open() {
    const element = select.current
    if (!element || element.matches(':disabled')) return
    const rect = element.getBoundingClientRect()
    const below = window.innerHeight - rect.bottom - 12
    const above = rect.top - 12
    const height = Math.min(288, Math.max(below, above))
    const maxWidth = Math.max(0, window.innerWidth - VIEWPORT_MARGIN * 2)
    const minWidth = Math.min(Math.max(rect.width, POPUP_MIN_WIDTH[density]), maxWidth)
    setMenu({
      anchor: rect,
      left: Math.max(VIEWPORT_MARGIN, Math.min(rect.left, window.innerWidth - minWidth - VIEWPORT_MARGIN)),
      minWidth,
      maxWidth,
      height,
      ...(below >= Math.min(240, above)
        ? { top: rect.bottom + 6 }
        : { bottom: window.innerHeight - rect.top + 6 }),
    })
  }
  function choose(value: string) {
    const element = select.current
    if (!element || element.matches(':disabled')) return
    if (element.multiple) {
      const option = Array.from(element.options).find(option => option.value === value)
      if (!option || option.matches(':disabled')) return
      option.selected = !option.selected
    } else {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      setter?.call(element, value)
    }
    element.dispatchEvent(new Event('change', { bubbles: true }))
    if (!element.multiple) close(true)
  }
  return (
    <span
      className={
        density === 'compact'
          ? 'relative inline-block min-w-0 max-w-56 align-middle'
          : 'relative mt-1 block min-w-40 w-full'
      }
    >
      <select
        {...props}
        ref={select}
        aria-controls={menu ? id : undefined}
        aria-expanded={Boolean(menu)}
        onChange={event => {
          setSelection(readSelection(event.currentTarget))
          props.onChange?.(event)
        }}
        onMouseDown={event => {
          props.onMouseDown?.(event)
          if (!event.defaultPrevented) {
            event.preventDefault()
            if (menu) close(true)
            else open()
          }
        }}
        onKeyDown={event => {
          props.onKeyDown?.(event)
          if (event.defaultPrevented) return
          if (['ArrowDown', 'ArrowUp', ' ', 'Enter'].includes(event.key)) {
            event.preventDefault()
            open()
          }
        }}
        className={`peer absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed ${className}`}
      >
        {children}
      </select>
      <span
        aria-hidden="true"
        className={cn(
          'flex items-center text-sm text-text-primary transition-[background-color,border-color,box-shadow,color,opacity] duration-150 peer-focus-visible:ring-2 peer-focus-visible:ring-focus/30 peer-disabled:opacity-40 max-md:min-h-11',
          density === 'compact'
            ? 'h-7 gap-2 rounded-lg border border-transparent px-2 peer-hover:bg-text-primary/5'
            : 'min-h-10 gap-3 rounded-xl border px-3 shadow-sm peer-hover:border-text-muted/30',
          menu
            ? 'border-blue-500/60 bg-background ring-2 ring-focus/10'
            : density === 'compact'
              ? 'border-transparent bg-transparent'
              : 'border-border bg-background',
          surfaceClassName
        )}
      >
        <span className="flex shrink-0 text-text-muted empty:hidden [&>svg]:h-4 [&>svg]:w-4">{icon}</span>
        <span
          data-settings-select-label
          title={props.multiple ? selectedLabel || undefined : undefined}
          className="grid min-w-0 flex-auto grid-cols-[minmax(0,1fr)]"
        >
          <span className="col-start-1 row-start-1 truncate">{triggerLabel || selectedLabel || placeholder || '\u00a0'}</span>
          {density === 'standard' &&
            options.map((option, index) => (
              // Invisible, capped width reservation drawn through `::before`, not DOM text.
              <ReserveText
                key={`${index}:${option.value}`}
                text={option.label}
                className="invisible col-start-1 row-start-1 h-0 max-w-80 overflow-hidden whitespace-nowrap"
              />
            ))}
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-text-muted transition-transform ${menu ? 'rotate-180' : ''}`}
        />
      </span>
      {menu &&
        createPortal(
          <div
            ref={popup}
            id={id}
            role="listbox"
            data-overlay-motion="popover"
            aria-label={props['aria-label'] ?? (selectedLabel || placeholder)}
            aria-multiselectable={props.multiple || undefined}
            data-embedded-browser-occlusion
            data-settings-select-popup
            className="fixed z-[11000] overflow-y-auto rounded-xl border border-border bg-background p-1.5 shadow-lg [scrollbar-gutter:stable]"
            style={{
              left: menu.left,
              top: menu.top,
              bottom: menu.bottom,
              width: 'max-content',
              minWidth: menu.minWidth,
              maxWidth: menu.maxWidth,
              maxHeight: menu.height,
            }}
            onBlur={event => {
              if (!event.currentTarget.contains(event.relatedTarget as Node)) close()
            }}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                close(true)
                return
              }
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
              )
              const index = items.indexOf(event.target as HTMLButtonElement)
              if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                event.preventDefault()
                items[
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? items.length - 1
                      : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
                ]?.focus()
              } else if (event.key.length === 1 && event.key !== ' ') {
                items
                  .find(item =>
                    item.textContent?.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase())
                  )
                  ?.focus()
              }
            }}
          >
            {options.map(option => (
              <button
                key={option.value}
                type="button"
                role="option"
                data-value={option.value}
                aria-selected={selectedValues.has(option.value)}
                disabled={props.disabled || option.disabled}
                tabIndex={-1}
                onClick={() => choose(option.value)}
                className="flex min-h-9 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-text-primary transition-colors hover:bg-surface focus:bg-surface focus:outline-none aria-selected:bg-surface/70 disabled:cursor-not-allowed disabled:opacity-40 max-md:min-h-11"
              >
                {/* Wrap only once the popup reaches its viewport-bound maximum width. */}
                <span className="min-w-0 flex-auto break-words">{option.label}</span>
                {selectedValues.has(option.value) && (
                  <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                )}
              </button>
            ))}
          </div>,
          document.body
        )}
    </span>
  )
}
