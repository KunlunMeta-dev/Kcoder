import { requestDesktopSidebarToggle } from '@/components/layout/useDesktopSidebarCollapsed'
import { isElementVisibleForFocus } from './focus'
import { isImeComposingEvent } from './ime'
import { isGatewayRuntime } from './runtime-environment'
import { navigateTo } from './navigation'
import { getKeyboardPlatform } from './keyboard-platform'

export const OPEN_TERMINAL_COMMAND = 'openTerminal'
export const OPEN_SETTINGS_COMMAND = 'openSettings'
export const GO_BACK_COMMAND = 'goBack'
export const GO_FORWARD_COMMAND = 'goForward'
export const TOGGLE_SIDEBAR_COMMAND = 'toggleSidebar'
export const TOGGLE_SIDE_PANEL_COMMAND = 'toggleSidePanel'
export const TOGGLE_MODEL_SELECTOR_COMMAND = 'toggleModelSelector'
export const INCREASE_FONT_SIZE_COMMAND = 'increaseFontSize'
export const DECREASE_FONT_SIZE_COMMAND = 'decreaseFontSize'
export const RESET_FONT_SIZE_COMMAND = 'resetFontSize'
export const KCODER_STUDIO_OPEN_TERMINAL_EVENT = 'kcoder:open-terminal'
export const KCODER_STUDIO_STEP_FONT_SIZE_EVENT = 'kcoder:step-font-size'
export const KCODER_STUDIO_RESET_FONT_SIZE_EVENT = 'kcoder:reset-font-size'
export const KEYBINDINGS_CHANGED_EVENT = 'kcoder:keybindings-changed'
export const ACTIVE_KEYBINDINGS_CHANGED_EVENT = 'kcoder:active-keybindings-changed'
export const TOGGLE_BOTTOM_WORKSPACE_PANEL_BUTTON_TEST_ID = 'toggle-bottom-workspace-panel-button'
export const TOGGLE_RIGHT_WORKSPACE_PANEL_BUTTON_TEST_ID = 'toggle-right-workspace-panel-button'
export const MODEL_SELECTOR_BUTTON_TEST_ID = 'model-selector-button'
const COMPOSER_SELECTOR =
  '[data-testid="project-chat-composer"], [data-testid="compact-input-pill"], [data-testid="fullscreen-input-sheet"]'

export interface KeybindingOverride {
  command: string
  key: string | null
}

export function isKeybindingOverride(value: unknown): value is KeybindingOverride {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'command' in value &&
    typeof value.command === 'string' &&
    'key' in value &&
    (typeof value.key === 'string' || value.key === null)
  )
}

export interface KeybindingCommand {
  command: string
  defaultKey: string
  secondaryKeys?: string[]
}

const BASE_KEYBINDINGS: KeybindingCommand[] = [
  {
    command: OPEN_TERMINAL_COMMAND,
    defaultKey: 'Command+J',
  },
  {
    command: OPEN_SETTINGS_COMMAND,
    defaultKey: 'Command+,',
  },
  {
    command: GO_BACK_COMMAND,
    defaultKey: 'Command+[',
    secondaryKeys: ['Mouse Back'],
  },
  {
    command: GO_FORWARD_COMMAND,
    defaultKey: 'Command+]',
    secondaryKeys: ['Mouse Forward'],
  },
  {
    command: TOGGLE_SIDEBAR_COMMAND,
    defaultKey: 'Command+B',
  },
  {
    command: TOGGLE_SIDE_PANEL_COMMAND,
    defaultKey: 'Alt+Command+B',
  },
  {
    command: TOGGLE_MODEL_SELECTOR_COMMAND,
    defaultKey: 'Control+Shift+M',
  },
  {
    command: INCREASE_FONT_SIZE_COMMAND,
    defaultKey: 'Command+Plus',
  },
  {
    command: DECREASE_FONT_SIZE_COMMAND,
    defaultKey: 'Command+Minus',
  },
  {
    command: RESET_FONT_SIZE_COMMAND,
    defaultKey: 'Command+0',
  },
]

