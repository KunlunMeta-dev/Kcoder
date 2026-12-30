import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { NativeTaskWorkspace } from '../NativeTaskWorkspace'
import { taskWorkspaceResources } from '../locales'
import { taskBoardChoiceKey } from '../taskBoardModel'
import { requestLocalExecutor } from '@/host/localExecutor'

vi.mock('@/kcoder/usePluginTargetScope', () => ({
  usePluginTargetScope: () => ({ key: 'profile', isCurrent: () => true }),
}))
vi.mock('@/host/localExecutor', async original => ({
  ...(await original<object>()),
  requestLocalExecutor: vi.fn(),
}))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.resetAllMocks()
  sessionStorage.clear()
})

const choices = ['root', 'api', 'ui'].map(id => ({
  threadId: id,
  workId: 'w-' + id,
  workspacePath: '/repo',
  title: id,
  board: {
    task: { taskId: 'task-' + id, threadId: id, title: id, runtime: 'kcoder' as const },
    targetLabel: 'Laptop',
    stale: false,
    work: {
      workId: 'w-' + id,
      threadId: id,
      revision: 1,
      requirementsRevision: 1,
      phase: 'running' as const,
      freshness: 'current' as const,
    },
  },
}))
const graph = {
  workId: 'w-root',
  threadId: 'root',
  title: 'Example graph',
  graphId: 'g',
  graphRevision: 1,
  state: 'draft',
  nodes: [{ nodeId: 'api', sourceThreadId: 'api', workId: 'w-api', dependsOn: [] }],
  attempts: [],
}
type RequestBody = { method: string; body: { requestId: string; nodes: unknown[] } }
async function mount(
  reply: (method: string, body: RequestBody['body']) => unknown,
  partial = false,
  extra: Record<string, unknown> = {}
) {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const calls: RequestBody[] = []
  vi.mocked(requestLocalExecutor).mockImplementation(async (method, value) => {
    const payload = value as unknown as RequestBody
    if (method !== 'runtime.teamWork.request') return undefined
    calls.push(payload)
    if (payload.method === 'capabilities')
      return { read: true, attached: true, plan: true, run: true, review: true, ...extra }
    return reply(payload.method, payload.body)
  })
  render(
    <I18nextProvider i18n={i18n}>
      <NativeTaskWorkspace
        target={{ serverId: 'target', workspacePath: '/repo' }}
        tasks={[
          ...choices.map(choice => ({
            ...choice,
            board: { ...choice.board, workScanIncomplete: partial },
          })),
          {
            threadId: 'empty',
            title: 'Unused',
            workspacePath: '/repo',
            board: {
              ...choices[1].board,
              work: undefined,
              task: { ...choices[1].board.task, threadId: 'empty', taskId: 'empty' },
            },
          },
        ]}
      />
    </I18nextProvider>
  )
  fireEvent.change(screen.getByTestId('task-workspace-thread-select'), {
    target: { value: taskBoardChoiceKey(choices[0]) },
  })
  return calls
}
test('a lost start receipt is re-read by original request, never replayed', async () => {
  let sentId = ''
  let reconnecting = true
  const calls = await mount((method, body) => {
    if (method === 'team/list') return { graphs: [graph] }
    if (method === 'team/start') {
      sentId = body.requestId
      throw Error('offline')
    }
    if (method === 'team/operation/read' && reconnecting) {
      reconnecting = false
      throw Error('reconnecting')
    }
    if (method === 'team/operation/read')
      return {
        operation: { method: 'team/start', requestId: sentId, graphId: 'g', state: 'accepted' },
      }
    return sentId
      ? { graph: { ...graph, state: 'running', graphRevision: 2 } }
      : {
          graph,
          operation: {
            method: 'team/plan/save',
            requestId: 'stale-save',
            graphId: 'g',
            state: 'accepted',
          },
        }
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Start project' }))
  expect(calls.filter(c => c.method === 'team/start')).toHaveLength(0)
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Check original request' }))
  await screen.findByText(/Reconnect and check the same request again/)
  expect(screen.queryByText('stale-save')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Check original request' }))
  await screen.findByRole('button', { name: 'Pause' })
  expect(calls.filter(c => c.method === 'team/start')).toHaveLength(1)
  expect(calls.find(c => c.method === 'team/operation/read').body).toEqual({
    requestId: sentId,
    method: 'team/start',
  })
})
test('partial read never enables edits or completes the root', async () => {
  const calls = await mount(() => ({ graphs: [graph] }), true)
  await waitFor(() => expect(screen.getByText(/Open the original conversation/)).toBeDefined())
  expect(calls).toHaveLength(0)
})

test('review renders only plain text and binds the result and exact revision', async () => {
  const candidate = {
    ...graph,
    state: 'waiting_review',
    resultId: 'result-1',
    graphRevision: 4,
    attempts: [{ nodeId: 'api', attemptId: 'a', generation: 1, state: 'reported' }],
  }
  const calls = await mount((method, body) => {
    if (method === 'team/list') return { graphs: [candidate] }
    if (method === 'team/result/read')
      return {
        graph: candidate,
        outputs: [{ nodeId: 'api', attemptId: 'a', text: '<b>untrusted</b>' }],
      }
    if (method === 'team/review/record')
      return {
        graph: { ...candidate, state: 'completed' },
        operation: { method, requestId: body.requestId, state: 'settled', graphId: 'g' },
      }
    return { graph: candidate }
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Review result' }))
  expect(await screen.findByText('<b>untrusted</b>')).toBeDefined()
  fireEvent.click(await screen.findByRole('button', { name: 'Accept result' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
  await waitFor(() =>
    expect(calls.find(c => c.method === 'team/review/record')?.body).toMatchObject({
      graphRevision: 4,
      action: 'approve',
      resultId: 'result-1',
    })
  )
})

test('existing Work identities are validated before saving and saving never starts agents', async () => {
  const calls = await mount((method, body) => {
    if (method === 'team/list') return { graphs: [] }
    if (method === 'team/plan/validate') return { valid: true, order: ['step-1'] }
    return {
      graph: { ...graph, nodes: body.nodes },
      operation: { requestId: body.requestId, graphId: 'g', method, state: 'accepted' },
    }
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }))
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Output' } })
  fireEvent.change(document.querySelector('select[aria-label="Select an existing task"]')!, {
    target: { value: JSON.stringify(['api', 'w-api']) },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  await screen.findByRole('button', { name: 'Edit draft' })
  expect(calls.filter(c => c.method.startsWith('team/')).map(c => c.method)).toEqual([
    'team/list',
    'team/plan/validate',
    'team/plan/save',
  ])
  expect(calls.at(-1).body.nodes).toEqual([
    { nodeId: 'step-1', workId: 'w-api', sourceThreadId: 'api', dependsOn: [] },
  ])
})

test('an external launch explains what is sent before asking for authorization', async () => {
  const calls = await mount(
    method => (method === 'team/list' ? { graphs: [graph] } : { graph }),
    false,
    { executor: 'codex' }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Start project' }))
  expect(screen.getByText(/Codex.*upstream reports/)).toBeDefined()
  expect(calls.some(c => c.method === 'team/start')).toBe(false)
})

test('a new Work must be explicitly prepared from an empty thread under its own capability', async () => {
  const calls = await mount(
    (method, body) => {
      if (method === 'team/list') return { graphs: [] }
      if (method === 'team/plan/validate') return { valid: true, order: ['step-1'] }
      return {
        graph: { ...graph, nodes: body.nodes },
        operation: { method, requestId: body.requestId, graphId: 'g', state: 'accepted' },
      }
    },
    false,
    { prepare: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }))
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Reports' } })
  fireEvent.click(screen.getByLabelText('Prepare in an empty conversation'))
  fireEvent.change(document.querySelector('select[aria-label="Select an empty conversation"]')!, {
    target: { value: 'empty' },
  })
  fireEvent.change(screen.getByLabelText('Initial instruction'), {
    target: { value: 'Summarize the changes' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  await screen.findByRole('button', { name: 'Edit draft' })
  expect(calls.at(-1)?.body.nodes).toMatchObject([
    { scopeRef: 'prepare', sourceThreadId: 'empty', title: 'Summarize the changes' },
  ])
  expect(calls.some(c => c.method === 'team/start')).toBe(false)
})

test('a stop receipt survives revoked access without showing the old project', async () => {
  await mount((method, body) => {
    const running = { ...graph, state: 'running' }
    if (method === 'team/list') return { graphs: [running] }
    if (method === 'team/control')
      return { operation: { method, requestId: body.requestId, graphId: 'g', state: 'accepted' } }
    return { graph: running }
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
  expect(await screen.findByText(/Request receipt.*Accepted/)).toBeDefined()
  expect(screen.queryByText(/Example graph/)).toBeNull()
})

test('model dependency suggestions require a fresh cost confirmation and only edit the unsaved edges', async () => {
  const calls = await mount(
    (method, body) => {
      if (method === 'team/list') return { graphs: [] }
      if (method === 'team/plan/suggest')
        return {
          order: ['step-1', 'step-2'],
          nodes: body.nodes.map((n, i) => ({ ...(n as object), dependsOn: i ? ['step-1'] : [] })),
        }
      throw Error('unexpected operation')
    },
    false,
    { suggest: true, executor: 'native' }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }))
  const title = screen.getByLabelText('Project title')
  fireEvent.change(title, { target: { value: 'Deliver the login fix' } })
  for (const id of ['api', 'ui']) {
    fireEvent.change(screen.getByLabelText('Select an existing task'), {
      target: { value: JSON.stringify([id, 'w-' + id]) },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
  }
  const suggest = () => screen.getByRole('button', { name: 'Suggest dependencies with a model' })
  fireEvent.click(suggest())
  expect(screen.getByText(/may incur charges/)).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel model request' }))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await waitFor(() => expect(document.activeElement).toBe(suggest()))
  fireEvent.click(suggest())
  fireEvent.change(title, { target: { value: 'Refine the login fix' } })
  expect(screen.queryByRole('button', { name: 'Authorize one request' })).toBeNull()
  expect(calls.filter(c => c.method === 'team/plan/suggest')).toHaveLength(0)
  fireEvent.click(suggest())
  fireEvent.click(screen.getByRole('button', { name: 'Authorize one request' }))
  await waitFor(() => expect(screen.getByText(/Suggestions applied/)).toBeTruthy())
  const checked = screen.getAllByRole('checkbox').filter(el => (el as HTMLInputElement).checked)
  expect(checked).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Undo suggestion' }))
  expect((checked[0] as HTMLInputElement).checked).toBe(false)
  expect(suggest()).toBeDisabled()
  expect(calls.filter(c => c.method === 'team/plan/suggest')).toHaveLength(1)
  expect(
    calls.filter(c => c.method === 'team/plan/save' || c.method === 'team/start')
  ).toHaveLength(0)
})

test('progress describes only the current graph, counts each node once and folds technical identifiers', async () => {
  const resultId = 'a'.repeat(64)
  const requestId = 'correlation-id-123'
  const candidate = {
    ...graph,
    title: 'Login project',
    graphRevision: 8,
    resultId,
    state: 'running',
    nodes: ['api', 'check', 'review', 'ui', 'notes'].map((id, i) => ({
      nodeId: id,
      workId: 'w-' + id,
      sourceThreadId: id,
      title: ['Fix login', 'Test login', 'Review report', 'Show errors', 'Write docs'][i],
      dependsOn: i === 3 ? ['check'] : [],
    })),
    attempts: [
      { nodeId: 'api', attemptId: 'first-failure', generation: 1, state: 'failed' },
      { nodeId: 'api', attemptId: 'second-verified', generation: 2, state: 'verified' },
      { nodeId: 'check', attemptId: 'tested', generation: 1, state: 'running' },
      { nodeId: 'review', attemptId: 'pending', generation: 1, state: 'uncertain' },
    ],
  }
  await mount(method =>
    method === 'team/list'
      ? { graphs: [candidate] }
      : {
          graph: candidate,
          operation: { method: 'team/start', graphId: 'g', requestId, state: 'accepted' },
        }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Login project' }))
  const counts = await screen.findByRole('group', { name: 'Report progress' })
  for (const label of ['Received', 'To check', 'Blocked', 'Active', 'Not started']) {
    const metric = Array.from(counts.querySelectorAll('dt')).find(dt => dt.textContent === label)
    expect(metric?.nextElementSibling?.textContent).toBe('1')
  }
  expect(screen.getByText(/counts returned reports only/)).toBeTruthy()
  const active = screen.getByRole('button', { name: 'Active' })
  fireEvent.click(active)
  expect(screen.queryByRole('heading', { name: 'Fix login' })).toBeNull()
  expect(screen.getByRole('heading', { name: 'Test login' })).toBeTruthy()
  fireEvent.click(active)
  expect(screen.getByRole('heading', { name: 'Fix login' })).toBeTruthy()
  expect(screen.getByText(/Depends on.*Test login/)).toBeTruthy()
  for (const ref of [resultId, requestId, 'first-failure', 'second-verified']) {
    const container = screen.getAllByText(ref)[0].closest('details')
    expect(container).toBeTruthy()
    expect(container?.open).toBe(false)
  }
})

test('progress exposes a count and Escape dismisses the pending decision without submitting', async () => {
  const calls = await mount(method => (method === 'team/list' ? { graphs: [graph] } : { graph }))
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  const bar = await screen.findByRole('progressbar', { name: 'Report progress' })
  expect(bar.getAttribute('aria-valuenow')).toBe('0')
  expect(bar.getAttribute('aria-valuemax')).toBe('1')
  fireEvent.click(screen.getByRole('button', { name: 'Start project' }))
  const cancel = screen.getByRole('button', { name: 'Cancel' })
  expect(document.activeElement).toBe(cancel)
  fireEvent.keyDown(cancel, { key: 'Escape' })
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Start project' }))
  )
  expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull()
  expect(calls.some(c => c.method === 'team/start')).toBe(false)
})

test('reuse a stopped plan as an independent draft without copying its execution or starting it', async () => {
  const old = { ...graph, state: 'stopped', resultId: 'previous' }
  const calls = await mount((method, body) => {
    if (method === 'team/list') return { graphs: [old] }
    if (method === 'team/read') return { graph: old }
    if (method === 'team/plan/validate') return { valid: true, order: ['api'] }
    if (method === 'team/plan/save')
      return {
        graph: { ...graph, graphId: 'new' },
        operation: { requestId: body.requestId, graphId: 'new', method, state: 'accepted' },
      }
    throw Error('unexpected')
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Copy to new draft' }))
  expect(screen.getByLabelText('Project title')).toHaveProperty('value', 'Example graph (copy)')
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  await screen.findByRole('button', { name: 'Start project' })
  const body = calls.find(c => c.method === 'team/plan/save')?.body
  expect(body).toEqual({
    requestId: expect.any(String),
    title: 'Example graph (copy)',
    nodes: graph.nodes,
  })
  expect(calls.some(c => c.method === 'team/start')).toBe(false)
})

test('only the running overview checks changed revisions and stops after a result arrives', async () => {
  const running = { ...graph, state: 'running' }
  let reads = 0
  const calls = await mount(method => {
    if (method === 'team/list') return { graphs: [running] }
    if (method === 'team/read') {
      reads++
      return {
        graph:
          reads < 3
            ? running
            : { ...graph, graphRevision: 2, state: 'waiting_review', resultId: 'result' },
      }
    }
    throw Error('unexpected mutation')
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  await screen.findByRole('button', { name: 'Example graph' })
  vi.useFakeTimers()
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Example graph' }))
  })
  await advance(4000)
  expect(reads).toBe(2)
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  await advance(12000)
  expect(reads).toBe(2)
  fireEvent.click(screen.getByRole('tab', { name: 'Feedback review' }))
  await advance(8000)
  expect(reads).toBe(2)
  fireEvent.click(screen.getByRole('tab', { name: 'Overview' }))
  await advance(4000)
  expect(screen.getByRole('button', { name: 'Review result' })).toBeTruthy()
  await advance(30000)
  expect(reads).toBe(3)
  expect(calls.every(c => ['capabilities', 'team/read', 'team/list'].includes(c.method))).toBe(true)
})

test('focused view exits with Escape and preserves the draft, while an inner decision handles Escape first', async () => {
  const calls = await mount(method => (method === 'team/list' ? { graphs: [graph] } : { graph }))
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  const panel = screen.getByTestId('team-work')
  const focus = await screen.findByRole('button', { name: 'Focus project' })
  fireEvent.click(focus)
  expect(panel.dataset.focused).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Start project' }))
  fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' })
  expect(panel.dataset.focused).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Edit draft' }))
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Unsaved draft' } })
  fireEvent.keyDown(screen.getByRole('button', { name: 'Back to task board' }), { key: 'Escape' })
  expect(panel.dataset.focused).toBe('false')
  expect(screen.getByLabelText('Project title')).toHaveProperty('value', 'Unsaved draft')
  expect(calls.some(c => ['team/start', 'team/plan/save'].includes(c.method))).toBe(false)
})

test('negotiated revision hints merge on the active overview and never replace a real read', async ({
  onTestFinished,
}) => {
  const { registerRuntimeTransport } = await import('@/lib/runtime-transport')
  const { emit } = await import('@/lib/runtime-events')
  onTestFinished(registerRuntimeTransport(() => {}))
  const running = { ...graph, state: 'running' }
  let reads = 0
  let resolveRead!: (value: unknown) => void
  const calls = await mount(
    method => {
      if (method === 'team/list') return { graphs: [running] }
      if (method === 'team/read') {
        reads++
        if (reads === 1) return { graph: running }
        if (reads === 2)
          return new Promise(resolve => {
            resolveRead = resolve
          })
        return {
          graph: { ...graph, state: 'waiting_review', resultId: 'accepted', graphRevision: 9 },
        }
      }
      throw Error('no mutation')
    },
    false,
    { events: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  await screen.findByRole('button', { name: 'Pause' })
  vi.useFakeTimers()
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  const hint = (graphRevision: number, fields = {}, scope = {}) =>
    emit('local-executor:event', {
      event: 'response.team.changed',
      payload: {
        deviceId: 'target',
        workspacePath: '/repo',
        ...scope,
        change: { graphId: 'g', threadId: 'root', workId: 'w-root', graphRevision, ...fields },
      },
    })
  await hint(7, {}, { deviceId: 'other' })
  await hint(7, {}, { workspacePath: '/different' })
  await hint(7, { graphId: 'unknown' })
  await hint(7, { threadId: 'other' })
  await hint(7, { workId: 'other' })
  await hint(1)
  await advance(300)
  expect(reads).toBe(1)
  fireEvent.click(screen.getByRole('tab', { name: 'Feedback review' }))
  await hint(8)
  await advance(300)
  expect(reads).toBe(1)
  fireEvent.click(screen.getByRole('tab', { name: 'Overview' }))
  await hint(4)
  await hint(3)
  await hint(4)
  await advance(300)
  expect(reads).toBe(2)
  await hint(9)
  await advance(5000)
  expect(reads).toBe(2)
  expect(screen.queryByRole('button', { name: 'Review result' })).toBeNull()
  await act(async () => resolveRead({ graph: { ...running, graphRevision: 4 } }))
  await advance(300)
  expect(reads).toBe(3)
  expect(screen.getByRole('button', { name: 'Review result' })).toBeTruthy()
  await hint(9)
  await advance(4500)
  expect(reads).toBe(3)
  expect(calls.every(c => ['capabilities', 'team/read', 'team/list'].includes(c.method))).toBe(true)
})

test('explicit priority changes only the saved node, stays after approval and cannot launch the graph', async () => {
  const calls = await mount(
    (method, body) => {
      if (method === 'team/list') return { graphs: [] }
      if (method === 'team/plan/validate') return { valid: true, order: ['step-1'] }
      if (method === 'team/plan/save')
        return {
          graph: { ...graph, nodes: body.nodes },
          operation: { method, graphId: 'g', requestId: body.requestId, state: 'accepted' },
        }
      throw Error('Unexpected call')
    },
    false,
    { policy: true, executor: 'native' }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }))
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Priority test' } })
  fireEvent.change(screen.getByLabelText('Select an existing task'), {
    target: { value: JSON.stringify(['api', 'w-api']) },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
  fireEvent.click(screen.getByRole('button', { name: 'High' }))
  expect(calls.some(call => call.method === 'team/start')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  await screen.findByRole('button', { name: 'Edit draft' })
  expect(calls.find(call => call.method === 'team/plan/save')?.body.nodes).toEqual([
    { nodeId: 'step-1', sourceThreadId: 'api', workId: 'w-api', dependsOn: [], priority: 'high' },
  ])
  expect(screen.getByText('High priority')).toBeVisible()
})

test('a hidden project defers event reads and discards a response crossing an account replacement', async ({
  onTestFinished,
}) => {
  const { registerRuntimeTransport } = await import('@/lib/runtime-transport')
  const { emit } = await import('@/lib/runtime-events')
  const { notifyAccountContextChange } = await import('@/kcoder/accountContextEvents')
  onTestFinished(registerRuntimeTransport(() => {}))
  const hidden = vi.spyOn(document, 'hidden', 'get')
  onTestFinished(() => hidden.mockRestore())
  let reads = 0
  let release!: (value: unknown) => void
  await mount(
    method => {
      if (method === 'team/list') return { graphs: [graph] }
      if (method === 'team/read' && ++reads === 1) return { graph }
      return new Promise(resolve => {
        release = resolve
      })
    },
    false,
    { events: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  // The graph renders before the loading lock releases and the overview
  // subscribes. Exercise visibility changes only after it becomes active.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Start project' })).toBeEnabled())
  vi.useFakeTimers()
  const wait = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
  const notify = (graphRevision: number) =>
    emit('local-executor:event', {
      event: 'response.team.changed',
      payload: {
        deviceId: 'target',
        workspacePath: '/repo',
        change: { threadId: 'root', workId: 'w-root', graphId: 'g', graphRevision },
      },
    })
  hidden.mockReturnValue(true)
  await act(async () => notify(5))
  await wait()
  expect(reads).toBe(1)
  hidden.mockReturnValue(false)
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await wait()
  expect(reads).toBe(2)
  await act(async () => {
    notifyAccountContextChange('target')
    release({ graph: { ...graph, graphRevision: 5, title: 'Old account result' } })
  })
  expect(screen.queryByText('Old account result')).toBeNull()
  await act(async () => notify(9))
  await wait()
  expect(reads).toBe(2)
})

test('finishing the original work is explicit, resets on cancel and pins the inspected revision', async () => {
  const candidate = {
    ...graph,
    state: 'waiting_review',
    resultId: 'review-result',
    graphRevision: 7,
    attempts: [{ nodeId: 'api', attemptId: 'current', generation: 1, state: 'verified' }],
  }
  const calls = await mount(
    (method, body) => {
      if (method === 'team/list') return { graphs: [candidate] }
      if (method === 'team/result/read')
        return {
          graph: candidate,
          outputs: [{ nodeId: 'api', attemptId: 'current', text: 'Inspected text' }],
        }
      if (method === 'team/review/record')
        return {
          graph: { ...candidate, state: 'completed' },
          operation: { method, requestId: body.requestId, state: 'accepted', graphId: 'g' },
        }
      return { graph: candidate }
    },
    false,
    { complete: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Review result' }))
  await screen.findByText('Inspected text')
  const finish = () => screen.getByRole('checkbox', { name: /Also complete the original work/ })
  fireEvent.click(screen.getByRole('button', { name: 'Accept result' }))
  expect(finish()).not.toBeChecked()
  fireEvent.click(finish())
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(calls.some(c => c.method === 'team/review/record')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Accept result' }))
  expect(finish()).not.toBeChecked()
  fireEvent.click(finish())
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
  await waitFor(() =>
    expect(calls.find(c => c.method === 'team/review/record')?.body).toMatchObject({
      action: 'approve_and_complete',
      resultId: 'review-result',
      graphRevision: 7,
      graphId: 'g',
    })
  )
})

test('partial results never enable completion when the original work and result are both present', async () => {
  const candidate = {
    ...graph,
    state: 'waiting_review',
    resultId: 'r',
    nodes: [...graph.nodes, { nodeId: 'ui', sourceThreadId: 'ui', workId: 'w-ui', dependsOn: [] }],
  }
  const calls = await mount(
    method =>
      method === 'team/list'
        ? { graphs: [candidate] }
        : {
            graph: candidate,
            outputs: [{ nodeId: 'api', attemptId: 'one', text: 'Only one report' }],
          },
    false,
    { complete: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Review result' }))
  await screen.findByRole('alert')
  expect(screen.queryByRole('button', { name: 'Accept result' })).toBeNull()
  expect(calls.some(c => c.method === 'team/review/record')).toBe(false)
})

test.each([2, 3])(
  'an interrupted sibling at attempt %i bounds retry of the project',
  async generation => {
    const failed = {
      ...graph,
      state: 'failed',
      nodes: [
        ...graph.nodes,
        { nodeId: 'ui', sourceThreadId: 'ui', workId: 'w-ui', dependsOn: [] },
      ],
      attempts: [
        { nodeId: 'api', attemptId: 'failure', generation: 1, state: 'failed' },
        {
          nodeId: 'ui',
          attemptId: 'reservation',
          generation,
          state: generation < 3 ? 'superseded' : 'cancelled',
        },
      ],
    }
    const calls = await mount(method =>
      method === 'team/list' ? { graphs: [failed] } : { graph: failed }
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
    fireEvent.click(await screen.findByRole('button', { name: graph.title }))
    await screen.findByRole('button', { name: 'Stop' })
    expect(Boolean(screen.queryByRole('button', { name: 'Retry task' }))).toBe(generation < 3)
    expect(Boolean(screen.queryByText(/reached the attempt limit/))).toBe(generation === 3)
    expect(calls.some(c => c.method === 'team/retry')).toBe(false)
  }
)

test.each([
  ['independentReviewRequired', /requires a second person/],
  ['executorChanged', /execution settings changed/],
] as const)(
  'shows a definite policy refusal for %s without retrying launch',
  async (issue, text) => {
    const calls = await mount(method => {
      if (method === 'team/list') return { graphs: [graph] }
      if (method === 'team/start') return { refused: true, [issue]: true }
      return { graph }
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
    fireEvent.click(await screen.findByRole('button', { name: graph.title }))
    fireEvent.click(await screen.findByRole('button', { name: 'Start project' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
    await screen.findByText(text)
    expect(calls.filter(c => c.method === 'team/start')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Check original request' })).toBeNull()
  }
)

test.each([true, false])(
  'external observations show known usage or an explicit unknown (%s)',
  async known => {
    const execution = {
      adapter: 'claude',
      model: 'fixture-model',
      sequence: 1,
      sourceDigest: 'a'.repeat(64),
      ...(known ? { usage: { inputTokens: 12, outputTokens: 5 } } : {}),
    }
    const candidate = {
      ...graph,
      state: 'waiting_review',
      resultId: 'evidence',
      attempts: [
        { nodeId: 'api', attemptId: 'owned', generation: 1, state: 'verified', execution },
      ],
    }
    await mount(
      method => (method === 'team/list' ? { graphs: [candidate] } : { graph: candidate }),
      false,
      { execution: true }
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
    fireEvent.click(await screen.findByRole('button', { name: graph.title }))
    await screen.findByText(/Claude Code · fixture-model/)
    expect(Boolean(screen.queryByText(/Token usage unknown/))).toBe(!known)
    expect(Boolean(screen.queryByText(/12 input · 5 output/))).toBe(known)
    expect(screen.queryByText('a'.repeat(64))).toBeNull()
  }
)

test('execution site uses one explicitly selected attempt and rechecks the returned checkout', async () => {
  const graphAt = (revision: number) => ({
    ...graph,
    graphRevision: revision,
    state: revision === 4 ? 'waiting_review' : revision === 5 ? 'paused' : 'stopped',
    resultId: 'result',
    attempts: [
      { nodeId: 'api', attemptId: 'older', generation: 1, state: 'superseded' },
      { nodeId: 'api', attemptId: 'current', generation: 2, state: 'verified' },
    ],
  })
  let revision = 4
  const reply = (method: string, body: RequestBody['body']) => {
    if (method === 'team/list') return { graphs: [graphAt(revision)] }
    if (method === 'team/site/read')
      return {
        graph: graphAt(revision),
        site: {
          graphId: 'g',
          graphRevision: revision,
          nodeId: 'api',
          attemptId: 'current',
          worktreeId: 'workspace',
          options: [{ worktreeId: 'workspace', label: 'repo' }],
          branch: 'feature',
          head: 'c'.repeat(40),
          files: revision === 4 ? [] : [' M src/file.ts'],
          dirty: revision !== 4,
          truncated: false,
          diff: revision === 4 ? '' : '+<b>work</b>',
          token: String(revision).repeat(64),
          history:
            revision === 4
              ? []
              : [
                  {
                    attemptId: 'current',
                    nodeId: 'api',
                    requestId: 'take',
                    worktreeId: 'workspace',
                    changed: revision === 5 ? null : true,
                  },
                ],
        },
      }
    if (method === 'team/site/take' || method === 'team/site/return') {
      revision += 1
      return {
        graph: graphAt(revision),
        operation: { method, graphId: 'g', state: 'accepted', requestId: body.requestId },
      }
    }
    return { graph: graphAt(revision) }
  }
  const calls = await mount(reply, false, { site: true })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: graph.title }))
  fireEvent.click(await screen.findByRole('tab', { name: 'Execution site' }))
  const select = screen.getByRole('combobox', { name: 'Task and attempt' })
  expect(select.querySelector('option[value="older"]')).toBeNull()
  fireEvent.change(select, { target: { value: 'current' } })
  fireEvent.click(screen.getByRole('button', { name: 'Inspect changes' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Take control' }))
  expect(calls.filter(row => row.method === 'team/site/take')).toHaveLength(0)
  expect(screen.getByText(/local shell/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Confirm takeover' }))
  await waitFor(() => expect(revision).toBe(5))
  expect(calls.find(row => row.method === 'team/site/take')?.body).toMatchObject({
    nodeId: 'api',
    attemptId: 'current',
    graphId: 'g',
    graphRevision: 4,
    expectedToken: '4'.repeat(64),
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Inspect changes' }))
  await screen.findByText('+<b>work</b>')
  expect(screen.queryByText('work', { selector: 'b' })).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: 'Return control' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm return' }))
  await waitFor(() => expect(revision).toBe(6))
  expect(calls.find(row => row.method === 'team/site/return')?.body).toMatchObject({
    graphRevision: 5,
    expectedToken: '5'.repeat(64),
  })
  expect(
    calls.filter(row => row.method === 'team/start' || row.method === 'team/retry')
  ).toHaveLength(0)
})

test.each([
  ['configured', 'native', /fixture-model/],
  ['isolation_missing', 'codex', /isolation is unavailable/],
  ['unauthorized', 'native', /model access, routing rules and request settings/],
  ['unauthorized', 'claude', /program and its network access/],
] as const)(
  'preview %s for %s gives the relevant next step and cannot start a different program',
  async (status, program, explanation) => {
    const configured = status === 'configured'
    const token = 'd'.repeat(64)
    const calls = await mount(
      (method, body) => {
        if (method === 'team/list') return { graphs: [graph] }
        if (method === 'team/executor/read')
          return {
            graph,
            executor: {
              graphId: graph.graphId,
              graphRevision: graph.graphRevision,
              status,
              platform: 'linux',
              program,
              sessionResume: false,
              tools: false,
              models: configured
                ? [{ nodeId: 'api', model: 'fixture-model', provider: 'local' }]
                : [],
              token: configured ? token : null,
            },
          }
        if (method === 'team/start')
          return {
            graph: { ...graph, state: 'running', graphRevision: 2 },
            operation: { method, requestId: body.requestId, graphId: 'g', state: 'accepted' },
          }
        return { graph }
      },
      false,
      { executorInfo: true, executor: 'native', run: configured }
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
    fireEvent.click(await screen.findByRole('button', { name: graph.title }))
    fireEvent.click(
      await screen.findByRole('button', {
        name: configured ? 'Start project' : 'Check execution settings',
      })
    )
    await screen.findByText(explanation)
    expect(calls.filter(c => c.method === 'team/start')).toHaveLength(0)
    expect(screen.queryByText(token)).toBeNull()
    if (configured) {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
      await waitFor(() =>
        expect(calls.find(c => c.method === 'team/start')?.body).toMatchObject({
          executorToken: token,
        })
      )
    } else expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull()
  }
)

test('an interrupted source explains the missing result without exposing retry', async () => {
  const blocked = {
    ...graph,
    state: 'needs_reconciliation',
    attempts: [
      {
        nodeId: 'api',
        attemptId: 'owned',
        generation: 1,
        state: 'uncertain',
        uncertainty: 'deadline',
      },
    ],
  }
  await mount(
    method => (method === 'team/list' ? { graphs: [blocked] } : { graph: blocked }),
    false,
    { execution: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: graph.title }))
  await screen.findByText(/reached its time limit/)
  expect(screen.queryByRole('button', { name: 'Retry task' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Accept result' })).toBeNull()
})

test('complementary contributions require all three real checks and a separate local approval', async () => {
  const nodes = choices.slice(1).map((c, i) => ({
    nodeId: 'branch' + i,
    sourceThreadId: c.threadId,
    workId: c.workId,
    dependsOn: [],
  }))
  const sources = nodes.map((n, i) => ({
    nodeId: n.nodeId,
    attemptId: 'result' + i,
    worktreeId: 'managed' + i,
  }))
  const ready = {
    ...graph,
    state: 'waiting_review',
    nodes,
    resultId: 'a'.repeat(64),
    graphRevision: 6,
    attempts: sources.map(s => ({
      attemptId: s.attemptId,
      nodeId: s.nodeId,
      state: 'verified',
      generation: 1,
    })),
  }
  const candidate = {
    id: '5'.repeat(64),
    graphId: 'g',
    resultId: ready.resultId,
    state: 'preview',
    notes: [],
    conflicts: [],
    parts: sources.map((s, i) => ({
      source: s,
      branch: 'feature/' + i,
      commit: String(i + 1).repeat(40),
      ranges: [{ path: 'tracked', line: 1, count: 1 }],
    })),
    base: 'kcoder/integration/local',
    baseCommit: '9'.repeat(40),
    tree: '3'.repeat(40),
    test: 'review.test.js',
    checks: [],
  }
  const checks = ['1', '2', '3'].map(v => ({
    revision: v.repeat(40),
    matched: 1,
    passed: true,
    reason: 'passed',
    exitCode: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    failures: 0,
    outputSha256: 'a'.repeat(64),
    diagnosticSha256: 'f'.repeat(64),
  }))
  let request = ''
  let approval = ''
  const retention = {
    threadId: ready.threadId,
    worktreeId: 'integrator',
    candidateId: candidate.id,
    branch: candidate.base,
    base: 'main',
    token: '3'.repeat(64),
    state: 'ready',
  }
  const calls = await mount(
    (method, body) => {
      if (method === 'team/list') return { graphs: [ready] }
      if (method === 'team/integration/read')
        return {
          graph: ready,
          history: [],
          worktrees: sources.map(s => ({ worktreeId: s.worktreeId, label: s.worktreeId })),
        }
      if (method === 'team/integration/preview') return { graph: ready, candidate }
      if (method === 'team/integration/draft')
        return {
          graph: { ...ready, graphRevision: 10, state: 'completed' },
          history: [
            { ...candidate, checks, state: 'accepted', requestId: request, approvalId: approval },
          ],
          retention: { ...retention, state: 'stored', requestId: 'keep', commit: '6'.repeat(40) },
          deliveryDraft: {
            title: 'Review this change',
            body: 'Verified stat',
            repository: 'fixture/project',
            deliveryId: 'd'.repeat(64),
          },
        }
      if (method === 'team/integration/retain')
        return {
          graph: { ...ready, graphRevision: 10, state: 'completed' },
          operation: { method, requestId: body.requestId, graphId: 'g', state: 'accepted' },
          candidate: {
            ...candidate,
            checks,
            state: 'accepted',
            requestId: request,
            approvalId: approval,
          },
          retention: {
            ...retention,
            state: 'stored',
            requestId: body.requestId,
            commit: '6'.repeat(40),
          },
        }
      if (method === 'team/integration/check' || method === 'team/integration/accept') {
        const accept = method === 'team/integration/accept'
        if (!accept) request = body.requestId
        else approval = body.requestId
        return {
          graph: {
            ...ready,
            graphRevision: accept ? 9 : 8,
            state: accept ? 'completed' : 'waiting_review',
          },
          operation: { method, requestId: body.requestId, graphId: 'g', state: 'accepted' },
          ...(accept ? { retention } : {}),
          candidate: {
            ...candidate,
            checks,
            requestId: request,
            state: accept ? 'accepted' : 'verified',
            approvalId: accept ? body.requestId : null,
          },
        }
      }
      return { graph: ready }
    },
    false,
    { integration: true, retention: true, deliveryDraft: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: graph.title }))
  fireEvent.click(await screen.findByRole('tab', { name: 'Combined review' }))
  fireEvent.click(screen.getByRole('button', { name: 'Load worktrees' }))
  const selectors = await within(screen.getByTestId('team-combined-review')).findAllByRole(
    'combobox'
  )
  expect(selectors).toHaveLength(4)
  for (const i of [0, 1]) {
    fireEvent.change(selectors[i * 2], { target: { value: sources[i].attemptId } })
    fireEvent.change(selectors[i * 2 + 1], { target: { value: sources[i].worktreeId } })
  }
  fireEvent.click(screen.getByRole('button', { name: 'Preview integration' }))
  await screen.findByText('review.test.js')
  expect(calls.some(r => r.method === 'team/integration/check')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Run checks' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm checks' }))
  await screen.findByText('Combined candidate')
  expect(calls.find(r => r.method === 'team/integration/check')?.body).toMatchObject({
    candidateId: candidate.id,
    sources,
    graphRevision: 6,
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Accept candidate' }))
  expect(calls.some(row => row.method === 'team/integration/accept')).toBe(false)
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm local acceptance' }))
  await screen.findByText('Local delivery report')
  expect(calls.find(r => r.method === 'team/integration/accept')?.body).toMatchObject({
    candidateId: candidate.id,
    graphRevision: 8,
    checkRequestId: request,
  })
  expect(calls.some(r => r.method === 'team/review/record')).toBe(false)
  const keep = 'Keep local commit'
  fireEvent.click(await screen.findByRole('button', { name: keep }))
  expect(calls.some(row => row.method === 'team/integration/retain')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(calls.some(row => row.method === 'team/integration/retain')).toBe(false)
  fireEvent.click(await screen.findByRole('button', { name: keep }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm local commit' }))
  await screen.findByText('Local commit verified')
  expect(calls.filter(row => row.method === 'team/integration/retain')).toHaveLength(1)
  expect(calls.find(row => row.method === 'team/integration/retain')?.body).toMatchObject({
    candidateId: candidate.id,
    graphRevision: 9,
    checkRequestId: request,
    approvalId: approval,
    token: retention.token,
  })
  expect(screen.queryByRole('button', { name: keep })).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: 'Prepare PR draft' }))
  const title = await screen.findByRole('textbox', { name: 'PR title' })
  expect((title as HTMLInputElement).value).toBe('Review this change')
  fireEvent.change(title, { target: { value: 'Draft only' } })
  expect((title as HTMLInputElement).value).toBe('Draft only')
  expect(calls.find(row => row.method === 'team/integration/draft')?.body).toEqual({
    graphId: graph.graphId,
    graphRevision: 10,
    candidateId: candidate.id,
    token: retention.token,
  })
})

test('capacity is read on demand, shows unknown monetary cost and drops stale data on an unavailable refresh', async () => {
  const completed = {
    ...graph,
    state: 'waiting_review',
    graphRevision: 8,
    resultId: 'a'.repeat(64),
    attempts: [{ nodeId: 'api', attemptId: 'first', generation: 1, state: 'verified' }],
  }
  const counter = { slots: 2, active: 0, budget: 8, used: 1 }
  const capacity = {
    graphId: graph.graphId,
    graphRevision: 8,
    reason: 'approval',
    account: counter,
    machine: counter,
    project: counter,
    roles: [{ role: null, usage: counter }],
    waiting: 0,
    approvals: 1,
    unresolved: 0,
    meters: [
      {
        attemptId: 'first',
        provider: 'approved',
        model: 'internal',
        automatic: false,
        price: null,
        usage: null,
        estimatedMicros: null,
      },
    ],
  }
  let refused = false
  const calls = await mount(
    method => {
      if (method === 'team/list') return { graphs: [completed] }
      if (method === 'team/capacity/read')
        return refused
          ? { refused: true, capacityUnavailable: true }
          : { graph: completed, capacity }
      return { graph: completed }
    },
    false,
    { capacity: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: graph.title }))
  expect(calls.some(c => c.method === 'team/capacity/read')).toBe(false)
  fireEvent.click(await screen.findByRole('tab', { name: 'Capacity and cost' }))
  const panel = await screen.findByTestId('team-capacity')
  await within(panel).findByText('Cost unknown')
  expect(within(panel).getByText('approved · internal')).toBeTruthy()
  expect(within(panel).getAllByRole('progressbar')).toHaveLength(4)
  expect(calls.filter(c => c.method === 'team/capacity/read')).toHaveLength(1)
  refused = true
  fireEvent.click(within(panel).getByRole('button', { name: 'Refresh capacity' }))
  await waitFor(() => expect(within(panel).queryByText('approved · internal')).toBeNull())
  expect(calls.some(c => c.method === 'team/start')).toBe(false)
})

test('SSH checks require an explicit authenticated inspection and confirmation before any hold', async () => {
  const ticket = '8'.repeat(64)
  const calls = await mount(
    (method, body) => {
      if (method === 'team/list') return { graphs: [graph] }
      if (method === 'team/peer-check') {
        const action = (body as unknown as { action: string }).action
        const held = action === 'prepare'
        return {
          peerCheck: {
            graphId: graph.graphId,
            graphRevision: 1,
            requestId: body.requestId,
            connection: 'ready',
            targetId: 'verified-ssh',
            workerId: 'approved',
            platform: 'linux',
            epoch: 1,
            artifact: 'c'.repeat(64),
            availableSlots: held ? 0 : 1,
            expiresAt: 2000000000,
            registration: held ? 1 : null,
            assignmentId: 'a'.repeat(64),
            generation: 1,
            controlEpoch: 0,
            paused: false,
            state: held ? 'claimed' : 'unreserved',
            targetState: held ? 'claimed' : null,
            recovery: held ? 'observe' : 'ready',
            units: 1,
            actual: null,
            available: held ? 9 : 10,
            starts: 0,
            order: [],
            receipt: null,
            actions: held ? ['run', 'pause', 'stop'] : ['prepare'],
            ticket,
          },
        }
      }
      return { graph }
    },
    false,
    { peerCheck: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: graph.title }))
  fireEvent.click(await screen.findByRole('tab', { name: 'Worker host' }))
  const panel = within(screen.getByTestId('team-worker-host'))
  expect(calls.filter(c => c.method === 'team/peer-check')).toHaveLength(0)
  fireEvent.click(panel.getByRole('button', { name: 'Inspect host' }))
  await panel.findByText('verified-ssh')
  fireEvent.click(await panel.findByRole('button', { name: 'Reserve check' }))
  fireEvent.click(panel.getByRole('button', { name: 'Cancel' }))
  expect(calls.filter(c => c.method === 'team/peer-check')).toHaveLength(1)
  fireEvent.click(panel.getByRole('button', { name: 'Reserve check' }))
  fireEvent.click(panel.getByRole('button', { name: 'Confirm reservation' }))
  await panel.findByRole('button', { name: 'Start check' })
  expect(calls.filter(c => c.method === 'team/peer-check').map(c => c.body)).toEqual([
    { graphId: 'g', graphRevision: 1, requestId: expect.any(String), action: 'inspect' },
    { graphId: 'g', graphRevision: 1, requestId: expect.any(String), action: 'prepare', ticket },
  ])
  expect(calls.some(c => c.method === 'team/start')).toBe(false)
})

test('the library defaults to private, binds a confirmed report and rereads evidence after revocation', async () => {
  const initial = {
    ...graph,
    graphRevision: 8,
    resultId: 'e'.repeat(64),
    state: 'completed',
    attempts: [{ nodeId: 'api', generation: 1, attemptId: 'done', state: 'verified' }],
  }
  let current = { ...initial },
    released = false
  const outputs = [{ nodeId: 'api', attemptId: 'done', text: 'Approved evidence text' }]
  const created = Math.floor(Date.now() / 1000)
  const calls = await mount(
    (method, raw) => {
      const body = raw as unknown as Record<string, unknown>
      if (method === 'team/list') return { graphs: [current] }
      if (method === 'team/result/read') return { graph: current, outputs }
      if (method === 'team/library/read') {
        const citation = {
          graphId: current.graphId,
          workId: current.workId,
          threadId: current.threadId,
          nodeId: 'api',
          attemptId: 'done',
          sourceRevision: current.graphRevision,
          resultId: current.resultId,
          id: 'd'.repeat(64),
          author: 'account',
          grantedAt: created,
          expiresAt: created + 7 * 86400,
          spec: { topic: 'Login', version: 'v1', days: 7, audience: 'personal' },
        }
        const hits =
          released && body.audience === 'personal'
            ? [
                {
                  citation,
                  text: body.evidenceId ? 'Approved evidence text' : 'Short excerpt',
                  conflicting: false,
                },
              ]
            : []
        return {
          graph: current,
          library: {
            graphId: graph.graphId,
            graphRevision: current.graphRevision,
            audience: body.audience,
            hits,
            partial: false,
            evidenceId: body.evidenceId,
          },
        }
      }
      if (method === 'team/library/save' || method === 'team/knowledge/set') {
        released = method === 'team/library/save'
        current = { ...current, graphRevision: current.graphRevision + 1 }
        const operation = {
          graphId: current.graphId,
          method,
          requestId: body.requestId,
          state: 'accepted',
        }
        return released ? { graph: current, operation } : { operation }
      }
      return { graph: current }
    },
    false,
    { knowledge: true, library: true }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: graph.title }))
  fireEvent.click(await screen.findByRole('tab', { name: 'Knowledge library' }))
  const panel = within(await screen.findByTestId('team-library'))
  fireEvent.click(panel.getByRole('button', { name: 'Save a reference' }))
  await panel.findByText('Approved evidence text')
  fireEvent.change(panel.getByRole('textbox', { name: 'Topic' }), { target: { value: 'Login' } })
  fireEvent.change(panel.getByRole('textbox', { name: 'Applies to version' }), {
    target: { value: 'v1' },
  })
  fireEvent.click(panel.getByRole('button', { name: 'Review scope' }))
  expect(calls.some(c => c.method === 'team/library/save')).toBe(false)
  fireEvent.click(panel.getByRole('button', { name: 'Confirm reference' }))
  await panel.findByText('Short excerpt')
  expect(calls.find(c => c.method === 'team/library/save')?.body).toMatchObject({
    graphRevision: 8,
    nodeId: 'api',
    attemptId: 'done',
    resultId: initial.resultId,
    spec: { audience: 'personal', version: 'v1', topic: 'Login', days: 7 },
  })
  fireEvent.click(panel.getByRole('button', { name: 'Inspect evidence' }))
  await panel.findByText('Approved evidence text')
  fireEvent.click(panel.getByRole('button', { name: 'Revoke reference' }))
  expect(calls.filter(c => c.method === 'team/knowledge/set')).toHaveLength(0)
  fireEvent.click(panel.getByRole('button', { name: 'Confirm revocation' }))
  await waitFor(() => expect(panel.queryByText('Approved evidence text')).toBeNull())
  expect(calls.filter(c => c.method === 'team/knowledge/set')).toHaveLength(1)
  expect(panel.queryByText('Short excerpt')).toBeNull()
})

test('an unconfirmed start can be stopped separately without replaying it or losing its receipt', async () => {
  let original = ''
  let stopped = false
  const calls = await mount((method, body) => {
    const operation = { method: 'team/start', requestId: original, graphId: 'g', state: 'accepted' }
    if (method === 'team/list') return { graphs: [graph] }
    if (method === 'team/start') {
      original = body.requestId
      throw Error('lost after submission')
    }
    if (method === 'team/operation/read')
      return { operation: body.requestId === original ? operation : null }
    if (method === 'team/control') {
      expect(body.requestId).not.toBe(original)
      expect(body).toMatchObject({ graphId: 'g', action: 'stop', graphRevision: 2 })
      stopped = true
      return { operation: { method, requestId: body.requestId, graphId: 'g', state: 'accepted' } }
    }
    return original
      ? {
          graph: {
            ...graph,
            state: stopped ? 'stopped' : 'running',
            graphRevision: stopped ? 3 : 2,
          },
          operation,
        }
      : { graph }
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Start project' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Stop original report' }))
  expect(calls.some(c => c.method === 'team/control')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
  await screen.findByText(/Report stop accepted/)
  fireEvent.click(screen.getByRole('button', { name: 'Check original request' }))
  await screen.findByText('Stopped')
  expect(calls.filter(c => c.method === 'team/start')).toHaveLength(1)
  expect(calls.filter(c => c.method === 'team/control')).toHaveLength(1)
  expect(calls.filter(c => c.method === 'team/operation/read').at(-1)?.body).toEqual({
    method: 'team/start',
    requestId: original,
  })
})

test('an accepted original control receipt can still be checked when access to the graph is lost', async () => {
  let control = ''
  const running = { ...graph, state: 'running' }
  const calls = await mount((method, body) => {
    if (method === 'team/list') return { graphs: [running] }
    if (method === 'team/control') {
      control = body.requestId
      throw Error('lost response')
    }
    if (method === 'team/operation/read') {
      expect(body).toEqual({ method: 'team/control', requestId: control })
      return {
        operation: { method: 'team/control', requestId: control, graphId: 'g', state: 'accepted' },
      }
    }
    if (control) throw Error('source unavailable')
    return { graph: running }
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Pause' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Check original request' }))
  await screen.findByText(/Request receipt.*Accepted/)
  expect(screen.queryByText('Example graph')).toBeNull()
  expect(calls.filter(c => c.method === 'team/control')).toHaveLength(1)
})

test('an outstanding remote assignment leaves the revised plan editable and does not resend it', async () => {
  const calls = await mount(method => {
    if (method === 'team/list') return { graphs: [graph] }
    if (method === 'team/plan/validate') return { valid: true, order: ['api'] }
    if (method === 'team/plan/save') return { refused: true, assignmentPending: true }
    return { graph }
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Team projects' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Example graph' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit draft' }))
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Adjusted tasks' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  await screen.findByText(/Stop or settle outstanding remote tasks before changing this plan/)
  expect(screen.getByLabelText('Project title')).toHaveValue('Adjusted tasks')
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled()
  expect(calls.filter(c => c.method === 'team/plan/save')).toHaveLength(1)
  expect(calls.some(c => c.method === 'team/assignment')).toBe(false)
})
