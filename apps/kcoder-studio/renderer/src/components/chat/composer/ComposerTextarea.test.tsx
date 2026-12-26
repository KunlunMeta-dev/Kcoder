import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import type { CloudProject } from '@/api/deliveries'
import type { LocalDeviceSkill } from '@/types/api'
import type { WorkspaceFileApi, WorkspaceTarget } from '@/types/workspace-files'
import type {
  ComposerCloudMentionCandidate,
  ComposerConversationMentionCandidate,
} from './composerMentionCandidates'
import { WORKBENCH_NEW_CHAT_FOCUS_EVENT } from '@/lib/workbenchComposerFocus'
import { ComposerTextarea } from './ComposerTextarea'

const nativeWorkspacePickerMocks = vi.hoisted(() => ({
  open: vi.fn(),
}))

const nativeClipboardPathMocks = vi.hoisted(() => ({
  resolve: vi.fn(),
}))

vi.mock('@/lib/native-workspace-path-picker', () => ({
  canOpenNativeWorkspacePathPicker: () => true,
  openNativeWorkspacePathPicker: nativeWorkspacePickerMocks.open,
}))

vi.mock('@/lib/workspace-path-transfer', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/workspace-path-transfer')>()),
  resolveDataTransferWorkspacePaths: nativeClipboardPathMocks.resolve,
}))

const GMAIL_SKILL: LocalDeviceSkill = {
  name: 'gmail',
  description: 'Manage Gmail',
  path: '/tmp/gmail/SKILL.md',
  source: 'codex',
}
const GMAIL_REFERENCE = '[$gmail](/tmp/gmail/SKILL.md)'

const WEBSITE_PROJECT: CloudProject = {
  id: '7',
  public_id: 'pub-7',
  project_key: 'GW',
  name: '官网改版',
  description: '官网改版协作空间',
  created_by_user_id: 1,
  status: 'active',
  version: 1,
  created_at: '2026-07-01T00:00:00Z',
  updated_at: '2026-07-01T00:00:00Z',
}
const MOBILE_PROJECT: CloudProject = {
  ...WEBSITE_PROJECT,
  id: '9',
  public_id: 'pub-9',
  project_key: 'MB',
  name: '移动端重构',
  description: '',
}

function cloudProjectCandidate(project: CloudProject): ComposerCloudMentionCandidate {
  return {
    kind: 'cloud',
    key: `cloud-project-space:${project.id}`,
    title: project.name,
    description: project.description || project.project_key,
    metaLabel: '云空间',
    testId: `cloud-project-space-${project.id}`,
    enabled: true,
    reference: `[$项目空间:${project.name}](cloud://projects/${project.id})`,
    searchAliases: [project.name, project.project_key, '项目空间', 'project space'],
    project,
  }
}

