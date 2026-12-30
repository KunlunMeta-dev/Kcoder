import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import { readToolSelections, saveToolSelections } from '@/kcoder/toolSelections'
import { hookTargetScope } from '@/kcoder/gatewayHookConfiguration'
import { usePluginTargetScope } from '@/kcoder/usePluginTargetScope'
import { ToolSelectionsSettingsPage } from './ToolSelectionsSettingsPage'

const context = vi.hoisted(() => ({ target: 'local', key: 'local:account-a', valid: true, profile: 'original' }))
vi.mock('@/features/runtime-target/useRuntimeSettingsTargets', () => ({
  useRuntimeSettingsTargets: () => ({
    selectedServerId: context.target,
    selectedTarget: { id: context.target, transport: 'local', profile: context.profile },
    targets: [{ id: 'local' }, { id: 'remote' }],
    selectTarget: vi.fn(),
    loading: false,
    error: null,
  }),
}))
vi.mock('@/kcoder/usePluginTargetScope', () => ({
  usePluginTargetScope: vi.fn(),
}))
vi.mock('@/kcoder/toolSelections', async importOriginal => ({
  ...(await importOriginal<typeof import('@/kcoder/toolSelections')>()),
  readToolSelections: vi.fn(),
  saveToolSelections: vi.fn(),
}))

const editorOwner = () => ({ targetScope: hookTargetScope({ id: context.target, transport: 'local', profile: context.profile }) })
const editorRead = () => ({ ...editorOwner(), includeLoading: true })

function result(revision = 'one', allowed = ['HiddenTool']) {
  return {
    revision,
    modes: [
      { mode: 'kcoder' as const, editable: true, allowedTools: allowed },
      { mode: 'kworker' as const, editable: true, allowedTools: ['Read'] },
    ],
    tools: [
      {
        name: 'Read',
        ui: {
          displayName: 'Read file',
          description: 'Read file contents',
          icon: 'file' as const,
          group: 'files' as const,
        },
        available: true,
        supportedModes: ['kcoder' as const, 'kworker' as const],
        unavailableReason: null,
      },
    ],
    total: 1,
    truncated: false,
  }
}
beforeEach(async () => {
  vi.clearAllMocks()
  vi.mocked(usePluginTargetScope).mockImplementation(() => {
    const key = context.key
    return { key, isCurrent: () => context.valid && context.key === key }
  })
  context.target = 'local'
  context.key = 'local:account-a'
  context.valid = true
  context.profile = 'original'
  await i18n.changeLanguage('en')
  vi.mocked(readToolSelections).mockResolvedValue(result())
  vi.mocked(saveToolSelections).mockResolvedValue(result('two', ['HiddenTool', 'Read']))
})

test('the selected target supplies the live scope baseline without another directory read', async () => {
  const actual = await vi.importActual<typeof import('@/kcoder/usePluginTargetScope')>('@/kcoder/usePluginTargetScope')
  vi.mocked(usePluginTargetScope).mockImplementation(actual.usePluginTargetScope)
  const network = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ servers: [
    { id: 'local', label: 'Renamed', transport: 'local', profile: 'original' },
  ] }))
  const view = render(<ToolSelectionsSettingsPage />)
  try {
    await screen.findByRole('switch', { name: 'Read file' })
    expect(readToolSelections).toHaveBeenCalledTimes(1)
    expect(network).not.toHaveBeenCalled()
    await act(async () => {
      window.dispatchEvent(new CustomEvent('kcoder:servers-changed', { detail: { targetId: 'local' } }))
    })
    expect(network).toHaveBeenCalledTimes(1)
    expect(readToolSelections).toHaveBeenCalledTimes(1)
  } finally { view.unmount(); network.mockRestore() }
})

test('switches modes and saves only the addressed mode, preserving unlisted tools and CAS', async () => {
  render(<ToolSelectionsSettingsPage />)
  const toggle = await screen.findByRole('switch', { name: 'Read file' })
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  expect(screen.queryByTestId('tool-selections-defer-builtins')).toBeNull()
  expect(screen.queryByTestId('tool-selections-deferred-filter')).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: 'KWorker' }))
  expect(toggle).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(screen.getByRole('tab', { name: 'KCoder' }))
  fireEvent.click(toggle)
  await waitFor(() =>
    expect(saveToolSelections).toHaveBeenCalledWith(
      'local',
      'kcoder',
      ['HiddenTool', 'Read'],
      'one',
      editorOwner()
    )
  )
  await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'))
  expect(readToolSelections).toHaveBeenCalledExactlyOnceWith('local', editorRead())
})