export function getDefaultKeybindings(): KeybindingCommand[] {
  const isMac = getKeyboardPlatform() === 'mac'
  return BASE_KEYBINDINGS.map(item => ({
    ...item,
    defaultKey: normalizeKeybinding(
      isMac ? item.defaultKey : item.defaultKey.replace('Command', 'Control')
    ),
  }))
}

let activeKeybindings = mergeKeybindings([])

export function mergeKeybindings(overrides: KeybindingOverride[]): Record<string, string | null> {
  const merged = new Map<string, string | null>(
    getDefaultKeybindings().map(item => [item.command, item.defaultKey])
  )
  overrides.forEach(item => {
    if (!item.command) return
    merged.set(item.command, item.key ? normalizeKeybinding(item.key) : null)
  })
  return Object.fromEntries(merged.entries())
}

export function normalizeKeybinding(value: string): string {
  const parts = value
    .split('+')
    .map(part => normalizeKeyPart(part.trim()))
    .filter(Boolean)
  const key = parts.pop()
  if (!key) return ''

  const modifiers = ['Control', 'Alt', 'Shift', 'Command'].filter(modifier =>
    parts.includes(modifier)
  )
  return [...modifiers, key].join('+')
}

export function keybindingFromKeyboardEvent(event: KeyboardEvent): string {
  const key = normalizeKeyPart(
    event.code === 'Comma' && (!event.key || event.key === 'Unidentified') ? ',' : event.key
  )
  if (!key || ['Command', 'Control', 'Alt', 'Shift'].includes(key)) return ''
  const includeShift = event.shiftKey && key !== 'Plus' && key !== 'Minus'
  return [
    event.ctrlKey ? 'Control' : null,
    event.altKey ? 'Alt' : null,
    includeShift ? 'Shift' : null,
    event.metaKey ? 'Command' : null,
    key,
  ]
    .filter(Boolean)
    .join('+')
}

export function isComposerEnterShortcut(key: string | null): boolean {
  return Boolean(key?.endsWith('+Enter'))
}

export function conflictsWithComposerSubmit(
  event: KeyboardEvent,
  bindings: Record<string, string | null>
): boolean {
  if (event.key !== 'Enter' || isImeComposingEvent(event)) return false
  // Plain Enter sends and Shift+Enter inserts a line break. Only a previously
  // assigned chord that could send or interrupt a turn needs interception.
  if (!event.ctrlKey && !event.metaKey && (!event.altKey || event.shiftKey)) return false
  const target = event.target
  if (!(target instanceof Element) || !target.closest(COMPOSER_SELECTOR)) return false
  if (!target.closest('[role="textbox"][aria-multiline="true"]')) return false
  const key = keybindingFromKeyboardEvent(event)
  return BASE_KEYBINDINGS.some(({ command }) => bindings[command] === key)
}

function isShortcutTargetVisible(element: HTMLElement): boolean {
  return (
    isElementVisibleForFocus(element) &&
    !element.closest(
      '[data-active-workbench-pane="false"], [data-retained-page-portal="hidden"]'
    ) &&
    (element.checkVisibility?.({ visibilityProperty: true }) ?? !element.closest('.hidden'))
  )
}

export function hasOpenShortcutModal(): boolean {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[aria-modal="true"], dialog[open]')
  ).some(isShortcutTargetVisible)
}

export function setActiveKeybindings(
  overrides: KeybindingOverride[]
): Record<string, string | null> {
  activeKeybindings = mergeKeybindings(overrides)
  window.dispatchEvent(new CustomEvent(ACTIVE_KEYBINDINGS_CHANGED_EVENT))
  return activeKeybindings
}

export function getActiveKeybinding(command: string): string | null {
  return activeKeybindings[command] ?? null
}

