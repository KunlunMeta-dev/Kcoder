import '@/i18n'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useWorkbench } from './useWorkbench'
import { BootstrapProbe, clearGatewayRuntime, createRuntimeWorkApiMock,
  createWorkbenchServices, deferred, renderWorkbench, setGatewayRuntime } from './WorkbenchProvider.test-support'
import type { ModelCatalogTarget } from '@/api/models'
import type { RuntimeTranscriptResponse, RuntimeWorkListResponse, UnifiedModelListResponse } from '@/types/api'

function ModelStartupProbe() {
  const { projectChat, state, updateRuntimeTaskExpertBinding } = useWorkbench()
  const task = state.currentRuntimeTask
  return <>
    <output data-testid="startup-models" data-task={task?.taskId}
      data-ready={projectChat.isModelSelectionReady}>{projectChat.models.map(model => model.name).join(',')}</output>
    {task && <button onClick={() => updateRuntimeTaskExpertBinding(task, null)}>expert reply</button>}
  </>
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  window.history.replaceState({}, '', '/')
  setGatewayRuntime()
  document.head.insertAdjacentHTML('beforeend', '<meta name="kcoder-rpc-token" content="owned-model-startup-test">')
})
afterEach(() => {
  clearGatewayRuntime()
  document.querySelectorAll('meta[content="owned-model-startup-test"]').forEach(node => node.remove())
})

test.each([false, true])('a direct Native link waits for its own model catalog (history-only %s)', async historyReadOnly => {
  const deviceId = 'device-1'
  const threadId = historyReadOnly ? 'archived' : 'restored'
  const taskId = `kcoder:${deviceId}:${threadId}`
  const workspacePath = '/workspace/verified'
  window.history.replaceState({}, '', `/runtime-tasks?deviceId=${deviceId}&taskId=${taskId}`)
  const transcript = deferred<RuntimeTranscriptResponse>()
  const catalog = deferred<UnifiedModelListResponse>()
  const getRuntimeTranscript = vi.fn(() => transcript.promise)
  const listModels = vi.fn((target?: ModelCatalogTarget) => target?.workspacePath === workspacePath
    ? catalog.promise
    : Promise.resolve({ data: [{ name: 'other', type: 'public' as const }] }))
  const services = createWorkbenchServices({
    modelApi: { listModels },
    runtimeWorkApi: createRuntimeWorkApiMock({
      listRuntimeWork: vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
      getRuntimeTranscript,
    }),
  })
  const page = renderWorkbench(<ModelStartupProbe />, services)
  const probe = () => screen.getByTestId('startup-models')
  const reads = () => listModels.mock.calls.filter(([target]) => target?.taskId === taskId)
  try {
    await waitFor(() => expect(probe()).toHaveAttribute('data-task', taskId))
    await waitFor(() => expect(getRuntimeTranscript).toHaveBeenCalled())
    expect(reads()).toHaveLength(0)
    expect(probe()).toHaveAttribute('data-ready', 'false')
    // A concurrent expert response may populate the handle before the transcript.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'expert reply' })) })
    expect(reads()).toHaveLength(0)
    expect(probe()).toHaveAttribute('data-ready', 'false')
    await act(async () => transcript.resolve({
      taskId, workspacePath, runtime: 'kcoder', messages: [], historyReadOnly,
      resolvedAddress: { deviceId, threadId, taskId, workspacePath },
    }))
    if (historyReadOnly) {
      expect(reads()).toHaveLength(0)
      expect(probe()).toHaveAttribute('data-ready', 'false')
      return
    }
    await waitFor(() => expect(reads()).toHaveLength(1))
    expect(reads()[0][0]).toEqual({ taskId, deviceId, workspacePath })
    expect(probe()).toHaveAttribute('data-ready', 'false')
    await act(async () => catalog.resolve({ data: [{ name: 'verified', type: 'public' }] }))
    await waitFor(() => expect(probe()).toHaveAttribute('data-ready', 'true'))
    expect(probe()).toHaveTextContent('verified')
    expect(reads()).toHaveLength(1)
  } finally { page.unmount() }
})

// Provider readiness and read ownership only; no real Gateway or model request.
test('device model choices become ready without waiting for the historical workspace directory', async () => {
  const history = deferred<RuntimeWorkListResponse>()
  const listRuntimeWork = vi.fn(() => history.promise)
  const listModels = vi.fn().mockResolvedValue({ data: [{ name: 'gpt-5.5', type: 'public', modelId: 'owned-startup' }] })
  const services = createWorkbenchServices({
    modelApi: { listModels },
    runtimeWorkApi: createRuntimeWorkApiMock({ listRuntimeWork }),
  })
  const page = renderWorkbench(<><BootstrapProbe /><ModelStartupProbe /></>, services)
  try {
    await waitFor(() => expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready'))
    expect(listRuntimeWork).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('startup-models')).toHaveTextContent('gpt-5.5')
    expect(listModels).toHaveBeenCalledExactlyOnceWith(
      { deviceId: 'device-1', workspacePath: undefined }, { signal: expect.any(AbortSignal) }
    )
    // Settle the directory only after the model controls are already available.
    await act(async () => history.resolve({ projects: [], chats: [], totalTasks: 0 }))
    expect(screen.getByTestId('startup-ready')).toHaveTextContent('ready')
    expect(listModels).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => history.resolve({ projects: [], chats: [], totalTasks: 0 }))
    page.unmount()
  }
})
