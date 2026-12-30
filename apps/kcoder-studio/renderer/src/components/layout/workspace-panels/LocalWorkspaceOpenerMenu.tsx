import {
  ChevronDown,
  Code2,
  Folder,
  Monitor,
  SquareTerminal,
  AppWindow,
  MousePointer2,
  Wind,
  Terminal,
  Ghost,
  Zap,
  Smartphone,
  Braces,
} from 'lucide-react'
import { createPortal } from 'react-dom'
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { LOCAL_WORKSPACE_OPENERS, type LocalWorkspaceOpenerId } from '@/lib/local-workspace-openers'
import { observeFloatingMenuLayout } from '@/lib/floating-menu'
import { cn } from '@/lib/utils'
import { useEscapeKey } from '@/hooks/useEscapeKey'
import { useOutsideClick } from '@/hooks/useOutsideClick'

const MENU_GAP = 4
const VIEWPORT_PADDING = 8
const MENU_WIDTH = 280

interface MenuPosition {
  left: number
  top: number
  maxHeight: number
}

interface LocalWorkspaceOpenerPickerProps {
  ariaLabel: string
  buttonTestId?: string
  menuTestId?: string
  optionTestIdPrefix?: string
  disabled?: boolean
  buttonClassName: string
  preferredPlacement?: 'above' | 'below'
  align?: 'start' | 'end'
  onSelect: (opener: LocalWorkspaceOpenerId) => void | Promise<void>
}