export function getActiveKeybindings(): Readonly<Record<string, string | null>> {
  return activeKeybindings
}

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('.xterm')) return false
  const tagName = target.tagName.toLowerCase()
  return (
    target.isContentEditable ||
    tagName === 'input' ||
    tagName === 'textarea' ||
    tagName === 'select'
  )
}

export function dispatchOpenTerminalShortcut() {
  const toggleButton = document.querySelector<HTMLButtonElement>(
    `[data-testid="${TOGGLE_BOTTOM_WORKSPACE_PANEL_BUTTON_TEST_ID}"]`
  )
  if (toggleButton && !toggleButton.disabled) {
    toggleButton.click()
    return
  }

  window.dispatchEvent(new CustomEvent(KCODER_STUDIO_OPEN_TERMINAL_EVENT))
}

export function dispatchOpenSettingsShortcut() {
  navigateTo('/settings')
}

export function dispatchGoBackShortcut() {
  window.history.back()
}

export function dispatchGoForwardShortcut() {
  window.history.forward()
}

export function dispatchToggleSidebarShortcut() {
  if (requestDesktopSidebarToggle()) return
  const toggleButton = document.querySelector<HTMLButtonElement>(
    '[data-testid="collapse-sidebar-button"], [data-testid="expand-sidebar-button"]'
  )
  if (toggleButton && !toggleButton.disabled) {
    toggleButton.click()
  }
}

export function dispatchToggleSidePanelShortcut() {
  const toggleButton = document.querySelector<HTMLButtonElement>(
    `[data-testid="${TOGGLE_RIGHT_WORKSPACE_PANEL_BUTTON_TEST_ID}"]`
  )
  if (toggleButton && !toggleButton.disabled) {
    toggleButton.click()
  }
}

export function dispatchToggleModelSelectorShortcut(
  target: EventTarget | null = document.activeElement
) {
  const focus =
    target instanceof Element && target !== document.body ? target : document.activeElement
  // A pane may contain multiple composers. Never fall through to another one
  // when the focused editor's own model control is missing or disabled.
  const owner =
    focus?.closest(COMPOSER_SELECTOR) ??
    focus?.closest('[data-testid="right-workspace-chat-panel"]') ??
    document.querySelector('[data-active-workbench-pane="true"]') ??
    document
  const button = Array.from(
    owner.querySelectorAll<HTMLButtonElement>(`[data-testid="${MODEL_SELECTOR_BUTTON_TEST_ID}"]`)
  ).find(isShortcutTargetVisible)
  if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') button.click()
}

export function dispatchStepFontSizeShortcut(delta: -1 | 1) {
  window.dispatchEvent(new CustomEvent(KCODER_STUDIO_STEP_FONT_SIZE_EVENT, { detail: { delta } }))
}

export function dispatchResetFontSizeShortcut() {
  window.dispatchEvent(new CustomEvent(KCODER_STUDIO_RESET_FONT_SIZE_EVENT))
}

export function shortcutsAvailable(): boolean {
  return isGatewayRuntime()
}

function normalizeKeyPart(value: string): string {
  const lower = value.toLowerCase()
  if (['cmd', 'command', 'meta', '⌘'].includes(lower)) return 'Command'
  if (['ctrl', 'control', '⌃'].includes(lower)) return 'Control'
  if (['alt', 'option', 'opt', '⌥'].includes(lower)) return 'Alt'
  if (['shift', '⇧'].includes(lower)) return 'Shift'
  if (lower === 'comma' || lower === '，') return ','
  if (lower === ' ') return 'Space'
  if (lower === 'escape') return 'Esc'
  if (lower === 'enter' || lower === 'return' || lower === 'numpadenter') return 'Enter'
  if (lower === '+' || lower === '=' || lower === 'plus') return 'Plus'
  if (lower === '-' || lower === '_' || lower === 'minus') return 'Minus'
  if (value.length === 1) return value.toUpperCase()
  return value
}