test('does not reenter a pending save and reconciles failed responses without replaying writes', async () => {
  let reject!: (error: Error) => void
  vi.mocked(saveToolSelections).mockReturnValue(
    new Promise((_resolve, fail) => {
      reject = fail
    })
  )
  vi.mocked(readToolSelections)
    .mockResolvedValueOnce(result())
    .mockResolvedValueOnce(result('two', ['HiddenTool', 'Read']))
  render(<ToolSelectionsSettingsPage />)
  const toggle = await screen.findByRole('switch', { name: 'Read file' })
  fireEvent.click(toggle)
  fireEvent.click(toggle)
  expect(saveToolSelections).toHaveBeenCalledTimes(1)
  expect(toggle).toBeDisabled()
  await act(async () => reject(new Error('connection lost')))
  await waitFor(() => expect(readToolSelections).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'))
  expect(saveToolSelections).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('alert')).toHaveTextContent('current configuration')
})

test('failed reconciliation retains last confirmed values and locks further changes', async () => {
  vi.mocked(saveToolSelections).mockRejectedValue(new Error('timeout'))
  vi.mocked(readToolSelections)
    .mockResolvedValueOnce(result())
    .mockRejectedValueOnce(new Error('offline'))
  render(<ToolSelectionsSettingsPage />)
  const toggle = await screen.findByRole('switch', { name: 'Read file' })
  fireEvent.click(toggle)
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('outcome is unknown'))
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  expect(toggle).toBeDisabled()
})

test('ignores a result from the previous target/account lifetime', async () => {
  let finish!: (value: ReturnType<typeof result>) => void
  vi.mocked(readToolSelections).mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve
    })
  )
  const view = render(<ToolSelectionsSettingsPage />)
  await waitFor(() => expect(readToolSelections).toHaveBeenCalledTimes(1))
  context.target = 'remote'
  context.key = 'remote:account-b'
  view.rerender(<ToolSelectionsSettingsPage />)
  const toggle = await screen.findByRole('switch', { name: 'Read file' })
  await act(async () => finish(result('stale', ['Read'])))
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  fireEvent.click(toggle)
  await waitFor(() =>
    expect(saveToolSelections).toHaveBeenCalledWith(
      'remote',
      'kcoder',
      ['HiddenTool', 'Read'],
      'one',
      editorOwner()
    )
  )
})

test('locks truncated and read-only selections', async () => {
  vi.mocked(readToolSelections).mockResolvedValue({ ...result(), truncated: true })
  render(<ToolSelectionsSettingsPage />)
  expect(await screen.findByRole('switch', { name: 'Read file' })).toBeDisabled()
  expect(saveToolSelections).not.toHaveBeenCalled()
})

test.each(['readonly', 'unavailable', 'unsupported'] as const)(
  'explains and locks %s tools',
  async kind => {
    const snapshot = result()
    if (kind === 'readonly') snapshot.modes[0].editable = false
    if (kind === 'unavailable') snapshot.tools[0].available = false
    if (kind === 'unsupported') snapshot.tools[0].supportedModes = ['kworker']
    vi.mocked(readToolSelections).mockResolvedValue(snapshot)
    render(<ToolSelectionsSettingsPage />)
    const toggle = await screen.findByRole('switch', { name: 'Read file' })
    expect(toggle).toBeDisabled()
    expect(toggle).toHaveAttribute('aria-describedby')
    fireEvent.click(toggle)
    expect(saveToolSelections).not.toHaveBeenCalled()
  }
)

function paginatedResult(count = 23) {
  const snapshot = result()
  snapshot.tools = Array.from({ length: count }, (_, index) => ({
    ...snapshot.tools[0],
    name: `Tool${index + 1}`,
    ui: { ...snapshot.tools[0].ui, displayName: `Tool ${index + 1}` },
  }))
  snapshot.total = count
  snapshot.modes[0].allowedTools = snapshot.tools.map(tool => tool.name)
  return snapshot
}

