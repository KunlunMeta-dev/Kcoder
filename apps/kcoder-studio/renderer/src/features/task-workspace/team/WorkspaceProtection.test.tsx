import { useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { requestLocalExecutor } from '@/host/localExecutor'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import { hostedExecution } from '@/kcoder/gateway/runtime/teamHostedExecution'
import { reserveMember, type RunContext } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import type { ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import { taskWorkspaceResources } from '../locales'
import { WorkspacePolicy, WorkspaceQueue } from './WorkspaceProtection'
import { layoutReady, pickReady, proposedLayout, unprotected } from './workspaceLayout'

vi.mock('@/host/localExecutor', async original => ({
  ...(await original<object>()),
  requestLocalExecutor: vi.fn(),
}))
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

const root = {
  deviceId: 'local',
  workspacePath: '/project',
  threadId: 'root',
  workId: 'team-project-demo',
}
const graph = {
  threadId: root.threadId,
  workId: root.workId,
  title: 'Demo',
  graphId: 'demo',
  graphRevision: 3,
  state: 'draft' as const,
  attempts: [],
  nodes: [reserveMember('api', 'API'), reserveMember('test', 'Tests')],
}
const baseCommit = 'a'.repeat(40)
const members = graph.nodes.map(n => ({ nodeId: n.nodeId, readOnly: false }))
const layout = { mode: 'worktree' as const, baseCommit, members }
const running: ProjectTurn = {
  hosted: true,
  layoutSupported: true,
  layout,
  state: 'completed',
  canStart: false,
  scheduled: false,
  runId: 'run',
  members: members.map(m => ({ nodeId: m.nodeId, state: 'completed', turnId: 'turn-' + m.nodeId })),
}
const preview = {
  graphId: graph.graphId,
  graphRevision: graph.graphRevision,
  git: true,
  dirty: false,
  baseCommit,
}
const changes = {
  graphId: graph.graphId,
  graphRevision: graph.graphRevision,
  runId: 'run',
  nodeId: 'api',
  branch: 'kcoder/member-run-api',
  path: '/worktrees/api',
  baseCommit,
  head: 'b'.repeat(40),
  state: 'ready',
  digest: 'c'.repeat(64),
  patch: '+member content',
  files: ['src/api.ts'],
}
const rpc = vi.mocked(requestLocalExecutor)
const byButton = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(byButton(name))
const inspect = () => click('Review · API')
async function mount(
  element = <WorkspaceQueue root={root} graph={graph} result={running} active />
) {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  return render(element, {
    wrapper: ({ children }) => <I18nextProvider i18n={i18n}>{children}</I18nextProvider>,
  })
}

test('only the reviewed digest can be applied, with explicit confirmation and the original owner', async () => {
  rpc
    .mockResolvedValueOnce(changes)
    .mockResolvedValueOnce({ ...changes, state: 'applied', appliedBy: 'operator' })
  await mount()
  inspect()
  await screen.findByText(changes.patch)
  expect(screen.getByText(changes.path)).toBeVisible()
  expect(screen.getByText(changes.files[0])).toBeVisible()
  click('Apply to workspace')
  expect(screen.getByText(root.workspacePath)).toBeVisible()
  expect(rpc).toHaveBeenCalledTimes(1)
  click('Confirm application')
  await screen.findByText(/Applied by.*operator/)
  expect(rpc.mock.calls.map(call => call[1])).toEqual([
    {
      ...root,
      graphId: 'demo',
      graphRevision: 3,
      runId: 'run',
      nodeId: 'api',
      action: 'workspaceDiff',
    },
    {
      ...root,
      graphId: 'demo',
      graphRevision: 3,
      runId: 'run',
      nodeId: 'api',
      action: 'workspaceApply',
      requestId: expect.any(String),
      confirmed: true,
      digest: changes.digest,
    },
  ])
  expect(screen.queryByText('Apply to workspace')).toBeNull()
})

test.each(['unchanged', 'matches', 'unconfirmed'])(
  'a %s receipt only allows explicit reconciliation, never patch replay',
  async state => {
    rpc
      .mockResolvedValueOnce({ ...changes, state })
      .mockResolvedValueOnce({ ...changes, state: 'closed' })
    await mount()
    inspect()
    await screen.findByText(changes.patch)
    expect(screen.queryByText('Apply to workspace')).toBeNull()
    click('Review original request')
    expect(screen.getByText(/No patch is replayed/)).toBeVisible()
    expect(rpc).toHaveBeenCalledTimes(1)
    click('Close review')
    await screen.findByText(/Review closed/)
    expect(rpc.mock.calls[1][1]).toMatchObject({
      action: 'workspaceReconcile',
      confirmed: true,
      digest: changes.digest,
    })
    expect(screen.queryByText('Review original request')).toBeNull()
  }
)

test.each(['viewer', 'previous', 'blocked', 'conflict', 'empty', 'stale', 'closed'])(
  'a %s comparison stays read only',
  async state => {
    rpc.mockResolvedValue({ ...changes, state })
    await mount()
    inspect()
    await screen.findByText(changes.patch)
    expect(screen.queryByText('Apply to workspace')).toBeNull()
    expect(screen.queryByText('Review original request')).toBeNull()
    click('Cancel')
    expect(rpc).toHaveBeenCalledTimes(1)
  }
)

test('a lost application response requires a fresh diff, without replaying the write', async () => {
  rpc
    .mockResolvedValueOnce(changes)
    .mockRejectedValueOnce(Error('lost'))
    .mockResolvedValueOnce({ ...changes, state: 'matches' })
  await mount()
  inspect()
  await screen.findByText(changes.patch)
  click('Apply to workspace')
  click('Confirm application')
  await screen.findByText(/Could not confirm/)
  expect(screen.queryByTestId('workspace-changes')).toBeNull()
  inspect()
  await screen.findByText('Review original request')
  expect(rpc.mock.calls.map(c => c[1]?.action)).toEqual([
    'workspaceDiff',
    'workspaceApply',
    'workspaceDiff',
  ])
})

test.each([
  { nodeId: 'other' },
  { runId: 'other' },
  { graphRevision: 2 },
  { baseCommit: 'd'.repeat(40) },
  { digest: 'x' },
])('invalid comparison identity %o cannot open a patch', async invalid => {
  rpc.mockResolvedValue({ ...changes, ...invalid })
  await mount()
  inspect()
  await screen.findByText(/Could not confirm/)
  expect(screen.queryByText(changes.patch)).toBeNull()
})

test('changing owner or account clears a confirmed diff and drops a late comparison', async () => {
  const pending = Promise.withResolvers<typeof changes>()
  rpc.mockResolvedValueOnce(changes).mockImplementationOnce(() => pending.promise)
  const view = await mount()
  inspect()
  await screen.findByText(changes.patch)
  click('Apply to workspace')
  act(() => notifyAccountContextChange(root.deviceId))
  expect(screen.queryByText(changes.patch)).toBeNull()
  inspect()
  view.rerender(
    <WorkspaceQueue
      root={{ ...root, workspacePath: '/new' }}
      graph={graph}
      result={running}
      active
    />
  )
  await act(async () => pending.resolve(changes))
  expect(screen.queryByTestId('workspace-changes')).toBeNull()
  expect(rpc).toHaveBeenCalledTimes(2)
})

test('a different patch digest in an application reply cannot report success', async () => {
  rpc.mockResolvedValueOnce(changes).mockResolvedValueOnce({
    ...changes,
    digest: 'f'.repeat(64),
    state: 'applied',
    appliedBy: 'other',
  })
  await mount()
  inspect()
  await screen.findByText(changes.patch)
  click('Apply to workspace')
  click('Confirm application')
  await screen.findByText(/Could not confirm/)
  expect(screen.queryByText(/Applied by/)).toBeNull()
})

function Policy() {
  const [value, change] = useState(unprotected)
  const commands = new Set(['api'])
  const proposal = proposedLayout(value, graph)
  return (
    <>
      <WorkspacePolicy
        root={root}
        graph={graph}
        commands={commands}
        value={value}
        change={change}
      />
      <button disabled={!layoutReady(proposal, value, commands)}>Continue</button>
      <output>{JSON.stringify(proposal ?? null)}</output>
    </>
  )
}

test('folder protection validates directory entries and forbids commands on read-only members', async () => {
  await mount(<Policy />)
  click('Protected folders')
  const path = screen.getByLabelText('Workspace for API')
  for (const value of [
    '../escape',
    '/root',
    'a/.Git',
    'x//y',
    'src/../test',
    'C:\\data',
    '名'.repeat(342),
  ]) {
    fireEvent.change(path, { target: { value } })
    expect(byButton('Continue')).toBeDisabled()
    expect(path).toHaveAttribute('aria-invalid', 'true')
  }
  fireEvent.change(path, { target: { value: ' src\\api ' } })
  expect(screen.getByText(/"directory":"src\/api"/)).toBeVisible()
  fireEvent.click(screen.getByLabelText('Read only for API'))
  expect(byButton('Continue')).toBeDisabled()
  fireEvent.click(screen.getByLabelText('Read only for API'))
  expect(byButton('Continue')).toBeEnabled()
  click('Shared')
  expect(screen.getByText('null')).toBeVisible()
  expect(rpc).not.toHaveBeenCalled()
})

test('folder scheduling serializes overlapping writers and permits sibling folders and readers', () => {
  const access = ['src', 'SRC/api', 'src2', 'tests', 'tests'].map((directory, i) => ({
    nodeId: String(i),
    directory,
    readOnly: i >= 3,
  }))
  const protectedLayout = { mode: 'protected' as const, members: access }
  expect(pickReady(access, 4, protectedLayout).map(n => n.nodeId)).toEqual(['0', '2', '3', '4'])
  expect(pickReady(access.slice(1), 2, protectedLayout, ['0']).map(n => n.nodeId)).toEqual([
    '2',
    '3',
  ])
})

test('worktree execution requires a clean preview for this exact project and ignores stale replies', async () => {
  const pending = Promise.withResolvers<typeof preview>()
  rpc
    .mockResolvedValueOnce({ ...preview, graphRevision: 2 })
    .mockResolvedValueOnce({ ...preview, dirty: true })
    .mockImplementationOnce(() => pending.promise)
    .mockResolvedValueOnce(preview)
  await mount(<Policy />)
  click('Git worktrees')
  await screen.findByText(/Repository check failed/)
  expect(byButton('Continue')).toBeDisabled()
  click('Git worktrees')
  await screen.findByText(/uncommitted changes/)
  expect(byButton('Continue')).toBeDisabled()
  click('Git worktrees')
  click('Shared')
  await act(async () => pending.resolve(preview))
  expect(screen.getByText('null')).toBeVisible()
  click('Git worktrees')
  await screen.findByText(baseCommit.slice(0, 12))
  expect(byButton('Continue')).toBeEnabled()
  act(() => notifyAccountContextChange(root.deviceId))
  await waitFor(() => expect(screen.queryByText(baseCommit.slice(0, 12))).toBeNull())
})

const status = {
  graphId: 'demo',
  graphRevision: 3,
  runId: 'run',
  state: 'paused',
  strict: false,
  scheduled: false,
  canStart: true,
  canStop: true,
  layout,
  members: members.map(m => ({ nodeId: m.nodeId, state: 'ready' })),
}
function setup(supports = true, revised = false) {
  const request = vi.fn()
  const client = {
    supportsExperimental: (name: string) =>
      name === 'teamRunV2' ||
      (supports && name === 'teamWorkspaceLayoutV1') ||
      (revised && name === 'teamRunRevisionV1'),
    request,
  }
  const runtime = {
    tasks: new Map([
      [
        'task',
        {
          taskId: 'task',
          serverId: root.deviceId,
          threadId: root.threadId,
          workspacePath: root.workspacePath,
        },
      ],
    ]),
    taskIndexReview: new Set(),
    threadKey: () => 'task',
    clientByTask: new Map([['task', client]]),
    appServerDisconnectedClients: new Set(),
  } as unknown as RunContext['runtime']
  const ctx: RunContext = {
    root,
    runtime,
    server: { id: 'local' } as RunContext['server'],
    graphId: graph.graphId,
    check: async () => {},
  }
  return { request, ctx }
}

const start = { action: 'execute', confirmed: true, requestId: 'launch', layout }
const prior: ProjectTurn = { state: 'ready', scheduled: false, canStart: true, members: [] }
test.each([
  null,
  { ...layout, baseCommit: 'b'.repeat(40) },
  { ...layout, members: members.map(m => ({ ...m, readOnly: true })) },
])('a changed or omitted layout in the start receipt is rejected (%o)', async received => {
  const { ctx, request } = setup()
  request
    .mockResolvedValueOnce({ ...status, runId: null, layout: null })
    .mockResolvedValueOnce({ ...status, layout: received })
  await expect(hostedExecution(ctx, graph, start, prior)).rejects.toThrow('TEAM_RECEIPT_INVALID')
  expect(request).toHaveBeenCalledTimes(2)
})

test('negotiated scoped resume cannot downgrade to an older layout-free response', async () => {
  const { ctx, request } = setup()
  request.mockResolvedValueOnce(status).mockResolvedValueOnce({ ...status, layout: null })
  await expect(
    hostedExecution(ctx, graph, { ...start, layout: undefined, runId: 'run' }, undefined)
  ).rejects.toThrow('TEAM_RECEIPT_INVALID')
  expect(request.mock.calls[1][1]).toMatchObject({ action: 'resume_scoped' })
})

test('an unnegotiated layout or a legacy read-only view cannot authorize resume', async () => {
  const { ctx, request } = setup(false)
  request
    .mockResolvedValueOnce(status)
    .mockResolvedValueOnce({ ...status, layout: null, canStart: false })
  await expect(
    hostedExecution(ctx, graph, { action: 'executionStatus' }, undefined)
  ).rejects.toThrow('TEAM_RECEIPT_INVALID')
  await expect(
    hostedExecution(ctx, graph, { ...start, layout: undefined, runId: 'run' }, undefined)
  ).rejects.toThrow('TEAM_PROJECT_CHANGED')
  expect(request).toHaveBeenCalledTimes(2)
})

test('a Windows worktree path limit prevents confirmation and keeps protected folders available', async () => {
  rpc.mockResolvedValueOnce({ ...preview, pathTooLong: true })
  await mount(<Policy />)
  click('Git worktrees')
  await screen.findByText(/Git for Windows cannot create a worktree/)
  expect(byButton('Continue')).toBeDisabled()
  expect(screen.queryByLabelText('Read only for API')).toBeNull()
  click('Protected folders')
  expect(byButton('Continue')).toBeEnabled()
  expect(screen.getByLabelText('Workspace for API')).toBeVisible()
})

test('a missing worktree can close an unconfirmed original request without fabricating a head or replaying a patch', async () => {
  const missing = { ...changes, head: '', patch: '', files: [], state: 'unconfirmed' }
  rpc.mockResolvedValueOnce(missing).mockResolvedValueOnce({ ...missing, state: 'closed' })
  await mount()
  inspect()
  await screen.findByText(/→ —/)
  click('Review original request')
  click('Close review')
  await screen.findByText(/Review closed/)
  expect(rpc.mock.calls.map(c => c[1]?.action)).toEqual(['workspaceDiff', 'workspaceReconcile'])
})

test('a read-only member cannot apply a patch even if the comparison advertises ready', async () => {
  rpc.mockResolvedValue(changes)
  await mount(
    <WorkspaceQueue
      root={root}
      graph={graph}
      active
      result={{
        ...running,
        layout: { ...layout, members: members.map(m => ({ ...m, readOnly: true })) },
      }}
    />
  )
  inspect()
  await screen.findByText(/Could not confirm/)
  expect(screen.queryByText('Apply to workspace')).toBeNull()
})

test('a successful start accepts only the reviewed folder and read-only binding', async () => {
  const protectedLayout = {
    mode: 'protected' as const,
    members: members.map(m => ({ ...m, directory: m.nodeId, readOnly: m.nodeId === 'api' })),
  }
  const { ctx, request } = setup()
  request
    .mockResolvedValueOnce({ ...status, runId: null, layout: null })
    .mockResolvedValueOnce({ ...status, layout: protectedLayout })
  await expect(
    hostedExecution(ctx, graph, { ...start, layout: protectedLayout }, prior)
  ).resolves.toMatchObject({ layout: protectedLayout })
  await expect(
    hostedExecution(
      ctx,
      graph,
      {
        ...start,
        layout: {
          ...protectedLayout,
          members: members.map(m => ({ ...m, directory: '../escape' })),
        },
      },
      prior
    )
  ).rejects.toThrow('TEAM_LAYOUT_INVALID')
  expect(request).toHaveBeenCalledTimes(2)
})

test.each(['previous', 'viewer'])(
  'a missing %s worktree still displays a read-only review without a head',
  async state => {
    rpc.mockResolvedValueOnce({ ...changes, state, path: '', head: '', files: [], patch: '' })
    await mount()
    inspect()
    await screen.findByText(/→ —/)
    expect(screen.queryByText('Review original request')).toBeNull()
    expect(screen.queryByText('Apply to workspace')).toBeNull()
  }
)

test('a comparison cannot report an apply owner without its actual applied receipt', async () => {
  rpc.mockResolvedValueOnce({ ...changes, appliedBy: 'wrong' })
  await mount()
  inspect()
  await screen.findByText(/Could not confirm/)
  expect(screen.queryByText('wrong')).toBeNull()
})

test('an in-flight read cannot replace confirmed access with a later form edit', async () => {
  const { ctx, request } = setup()
  const draft = structuredClone(layout)
  request
    .mockImplementationOnce(async () => {
      draft.members[0].readOnly = true
      return { ...status, runId: null, layout: null }
    })
    .mockResolvedValueOnce(status)
  await hostedExecution(ctx, graph, { ...start, layout: draft }, prior)
  expect(request.mock.calls[1][1].layout).toEqual(layout)
})

test('a revised host requires a current confirmation and cannot silently change a bound member', async () => {
  const { ctx, request } = setup(true, true)
  const assigned = { nodeId: 'api', threadId: 'assigned', state: 'completed', turnId: 'one' }
  const original = {
    ...status,
    runRevision: 'b'.repeat(64),
    members: [assigned, status.members[1]],
  }
  const previous = { ...start, runId: 'run', expectedRunRevision: 'a'.repeat(64) }
  request.mockResolvedValueOnce(original)
  await expect(hostedExecution(ctx, graph, previous, undefined)).rejects.toThrow(
    'TEAM_PROJECT_CHANGED'
  )
  const current = { ...previous, expectedRunRevision: original.runRevision }
  request.mockResolvedValueOnce(original)
  await expect(
    hostedExecution(
      ctx,
      graph,
      {
        ...current,
        layout: { ...layout, members: [{ ...members[0], readOnly: true }, members[1]] },
      },
      undefined
    )
  ).rejects.toThrow('TEAM_LAYOUT_INVALID')
  const updated = { ...layout, members: [members[0], { ...members[1], readOnly: true }] }
  const resumed = {
    ...original,
    layout: updated,
    runRevision: 'c'.repeat(64),
    state: 'running',
    scheduled: true,
  }
  request.mockResolvedValueOnce(original).mockResolvedValueOnce(resumed)
  const result = await hostedExecution(ctx, graph, { ...current, layout: updated }, undefined)
  expect(request.mock.calls.filter(([method]) => method === 'team/run/control')).toHaveLength(1)
  expect(request.mock.calls.at(-1)?.[1]).toMatchObject({
    expectedRunRevision: original.runRevision,
    action: 'resume_scoped',
    layout: updated,
  })
  expect(result?.layout).toEqual(updated)
  expect(result?.runRevision).toBe(resumed.runRevision)
})

test.each(['stopping', 'stopped', 'completed', 'blocked'])(
  'a recovered stop checks %s without issuing a second stop',
  async state => {
    const { ctx, request } = setup(true, true)
    request.mockResolvedValueOnce({ ...status, runRevision: 'a'.repeat(64), state, canStop: false })
    expect(
      (
        await hostedExecution(
          ctx,
          graph,
          { action: 'stopExecution', runId: 'run', confirmed: true, requestId: 'stop' },
          undefined
        )
      )?.state
    ).toBe(state)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][0]).toBe('team/run/read')
  }
)