describe('ComposerTextarea', () => {
  const defaultLanguage = i18n.language
  const localized = test.each(['zh-CN', 'en'])
  afterEach(async () => {
    if (i18n.language !== defaultLanguage) await i18n.changeLanguage(defaultLanguage)
  })

  beforeEach(() => {
    nativeWorkspacePickerMocks.open.mockReset()
    nativeWorkspacePickerMocks.open.mockResolvedValue([])
    nativeClipboardPathMocks.resolve.mockReset()
    nativeClipboardPathMocks.resolve.mockResolvedValue({
      attachmentFiles: [],
      referenceEntries: [],
    })
  })

  test('places the caret at the end when returning to a restored new-chat draft', async () => {
    const textareaRef = createRef<HTMLElement>()
    const value = 'restored draft'

    render(
      <ComposerTextarea
        value={value}
        onChange={vi.fn()}
        onSubmit={vi.fn()}
        canSend
        placeholder="Message"
        rows={2}
        textareaRef={textareaRef}
        className="min-h-12"
      />
    )

    const editor = screen.getByTestId('chat-message-input')
    const textNode = editor.querySelector('p')?.firstChild
    expect(textNode).not.toBeNull()
    act(() => {
      const range = document.createRange()
      range.setStart(textNode!, 0)
      range.collapse(true)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      window.dispatchEvent(new Event(WORKBENCH_NEW_CHAT_FOCUS_EVENT))
    })

    await waitFor(() => {
      expect(editor).toHaveFocus()
      expect(window.getSelection()?.anchorOffset).toBe(value.length)
    })
  })

  test('uses the interrupt send mode for Command-Shift-Enter', () => {
    const textareaRef = createRef<HTMLElement>()
    const onSubmit = vi.fn()

    render(
      <ComposerTextarea
        value="Stop and do this now"
        onChange={vi.fn()}
        onSubmit={onSubmit}
        canSend
        placeholder="Message"
        rows={2}
        textareaRef={textareaRef}
        className="min-h-12"
      />
    )

    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = 'Stop and do this now'
      editor.focus()
    })
    fireEvent.keyDown(editor, {
      key: 'Enter',
      code: 'Enter',
      metaKey: true,
      shiftKey: true,
    })

    expect(onSubmit).toHaveBeenCalledWith('Stop and do this now', {
      interruptWhenBusy: true,
    })
  })

  test('consumes the Enter that selects a skill without adding a line break', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onChange = vi.fn()
    const onOpenSkillFile = vi.fn()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={nextValue => {
            onChange(nextValue)
            setValue(nextValue)
          }}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          onOpenSkillFile={onOpenSkillFile}
          onListLocalSkills={async () => [GMAIL_SKILL]}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }

    act(() => {
      editor.value = '$gmail'
      editor.focus()
    })
    await screen.findByTestId('local-skill-option-gmail')

    expect(
      fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', keyCode: 13, charCode: 13 })
    ).toBe(false)

    await waitFor(() => expect(editor.value).toBe(`${GMAIL_REFERENCE} `))
    expect(editor.value).not.toContain('\n')
    expect(onChange).toHaveBeenLastCalledWith(`${GMAIL_REFERENCE} `)

    fireEvent.mouseDown(screen.getByTestId('local-skill-chip-gmail'), { button: 0 })
    expect(onOpenSkillFile).toHaveBeenCalledWith('/tmp/gmail/SKILL.md')
  })

  test('inserts an authorized cloud reference from the @ menu', async () => {
    const textareaRef = createRef<HTMLElement>()
    const reference = '[$design.md](cloud://projects/11/files/42)'
    const cloudCandidate: ComposerCloudMentionCandidate = {
      kind: 'cloud',
      key: 'cloud-file:42',
      title: 'design.md',
      description: 'docs/design.md',
      metaLabel: '云空间',
      testId: 'cloud-file-42',
      enabled: true,
      reference,
      searchAliases: ['docs/design.md'],
    }

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          cloudMentionCandidates={[cloudCandidate]}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@design'
      editor.focus()
    })

    fireEvent.click(await screen.findByTestId('cloud-reference-option-cloud-file-42'))
    await waitFor(() => expect(editor.value).toBe(`${reference} `))
  })

  test('keeps cloud references out of the root menu and filters them by query', async () => {
    const textareaRef = createRef<HTMLElement>()
    const cloudCandidates: ComposerCloudMentionCandidate[] = [
      {
        kind: 'cloud',
        key: 'cloud-project:11',
        title: '云空间',
        description: '当前云项目的共享内容',
        metaLabel: '云空间',
        testId: 'cloud-project-11',
        enabled: true,
        reference: '[$云空间](cloud://projects/11)',
        searchAliases: ['cloud'],
      },
      {
        kind: 'cloud',
        key: 'cloud-file:42',
        title: 'README.md',
        description: 'README.md',
        metaLabel: '云空间',
        testId: 'cloud-file-42',
        enabled: true,
        reference: '[$README.md](cloud://projects/11/files/42)',
        searchAliases: ['README.md'],
      },
    ]

    render(
      <ComposerTextarea
        value=""
        onChange={vi.fn()}
        onSubmit={vi.fn()}
        canSend={false}
        placeholder="Message"
        rows={2}
        textareaRef={textareaRef}
        className="min-h-12"
        cloudMentionCandidates={cloudCandidates}
      />
    )
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@'
      editor.focus()
    })

    // Cloud candidates stay out of the root menu; there is no drill entry.
    await screen.findByTestId('mention-files-action')
    expect(screen.queryByTestId('mention-cloud-space')).toBeNull()
    expect(screen.queryByText('README.md')).not.toBeInTheDocument()

    // They surface through plain query filtering instead.
    act(() => {
      editor.value = '@README'
    })
    expect(await screen.findByTestId('cloud-reference-option-cloud-file-42')).toBeInTheDocument()
    expect(screen.getByTestId('local-skill-source-cloud-file-42')).toBeInTheDocument()
  })

  test('a highlighted inline model command takes Enter without submitting the preceding draft', async () => {
    const onSubmit = vi.fn()
    const textareaRef = createRef<HTMLElement>()
    function Harness() {
      const [value, setValue] = useState('')
      return <ComposerTextarea value={value} onChange={setValue} onSubmit={onSubmit} canSend
        placeholder="Message" rows={2} className="min-h-12" textareaRef={textareaRef}
        models={[{ name: 'test-model', type: 'runtime' }]} onSelectModel={vi.fn()} />
    }
    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = 'Please keep this draft\n/model'
      editor.focus()
    })
    expect(await screen.findByTestId('slash-command-option-model')).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(await screen.findByTestId('slash-model-menu')).toBeVisible()
    expect(editor.value.trim()).toBe('Please keep this draft')
  })

  test.each(['/', '/pl'])('does not activate an implicit first choice or send an inline %s on Enter', async command => {
    const onSubmit = vi.fn()
    const onSetPlanMode = vi.fn()
    const textareaRef = createRef<HTMLElement>()
    function Harness() {
      const [value, setValue] = useState('')
      return <ComposerTextarea value={value} onChange={setValue} onSubmit={onSubmit} canSend
        placeholder="Message" rows={2} className="min-h-12" textareaRef={textareaRef}
        onSetPlanMode={onSetPlanMode} />
    }
    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    const draft = 'Keep this draft\n' + command
    act(() => {
      editor.value = draft
      editor.focus()
    })
    await screen.findByTestId('slash-command-option-plan')
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    fireEvent.keyUp(editor, { key: 'Enter', code: 'Enter' })
    expect(onSetPlanMode).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(editor.value).toBe(draft)
    expect(await screen.findByTestId('composer-slash-command-error')).toBeVisible()
    fireEvent.keyDown(editor, { key: 'Tab', code: 'Tab' })
    expect(onSetPlanMode).toHaveBeenCalledTimes(1)
    expect(editor.value.trim()).toBe('Keep this draft')
  })

  test('selects an entire workspace file name with spaces and never consumes subsequent lines', async () => {
    const searchWorkspaceEntries = vi.fn().mockResolvedValue({
      files: [{ root: '/work', path: '验收 记录.md', fileName: '验收 记录.md',
        matchType: 'file', score: 100, indices: [] }],
    })
    const textareaRef = createRef<HTMLElement>()
    const api = { listWorkspaceEntries: vi.fn(), searchWorkspaceEntries, readWorkspaceTextFile: vi.fn() }
    function Harness() {
      const [value, setValue] = useState('')
      return <ComposerTextarea value={value} onChange={setValue} onSubmit={vi.fn()} canSend
        placeholder="Message" rows={2} className="min-h-12" textareaRef={textareaRef}
        workspaceTarget={{ deviceId: 'host', path: '/work', source: 'project' }}
        workspaceFileApi={api} />
    }
    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '请看 @验收 记录.md'
      editor.focus()
    })
    const found = await screen.findByTestId('workspace-mention-option-0')
    expect(searchWorkspaceEntries).toHaveBeenCalledWith('host', '/work', '验收 记录.md', expect.any(String))
    fireEvent.click(found)
    expect(editor.querySelector('[data-composer-path]')).toHaveAttribute('data-composer-path', '/work/验收 记录.md')
    expect(editor.value).toMatch(/^请看 /)
    act(() => { editor.value = '请看 @验收\n另一行' })
    expect(screen.queryByTestId('workspace-mention-option-0')).not.toBeInTheDocument()
    expect(screen.queryByTestId('local-skill-autocomplete')).not.toBeInTheDocument()
  })

  test('searches the active workspace for an @ token and inserts the relative path', async () => {
    const textareaRef = createRef<HTMLElement>()
    const searchWorkspaceEntries = vi.fn().mockResolvedValue({
      files: [
        {
          root: '/workspace/project',
          path: 'src/auth.ts',
          fileName: 'auth.ts',
          matchType: 'file',
          score: 100,
          indices: [4, 5, 6, 7],
        },
      ],
    })
    const workspaceTarget: WorkspaceTarget = {
      deviceId: 'local-device',
      path: '/workspace/project',
      source: 'project',
    }

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          workspaceTarget={workspaceTarget}
          workspaceFileApi={{
            listWorkspaceEntries: vi.fn(),
            searchWorkspaceEntries,
            readWorkspaceTextFile: vi.fn(),
          }}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@auth'
      editor.focus()
    })

    await screen.findByTestId('workspace-mention-option-0')
    expect(searchWorkspaceEntries).toHaveBeenCalledWith(
      'local-device',
      '/workspace/project',
      'auth',
      expect.any(String)
    )
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    await waitFor(() => {
      expect(editor.value).toContain('[$auth.ts](file://')
      expect(screen.getByTestId('composer-path-chip-auth-ts')).toHaveAttribute(
        'data-composer-path',
        '/workspace/project/src/auth.ts'
      )
      expect(screen.getByTestId('composer-path-chip-auth-ts')).toHaveTextContent('auth.ts')
    })
  })

  test('shows the complete @ action menu and invokes goal and plan actions', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onSetGoal = vi.fn()
    const onSetPlanMode = vi.fn()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          onListLocalSkills={async () => [GMAIL_SKILL]}
          onSetGoal={onSetGoal}
          onSetPlanMode={onSetPlanMode}
        />
      )
    }

    const view = render(<Harness />)
    let editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@'
      editor.focus()
    })

    expect(await screen.findByTestId('mention-files-action')).toBeEnabled()
    expect(screen.getByTestId('mention-goal-action')).toBeInTheDocument()
    expect(screen.getByTestId('mention-plan-action')).toBeInTheDocument()
    expect(await screen.findByTestId('local-skill-option-gmail')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('mention-goal-action'))
    expect(onSetGoal).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.queryByTestId('mention-plan-action')).not.toBeInTheDocument())

    // Use a fresh editor for the second independent action. Reopening the same
    // async mention menu can race with the previous menu's dismissal under load.
    view.unmount()
    render(<Harness />)
    editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@'
      editor.focus()
    })
    fireEvent.click(await screen.findByTestId('mention-plan-action'))
    await waitFor(() => expect(onSetPlanMode).toHaveBeenCalledOnce())
  })

  test('executes the app-server-backed TUI slash subset instead of submitting command text', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onSetGoal = vi.fn()
    const onCompactContext = vi.fn()
    const onSubmit = vi.fn()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={onSubmit}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          onSetGoal={onSetGoal}
          onCompactContext={onCompactContext}
        />
      )
    }

    const view = render(<Harness />)
    let editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '/goal-p'
      editor.focus()
    })

    expect(await screen.findByTestId('slash-command-option-goal-pro')).toHaveTextContent(
      '/goal-pro'
    )
    fireEvent.click(screen.getByTestId('slash-command-option-goal-pro'))
    expect(onSetGoal).toHaveBeenCalledWith('strict')
    expect(onSubmit).not.toHaveBeenCalled()

    view.unmount()
    render(<Harness />)
    editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '/comp'
      editor.focus()
    })
    fireEvent.click(await screen.findByTestId('slash-command-option-compact'))
    expect(onCompactContext).toHaveBeenCalledOnce()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  test('offers goal commands without advertising the legacy ultgoal mode', async () => {
    const textareaRef = createRef<HTMLElement>()
    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          onSetGoal={vi.fn()}
        />
      )
    }
    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '/'
      editor.focus()
    })
    expect(await screen.findByTestId('slash-command-option-goal')).toBeInTheDocument()
    expect(screen.getByTestId('slash-command-option-goal-pro')).toBeInTheDocument()
    expect(screen.queryByTestId('slash-command-option-ultgoal')).not.toBeInTheDocument()
  })

  localized('blocks empty and unknown slash input while preserving absolute paths (%s)', async locale => {
    await i18n.changeLanguage(locale)
    const textareaRef = createRef<HTMLElement>()
    const onSubmit = vi.fn()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={onSubmit}
          canSend
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          onSetGoal={vi.fn()}
        />
      )
    }

    const view = render(<Harness />)
    let editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '/'
      editor.focus()
    })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(await screen.findByTestId('composer-slash-command-error')).toHaveTextContent(
      locale === 'en' ? 'Enter a slash command name' : '请输入命令名称'
    )

    view.unmount()
    render(<Harness />)
    editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '/unknown'
      editor.focus()
    })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(await screen.findByTestId('composer-slash-command-error')).toHaveTextContent('/unknown')

    act(() => {
      editor.value = '/data/project'
    })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(onSubmit).toHaveBeenLastCalledWith('/data/project', undefined)
  })

  localized('Tab chooses a prefix and Enter activates an exact goal command with its arguments (%s)', async locale => {
    await i18n.changeLanguage(locale)
    const textareaRef = createRef<HTMLElement>()
    const onSetGoal = vi.fn()
    const onSubmit = vi.fn()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={onSubmit}
          canSend
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          onSetGoal={onSetGoal}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '/goa'
      editor.focus()
    })
    await screen.findByTestId('slash-command-option-goal')
    expect(screen.getByTestId('slash-command-option-goal')).toHaveTextContent('Tab')
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(editor.value).toBe('/goa')
    expect(onSetGoal).not.toHaveBeenCalled()
    expect(screen.getByTestId('composer-slash-command-error')).toHaveTextContent(
      locale === 'en' ? 'Press Tab to activate the slash command' : '按 Tab 执行所选命令'
    )
    fireEvent.keyDown(editor, { key: 'Tab', code: 'Tab' })
    await waitFor(() => expect(editor.value).toBe(''))
    expect(onSetGoal).toHaveBeenCalledWith('standard')
    onSetGoal.mockClear()
    expect(onSubmit).not.toHaveBeenCalled()

    act(() => {
      editor.value = '/goal 修复并验证'
    })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(editor.value).toBe('修复并验证'))
    expect(onSetGoal).toHaveBeenCalledExactlyOnceWith('standard')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  test.each(['plan', 'unplan', 'goal-pro', 'orchestrate', 'moa', 'moa-plan', 'compact', 'model', 'gmail'])(
    '/%s activates on exact Enter and preserves modified Tab and IME',
    async name => {
      const onAction = vi.fn()
      const onSubmit = vi.fn()
      const textareaRef = createRef<HTMLElement>()
      const listSkills = vi.fn().mockResolvedValue([GMAIL_SKILL])
      function Harness() {
        const [value, setValue] = useState('')
        return (
          <ComposerTextarea
            value={value}
            onChange={setValue}
            onSubmit={onSubmit}
            canSend
            placeholder="Message"
            rows={2}
            textareaRef={textareaRef}
            className="min-h-12"
            planModeActive={name === 'unplan'}
            onSetPlanMode={onAction}
            onClearPlanMode={onAction}
            onSetGoal={onAction}
            executionModes={{ canSelectOrchestrate: true, onSelect: onAction }}
            onCompactContext={onAction}
            models={[{ name: 'test-model', type: 'runtime' }]}
            onSelectModel={onAction}
            onListLocalSkills={listSkills}
          />
        )
      }
      render(<Harness />)
      const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
      act(() => {
        editor.value = `/${name}`
        editor.focus()
      })
      await screen.findByTestId(`slash-command-option-${name === 'gmail' ? 'skill-gmail' : name}`)
      fireEvent.keyDown(editor, { key: 'Tab', code: 'Tab', shiftKey: true })
      fireEvent.keyDown(editor, { key: 'Tab', code: 'Tab', isComposing: true, keyCode: 229 })
      fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', isComposing: true, keyCode: 229 })
      expect(editor.value).toBe(`/${name}`)
      expect(onAction).not.toHaveBeenCalled()
      expect(onSubmit).not.toHaveBeenCalled()
      fireEvent.keyUp(editor, { key: 'Enter', code: 'Enter' })
      fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
      if (name === 'model') {
        const search = await screen.findByTestId('slash-model-search-input')
        fireEvent.keyDown(search, { key: 'Enter', code: 'Enter' })
        expect(onAction).not.toHaveBeenCalled()
        fireEvent.keyDown(search, { key: 'Tab', code: 'Tab', shiftKey: true })
        fireEvent.keyDown(search, { key: 'Tab', code: 'Tab', isComposing: true, keyCode: 229 })
        expect(onAction).not.toHaveBeenCalled()
        fireEvent.keyDown(search, { key: 'Tab', code: 'Tab' })
        expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ name: 'test-model' }))
      } else if (name === 'gmail') {
        await waitFor(() => expect(editor.value).toBe(`${GMAIL_REFERENCE} `))
      } else {
        expect(onAction).toHaveBeenCalledOnce()
        expect(editor.value).toBe('')
      }
      expect(onSubmit).not.toHaveBeenCalled()
    }
  )

  test('retains skill arguments after an exact typed shortcut', async () => {
    const ref = createRef<HTMLElement>()
    const onSubmit = vi.fn()
    const listSkills = vi.fn().mockResolvedValue([GMAIL_SKILL])
    function Harness() {
      const [value, setValue] = useState('')
      return <ComposerTextarea value={value} onChange={setValue} onSubmit={onSubmit} canSend
        placeholder="Message" rows={2} textareaRef={ref} className="min-h-12"
        onListLocalSkills={listSkills} />
    }
    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => { editor.value = '/gmail'; editor.focus() })
    await screen.findByTestId('slash-command-option-skill-gmail')
    act(() => { editor.value = '/gmail 写一封草稿' })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(editor.value).toBe(`${GMAIL_REFERENCE} 写一封草稿`)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  localized('dispatches multiline /learn only when the active composer allows it (%s)', async locale => {
    await i18n.changeLanguage(locale)
    const ref = createRef<HTMLElement>()
    const onSubmit = vi.fn()
    const prompt = vi.fn((args: string) => `Learn from ${args}`)
    function Harness({ allowsLearn }: { allowsLearn: boolean }) {
      const [value, setValue] = useState('')
      return <ComposerTextarea value={value} onChange={setValue} onSubmit={onSubmit} canSend
        placeholder="Message" rows={2} textareaRef={ref} className="min-h-12"
        slashActions={allowsLearn ? [{ id: 'learn', title: '/learn', testId: 'learn', Icon: () => null,
          acceptsArguments: true, prompt }] : []} />
    }
    const { rerender } = render(<Harness allowsLearn />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => { editor.value = '/learn first source\nsecond source'; editor.focus() })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('Learn from first source\nsecond source')
    rerender(<Harness allowsLearn={false} />)
    onSubmit.mockClear()
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(await screen.findByTestId('composer-slash-command-error')).toHaveTextContent(
      locale === 'en' ? '/learn is unavailable on the current target.' : '/learn 在当前目标不可用。'
    )
    expect(onSubmit).not.toHaveBeenCalled()
  })

  localized('shows authoritative context usage through the /ctx alias (%s)', async locale => {
    await i18n.changeLanguage(locale)
    const ref = createRef<HTMLElement>()
    const onSubmit = vi.fn()
    const usage = {
      totalTokens: 128, inputTokens: 128, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
    }
    function Harness() {
      const [value, setValue] = useState('')
      return <ComposerTextarea value={value} onChange={setValue} onSubmit={onSubmit} canSend
        placeholder="Message" rows={2} textareaRef={ref} className="min-h-12"
        contextUsage={{ modelContextWindow: 512, last: usage, total: usage }} />
    }
    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => { editor.value = '/ctx'; editor.focus() })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(await screen.findByTestId('composer-slash-command-status')).toHaveTextContent(
      locale === 'en' ? 'The current context uses 128 of 512 tokens.' : '当前上下文已使用 128 个 token，上限为 512。'
    )
    expect(onSubmit).not.toHaveBeenCalled()
    // Command output is transient: it fades and disappears by itself.
    await waitFor(
      () => expect(screen.queryByTestId('composer-slash-command-status')).not.toBeInTheDocument(),
      { timeout: 7000 }
    )
  }, 15_000)

  test('runs argument commands once and preserves newer edits while awaiting the result', async () => {
    const ref = createRef<HTMLElement>()
    const onSubmit = vi.fn()
    let finish!: () => void
    const run = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    function Harness() {
      const [value, setValue] = useState('')
      return <ComposerTextarea value={value} onChange={setValue} onSubmit={onSubmit} canSend
        placeholder="Message" rows={2} textareaRef={ref} className="min-h-12"
        slashActions={[{ id: 'rename', title: '/rename', testId: 'rename', Icon: () => null,
          acceptsArguments: true, requiresArguments: true, run }]} />
    }
    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => { editor.value = '/rename 这次整理结果'; editor.focus() })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(run).toHaveBeenCalledExactlyOnceWith('这次整理结果', expect.any(Function)))
    act(() => { editor.value = '新输入' })
    await act(async () => { finish() })
    expect(editor.value).toBe('新输入')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  test('Escape keeps the slash menu closed through the matching keyup', async () => {
    const textareaRef = createRef<HTMLElement>()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          onSetGoal={vi.fn()}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '/goa'
      editor.focus()
    })
    await screen.findByTestId('slash-command-menu')
    fireEvent.keyDown(editor, { key: 'Escape', code: 'Escape' })
    fireEvent.keyUp(editor, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('slash-command-menu')).not.toBeInTheDocument())
  })

  test('adds a selected folder as an atomic composer reference', async () => {
    const textareaRef = createRef<HTMLElement>()
    const workspaceTarget: WorkspaceTarget = {
      deviceId: 'remote-device',
      path: '/workspace/project',
      source: 'project',
      workspaceSource: 'local',
    }
    const workspaceFileApi: WorkspaceFileApi = {
      listWorkspaceEntries: vi.fn(),
      searchWorkspaceEntries: vi.fn(),
      readWorkspaceTextFile: vi.fn(),
    }
    nativeWorkspacePickerMocks.open.mockResolvedValue([
      {
        path: '/workspace/project/frontend',
        isDirectory: true,
      },
    ])

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          workspaceTarget={workspaceTarget}
          workspaceFileApi={workspaceFileApi}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@'
      editor.focus()
    })
    fireEvent.click(await screen.findByTestId('mention-files-action'))

    await waitFor(() => {
      expect(nativeWorkspacePickerMocks.open).toHaveBeenCalledWith('/workspace/project')
      expect(editor.value).toContain('[$frontend](folder://')
      expect(screen.getByTestId('composer-path-chip-frontend')).toHaveAttribute(
        'data-composer-path-kind',
        'folder'
      )
      expect(screen.getByTestId('composer-path-chip-frontend')).toHaveTextContent('frontend')
    })
  })

  test('pastes local files and folders as path references without uploading them', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onPasteFiles = vi.fn()
    const workspaceTarget: WorkspaceTarget = {
      deviceId: 'local-device',
      path: '/workspace/project',
      source: 'project',
      workspaceSource: 'local',
    }
    nativeClipboardPathMocks.resolve.mockResolvedValue({
      attachmentFiles: [],
      referenceEntries: [
        { path: '/workspace/project/frontend', isDirectory: true },
        { path: '/workspace/project/README.md', isDirectory: false },
      ],
    })

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          workspaceTarget={workspaceTarget}
          onPasteFiles={onPasteFiles}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input')
    const folder = new File([], 'frontend')
    const file = new File(['# Project'], 'README.md', { type: 'text/markdown' })
    const pasteEvent = new Event('paste', {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        files: [folder, file],
        items: [
          {
            kind: 'file',
            getAsFile: () => folder,
            webkitGetAsEntry: () => ({ isDirectory: true }),
          },
          {
            kind: 'file',
            getAsFile: () => file,
            webkitGetAsEntry: () => ({ isDirectory: false }),
          },
        ],
        getData: () => '',
      },
    })
    fireEvent(editor, pasteEvent)

    await waitFor(() => {
      expect(screen.getByTestId('composer-path-chip-frontend')).toHaveAttribute(
        'data-composer-path-kind',
        'folder'
      )
      expect(screen.getByTestId('composer-path-chip-README-md')).toHaveAttribute(
        'data-composer-path-kind',
        'file'
      )
    })
    expect(nativeClipboardPathMocks.resolve).toHaveBeenCalledOnce()
    expect(onPasteFiles).not.toHaveBeenCalled()
  })

  test('keeps pasted images on the attachment path', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onPasteFiles = vi.fn()
    const image = new File(['image'], 'preview.png', { type: 'image/png' })
    nativeClipboardPathMocks.resolve.mockResolvedValue({
      attachmentFiles: [image],
      referenceEntries: [],
    })

    render(
      <ComposerTextarea
        value=""
        onChange={vi.fn()}
        onSubmit={vi.fn()}
        canSend={false}
        placeholder="Message"
        rows={2}
        textareaRef={textareaRef}
        className="min-h-12"
        onPasteFiles={onPasteFiles}
      />
    )
    const editor = screen.getByTestId('chat-message-input')
    const pasteEvent = new Event('paste', {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        files: [image],
        items: [
          {
            kind: 'file',
            getAsFile: () => image,
            webkitGetAsEntry: () => ({ isDirectory: false }),
          },
        ],
        getData: () => '',
      },
    })
    fireEvent(editor, pasteEvent)

    await waitFor(() => expect(onPasteFiles).toHaveBeenCalledWith([image]))
    expect(screen.queryByTestId('composer-path-chip-preview-png')).not.toBeInTheDocument()
  })

  test('drops local files and folders as path references without uploading them', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onPasteFiles = vi.fn()
    const workspaceTarget: WorkspaceTarget = {
      deviceId: 'local-device',
      path: '/workspace/project',
      source: 'project',
      workspaceSource: 'local',
    }
    nativeClipboardPathMocks.resolve.mockResolvedValue({
      attachmentFiles: [],
      referenceEntries: [
        { path: '/workspace/project/frontend', isDirectory: true },
        { path: '/workspace/project/README.md', isDirectory: false },
      ],
    })

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          workspaceTarget={workspaceTarget}
          onPasteFiles={onPasteFiles}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input')
    const folder = new File([], 'frontend')
    const file = new File(['# Project'], 'README.md', { type: 'text/markdown' })
    const dropEvent = new Event('drop', {
      bubbles: true,
      cancelable: true,
    }) as DragEvent
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: {
        files: [folder, file],
        items: [],
        types: ['Files'],
        getData: () => '',
      },
    })
    fireEvent(editor, dropEvent)

    await waitFor(() => {
      expect(screen.getByTestId('composer-path-chip-frontend')).toHaveAttribute(
        'data-composer-path-kind',
        'folder'
      )
      expect(screen.getByTestId('composer-path-chip-README-md')).toHaveAttribute(
        'data-composer-path-kind',
        'file'
      )
    })
    expect(nativeClipboardPathMocks.resolve).toHaveBeenCalledOnce()
    expect(onPasteFiles).not.toHaveBeenCalled()
  })

  test('shows the cloud space entries in the @ menu when cloud is enabled', async () => {
    const textareaRef = createRef<HTMLElement>()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          cloudSpaceEnabled
          cloudProjectCandidates={[cloudProjectCandidate(WEBSITE_PROJECT)]}
          onSelectCloudProject={vi.fn()}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@'
      editor.focus()
    })

    expect(await screen.findByTestId('mention-cloud-space-direct-action')).toHaveTextContent(
      '项目空间'
    )
    expect(screen.getByTestId('mention-cloud-projects-action')).toHaveTextContent('项目空间列表')
    expect(screen.queryByTestId('mention-cloud-create-action')).toBeNull()
    expect(screen.queryByTestId('mention-cloud-space')).toBeNull()
  })

  test('hides the cloud space entries when cloud is disabled', async () => {
    const textareaRef = createRef<HTMLElement>()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          cloudProjectCandidates={[cloudProjectCandidate(WEBSITE_PROJECT)]}
          onSelectCloudProject={vi.fn()}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@'
      editor.focus()
    })

    await screen.findByTestId('mention-files-action')
    expect(screen.queryByTestId('mention-cloud-space-direct-action')).toBeNull()
    expect(screen.queryByTestId('mention-cloud-projects-action')).toBeNull()
  })

  test('inserts the generic cloud space chip from the direct row', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onSelectCloudProject = vi.fn()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          cloudSpaceEnabled
          cloudProjectCandidates={[cloudProjectCandidate(WEBSITE_PROJECT)]}
          onSelectCloudProject={onSelectCloudProject}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@'
      editor.focus()
    })

    fireEvent.click(await screen.findByTestId('mention-cloud-space-direct-action'))
    await waitFor(() => expect(editor.value).toBe('[$项目空间](cloud://projects) '))
    // The generic reference never binds a project.
    expect(onSelectCloudProject).not.toHaveBeenCalled()
  })

  test('drills into cloud project spaces and binds the selected project', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onSelectCloudProject = vi.fn()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          cloudSpaceEnabled
          cloudProjectCandidates={[
            cloudProjectCandidate(WEBSITE_PROJECT),
            cloudProjectCandidate(MOBILE_PROJECT),
          ]}
          onSelectCloudProject={onSelectCloudProject}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@'
      editor.focus()
    })

    fireEvent.click(await screen.findByTestId('mention-cloud-projects-action'))
    expect(await screen.findByTestId('mention-cloud-back-action')).toBeInTheDocument()
    expect(screen.getByTestId('cloud-reference-option-cloud-project-space-7')).toBeInTheDocument()
    expect(screen.getByTestId('cloud-reference-option-cloud-project-space-9')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('cloud-reference-option-cloud-project-space-7'))
    await waitFor(() => expect(editor.value).toBe('[$项目空间:官网改版](cloud://projects/7) '))
    expect(onSelectCloudProject).toHaveBeenCalledWith(WEBSITE_PROJECT)
  })

  test('filters cloud project spaces with the @项目空间: colon syntax', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onSelectCloudProject = vi.fn()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          cloudSpaceEnabled
          cloudProjectCandidates={[
            cloudProjectCandidate(WEBSITE_PROJECT),
            cloudProjectCandidate(MOBILE_PROJECT),
          ]}
          onSelectCloudProject={onSelectCloudProject}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@项目空间:官'
      editor.focus()
    })

    // The direct row stays pinned above the filtered project candidates.
    expect(await screen.findByTestId('mention-cloud-space-direct-action')).toBeInTheDocument()
    expect(await screen.findByTestId('cloud-reference-option-cloud-project-space-7'))
    expect(screen.queryByTestId('cloud-reference-option-cloud-project-space-9')).toBeNull()

    fireEvent.click(screen.getByTestId('cloud-reference-option-cloud-project-space-7'))
    await waitFor(() => expect(editor.value).toBe('[$项目空间:官网改版](cloud://projects/7) '))
    expect(onSelectCloudProject).toHaveBeenCalledWith(WEBSITE_PROJECT)
  })

  test('keeps the direct row in the typed scope when no project matches', async () => {
    const textareaRef = createRef<HTMLElement>()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          cloudSpaceEnabled
          cloudProjectCandidates={[cloudProjectCandidate(WEBSITE_PROJECT)]}
          onSelectCloudProject={vi.fn()}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@项目空间 新建项目'
      editor.focus()
    })

    // The menu stays open across whitespace inside the scope; the phrase
    // matches no project, so only the direct row remains (no create action).
    expect(await screen.findByTestId('mention-cloud-space-direct-action')).toBeInTheDocument()
    expect(screen.queryByTestId('cloud-reference-option-cloud-project-space-7')).toBeNull()
    expect(screen.queryByTestId('mention-cloud-create-action')).toBeNull()

    fireEvent.click(screen.getByTestId('mention-cloud-space-direct-action'))
    await waitFor(() => expect(editor.value).toBe('[$项目空间](cloud://projects) '))
  })

  test('filters cloud project spaces with the typed scope @项目空间 keyword', async () => {
    const textareaRef = createRef<HTMLElement>()
    const onSelectCloudProject = vi.fn()

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          cloudSpaceEnabled
          cloudProjectCandidates={[
            cloudProjectCandidate(WEBSITE_PROJECT),
            cloudProjectCandidate(MOBILE_PROJECT),
          ]}
          onSelectCloudProject={onSelectCloudProject}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@项目空间 官'
      editor.focus()
    })

    expect(await screen.findByTestId('cloud-reference-option-cloud-project-space-7'))
    expect(screen.queryByTestId('cloud-reference-option-cloud-project-space-9')).toBeNull()

    fireEvent.click(screen.getByTestId('cloud-reference-option-cloud-project-space-7'))
    await waitFor(() => expect(editor.value).toBe('[$项目空间:官网改版](cloud://projects/7) '))
    expect(onSelectCloudProject).toHaveBeenCalledWith(WEBSITE_PROJECT)
  })

  test('filters bound cloud space candidates inline with todo status badges', async () => {
    const textareaRef = createRef<HTMLElement>()
    const cloudCandidates: ComposerCloudMentionCandidate[] = [
      {
        kind: 'cloud',
        key: 'cloud-project:11',
        title: '整个空间',
        description: '共享文件 + 看板全部内容',
        metaLabel: '云空间',
        testId: 'cloud-project-11',
        enabled: true,
        reference: '[$整个空间](cloud://projects/11)',
        searchAliases: ['cloud'],
      },
      {
        kind: 'cloud',
        key: 'cloud-todo:WEG-18',
        title: 'WEG-18',
        description: '接入新版登录页',
        metaLabel: '云空间',
        testId: 'cloud-todo-WEG-18',
        enabled: true,
        reference: '[$任务:WEG-18](cloud://projects/11/todos/WEG-18)',
        searchAliases: ['接入新版登录页'],
        statusLabel: '进行中',
      },
      {
        kind: 'cloud',
        key: 'cloud-file:42',
        title: 'README.md',
        description: 'README.md',
        metaLabel: '云空间',
        testId: 'cloud-file-42',
        enabled: true,
        reference: '[$README.md](cloud://projects/11/files/42)',
        searchAliases: ['README.md'],
      },
    ]

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          cloudMentionCandidates={cloudCandidates}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@'
      editor.focus()
    })

    // The bound-space drill entry is gone from the root menu.
    expect(screen.queryByTestId('mention-cloud-space')).toBeNull()

    // Typing a query filters the bound space candidates inline instead.
    act(() => {
      editor.value = '@WEG'
    })

    const todoRow = await screen.findByTestId('cloud-reference-option-cloud-todo-WEG-18')
    expect(todoRow).toHaveTextContent('接入新版登录页')
    expect(screen.getByTestId('cloud-reference-status-cloud-todo-WEG-18')).toHaveTextContent(
      '进行中'
    )

    fireEvent.click(todoRow)
    await waitFor(() =>
      expect(editor.value).toBe('[$任务:WEG-18](cloud://projects/11/todos/WEG-18) ')
    )
  })

  test.each(['kcoder', 'wework'])('inserts a %s conversation reference from the at-mention menu', async scheme => {
    const textareaRef = createRef<HTMLElement>()
    const reference =
      `[$修复登录流程](${scheme}-conversation://%7B%22deviceId%22%3A%22local-device%22%2C%22taskId%22%3A%22source-task%22%7D)`
    const conversationCandidates: ComposerConversationMentionCandidate[] = [
      {
        kind: 'conversation',
        key: 'conversation:local-device:source-task',
        title: '修复登录流程',
        description: 'Wegent',
        metaLabel: '会话',
        testId: 'local-device-source-task',
        enabled: true,
        reference,
        searchAliases: ['修复登录流程', 'Wegent'],
        conversation: {
          key: 'conversation:local-device:source-task',
          title: '修复登录流程',
          address: { deviceId: 'local-device', taskId: 'source-task' },
          reference,
          testId: 'local-device-source-task',
          projectName: 'Wegent',
        },
      },
    ]

    function Harness() {
      const [value, setValue] = useState('')
      return (
        <ComposerTextarea
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Message"
          rows={2}
          textareaRef={textareaRef}
          className="min-h-12"
          conversationMentionCandidates={conversationCandidates}
        />
      )
    }

    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = '@登录'
      editor.focus()
    })

    const option = await screen.findByTestId(
      'conversation-reference-option-local-device-source-task'
    )
    expect(option).toHaveTextContent('修复登录流程')
    fireEvent.click(option)

    await waitFor(() => expect(editor.value).toBe(`${reference} `))
    expect(editor.querySelector('[data-testid^="conversation-chip-"]')).toHaveTextContent(
      '修复登录流程'
    )
  })

  test('a Studio slash handler wins over the KCoder terminal entry with the same name', async () => {
    const ref = createRef<HTMLElement>()
    const onSubmit = vi.fn()
    const studio = vi.fn()
    const terminal = vi.fn()
    function Harness() {
      const [value, setValue] = useState('')
      return <ComposerTextarea value={value} onChange={setValue} onSubmit={onSubmit} canSend
        placeholder="Message" rows={2} textareaRef={ref} className="min-h-12"
        slashActions={[
          { id: 'btw', title: '/btw', testId: 'btw', Icon: () => null, acceptsArguments: true,
            insertOnSelect: true, run: studio },
          { id: 'workflow', title: '/workflow', testId: 'workflow', Icon: () => null,
            acceptsArguments: true, matchesArguments: args => !args, run: studio },
          { id: 'workflow', title: '/workflow', testId: 'workflow', Icon: () => null,
            group: 'Opens in the KCoder terminal', metaLabel: 'Terminal', acceptsArguments: true,
            insertOnSelect: true, run: terminal },
        ]} />
    }
    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => { editor.value = '/btw what changed?'; editor.focus() })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(studio).toHaveBeenCalledExactlyOnceWith('what changed?', expect.any(Function)))
    act(() => { editor.value = '/workflow run build' })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(terminal).toHaveBeenCalledExactlyOnceWith('run build', expect.any(Function)))
    expect(studio).toHaveBeenCalledTimes(1)
    expect(onSubmit).not.toHaveBeenCalled()
    act(() => { editor.value = '/' })
    const options = await screen.findAllByTestId('slash-command-option-workflow')
    expect(options).toHaveLength(1)
    expect(options[0]).not.toHaveTextContent('Terminal')
  })

  localized('REPL-only commands without a Studio handler report unavailable instead of running (%s)', async locale => {
    await i18n.changeLanguage(locale)
    const ref = createRef<HTMLElement>()
    const onSubmit = vi.fn()
    function Harness() {
      const [value, setValue] = useState('')
      return <ComposerTextarea value={value} onChange={setValue} onSubmit={onSubmit} canSend
        placeholder="Message" rows={2} textareaRef={ref} className="min-h-12" slashActions={[]} />
    }
    render(<Harness />)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => { editor.value = '/quit'; editor.focus() })
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
    expect(await screen.findByTestId('composer-slash-command-error'))
      .toHaveTextContent(locale === 'en' ? '/quit is unavailable on the current target.' : '/quit 在当前目标不可用。')
    expect(onSubmit).not.toHaveBeenCalled()
  })
})