function loadingResult(revision = 'one', deferBuiltins = true) {
  const snapshot = paginatedResult(12)
  return {
    ...snapshot,
    revision,
    modes: [
      {
        ...snapshot.modes[0],
        allowedTools: [...snapshot.modes[0].allowedTools, 'Unlisted', 'tool_search', 'tool_execute'],
        deferBuiltins,
        deferredTools: deferBuiltins ? ['Tool2', 'Tool11'] : [],
      },
      { ...snapshot.modes[1], allowedTools: ['Tool1'], deferBuiltins: false, deferredTools: [] },
    ],
  }
}

test.each(['tool_search', 'tool_execute'])('explains a missing %s without changing the selection', async missing => {
  const state = loadingResult()
  state.modes[0].allowedTools = state.modes[0].allowedTools.filter(name => name !== missing)
  state.modes[0].deferredTools = []
  vi.mocked(readToolSelections).mockResolvedValue(state)
  render(<ToolSelectionsSettingsPage />)
  const policy = await screen.findByTestId('tool-selections-defer-builtins')
  expect(policy).toHaveAccessibleDescription(/Enable both tool_search and tool_execute/)
  expect(policy).toHaveAttribute('aria-checked', 'true')
  expect(screen.getByTestId('tool-selections-deferred-filter')).toBeDisabled()
  expect(screen.queryByText('On demand')).toBeNull()
  expect(saveToolSelections).not.toHaveBeenCalled()
})

test('filters the actual on-demand subset across pages and resets it for the other mode', async () => {
  vi.mocked(readToolSelections).mockResolvedValue(loadingResult())
  await i18n.changeLanguage('zh-CN')
  render(<ToolSelectionsSettingsPage />)
  const policy = await screen.findByRole('switch', { name: '低频内置工具按需加载' })
  expect(policy).toHaveAttribute('aria-checked', 'true')
  expect(policy).toHaveAccessibleDescription(/tool_search.*执行权限不变/)
  expect(screen.getByTestId('tool-selection-deferred-Tool2')).toHaveTextContent('按需')
  expect(screen.queryByTestId('tool-selection-deferred-Tool1')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '下一页' }))
  const filter = screen.getByRole('button', { name: '仅看按需（2）' })
  fireEvent.click(filter)
  expect(filter).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getAllByText('按需')).toHaveLength(2)
  expect(screen.getByTestId('tool-selection-Tool2')).toBeVisible()
  expect(screen.getByTestId('tool-selection-Tool11')).toBeVisible()
  expect(screen.queryByTestId('tool-selection-Tool1')).toBeNull()
  const search = screen.getByTestId('tool-selections-search')
  fireEvent.change(search, { target: { value: 'Tool11' } })
  expect(screen.getAllByText('按需')).toHaveLength(1)
  fireEvent.change(search, { target: { value: '' } })
  fireEvent.click(screen.getByRole('tab', { name: 'KWorker' }))
  expect(policy).toHaveAttribute('aria-checked', 'false')
  expect(filter).toHaveAttribute('aria-pressed', 'false')
  expect(filter).toBeDisabled()
  expect(screen.getByTestId('tool-selection-Tool1')).toBeVisible()
  expect(screen.queryByText('按需')).toBeNull()
  expect(saveToolSelections).not.toHaveBeenCalled()
})

test('loading changes preserve every allowed name and each mode saves its own policy', async () => {
  const initial = loadingResult()
  vi.mocked(readToolSelections).mockResolvedValue(initial)
  vi.mocked(saveToolSelections).mockResolvedValueOnce(loadingResult('two', false))
  render(<ToolSelectionsSettingsPage />)
  const policy = await screen.findByTestId('tool-selections-defer-builtins')
  fireEvent.click(policy)
  expect(saveToolSelections).toHaveBeenCalledExactlyOnceWith(
    'local', 'kcoder', initial.modes[0].allowedTools, 'one',
    { ...editorOwner(), deferBuiltins: false }
  )
  await waitFor(() => expect(policy).toHaveAttribute('aria-checked', 'false'))
  expect(screen.queryByText('On demand')).toBeNull()
  expect(screen.getByTestId('tool-selection-Tool2')).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(screen.getByRole('tab', { name: 'KWorker' }))
  fireEvent.click(screen.getByTestId('tool-selection-Tool2'))
  await waitFor(() => expect(saveToolSelections).toHaveBeenLastCalledWith(
    'local', 'kworker', ['Tool1', 'Tool2'], 'two', { ...editorOwner(), deferBuiltins: false }
  ))
})

