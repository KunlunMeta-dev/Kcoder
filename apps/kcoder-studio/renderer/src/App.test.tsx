import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import '@/i18n'
import { ChatInput } from '@/components/chat/ChatInput'
import { KeyboardShortcutsSettingsPage } from '@/components/settings/KeyboardShortcutsSettingsPage'
import { QuickPhrasesSettingsPage } from '@/components/settings/QuickPhrasesSettingsPage'
import { readKeybindings, writeKeybindings } from '@/kcoder/gatewayRuntimeSettings'
import { setActiveKeybindings } from '@/lib/keybindings'
import { installTestTransport } from '@/test/runtime-transport'
import App from './App'

const authState = vi.hoisted(() => ({ isLoading: false }))

vi.mock('@/features/auth/AuthProvider', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@/features/auth/useAuth', () => ({
  useAuth: () => ({
    user: null,
    isLoading: authState.isLoading,
    logout: vi.fn(),
  }),
}))

describe('App auth routing', () => {
  afterEach(() => {
    cleanup()
    authState.isLoading = false
  })

  test('shows the Gateway entry instructions on a retired renderer login path', async () => {
    window.history.pushState({}, '', '/login')

    render(<App />)

    expect(await screen.findByTestId('studio-gateway-required')).toBeInTheDocument()
    expect(screen.queryByTestId('login-form')).not.toBeInTheDocument()
  })

  test('shows a full-screen loading state during browser authentication', () => {
    authState.isLoading = true
    window.history.pushState({}, '', '/')

    render(<App />)

    expect(screen.getByRole('main')).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('progressbar', { name: '正在整理你的工作台' })).toBeVisible()
    expect(screen.getByTestId('page-loading-state')).not.toBeVisible()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})

describe('App settings shortcut', () => {
  const storageKey = 'kcoder-studio:keybindings-v1'
  const opened = vi.fn()
  const read = vi.fn(async () => ({ keybindings: readKeybindings() }))
  beforeEach(() => {
    localStorage.removeItem(storageKey)
    window.history.replaceState({}, '', '/')
    window.addEventListener('popstate', opened)
    installTestTransport((command, args) => {
      if (command === 'local_executor_request') {
        const { method, params } = args as { method: string; params: { keybindings: unknown[] } }
        if (method === 'runtime.keybindings.get') return read()
        if (method === 'runtime.keybindings.update')
          return { keybindings: writeKeybindings(params.keybindings) }
      }
      return {}
    })
  })
  afterEach(() => {
    cleanup()
    window.removeEventListener('popstate', opened)
    opened.mockClear()
    read.mockClear()
    window.history.replaceState({}, '', '/')
    vi.restoreAllMocks()
    setActiveKeybindings([])
    localStorage.removeItem(storageKey)
  })

  async function mountShortcuts() {
    render(
      <>
        <App />
        <KeyboardShortcutsSettingsPage />
      </>
    )
    const record = screen.getByTestId('keyboard-shortcut-record-openSettings')
    await waitFor(() => expect(record).toBeEnabled())
    return { record, input: screen.getByTestId('keyboard-shortcuts-search-input') }
  }

  function mountComposerWithLegacyBinding(key: string) {
    writeKeybindings([{ command: 'toggleSidePanel', key }])
    const submit = vi.fn()
    const change = vi.fn()
    const toggle = vi.fn()
    render(
      <>
        <App />
        <ChatInput
          value="keep me"
          variant="desktop"
          disabled={false}
          onChange={change}
          onSubmit={submit}
        />
        <button data-testid="toggle-right-workspace-panel-button" onClick={toggle} />
      </>
    )
    return { editor: screen.getByTestId('chat-message-input'), submit, change, toggle }
  }

  test.each([
    ['Ctrl+Enter', { ctrlKey: true }],
    ['Command+Enter', { metaKey: true }],
    ['Alt+Enter', { altKey: true }],
    ['Control+Shift+Enter', { ctrlKey: true, shiftKey: true }],
    ['Alt+Shift+Command+Enter', { metaKey: true, shiftKey: true, altKey: true }],
  ] as const)('blocks a stored %s conflict before the editor submits', async (key, modifiers) => {
    const { editor, submit, toggle } = mountComposerWithLegacyBinding(key)
    const press = (element: HTMLElement) =>
      fireEvent.keyDown(element, { key: 'Enter', ...modifiers })
    expect(press(document.body)).toBe(false)
    expect(toggle).toHaveBeenCalledTimes(1)
    editor.focus()
    expect(press(editor)).toBe(false)
    expect(submit).not.toHaveBeenCalled()
    expect(editor).toHaveTextContent('keep me')
    expect(toggle).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(submit).toHaveBeenCalledWith('keep me')
    writeKeybindings([])
    await act(async () => {
      fireEvent(window, new StorageEvent('storage', { key: storageKey, storageArea: localStorage }))
    })
    press(editor)
    expect(submit).toHaveBeenCalledTimes(2)
  })

  test('a stored binding protects the draft even during the initial keybinding read', async () => {
    let finish!: () => void
    read.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = () => resolve({ keybindings: readKeybindings() })
        })
    )
    const { editor, submit } = mountComposerWithLegacyBinding('Ctrl+Enter')
    editor.focus()
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })
    await act(async () => finish())
    expect(submit).not.toHaveBeenCalled()
  })

  test('a legacy conflict leaves IME confirmation and Shift+Enter editing intact', async () => {
    const { editor, submit, change, toggle } = mountComposerWithLegacyBinding('Control+Enter')
    editor.focus()
    const reachedEditor = vi.fn()
    editor.addEventListener('keydown', reachedEditor)
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true, isComposing: true })
    fireEvent.keyUp(editor, { key: 'Enter' })
    expect(reachedEditor).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(editor, { key: 'Enter', shiftKey: true })
    await waitFor(() => expect(change).toHaveBeenCalledWith(expect.stringContaining('\n')))
    expect(submit).not.toHaveBeenCalled()
    expect(toggle).not.toHaveBeenCalled()
  })

  test('an open phrase editor owns its shortcuts until closed', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
    window.history.replaceState({}, '', '/settings/quick-phrases')
    render(
      <>
        <App />
        <QuickPhrasesSettingsPage />
      </>
    )
    const add = screen.getByTestId('add-quick-phrase-button')
    await waitFor(() => expect(add).toBeEnabled())
    fireEvent.click(add)
    const title = screen.getByTestId('quick-phrase-title-input')
    const content = screen.getByTestId('quick-phrase-content-input')
    fireEvent.change(title, { target: { value: 'New phrase' } })
    fireEvent.change(content, { target: { value: 'Keep editing' } })
    content.focus()
    fireEvent.keyDown(content, { key: ',', ctrlKey: true })
    expect(window.location.pathname).toBe('/settings/quick-phrases')
    expect(opened).not.toHaveBeenCalled()
    expect(content).toHaveFocus()
    expect(title).toHaveValue('New phrase')
    expect(content).toHaveValue('Keep editing')
    expect(fireEvent.keyDown(content, { key: 'a', ctrlKey: true })).toBe(true)
    fireEvent.click(screen.getByTestId('quick-phrase-cancel-button'))
    fireEvent.keyDown(add, { key: ',', ctrlKey: true })
    expect(window.location.pathname).toBe('/settings')
  })

  test.each(['，', 'Unidentified'])('dispatches Windows comma %s once and ignores IME input', async key => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    const { input } = await mountShortcuts()
    const chord = { key, ctrlKey: true, code: 'Comma' }
    fireEvent.keyDown(input, { ...chord, isComposing: true })
    fireEvent.keyDown(input, { ...chord, key: 'ю' })
    expect(opened).not.toHaveBeenCalled()
    fireEvent.keyDown(input, chord)
    fireEvent.keyDown(input, { ...chord, repeat: true })
    expect(opened).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe('/settings')
  })

  test('a visible modal blocks a custom navigation chord even when focus slips outside', async () => {
    writeKeybindings([{ command: 'openSettings', key: 'Ctrl+Alt+K' }])
    const chord = { key: 'k', ctrlKey: true, altKey: true }
    const { input } = await mountShortcuts()
    const modal = render(<div role="alertdialog" aria-modal="true" />)
    fireEvent.keyDown(input, chord)
    expect(window.location.pathname).toBe('/')
    modal.rerender(
      <div data-retained-page-portal="hidden" style={{ display: 'none' }}>
        <div role="dialog" aria-modal="true" />
      </div>
    )
    fireEvent.keyDown(input, chord)
    expect(window.location.pathname).toBe('/settings')
  })

  test('only the focused composer toggles its model menu with text selected', async () => {
    const shared = {
      variant: 'desktop' as const,
      disabled: false,
      onChange: vi.fn(),
      onSubmit: vi.fn(),
    }
    render(
      <>
        <App />
        <div data-active-workbench-pane="true">
          <ChatInput {...shared} value="Main" />
          <ChatInput {...shared} value="Temporary" />
        </div>
      </>
    )
    const [main, temporary] = screen.getAllByTestId('model-selector-button')
    const editor = screen.getAllByTestId('chat-message-input')[1]
    editor.focus()
    act(() => {
      window.getSelection()?.selectAllChildren(editor)
      document.dispatchEvent(new Event('selectionchange'))
    })
    await waitFor(() => expect(window.getSelection()?.toString()).toBe('Temporary'))
    const chord = { key: 'm', ctrlKey: true, shiftKey: true }
    fireEvent.keyDown(editor, chord)
    expect(temporary).toHaveAttribute('aria-expanded', 'true')
    expect(main).toHaveAttribute('aria-expanded', 'false')
    expect(window.getSelection()?.toString()).toBe('Temporary')
    fireEvent.keyDown(editor, chord)
    expect(temporary).toHaveAttribute('aria-expanded', 'false')
    expect(main).toHaveAttribute('aria-expanded', 'false')
    expect(shared.onSubmit).not.toHaveBeenCalled()
  })

  test.each(['MacIntel', 'Win32', 'Linux x86_64'])(
    'honors the platform default, clear, rebind and reset with input focus on %s',
    async platform => {
      vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
      const { input, record } = await mountShortcuts()
      const standard = { key: ',', metaKey: platform === 'MacIntel', ctrlKey: platform !== 'MacIntel' }
      const custom = { key: 's', ctrlKey: true, altKey: true }
      const press = (key: KeyboardEventInit) => {
        input.focus()
        return fireEvent.keyDown(input, key)
      }
      press(standard)
      expect(window.location.pathname).toBe('/settings')
      expect(opened).toHaveBeenCalledTimes(1)
      window.history.replaceState({}, '', '/')

      fireEvent.click(screen.getByTestId('keyboard-shortcut-clear-openSettings'))
      await waitFor(() => expect(record).toHaveTextContent('未设置'))
      expect(press(standard)).toBe(true)
      expect(window.location.pathname).toBe('/')
      fireEvent.click(record)
      fireEvent.keyDown(record, custom)
      await waitFor(() => expect(record).toHaveAttribute('aria-pressed', 'false'))
      expect(opened).toHaveBeenCalledTimes(1)
      expect(press(standard)).toBe(true)
      expect(window.location.pathname).toBe('/')
      press(custom)
      expect(window.location.pathname).toBe('/settings')
      expect(opened).toHaveBeenCalledTimes(2)

      window.history.replaceState({}, '', '/')
      fireEvent.click(screen.getByTestId('keyboard-shortcut-reset-openSettings'))
      await waitFor(() => expect(record).toHaveTextContent(/⌘ ,|Ctrl ,/))
      expect(press(custom)).toBe(true)
      press(standard)
      expect(window.location.pathname).toBe('/settings')
      expect(opened).toHaveBeenCalledTimes(3)
    }
  )

  test('an already open window picks up changes to the shared shortcut preference', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
    const { input, record } = await mountShortcuts()
    const update = (key: string | null) => {
      writeKeybindings([{ command: 'openSettings', key }])
      fireEvent(window, new StorageEvent('storage', { key: storageKey, storageArea: localStorage }))
    }
    update(null)
    await waitFor(() => expect(record).toHaveTextContent('未设置'))
    expect(fireEvent.keyDown(input, { key: ',', ctrlKey: true })).toBe(true)
    expect(window.location.pathname).toBe('/')
    update('Control+Alt+S')
    await waitFor(() => expect(record).toHaveTextContent('Ctrl Alt S'))
    fireEvent.keyDown(input, { key: 's', ctrlKey: true, altKey: true })
    expect(window.location.pathname).toBe('/settings')
    expect(opened).toHaveBeenCalledTimes(1)
  })

  test('a late initial read cannot reactivate a shortcut cleared in another window', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
    let finish!: () => void
    read.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = () => resolve({ keybindings: [] })
        })
    )
    const view = render(<App />)
    writeKeybindings([{ command: 'openSettings', key: null }])
    const signal = () =>
      fireEvent(window, new StorageEvent('storage', { key: storageKey, storageArea: localStorage }))
    await act(async () => {
      signal()
    })
    await act(async () => finish())
    expect(fireEvent.keyDown(window, { key: ',', ctrlKey: true })).toBe(true)
    expect(window.location.pathname).toBe('/')
    view.unmount()
    read.mockClear()
    signal()
    expect(read).not.toHaveBeenCalled()
  })
})
