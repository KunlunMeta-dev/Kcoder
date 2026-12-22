import type { PropsWithChildren } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { workflowApi, type WorkflowDefinition } from '@/features/workflows/workflowApi'
import { requestWorkflowComposerIntent } from '@/features/workflows/useWorkflowComposerIntent'
import { PaneComposer } from './PaneComposer'

const isCurrent = () => true
const t = (key: string, options?: unknown) =>
  (options as { params?: string } | undefined)?.params ?? key

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t }) }))
vi.mock('@/kcoder/usePluginTargetScope', () => ({
  usePluginTargetScope: () => ({ key: 'owned-target', isCurrent }),
}))
vi.mock('@/features/workflows/workflowApi', () => ({
  workflowApi: { exportDefinition: vi.fn() },
}))
vi.mock('@/features/workflows/useWorkflowComposerIntent', () => ({
  requestWorkflowComposerIntent: vi.fn(),
}))
vi.mock('@/components/chat/composer/ComposerStatusRegion', () => ({
  ComposerStatusRegion: ({ children }: PropsWithChildren) => children,
  ComposerStatusItem: ({ children }: PropsWithChildren) => children,
}))
vi.mock('@/components/chat/composer/TaskConnectionNotice', () => ({ TaskConnectionNotice: () => null }))
vi.mock('@/features/experts/TaskAgentSummary', () => ({ TaskAgentSummary: () => null }))
vi.mock('@/features/experts/TaskExpertControl', () => ({ TaskExpertControl: () => null }))
vi.mock('@/components/chat/AsyncQuestionPanel', () => ({ AsyncQuestionPanel: () => null }))
vi.mock('../BufferedChatInput', () => ({ BufferedChatInput: () => null }))
vi.mock('../DeviceStatusPrompt', () => ({ DeviceStatusPrompt: () => null }))
vi.mock('../InterruptedTurnRecoveryBanner', () => ({ InterruptedTurnRecoveryBanner: () => null }))

const task = {
  deviceId: 'target-a', taskId: 'original-authoring', threadId: 'original-thread', workspacePath: '/original',
}
const reference = { id: 'workflow', title: 'Saved workflow', version: 3 }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(workflowApi.exportDefinition).mockResolvedValue({
    id: reference.id, title: reference.title, savedVersion: reference.version, status: 'saved', nodes: [],
  } as WorkflowDefinition)
})

function composer() {
  const openWorkspace = vi.fn(async () => {})
  const inspectSession = vi.fn()
  const setInput = vi.fn()
  const model = {
    t, paneKey: 'original-pane', paneActive: true, workbenchContentWidth: 1000, devices: [],
    currentRuntimeTask: task, workflowScope: 'workflow-original', workflowRefs: [reference],
    workflowComposerIntent: { active: false }, workflowComposerInput: { current: 'Keep the authoring draft' },
    composerWorkspaceTarget: { deviceId: 'target-b', path: '/wrong' },
    projectChatWithModelSelectorSignal: { scopeKey: 'original-pane' }, openStandaloneWorkspace: openWorkspace,
    paneSession: { sessionMode: undefined, status: {}, setInput, getRuntimeSessionModes: inspectSession },
  } as unknown as Parameters<typeof PaneComposer>[0]['model']
  return { model, inspectSession, openWorkspace, setInput }
}

async function useVersion() {
  const button = await screen.findByTestId('workflow-card-use')
  fireEvent.click(button)
}

test('reads the authoring thread on click and prepares the pinned version in a new conversation after opening the original workspace', async () => {
  const { model, inspectSession, openWorkspace, setInput } = composer()
  inspectSession.mockResolvedValue({ sessionMode: 'workflow_draft' })
  let finishOpen!: () => void
  openWorkspace.mockImplementation(() => new Promise(resolve => { finishOpen = resolve }))
  render(<PaneComposer model={model} slashActions={[]} />)
  await useVersion()
  await waitFor(() => expect(openWorkspace).toHaveBeenCalledExactlyOnceWith('target-a', '/original'))
  expect(inspectSession).toHaveBeenCalledWith({ address: task })
  expect(setInput).not.toHaveBeenCalled()
  expect(requestWorkflowComposerIntent).not.toHaveBeenCalled()
  await act(async () => finishOpen())
  expect(requestWorkflowComposerIntent).toHaveBeenCalledExactlyOnceWith({ active: false, run: {
    id: 'workflow', version: 3, deviceId: 'target-a', workspacePath: '/original',
  } })
})

test('keeps the ordinary conversation and its draft when that mode is confirmed', async () => {
  const { model, inspectSession, openWorkspace, setInput } = composer()
  inspectSession.mockResolvedValue({ sessionMode: 'default' })
  render(<PaneComposer model={model} slashActions={[]} />)
  await useVersion()
  await waitFor(() => expect(setInput).toHaveBeenCalledExactlyOnceWith(
    'Keep the authoring draft\n\n{"definition_id":"workflow","version":3}'
  ))
  expect(openWorkspace).not.toHaveBeenCalled()
  expect(requestWorkflowComposerIntent).not.toHaveBeenCalled()
})

test('declines to insert a run request when session mode could not be verified', async () => {
  const { model, inspectSession, openWorkspace, setInput } = composer()
  inspectSession.mockRejectedValue(new Error('disconnected'))
  render(<PaneComposer model={model} slashActions={[]} />)
  await useVersion()
  expect(await screen.findByRole('alert')).toHaveTextContent('workflowCanvas.sessionModeUnavailable')
  expect(setInput).not.toHaveBeenCalled()
  expect(openWorkspace).not.toHaveBeenCalled()
})

test('ignores an authoring-mode reply after the originating pane loses activation', async () => {
  const { model, inspectSession, openWorkspace, setInput } = composer()
  let finishInspect!: (result: { sessionMode: string }) => void
  inspectSession.mockImplementation(() => new Promise(resolve => { finishInspect = resolve }))
  const view = render(<PaneComposer model={model} slashActions={[]} />)
  await useVersion()
  await waitFor(() => expect(inspectSession).toHaveBeenCalledOnce())
  view.rerender(<PaneComposer model={{ ...model, paneActive: false }} slashActions={[]} />)
  await act(async () => finishInspect({ sessionMode: 'workflow_draft' }))
  expect(openWorkspace).not.toHaveBeenCalled()
  expect(setInput).not.toHaveBeenCalled()
})