test('disabling a tool preserves loading and a lost receipt reconciles the new subset by reading once', async () => {
  const initial = loadingResult()
  const updated = loadingResult('two')
  updated.modes[0].allowedTools = initial.modes[0].allowedTools.filter(name => name !== 'Tool2')
  updated.modes[0].deferredTools = ['Tool11']
  vi.mocked(readToolSelections).mockResolvedValueOnce(initial).mockResolvedValueOnce(updated)
  vi.mocked(saveToolSelections).mockRejectedValueOnce(new Error('connection lost'))
  render(<ToolSelectionsSettingsPage />)
  fireEvent.click(await screen.findByTestId('tool-selections-deferred-filter'))
  fireEvent.click(screen.getByTestId('tool-selection-Tool2'))
  await screen.findByRole('alert')
  expect(saveToolSelections).toHaveBeenCalledExactlyOnceWith(
    'local', 'kcoder', updated.modes[0].allowedTools, 'one',
    { ...editorOwner(), deferBuiltins: true }
  )
  expect(readToolSelections).toHaveBeenCalledTimes(2)
  expect(readToolSelections).toHaveBeenLastCalledWith('local', editorRead())
  expect(screen.getByTestId('tool-selections-deferred-filter')).toHaveTextContent('On demand only (1)')
  expect(screen.queryByTestId('tool-selection-Tool2')).toBeNull()
  expect(screen.getByTestId('tool-selection-Tool11')).toHaveAttribute('aria-checked', 'true')
})

test.each(['readonly', 'truncated'] as const)('locks loading for a %s selection', async kind => {
  const snapshot = loadingResult()
  snapshot.truncated = kind === 'truncated'
  snapshot.modes[0].editable = kind !== 'readonly'
  vi.mocked(readToolSelections).mockResolvedValue(snapshot)
  render(<ToolSelectionsSettingsPage />)
  expect(await screen.findByTestId('tool-selections-defer-builtins')).toBeDisabled()
  expect(screen.getByTestId('tool-selection-Tool2')).toBeDisabled()
  expect(saveToolSelections).not.toHaveBeenCalled()
})

test('shows ten tools per page and saves the complete selection across pages', async () => {
  const snapshot = paginatedResult()
  vi.mocked(readToolSelections).mockResolvedValue(snapshot)
  const saved = {
    ...snapshot,
    revision: 'two',
    modes: [
      {
        ...snapshot.modes[0],
        allowedTools: snapshot.modes[0].allowedTools.filter(name => name !== 'Tool11'),
      },
      snapshot.modes[1],
    ],
  }
  vi.mocked(saveToolSelections).mockResolvedValue(saved)
  render(<ToolSelectionsSettingsPage />)
  await screen.findByRole('switch', { name: 'Tool 1' })
  expect(screen.getAllByRole('switch')).toHaveLength(10)
  expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  expect(screen.getAllByRole('switch')).toHaveLength(10)
  fireEvent.click(screen.getByRole('switch', { name: 'Tool 11' }))
  await waitFor(() =>
    expect(saveToolSelections).toHaveBeenCalledWith(
      'local',
      'kcoder',
      snapshot.modes[0].allowedTools.filter(name => name !== 'Tool11'),
      'one',
      editorOwner()
    )
  )
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Tool 11' })).not.toBeDisabled())
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  expect(screen.getAllByRole('switch')).toHaveLength(3)
  expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
  expect(screen.getByRole('switch', { name: 'Tool 11' })).toHaveAttribute('aria-checked', 'false')
})

