import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { requestLocalExecutor } from '@/host/localExecutor'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import { reserveMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import { taskWorkspaceResources } from '../locales'
import { TeamProjects } from './TeamProjects'

vi.mock('@/host/localExecutor', async original => ({
  ...(await original<object>()),
  requestLocalExecutor: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  sessionStorage.clear()
})

const root = {
  deviceId: 'demo',
  workspacePath: '/demo',
  threadId: 'original',
  workId: 'team-project-one',
  title: 'Release',
}
const graph: TeamGraph = {
  threadId: root.threadId,
  workId: root.workId,
  graphId: 'original-graph',
  graphRevision: 4,
  state: 'needs_reconciliation',
  title: 'Release',
  nodes: [
    { ...reserveMember('test', 'Verify API', ['api']), priority: 'high' },
    { ...reserveMember('api', 'Implement API'), sourceThreadId: 'prepared', workId: 'work-api' },
  ],
  attempts: [
    { nodeId: 'api', attemptId: 'earlier', generation: 1, state: 'superseded' },
    { nodeId: 'api', attemptId: 'delivered', generation: 2, state: 'verified' },
    { nodeId: 'test', attemptId: 'unconfirmed', generation: 1, state: 'uncertain' },
  ],
}
const artifact = {
  nodeId: 'api',
  attemptId: 'delivered',
  generation: 2,
  text: '<strong>API report</strong>',
  sha256: 'a'.repeat(64),
  review: 'unreviewed',
  integrity: 'verified',
}
type Call = { method?: string; action?: string; body?: Record<string, unknown> }
type Options = {
  project?: TeamGraph
  workspace?: boolean
  assignment?: boolean
  reply?: (request: Call) => unknown
  canCopy?: boolean
  canReadReport?: boolean
  locale?: 'en' | 'zh-CN'
}
async function mount({
  project = graph,
  workspace = false,
  assignment = false,
  reply,
  canCopy = true,
  canReadReport = true,
  locale = 'en',
}: Options = {}) {
  const calls: Call[] = []
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, input) => {
    const request = input as Call
    calls.push(request)
    if (request.method === 'capabilities')
      return {
        read: true,
        plan: true,
        prepare: true,
        policy: true,
        run: true,
        review: true,
        attached: true,
        executor: 'native',
        assignment,
        artifactRead: canReadReport,
        reportRecovery: true,
      }
    if (request.action === 'list')
      return {
        supported: true,
        canReserve: true,
        canSetPriority: true,
        projects: [root],
        workspacePath: '/demo',
      }
    if (request.action === 'open') return { root, graph: project, graphs: [project], canCopy }
    if (reply) return reply(request)
    if (request.method === 'team/artifact/read') return { graph: project, artifact }
    throw Error('Unexpected request')
  })
  const i18n = createInstance()
  await i18n.init({
    lng: locale,
    resources: { [locale]: { taskWorkspace: taskWorkspaceResources[locale] } },
  })
  render(
    <I18nextProvider i18n={i18n}>
      <TeamProjects
        serverId="demo"
        paths={['/demo']}
        choices={[]}
        visible
        refresh={0}
        open={vi.fn()}
        onCreated={vi.fn()}
        onOpenExecution={workspace ? vi.fn() : undefined}
      />
    </I18nextProvider>
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Release' }))
  if (workspace) await screen.findByTestId('project-execution')
  else await screen.findByText('Verify API', { selector: 'h4' })
  return calls
}

test('Q28 shows a single verified report with no project result and never offers acceptance', async () => {
  const calls = await mount()
  const button = screen.getByRole('button', { name: 'View report for Implement API' })
  expect(calls.some(c => c.method === 'team/artifact/read')).toBe(false)
  fireEvent.click(button)
  await screen.findByText(artifact.text)
  expect(document.querySelector('strong')?.textContent).not.toBe('API report')
  expect(screen.getByText(/Not reviewed/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'View report for Verify API' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Accept result' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Retry task' })).toBeNull()
  expect(calls.filter(c => c.method?.startsWith('team/')).map(c => [c.method, c.body])).toEqual([
    [
      'team/artifact/read',
      {
        graphId: graph.graphId,
        graphRevision: 4,
        nodeId: 'api',
        attemptId: 'delivered',
        generation: 2,
      },
    ],
  ])
})