export function LocalWorkspaceOpenerPicker({
  ariaLabel,
  buttonTestId,
  menuTestId,
  optionTestIdPrefix,
  disabled = false,
  buttonClassName,
  preferredPlacement = 'below',
  align = 'end',
  onSelect,
}: LocalWorkspaceOpenerPickerProps) {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<MenuPosition | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    if (!open) return

    const updatePosition = () => {
      const buttonRect = buttonRef.current?.getBoundingClientRect()
      const menuRect = menuRef.current?.getBoundingClientRect()
      if (!buttonRect || !menuRect) return

      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      const menuWidth = Math.min(MENU_WIDTH, viewportWidth - 2 * VIEWPORT_PADDING)
      const menuHeight = Math.min(560, menuRef.current?.scrollHeight || menuRect.height)
      const belowTop = buttonRect.bottom + MENU_GAP
      const aboveTop = buttonRect.top - menuHeight - MENU_GAP
      const hasRoomBelow = belowTop + menuHeight <= viewportHeight - VIEWPORT_PADDING
      const hasRoomAbove = aboveTop >= VIEWPORT_PADDING
      const belowSpace = viewportHeight - VIEWPORT_PADDING - belowTop
      const aboveSpace = buttonRect.top - MENU_GAP - VIEWPORT_PADDING
      const placeBelow =
        !hasRoomAbove && !hasRoomBelow
          ? belowSpace >= aboveSpace
          : preferredPlacement === 'below'
            ? hasRoomBelow
            : !hasRoomAbove
      const maxHeight = Math.max(0, Math.min(560, placeBelow ? belowSpace : aboveSpace))
      const top = placeBelow
        ? belowTop
        : Math.max(VIEWPORT_PADDING, buttonRect.top - Math.min(menuHeight, maxHeight) - MENU_GAP)
      const preferredLeft = align === 'end' ? buttonRect.right - menuWidth : buttonRect.left
      const maxLeft = viewportWidth - menuWidth - VIEWPORT_PADDING
      const left = Math.max(VIEWPORT_PADDING, Math.min(preferredLeft, maxLeft))

      setPosition({ left, top, maxHeight })
    }

    updatePosition()
    return observeFloatingMenuLayout(buttonRef.current, updatePosition)
  }, [align, open, preferredPlacement])

  const closeMenu = useCallback(() => {
    setOpen(false)
    setPosition(null)
  }, [])
  useOutsideClick([buttonRef, menuRef], open, closeMenu, true)
  const positioned = Boolean(position)
  useLayoutEffect(() => {
    if (positioned)
      menuRef.current
        ?.querySelector<HTMLButtonElement>('[role=menuitem]')
        ?.focus({ preventScroll: true })
  }, [positioned])
  useEscapeKey(() => {
    closeMenu()
    buttonRef.current?.focus()
  }, open)

  const toggleOpen = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()

    if (open) {
      setOpen(false)
      setPosition(null)
      return
    }

    setPosition(null)
    setOpen(true)
  }

  const selectOpener = async (opener: LocalWorkspaceOpenerId) => {
    setOpen(false)
    setPosition(null)
    buttonRef.current?.focus()
    await onSelect(opener)
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid={buttonTestId}
        onClick={toggleOpen}
        disabled={disabled}
        className={buttonClassName}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="menu"
      >
        <ChevronDown className="h-4 w-4" />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            data-testid={menuTestId}
            role="menu"
            aria-label={ariaLabel}
            data-overlay-motion="popover"
            onKeyDown={event => {
              if (event.key === 'Tab') {
                closeMenu()
                buttonRef.current?.focus()
                return
              }
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitem]')
              )
              const index = items.findIndex(item => item === event.target)
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? items.length - 1
                    : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
              items[next]?.focus()
            }}
            style={{
              maxHeight: position?.maxHeight,
              left: position?.left ?? 0,
              top: position?.top ?? 0,
              visibility: position ? 'visible' : 'hidden',
            }}
            className="fixed z-system-popover w-[280px] max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover/95 p-1 text-text-primary shadow-lg backdrop-blur-xl"
          >
            <div
              aria-hidden="true"
              className="mb-1 flex items-center gap-3 border-b border-border px-2 py-2.5 text-base font-semibold"
            >
              <span className="grid size-9 place-items-center rounded-xl bg-surface">
                <AppWindow className="size-5" />
              </span>
              {ariaLabel}
            </div>
            {LOCAL_WORKSPACE_OPENERS.map(opener => (
              <button
                key={opener.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-testid={optionTestIdPrefix ? `${optionTestIdPrefix}-${opener.id}` : undefined}
                onClick={() => void selectOpener(opener.id)}
                className={cn(
                  'flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 py-1 text-left text-sm text-text-primary transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none md:min-h-9',
                  ['finder', 'xcode'].includes(opener.id) && 'mt-1 border-t border-border'
                )}
              >
                <LocalWorkspaceOpenerIcon opener={opener.id} className="h-5 w-5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{opener.label}</span>
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  )
}

export function LocalWorkspaceOpenerIcon({
  opener,
  className,
}: {
  opener: LocalWorkspaceOpenerId
  className?: string
}) {
  const wrapperClassName = cn(
    'inline-flex items-center justify-center overflow-hidden rounded-md border border-black/5 shadow-sm',
    className
  )

  if (opener === 'vscode' || opener === 'vscode-insiders') {
    const color = opener === 'vscode' ? '#1f7fbf' : '#4aa99d'
    return (
      <span className={cn(wrapperClassName, 'relative bg-background')} aria-hidden="true">
        <span
          data-testid="local-workspace-vscode-mark"
          className="absolute left-[4px] top-[4px] h-[8px] w-[8px] rotate-45 border-b-[2px] border-l-[2px]"
          style={{ borderColor: color }}
        />
        <span
          data-testid="local-workspace-vscode-body"
          className="absolute right-[4px] top-[3px] h-[12px] w-[4px] rounded-sm"
          style={{ backgroundColor: color }}
        />
      </span>
    )
  }

  return (
    <span className={cn(wrapperClassName, openerIconBackground(opener))} aria-hidden="true">
      {openerIconContent(opener)}
    </span>
  )
}

function openerIconBackground(opener: LocalWorkspaceOpenerId): string {
  switch (opener) {
    case 'cursor':
      return 'bg-[#505050] text-white'
    case 'sublime-text':
      return 'bg-[#5b5f64] text-[#ffb64a]'
    case 'windsurf':
      return 'bg-[#f7f7f4] text-[#4d4d4d]'
    case 'finder':
      return 'bg-[#5aa9ff] text-white'
    case 'terminal':
      return 'bg-[#525252] text-white'
    case 'iterm2':
      return 'bg-[#3a3541] text-[#67e887]'
    case 'ghostty':
      return 'bg-[#5969a6] text-white'
    case 'warp':
      return 'bg-[#e6e8eb] text-[#4f5357]'
    case 'xcode':
      return 'bg-[#49b9f2] text-white'
    case 'android-studio':
      return 'bg-white text-[#3f82f8]'
    case 'intellij-idea':
      return 'bg-gradient-to-br from-[#ff6b3d] via-[#d642e9] to-[#2f7df6] text-white'
    default:
      return 'bg-[#f2f7fb] text-[#007ACC]'
  }
}

function openerIconContent(opener: LocalWorkspaceOpenerId): ReactNode {
  switch (opener) {
    case 'finder':
      return <Folder className="h-3.5 w-3.5" />
    case 'terminal':
      return <Terminal className="size-3.5" />
    case 'ghostty':
      return <Ghost className="size-3.5" />
    case 'warp':
      return <Zap className="size-3.5" />
    case 'iterm2':
      return <SquareTerminal className="h-3.5 w-3.5" />
    case 'android-studio':
      return <Smartphone className="size-3.5" />
    case 'intellij-idea':
      return <Braces className="size-3.5" />
    case 'xcode':
      return <Monitor className="h-3.5 w-3.5" />
    case 'cursor':
      return <MousePointer2 className="size-3.5" />
    case 'windsurf':
      return <Wind className="size-3.5" />
    case 'sublime-text':
      return <Code2 className="h-3.5 w-3.5" />
    default:
      return <Code2 className="h-3.5 w-3.5" />
  }
}