test('search and mode changes reset pagination, and refresh clamps a smaller catalog', async () => {
  vi.mocked(readToolSelections).mockResolvedValue(paginatedResult())
  render(<ToolSelectionsSettingsPage />)
  await screen.findByRole('switch', { name: 'Tool 1' })
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  fireEvent.click(screen.getByRole('tab', { name: 'KWorker' }))
  expect(screen.getByRole('switch', { name: 'Tool 1' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Search tools' }), {
    target: { value: 'Tool 23' },
  })
  expect(screen.getAllByRole('switch')).toHaveLength(1)
  expect(screen.getByRole('switch', { name: 'Tool 23' })).toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox', { name: 'Search tools' }), { target: { value: '' } })
  expect(screen.getByRole('switch', { name: 'Tool 1' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  vi.mocked(readToolSelections).mockResolvedValue(paginatedResult(2))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(2))
  expect(screen.getByRole('switch', { name: 'Tool 1' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled()
})

test('shows only ordinary-task defaults even when a response includes tool availability', async () => {
  vi.mocked(readToolSelections).mockResolvedValue({
    ...result('one', ['Read']),
    resolution: [
      {
        mode: 'kcoder',
        tools: [
          { name: 'Read', effective: false, restrictions: [{ source: 'model_tools_disabled' }] },
        ],
      },
    ],
  })
  render(<ToolSelectionsSettingsPage />)
  const toggle = await screen.findByRole('switch', { name: 'Read file' })
  expect(toggle).toHaveAttribute('aria-checked', 'true')
  expect(toggle).toBeEnabled()
  expect(screen.getByTestId('tool-selections-default-scope')).toHaveTextContent('ordinary tasks')
  expect(screen.getByTestId('tool-selection-default')).toHaveTextContent(
    'Selected by default for new ordinary tasks'
  )
  expect(screen.queryByTestId('tool-selection-resolution')).not.toBeInTheDocument()
  expect(readToolSelections).toHaveBeenCalledExactlyOnceWith('local', editorRead())
})

test('same-ID replacement retires an uncertain old save without reading or writing through the new owner', async () => {
  let reject!: (error: Error) => void
  vi.mocked(saveToolSelections).mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail }))
  const view = render(<ToolSelectionsSettingsPage />)
  const toggle = await screen.findByRole('switch', { name: 'Read file' })
  const originalOwner = editorOwner()
  fireEvent.click(toggle)
  await waitFor(() => expect(saveToolSelections).toHaveBeenCalledWith('local', 'kcoder', ['HiddenTool', 'Read'], 'one', originalOwner))
  context.profile = 'replacement'
  context.key = 'local:replacement'
  view.rerender(<ToolSelectionsSettingsPage />)
  const replacement = await screen.findByRole('switch', { name: 'Read file' })
  expect(readToolSelections).toHaveBeenLastCalledWith('local', editorRead())
  await act(async () => reject(new Error('original receipt lost')))
  expect(readToolSelections).toHaveBeenCalledTimes(2)
  expect(saveToolSelections).toHaveBeenCalledTimes(1)
  expect(replacement).toHaveAttribute('aria-checked', 'false')
  expect(replacement).toBeEnabled()
  expect(screen.queryByRole('alert')).toBeNull()
})

test('localizes built-in summaries and keeps the original detail, search and selection', async () => {
  const data = result('one', ['AskUserQuestion'])
  data.tools[0].name = 'AskUserQuestion'
  data.tools[0].ui.displayName = 'AskUserQuestion'
  data.tools[0].ui.description = 'Original model prompt'
  vi.mocked(readToolSelections).mockResolvedValue(data)
  await i18n.changeLanguage('zh-CN')
  render(<ToolSelectionsSettingsPage />)
  const toggle = await screen.findByTestId('tool-selection-AskUserQuestion')
  expect(toggle).toHaveAttribute('aria-checked', 'true')
  expect(screen.getByText('向用户提问并等待答复后继续。')).toBeVisible()
  expect(screen.getByText('Original model prompt')).not.toBeVisible()
  fireEvent.click(screen.getByText('查看原始说明'))
  expect(screen.getByText('Original model prompt')).toBeVisible()
  const search = screen.getByTestId('tool-selections-search')
  fireEvent.change(search, { target: { value: '等待答复' } })
  expect(toggle).toBeVisible()
  await act(async () => { await i18n.changeLanguage('en') })
  fireEvent.change(search, { target: { value: 'wait for a reply' } })
  expect(screen.getByText('Ask the user a question and wait for a reply.')).toBeVisible()
  expect(screen.getByTestId('tool-selection-AskUserQuestion')).toHaveAttribute('aria-checked', 'true')
  expect(saveToolSelections).not.toHaveBeenCalled()
})