test('Q29 opens the verified history of a rejected result without changing its review', async () => {
  const stopped = { ...graph, state: 'stopped', resultId: 'previous-result' }
  const calls = await mount({
    project: stopped,
    reply: () => ({ graph: stopped, artifact: { ...artifact, review: 'rejected' } }),
  })
  fireEvent.click(screen.getByRole('button', { name: 'View report for Implement API' }))
  await screen.findByText(artifact.text)
  expect(screen.getByText(/Rejected/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Accept result' })).toBeNull()
  expect(calls.filter(c => c.method?.startsWith('team/')).map(c => c.method)).toEqual([
    'team/artifact/read',
  ])
})

test('Q30 copies a reserved and a prepared task into fresh identities after explicit save', async () => {
  const calls = await mount()
  fireEvent.click(screen.getByRole('button', { name: 'Copy to new draft' }))
  expect(screen.getByLabelText('Project title')).toHaveValue('Release (copy)')
  expect(calls.some(c => c.action === 'create')).toBe(false)
  expect(screen.getByLabelText('Task 1')).toHaveValue('Implement API')
  expect(screen.getByLabelText('Task 2')).toHaveValue('Verify API')
  fireEvent.change(screen.getByLabelText('Task 1'), { target: { value: 'New API' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save project' }))
  await screen.findByRole('alert')
  const request = calls.find(c => c.action === 'create') as {
    plan: { id: string; tasks: { id: string }[] }
  }
  const [first, second] = request.plan.tasks
  expect(new Set([first.id, second.id, request.plan.id, 'api', 'test', 'one']).size).toBe(6)
  expect(request.plan).toEqual({
    id: expect.any(String),
    title: 'Release (copy)',
    tasks: [
      { id: first.id, title: 'New API', dependsOn: [] },
      { id: second.id, title: 'Verify API', dependsOn: [first.id], priority: 'high' },
    ],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Check and continue saving' }))
  await waitFor(() =>
    expect(calls.filter(c => c.action === 'create')).toEqual([
      request,
      { ...request, recover: true },
    ])
  )
  expect(calls.some(c => c.method?.startsWith('team/'))).toBe(false)
})

test.each([
  { refused: true, graph, artifact },
  { graph: { ...graph, graphRevision: 5 }, artifact },
  { graph: { ...graph, graphId: 'wrong' }, artifact },
  { graph, artifact: { ...artifact, attemptId: 'earlier' } },
  { graph, artifact: { ...artifact, generation: 1 } },
  { graph, artifact: { ...artifact, nodeId: 'test' } },
])('report read rejects a refusal or stale evidence %#', async response => {
  await mount({ reply: () => response })
  fireEvent.click(screen.getByRole('button', { name: 'View report for Implement API' }))
  await screen.findByText(/Unable to verify this report/)
  expect(screen.queryByText(artifact.text)).toBeNull()
  expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
})

test('the read-only preview closes on revision change and a denied reread stays empty', async () => {
  let revision = 4
  await mount({
    reply: ({ method }) => {
      if (method === 'team/read') return { graph: { ...graph, graphRevision: ++revision } }
      return revision === 4 ? { graph, artifact } : { refused: true }
    },
  })
  const button = screen.getByRole('button', { name: 'View report for Implement API' })
  fireEvent.click(button)
  await screen.findByText(artifact.text)
  fireEvent.click(screen.getByRole('button', { name: 'Check report status' }))
  await screen.findByText('Revision 5')
  expect(screen.queryByText(artifact.text)).toBeNull()
  expect(screen.getByRole('button', { name: 'View report for Implement API' })).toBe(button)
  fireEvent.click(button)
  await screen.findByText(/Unable to verify this report/)
  expect(screen.queryByText(artifact.text)).toBeNull()
})

test('an account switch retires an in-flight report read', async () => {
  let finish!: (value: unknown) => void
  await mount({
    reply: () =>
      new Promise(resolve => {
        finish = resolve
      }),
  })
  fireEvent.click(screen.getByRole('button', { name: 'View report for Implement API' }))
  act(() => notifyAccountContextChange('demo'))
  await act(async () => finish({ graph, artifact }))
  await screen.findByRole('button', { name: 'Release' })
  expect(screen.queryByText(artifact.text)).toBeNull()
})

test('unnegotiated report and copy actions are unavailable', async () => {
  await mount({ canReadReport: false, canCopy: false })
  expect(screen.queryByRole('button', { name: /View report/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /Copy to new draft/ })).toBeNull()
})

test('stopped dispatch stays visible with uncertain attempts and no new control request', async () => {
  const stopped = { ...graph, stopRequested: true }
  const calls = await mount({
    project: stopped,
    locale: 'zh-CN',
    reply: () => ({ graph: stopped, artifact: { ...artifact, integrity: 'legacy' } }),
  })
  await screen.findByText(/已停止派发，原有记录仍需核对/)
  expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '查看「Implement API」的报告' }))
  await screen.findByText(/缺少生成时的单项摘要/)
  expect(screen.getByText(/未验收/)).toBeTruthy()
  expect(calls.some(c => c.method === 'team/control')).toBe(false)
})

test('only an explicit confirmation retries the failed report with the original attempt identity', async () => {
  const project: TeamGraph = {
    ...graph,
    state: 'failed',
    attempts: [
      ...graph.attempts.slice(0, 2),
      {
        nodeId: 'test',
        attemptId: 'failed',
        state: 'failed',
        generation: 1,
        reportFailure: 'truncated',
      },
    ],
  }
  const calls = await mount({
    project,
    reply: ({ method, body }) => ({
      graph: { ...project, graphRevision: 5, state: 'running' },
      operation: {
        method,
        requestId: body?.requestId,
        state: 'accepted',
        graphId: project.graphId,
      },
    }),
  })
  expect(screen.getAllByText(/The report was cut short/).length).toBeGreaterThan(0)
  fireEvent.click(screen.getByRole('button', { name: 'Retry task' }))
  expect(calls.some(c => c.method === 'team/retry')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
  await screen.findByText('Revision 5')
  expect(calls.filter(c => c.method === 'team/retry').map(c => c.body)).toEqual([
    {
      graphId: graph.graphId,
      graphRevision: 4,
      attemptId: 'failed',
      nodeId: 'test',
      requestId: expect.any(String),
    },
  ])
})

test('a negotiated report host can retry an independent failure after a sibling exhausts its attempts', async () => {
  await mount({
    project: {
      ...graph,
      state: 'failed',
      nodes: [reserveMember('api', 'Implement API'), reserveMember('test', 'Verify API')],
      attempts: [
        { nodeId: 'api', attemptId: 'limit', generation: 3, state: 'failed' },
        { nodeId: 'test', attemptId: 'first', generation: 1, state: 'failed' },
      ],
    },
  })
  expect(screen.getAllByRole('button', { name: 'Retry task' })).toHaveLength(1)
})

test('Q35 paused edits compare a rejected stale revision without resending or replacing local changes', async () => {
  const project: TeamGraph = {
    ...graph,
    state: 'draft',
    attempts: [],
    nodes: [reserveMember('api', 'Implement API'), reserveMember('test', 'Verify API', ['api'])],
  }
  const calls = await mount({
    project,
    workspace: true,
    reply: ({ method, action }) => {
      if (action === 'executionStatus')
        return {
          hosted: true,
          runId: 'active-run',
          state: 'paused',
          scheduled: false,
          canStart: true,
          members: [
            { nodeId: 'api', state: 'completed', turnId: 'done' },
            { nodeId: 'test', state: 'ready' },
          ],
        }
      if (method === 'team/plan/validate') return { valid: true, order: ['api', 'test'] }
      if (method === 'team/plan/save') return { refused: true, staleDraft: true }
      if (method === 'team/read')
        return {
          graph: {
            ...project,
            graphRevision: 5,
            nodes: [project.nodes[0], { ...project.nodes[1], title: 'Remote change' }],
          },
        }
      throw Error('Unexpected request')
    },
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Adjust tasks' }))
  expect(screen.getByLabelText('Task 1')).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Task 2'), { target: { value: 'Local change' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  fireEvent.click(screen.getByRole('button', { name: 'Apply changes' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Compare with latest' }))
  await screen.findByText(/Comparing your draft with revision 5/)
  expect(screen.getByTestId('team-draft-changes')).toHaveTextContent('Remote change → Local change')
  expect(screen.getByLabelText('Task 2')).toHaveValue('Local change')
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Copy to new draft' }))
  expect(screen.getByLabelText('Task 2')).toHaveValue('Local change')
  expect(calls.filter(c => c.method === 'team/plan/save').map(c => c.body)).toEqual([
    expect.objectContaining({ graphId: graph.graphId, graphRevision: 4 }),
  ])
  expect(calls.some(c => c.action === 'create' || c.action === 'execute')).toBe(false)
})

async function editConflict(
  mode:
    | 'paused'
    | 'ready'
    | 'running'
    | 'restarted'
    | 'resumed'
    | 'offline'
    | 'again'
    | 'revision' = 'paused'
) {
  const project: TeamGraph = {
    ...graph,
    state: 'draft',
    attempts: [],
    nodes: [
      reserveMember('a', 'Design'),
      reserveMember('b', 'Review'),
      reserveMember('c', 'Verify', ['b']),
    ],
  }
  const latest = {
    ...project,
    graphRevision: 5,
    nodes: [
      project.nodes[0],
      { ...project.nodes[1], title: 'Remote', priority: 'high' },
      project.nodes[2],
    ],
  }
  let reads = 0
  let saves = 0
  const calls = await mount({
    project,
    workspace: true,
    reply: ({ action, method, body }) => {
      if (action === 'executionStatus') {
        reads++
        if (mode === 'offline' && reads > 1) throw Error('disconnected')
        const running = mode === 'resumed' ? reads > 2 : mode === 'running' && reads > 1
        return {
          hosted: true,
          ...(mode === 'revision' && {
            revisionSupported: true,
            runRevision: (reads > 2 ? 'b' : 'a').repeat(64),
          }),
          runId: mode === 'ready' ? undefined : mode === 'restarted' && reads > 1 ? 'other' : 'run',
          state: running ? 'running' : mode === 'ready' ? 'ready' : 'paused',
          scheduled: running,
          canStart: !running,
          members: [
            mode === 'ready'
              ? { nodeId: 'a', state: 'ready' }
              : { nodeId: 'a', state: 'completed', turnId: 'completed' },
            { nodeId: 'b', state: 'ready' },
            { nodeId: 'c', state: 'blocked' },
          ],
        }
      }
      if (method === 'team/plan/validate') return { valid: true, order: ['a', 'b', 'c'] }
      if (method === 'team/read')
        return {
          graph:
            mode === 'again' && saves > 1
              ? {
                  ...latest,
                  graphRevision: 6,
                  nodes: [
                    latest.nodes[0],
                    latest.nodes[1],
                    { ...latest.nodes[2], title: 'Double-check' },
                  ],
                }
              : latest,
        }
      if (method === 'team/plan/save') {
        if (++saves === 1 || mode === 'again') return { refused: true, staleDraft: true }
        return {
          graph: { ...latest, graphRevision: 6, nodes: body?.nodes },
          operation: {
            requestId: body?.requestId,
            state: 'accepted',
            method,
            graphId: graph.graphId,
          },
        }
      }
      throw Error('Unexpected request')
    },
  })
  const edit = await screen.findByRole('button', {
    name: mode === 'ready' ? 'Edit draft' : 'Adjust tasks',
  })
  await waitFor(() => expect(edit).toBeEnabled())
  fireEvent.click(edit)
  fireEvent.change(screen.getByLabelText('Task 2'), { target: { value: 'Local' } })
  fireEvent.click(
    within(screen.getByRole('group', { name: 'Local · Depends on' })).getByLabelText('Design')
  )
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  click('Save draft')
  if (mode !== 'ready') click('Apply changes')
  fireEvent.click(await screen.findByRole('button', { name: 'Compare with latest' }))
  await screen.findByText(/Comparing your draft with revision 5/)
  const writes = () => calls.filter(c => c.method === 'team/plan/save')
  return { calls, click, writes }
}

test.each(['paused', 'ready'] as const)(
  'Q35 a %s project merges only after review and saves against the latest revision',
  async mode => {
    const { calls, click, writes } = await editConflict(mode)
    click('Preview merge')
    const section = await screen.findByTestId('team-draft-merge')
    expect(section).toHaveTextContent('Review')
    expect(section).toHaveTextContent('Local')
    expect(section).toHaveTextContent('Remote')
    expect(screen.getByRole('button', { name: 'Use merged draft' })).toBeDisabled()
    click('Use latest')
    click('Keep mine')
    expect(section).toHaveTextContent('Verify')
    click('Use merged draft')
    expect(screen.getByLabelText('Task 2')).toHaveValue('Local')
    expect(screen.getAllByRole('button', { name: 'High' })[1]).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(
      within(screen.getByRole('group', { name: 'Local · Depends on' })).getByLabelText('Design')
    ).toBeChecked()
    expect(writes()).toHaveLength(1)
    click('Save draft')
    expect(writes()).toHaveLength(1)
    click('Apply changes')
    await waitFor(() => expect(writes()).toHaveLength(2))
    const [first, second] = writes()
    expect(second.body).toMatchObject({
      graphId: graph.graphId,
      graphRevision: 5,
      nodes: [
        { nodeId: 'a', title: 'Design' },
        { nodeId: 'b', title: 'Local', priority: 'high', dependsOn: ['a'] },
        { nodeId: 'c', dependsOn: ['b'] },
      ],
    })
    expect(second.body?.requestId).not.toEqual(first.body?.requestId)
    expect(calls.some(c => c.action === 'execute' || c.method === 'team/start')).toBe(false)
  }
)

test.each(['running', 'restarted', 'offline'] as const)(
  'Q35 %s comparison keeps the local copy without offering an unsafe merge',
  async mode => {
    const { writes } = await editConflict(mode)
    expect(screen.queryByRole('button', { name: 'Preview merge' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Copy to new draft' })).toBeEnabled()
    expect(screen.getByLabelText('Task 2')).toHaveValue('Local')
    expect(writes()).toHaveLength(1)
  }
)

test.each(['resumed', 'revision'] as const)(
  'Q35 a %s change between preview and confirmation blocks the write and preserves the draft',
  async mode => {
    const { click, writes } = await editConflict(mode)
    click('Preview merge')
    click('Keep mine')
    click('Use merged draft')
    click('Save draft')
    click('Apply changes')
    await screen.findByRole('button', { name: 'Compare with latest' })
    expect(writes()).toHaveLength(1)
    expect(screen.getByLabelText('Task 2')).toHaveValue('Local')
  }
)

test('Q35 comparing a second stale save uses the first merge as the new baseline', async () => {
  const { click, writes } = await editConflict('again')
  click('Preview merge')
  click('Keep mine')
  click('Use merged draft')
  click('Save draft')
  click('Apply changes')
  fireEvent.click(await screen.findByRole('button', { name: 'Compare with latest' }))
  await screen.findByText(/Comparing your draft with revision 6/)
  click('Preview merge')
  expect(screen.queryByRole('button', { name: 'Keep mine' })).toBeNull()
  click('Use merged draft')
  expect(screen.getByLabelText('Task 2')).toHaveValue('Local')
  expect(screen.getByLabelText('Task 3')).toHaveValue('Double-check')
  expect(writes().map(row => row.body?.graphRevision)).toEqual([4, 5])
})

test('a recovered stop can be requested again even if the last saved member was running', async () => {
  const project: TeamGraph = {
    ...graph,
    state: 'draft',
    attempts: [],
    nodes: [reserveMember('api', 'Implement API')],
  }
  const requests: string[] = []
  let stopped = false
  await mount({
    project,
    workspace: true,
    reply: ({ action }) => {
      if (action === 'stopExecution') {
        requests.push(action)
        stopped = true
      }
      if (action === 'executionStatus' || action === 'stopExecution')
        return {
          hosted: true,
          runId: 'old',
          canStop: !stopped,
          canStart: false,
          scheduled: false,
          state: stopped ? 'stopped' : 'stopping',
          members: [{ nodeId: 'api', state: stopped ? 'interrupted' : 'running', turnId: 'owned' }],
        }
      throw Error('unexpected')
    },
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Stop project' }))
  expect(requests).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Confirm stop' }))
  await screen.findByText(/Project stopped/)
  expect(requests).toEqual(['stopExecution'])
})

test('strict failure confirmation lists only the ready independent branches', async () => {
  const project: TeamGraph = {
    ...graph,
    state: 'draft',
    attempts: [],
    nodes: [
      reserveMember('a', 'Failed branch'),
      reserveMember('b', 'Independent work'),
      reserveMember('c', 'Dependent work', ['a']),
    ],
  }
  await mount({
    project,
    workspace: true,
    reply: ({ action }) => {
      if (action === 'executionStatus')
        return {
          hosted: true,
          runId: 'prior',
          strict: true,
          state: 'paused',
          canStop: true,
          canStart: true,
          scheduled: false,
          members: [
            { nodeId: 'a', state: 'failed', turnId: 'failed' },
            { nodeId: 'b', state: 'ready' },
            { nodeId: 'c', state: 'blocked' },
          ],
        }
      throw Error('unexpected')
    },
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Continue remaining tasks' }))
  const section = screen.getByText('Next eligible tasks').parentElement!
  expect(section).toHaveTextContent('Independent work')
  expect(section).not.toHaveTextContent('Dependent work')
  expect(section).not.toHaveTextContent('Failed branch')
})

test('a refused revision can withdraw the removed member on its original graph and keep the draft', async () => {
  const project: TeamGraph = {
    ...graph,
    state: 'draft',
    attempts: [],
    nodes: [reserveMember('a', 'Remote input'), reserveMember('b', 'Review')],
  }
  let withdrawn = false
  const calls = await mount({
    project,
    workspace: true,
    assignment: true,
    reply: ({ method, action, body }) => {
      if (action === 'executionStatus')
        return {
          hosted: true,
          state: 'ready',
          scheduled: false,
          members: project.nodes.map(n => ({ nodeId: n.nodeId, state: 'ready' })),
        }
      if (method === 'team/plan/validate') return { valid: true, order: ['b'] }
      if (method === 'team/plan/save') {
        expect(body?.nodes).toEqual([project.nodes[1]])
        return { refused: true, assignmentPending: true }
      }
      if (method === 'team/assignment') {
        expect(body).toMatchObject({ nodeId: 'a', graphId: graph.graphId, graphRevision: 4 })
        withdrawn = body?.action === 'stop'
        return {
          assignment: {
            ...body,
            workerId: 'reader',
            targetId: 'peer',
            workspace: '/approved',
            account: 'helper',
            artifact: 'f'.repeat(64),
            assignmentId: 'a'.repeat(64),
            connection: 'ready',
            state: withdrawn ? 'withdrawn' : 'queued',
            reason: withdrawn ? 'withdrawn' : 'ready',
            ticket: withdrawn ? null : '1'.repeat(64),
            actions: withdrawn ? [] : ['queue', 'run', 'approve', 'stop', 'reconcile'],
          },
        }
      }
      throw Error('Unexpected request')
    },
  })
  const edit = await screen.findByRole('button', { name: 'Edit draft' })
  await waitFor(() => expect(edit).toBeEnabled())
  fireEvent.click(edit)
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Remote input' }))
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Keep my edits' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  await screen.findByText(/Stop or settle outstanding remote tasks before changing this plan/)
  expect(calls.filter(c => c.method === 'team/assignment')).toEqual([])
  fireEvent.change(screen.getByRole('combobox', { name: 'Select member' }), {
    target: { value: 'a' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Check host and receipt' }))
  await screen.findByRole('button', { name: 'Stop task' })
  expect(screen.getByRole('button', { name: 'Reconcile and settle' })).toBeEnabled()
  for (const name of ['Join queue', 'Start task', 'Approve task']) {
    expect(screen.queryByRole('button', { name })).toBeNull()
  }
  fireEvent.click(screen.getByRole('button', { name: 'Stop task' }))
  expect(withdrawn).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
  await screen.findByText(/Withdrawn/)
  expect(calls.filter(c => c.method === 'team/assignment').map(c => c.body?.action)).toEqual([
    'inspect',
    'stop',
  ])
  expect(screen.getByLabelText('Project title')).toHaveValue('Keep my edits')
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled()
  expect(calls.filter(c => c.method === 'team/plan/save')).toHaveLength(1)
})

test('a confirmed report stop settles while the project pane is hidden', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  let release: (() => void) | undefined
  const waiting = new Promise<void>(resolve => {
    release = resolve
  })
  let stops = 0
  const current = { ...graph, state: 'running', attempts: [], nodes: [reserveMember('api', 'API')] }
  const initial = {
    graphId: graph.graphId,
    method: 'team/start',
    requestId: 'first',
    state: 'accepted',
  }
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, input) => {
    const { method, action, body } = input as Call
    if (method === 'capabilities')
      return {
        read: true,
        run: true,
        review: true,
        attached: true,
        executor: 'native',
        reportRecovery: true,
      }
    if (action === 'list')
      return {
        supported: true,
        canReserve: true,
        projects: [root],
        workspacePath: root.workspacePath,
      }
    if (action === 'open') return { root, graph: current, graphs: [current] }
    if (method === 'team/read') return { graph: current, operation: initial }
    if (method === 'team/control' && body?.action === 'stop') {
      stops++
      await waiting
      return {
        graph: { ...current, state: 'stopped', graphRevision: 5 },
        operation: { ...initial, method, requestId: body.requestId },
      }
    }
    throw Error('unexpected operation')
  })
  const view = (visible: boolean) => (
    <I18nextProvider i18n={i18n}>
      <TeamProjects
        serverId="demo"
        paths={['/demo']}
        choices={[]}
        visible={visible}
        refresh={0}
        open={vi.fn()}
        onCreated={vi.fn()}
      />
    </I18nextProvider>
  )
  const { rerender } = render(view(true))
  fireEvent.click(await screen.findByRole('button', { name: 'Release' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
  await waitFor(() => expect(stops).toBe(1))
  rerender(view(false))
  await act(async () => {
    release?.()
    await waiting
  })
  rerender(view(true))
  expect(await screen.findByText(/Report stop accepted/)).toBeTruthy()
  expect(stops).toBe(1)
})
