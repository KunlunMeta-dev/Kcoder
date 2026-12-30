import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, test, vi } from 'vitest'
import '@/i18n'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import { APP_PREFERENCES_CHANGED_EVENT } from '@/host/appPreferences'
import * as picker from '@/lib/native-workspace-path-picker'
import * as paths from '@/lib/workspace-path-transfer'
import type { RuntimeGoal } from '@/types/api'
import { ChatInput, type ChatInputProps } from './ChatInput'
import { projectChatControls } from './composer/ChatInput.test-support'

type Variant = 'desktop' | 'compact'
type Mode = 'plan' | RuntimeGoal['mode'] | null

function Draft({
  variant,
  scope = 'draft',
  onSubmit = vi.fn(),
  modelReady = true,
  onInspect,
  onUpload = vi.fn(),
}: {
  variant: Variant
  scope?: string
  onSubmit?: (text?: string) => void
  modelReady?: boolean
  onInspect?: ChatInputProps['onInspectExecutionModes']
  onUpload?: () => Promise<void>
}) {
  const [draft, setDraft] = useState({ scope, text: '', mode: null as Mode })
  if (draft.scope !== scope) setDraft({ scope, text: '', mode: null })
  const { text, mode } = draft
  const setMode = (next: Mode) => setDraft(current => ({ ...current, mode: next }))
  return (
    <ChatInput
      variant={variant}
      value={text}
      onChange={next => setDraft(current => ({ ...current, scope, text: next }))}
      disabled={false}
      onInspectExecutionModes={onInspect}
      onSubmit={submitted => {
        onSubmit(submitted)
        setDraft({ scope, text: '', mode: null })
      }}
      projectChat={projectChatControls({
        scopeKey: scope,
        isModelSelectionReady: modelReady,
        handleFileSelect: onUpload,
        selectedModelOptions: { collaborationMode: mode === 'plan' ? 'plan' : 'default' },
        setSelectedModelOption: (key, value) => {
          if (key === 'collaborationMode') setMode(value === 'plan' ? 'plan' : null)
        },
      })}
      goalDraftActive={!!mode && mode !== 'plan'}
      goalDraftMode={mode && mode !== 'plan' ? mode : 'standard'}
      onSetGoal={(mode = 'standard') => setMode(mode)}
      onCancelGoalDraft={() => setMode(null)}
    />
  )
}

function editor() {
  return screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
}

function enter(text: string) {
  act(() => {
    editor().value = text
    editor().focus()
  })
}

function command(name: string) {
  enter(name)
  fireEvent.keyDown(editor(), { key: 'Tab', code: 'Tab' })
}

function pick(id: 'pursue-goal' | 'create-plan' | 'summary-progress') {
  fireEvent.click(screen.getByTestId('quick-phrase-button'))
  fireEvent.click(screen.getByTestId(`quick-phrase-option-default-${id}`))
}

function history(key: 'z' | 'y') {
  fireEvent.keyDown(editor(), { key, ctrlKey: true, code: key === 'z' ? 'KeyZ' : 'KeyY' })
}

describe.each(['desktop', 'compact'] as const)('quick phrase history (%s)', variant => {
  test('Escape restores editor focus and unknown commands only send with explicit confirmation', () => {
    const onSubmit = vi.fn()
    render(<Draft variant={variant} onSubmit={onSubmit} />)
    enter('会议纪要')
    fireEvent.click(screen.getByTestId('quick-phrase-button'))
    const search = screen.getByTestId('quick-phrase-search-input')
    fireEvent.change(search, { target: { value: '总结' } })
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(editor()).toHaveFocus()
    expect(editor().value).toBe('会议纪要')
    const literal = '/login 页面点了登录没反应，怎么排查？'
    enter(literal)
    fireEvent.keyDown(editor(), { key: 'Enter', code: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('composer-send-as-text'))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(literal)
  })

  test('undo and redo restore the phrase and its mode together without submitting', () => {
    const onSubmit = vi.fn()
    render(<Draft variant={variant} onSubmit={onSubmit} />)
    command('/plan')
    const original = '只做计划，先不要执行 [$backend](folder://%2Fworkspace%2Fbackend) '
    enter(original)
    expect(screen.getByTestId('plan-mode-pill')).toBeInTheDocument()
    // Reproduce the user's pause before picking a phrase, beyond the normal typing group.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000)
    try {
      pick('pursue-goal')
    } finally {
      clock.mockRestore()
    }
    const withPhrase = editor().value
    expect(withPhrase.startsWith(original + '\n')).toBe(true)
    expect(editor()).toHaveFocus()
    expect(screen.getByTestId('goal-draft-pill')).toBeInTheDocument()
    history('z')
    expect(editor().value).toBe(original)
    expect(screen.getByTestId('composer-path-chip-backend')).toBeInTheDocument()
    expect(screen.queryByTestId('goal-draft-pill')).toBeNull()
    expect(screen.getByTestId('plan-mode-pill')).toBeInTheDocument()
    history('y')
    expect(editor().value).toBe(withPhrase)
    expect(screen.getByTestId('goal-draft-pill')).toBeInTheDocument()
    expect(screen.queryByTestId('plan-mode-pill')).toBeNull()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  test('separates adjacent typing, consecutive phrases and native undo and redo', () => {
    render(<Draft variant={variant} />)
    command('/goal-pro')
    const strict = screen.getByTestId('goal-draft-pill').textContent
    enter('keep')
    pick('create-plan')
    const plan = editor().value
    pick('summary-progress')
    const summary = editor().value
    expect(screen.queryByTestId('plan-mode-pill')).toBeNull()
    enter(summary + '!')
    history('z')
    expect(editor().value).toBe(summary)
    expect(screen.queryByTestId('plan-mode-pill')).toBeNull()
    history('z')
    expect(editor().value).toBe(plan)
    expect(screen.getByTestId('plan-mode-pill')).toBeInTheDocument()
    fireEvent(editor(), new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true }))
    expect(editor().value).toBe('keep')
    expect(screen.getByTestId('goal-draft-pill').textContent).toBe(strict)
    fireEvent(editor(), new InputEvent('beforeinput', { inputType: 'historyRedo', bubbles: true }))
    expect(editor().value).toBe(plan)
    expect(screen.getByTestId('plan-mode-pill')).toBeInTheDocument()
  })

  test.each([true, false])(
    'respects an explicit choice of the same goal (cancel first: %s)',
    cancel => {
      render(<Draft variant={variant} />)
      command('/plan')
      enter('keep')
      pick('pursue-goal')
      if (cancel) fireEvent.click(screen.getByTestId('cancel-goal-draft-button'))
      fireEvent.click(screen.getByTestId('add-context-button'))
      fireEvent.click(
        screen.getByTestId(variant === 'compact' ? 'mobile-set-goal-button' : 'set-goal-button')
      )
      history('z')
      expect(editor().value).toBe('keep')
      expect(screen.getByTestId('goal-draft-pill')).toBeInTheDocument()
      history('y')
      expect(screen.getByTestId('goal-draft-pill')).toBeInTheDocument()
    }
  )

  test('cannot undo across a change of draft owner', () => {
    const view = render(<Draft variant={variant} scope="first" />)
    enter('private text')
    pick('pursue-goal')
    history('z')
    view.rerender(<Draft variant={variant} scope="other" />)
    expect(editor().value).toBe('')
    history('y')
    expect(editor().value).toBe('')
    history('z')
    expect(editor().value).toBe('')
    expect(screen.queryByTestId('goal-draft-pill')).toBeNull()
  })

  test('an ordinary edit returning to the same text does not restore a phrase mode', () => {
    render(<Draft variant={variant} />)
    command('/plan')
    enter('keep')
    pick('pursue-goal')
    enter('keep')
    expect(screen.getByTestId('goal-draft-pill')).toBeInTheDocument()
    history('z')
    expect(screen.getByTestId('goal-draft-pill')).toBeInTheDocument()
    history('z')
    expect(screen.getByTestId('plan-mode-pill')).toBeInTheDocument()
    enter('new branch')
    history('y')
    expect(editor().value).toBe('new branch')
    expect(screen.getByTestId('plan-mode-pill')).toBeInTheDocument()
  })

  test('undo restores the execution draft without a second mode inspection', async () => {
    const onInspect = vi.fn().mockResolvedValue({
      sessionMode: 'default',
      moaSummary: 'Two planners',
      moaPlanPlanners: ['planner-A', 'planner-B'],
    })
    render(<Draft variant={variant} onInspect={onInspect} />)
    command('/moa-plan keep')
    expect(await screen.findByTestId('execution-mode-info-button')).toBeInTheDocument()
    pick('pursue-goal')
    expect(screen.queryByTestId('execution-mode-draft')).toBeNull()
    history('z')
    expect(screen.getByTestId('execution-mode-draft')).toHaveTextContent('/moa-plan')
    fireEvent.click(screen.getByTestId('execution-mode-info-button'))
    expect(screen.getByTestId('execution-mode-info')).toHaveTextContent('planner-A planner-B')
    expect(editor().value).toBe('keep')
    expect(onInspect).toHaveBeenCalledTimes(1)
  })

  test('undo restores an unsent workflow choice and redo returns to plan', () => {
    render(<Draft variant={variant} />)
    fireEvent.click(screen.getByTestId('composer-workflow-mode'))
    pick('create-plan')
    expect(screen.getByTestId('composer-workflow-mode')).toHaveAttribute('aria-pressed', 'false')
    history('z')
    expect(screen.getByTestId('composer-workflow-mode')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(editor(), { key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true })
    expect(screen.getByTestId('plan-mode-pill')).toBeInTheDocument()
    expect(screen.getByTestId('composer-workflow-mode')).toHaveAttribute('aria-pressed', 'false')
  })

  test('a blocked send leaves the unsent draft and its mode undoable', () => {
    const onSubmit = vi.fn()
    render(<Draft variant={variant} onSubmit={onSubmit} modelReady={false} />)
    command('/plan')
    enter('keep')
    pick('pursue-goal')
    fireEvent.keyDown(editor(), { key: 'Enter' })
    history('z')
    expect(editor().value).toBe('keep')
    expect(screen.queryByTestId('goal-draft-pill')).toBeNull()
    expect(screen.getByTestId('plan-mode-pill')).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  test('undo after submission never replays a send or rearms the consumed mode', () => {
    const onSubmit = vi.fn()
    render(<Draft variant={variant} onSubmit={onSubmit} />)
    command('/plan')
    enter('keep')
    pick('summary-progress')
    fireEvent.keyDown(editor(), { key: 'Enter' })
    expect(editor().value).toBe('')
    history('z')
    history('z')
    expect(screen.queryByTestId('plan-mode-pill')).toBeNull()
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })
})

test('undo only affects the editor that owns the transaction', () => {
  render(
    <>
      <Draft variant="desktop" />
      <Draft variant="compact" />
    </>
  )
  const first = within(screen.getByTestId('project-chat-composer'))
  const second = within(screen.getByTestId('compact-input-pill'))
  for (const pane of [first, second]) {
    fireEvent.click(pane.getByTestId('quick-phrase-button'))
    fireEvent.click(pane.getByTestId('quick-phrase-option-default-create-plan'))
  }
  fireEvent.keyDown(second.getByTestId('chat-message-input'), { key: 'z', ctrlKey: true })
  expect(second.queryByTestId('plan-mode-pill')).toBeNull()
  expect(first.getByTestId('plan-mode-pill')).toBeInTheDocument()
  expect(first.getByTestId('chat-message-input')).not.toHaveTextContent(/^$/)
})

test('an account context change invalidates editor history even for an unchanged task key', () => {
  render(<Draft variant="desktop" />)
  pick('pursue-goal')
  history('z')
  act(() => notifyAccountContextChange('test-device'))
  history('y')
  expect(editor().value).toBe('')
  expect(screen.queryByTestId('goal-draft-pill')).toBeNull()
})

test('the expanded compact editor also drops old history on account changes', () => {
  render(<Draft variant="compact" />)
  const original = 'a\nb\nc\nd\ne'
  enter(original)
  fireEvent.click(screen.getByTestId('expand-input-button'))
  const expanded = screen.getByTestId('fullscreen-message-input') as HTMLElement & { value: string }
  act(() => {
    expanded.value = 'private edit'
  })
  fireEvent.keyDown(expanded, { key: 'z', ctrlKey: true })
  expect(expanded.value).toBe(original)
  act(() => notifyAccountContextChange('test-device'))
  fireEvent.keyDown(expanded, { key: 'y', ctrlKey: true })
  expect(expanded.value).toBe(original)
})

test.each([true, false])(
  'applies file references only to the original draft (edited: %s)',
  async edited => {
    const transfer = Promise.withResolvers<paths.ResolvedWorkspacePathTransfer>()
    const available = vi.spyOn(picker, 'canOpenNativeWorkspacePathPicker').mockReturnValue(true)
    const resolvePaths = vi
      .spyOn(paths, 'resolveStoredWorkspacePaths')
      .mockReturnValue(transfer.promise)
    const onUpload = vi.fn()
    try {
      render(<Draft variant="desktop" onUpload={onUpload} />)
      act(() => {
        window.dispatchEvent(
          new CustomEvent(APP_PREFERENCES_CHANGED_EVENT, {
            detail: {
              quickPhrases: [
                {
                  id: 'files',
                  title: 'files',
                  content: 'review',
                  mode: 'goal',
                  attachmentPaths: ['/a'],
                },
              ],
            },
          })
        )
      })
      fireEvent.click(screen.getByTestId('quick-phrase-button'))
      fireEvent.click(screen.getByTestId('quick-phrase-option-files'))
      expect(resolvePaths).toHaveBeenCalledTimes(1)
      if (edited) {
        enter('new')
        history('z')
      }
      await act(async () => {
        transfer.resolve({
          referenceEntries: [{ path: '/a', isDirectory: false }],
          attachmentFiles: [new File([], 'a.png')],
        })
        await transfer.promise
      })
      if (edited) {
        expect(editor().value).toBe('')
        expect(screen.queryByTestId('goal-draft-pill')).toBeNull()
        expect(onUpload).not.toHaveBeenCalled()
      } else {
        const expected = 'review\n[$a](file://%2Fa)'
        expect(editor().value).toBe(expected)
        history('z')
        expect(editor().value).toBe('')
        expect(screen.queryByTestId('goal-draft-pill')).toBeNull()
        history('y')
        expect(editor().value).toBe(expected)
        expect(screen.getByTestId('goal-draft-pill')).toBeInTheDocument()
        expect(onUpload).toHaveBeenCalledTimes(1)
        expect(resolvePaths).toHaveBeenCalledTimes(1)
      }
    } finally {
      resolvePaths.mockRestore()
      available.mockRestore()
    }
  }
)
