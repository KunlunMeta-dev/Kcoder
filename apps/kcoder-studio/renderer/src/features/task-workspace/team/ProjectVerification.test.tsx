import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { requestLocalExecutor } from '@/host/localExecutor'
import { reserveMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import { taskWorkspaceResources } from '../locales'
import { ProjectExecution } from './ProjectExecution'

vi.mock('@/host/localExecutor', async original => ({
  ...(await original<object>()),
  requestLocalExecutor: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

const root = {
  deviceId: 'demo',
  workspacePath: '/demo',
  threadId: 'root',
  workId: 'team-project-demo',
}
const graph = {
  threadId: root.threadId,
  workId: root.workId,
  graphId: 'graph',
  graphRevision: 1,
  state: 'draft' as const,
  title: 'Release',
  nodes: [
    reserveMember('implementation', 'API'),
    reserveMember('test', 'Run tests', ['implementation']),
    reserveMember('other', 'Independent'),
  ],
  attempts: [],
}
const ready = {
  state: 'ready',
  hosted: true,
  verificationSupported: true,
  canStart: true,
  scheduled: false,
  members: graph.nodes.map(n => ({
    nodeId: n.nodeId,
    state: n.dependsOn.length ? 'blocked' : 'ready',
  })),
}
const address = { deviceId: root.deviceId, workspacePath: root.workspacePath, threadId: 'member' }
const blocked = (status: string, canStart: boolean) => ({
  ...ready,
  canStart,
  state: 'blocked',
  runId: 'existing',
  members: [
    {
      nodeId: 'implementation',
      state: 'completed',
      turnId: 'turn',
      address,
      verification: {
        status,
        file: 'src/api.ts',
        command: 'node verify.js',
        ...(status === 'command_failed' && { exitCode: 7 }),
      },
    },
    ...ready.members.slice(1),
  ],
})
async function mount(value: unknown = ready, locale: 'en' | 'zh-CN' = 'en', project = graph) {
  const i18n = createInstance()
  await i18n.init({
    lng: locale,
    resources: { [locale]: { taskWorkspace: taskWorkspaceResources[locale] } },
  })
  const open = vi.fn()
  const onEditable = vi.fn()
  const requests: Record<string, unknown>[] = []
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, params) => {
    if (params?.action === 'executionStatus') return value
    requests.push(params!)
    return { ...ready, runId: 'active', state: 'completed', canStart: false }
  })
  render(
    <I18nextProvider i18n={i18n}>
      <ProjectExecution
        root={root}
        graph={project}
        open={open}
        current={() => true}
        active
        onEditable={onEditable}
      />
    </I18nextProvider>
  )
  await screen.findByRole('heading', { name: /Member execution|成员执行/ })
  return { open, requests, onEditable }
}
const start = async () =>
  fireEvent.click(await screen.findByRole('button', { name: 'Run in workspace' }))
const confirm = () => screen.getByRole('button', { name: 'Confirm execution' })

test('only opted-in, nonempty workspace checks are sent once on initial confirmation', async () => {
  const { requests } = await mount()
  await start()
  const summary = screen.getByTestId('team-verification-toggle')
  expect(summary.closest('details')).not.toHaveAttribute('open')
  fireEvent.click(summary)
  fireEvent.change(screen.getByLabelText('Expected file for API'), {
    target: { value: ' src/api.ts ' },
  })
  fireEvent.change(screen.getByLabelText('Check command for API'), {
    target: { value: ' node verify.js ' },
  })
  fireEvent.change(screen.getByLabelText('Check command for Run tests'), {
    target: { value: 'pnpm test' },
  })
  fireEvent.change(screen.getByLabelText('Expected file for Independent'), {
    target: { value: '   ' },
  })
  fireEvent.click(summary)
  expect(summary).toHaveTextContent('2')
  expect(requests).toHaveLength(0)
  fireEvent.click(confirm())
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toMatchObject({
    action: 'execute',
    confirmed: true,
    verification: [
      { nodeId: 'implementation', file: 'src/api.ts', command: 'node verify.js' },
      { nodeId: 'test', command: 'pnpm test' },
    ],
  })
})

test.each([true, false])(
  'empty or unnegotiated checks preserve the original request shape (%s)',
  async supported => {
    const { requests } = await mount({ ...ready, verificationSupported: supported })
    await start()
    if (supported) {
      const summary = screen.getByTestId('team-verification-toggle')
      fireEvent.click(summary)
      fireEvent.change(screen.getByLabelText('Expected file for API'), {
        target: { value: 'a.txt' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      await start()
    } else expect(screen.queryByTestId('team-verification-toggle')).toBeNull()
    fireEvent.click(confirm())
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0]).not.toHaveProperty('verification')
  }
)

test('path and UTF-8 limits keep invalid drafts editable without dispatch', async () => {
  const { requests } = await mount()
  await start()
  fireEvent.click(screen.getByTestId('team-verification-toggle'))
  const file = screen.getByLabelText('Expected file for API')
  const cmd = screen.getByLabelText('Check command for API')
  for (const value of [
    '/repo/x',
    'C:\\repo\\x',
    '../escape',
    'a/./b',
    'a//b',
    'a\\..\\b',
    '名'.repeat(342),
  ]) {
    fireEvent.change(file, { target: { value } })
    expect(file).toHaveAttribute('aria-invalid', 'true')
    expect(confirm()).toBeDisabled()
  }
  fireEvent.change(file, { target: { value: 'src\\api.ts' } })
  for (const value of ['echo one\necho two', '验'.repeat(171)]) {
    fireEvent.change(cmd, { target: { value } })
    expect(cmd).toHaveAttribute('aria-invalid', 'true')
    expect(confirm()).toBeDisabled()
  }
  fireEvent.change(cmd, { target: { value: 'node test.js' } })
  expect(confirm()).toBeEnabled()
  expect(requests).toHaveLength(0)
})

test.each([
  ['command_failed', /Check command failed/],
  ['command_missing', /No matching foreground command/],
  ['file_changed', /File changed/],
] as const)(
  'Q40 and Q42 preserve the completed turn and evidence when verification is %s',
  async (status, text) => {
    const { open, requests } = await mount(blocked(status, false))
    const item = (await screen.findByText(text)).closest('li')!
    expect(within(item).getByText('Turn ended')).toBeTruthy()
    expect(item).toHaveAttribute('data-member-state', 'completed')
    if (status === 'command_failed') expect(item).toHaveTextContent('Exit code 7')
    if (status === 'command_missing') expect(item).toHaveTextContent(/working directory.*Hook/)
    expect(within(item).getByText('src/api.ts')).toBeTruthy()
    expect(within(item).getByText('node verify.js')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Recheck delivery' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Run in workspace' })).toBeNull()
    fireEvent.click(within(item).getByRole('button', { name: 'Open member chat for API' }))
    expect(open).toHaveBeenCalledWith(address)
    expect(requests).toHaveLength(0)
  }
)

test.each(['file_missing', 'file_changed', 'unverifiable'])(
  'rechecking %s uses the existing run with no new rules',
  async status => {
    const prior = blocked(status, true)
    const proof = 'c'.repeat(64)
    const check = {
      ...prior.members[0].verification,
      ...(status === 'file_changed' && { digest: proof }),
    }
    const { requests } = await mount({
      ...prior,
      members: [{ ...prior.members[0], verification: check }, ...prior.members.slice(1)],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Recheck delivery' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Release')
    expect(dialog).toHaveTextContent('node verify.js')
    if (status === 'file_changed') {
      expect(dialog).toHaveTextContent(proof)
      expect(dialog).toHaveTextContent(/original digest/)
    }
    expect(screen.queryByTestId('team-verification-toggle')).toBeNull()
    expect(requests).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Recheck and continue' }))
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0]).toMatchObject({ action: 'execute', runId: 'existing', confirmed: true })
    expect(requests[0]).not.toHaveProperty('verification')
  }
)

test('Chinese verification status and digest remain separate from turn completion', async () => {
  const verified = {
    nodeId: 'implementation',
    state: 'completed',
    verification: { status: 'verified', file: 'api.ts', digest: 'a'.repeat(64) },
  }
  await mount(
    {
      ...ready,
      runId: 'done',
      canStart: false,
      state: 'completed',
      members: [verified, ...ready.members.slice(1)],
    },
    'zh-CN'
  )
  await screen.findByText('交付已核实')
  expect(screen.getByText('a'.repeat(64))).toBeTruthy()
  expect(screen.getByText('本轮已结束')).toBeTruthy()
})

test('a paused run never accepts edited checks or treats pending evidence as a released dependency', async () => {
  const paused = blocked('pending', true)
  paused.state = 'paused'
  paused.members[1].state = 'ready'
  const { requests } = await mount(paused)
  fireEvent.click(await screen.findByRole('button', { name: 'Continue remaining tasks' }))
  const modal = screen.getByRole('dialog')
  expect(within(modal).queryByTestId('team-verification-toggle')).toBeNull()
  expect(
    within(modal)
      .getAllByRole('listitem')
      .map(row => row.textContent)
  ).toEqual(['Independent'])
  fireEvent.click(confirm())
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toMatchObject({ action: 'execute', runId: 'existing' })
  expect(requests[0]).not.toHaveProperty('verification')
})

test('a host refusal to continue prevents rechecking a different missing file', async () => {
  const stale = blocked('file_missing', false)
  const prior = blocked('file_changed', true).members[0]
  const { requests } = await mount({
    ...stale,
    members: [...stale.members.slice(0, 2), { ...prior, nodeId: 'other' }],
  })
  await screen.findByText('File changed since verification')
  expect(screen.queryByRole('button', { name: 'Recheck delivery' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Run in workspace' })).toBeNull()
  expect(requests).toHaveLength(0)
})

test.each(['command_failed', 'command_missing'])(
  'the host can recheck a missing prerequisite alongside %s without replaying it',
  async status => {
    const paused = blocked('file_missing', true)
    const { requests } = await mount({
      ...paused,
      state: 'paused',
      strict: false,
      members: [
        ...paused.members.slice(0, 2),
        {
          nodeId: 'other',
          state: 'completed',
          turnId: 'other-turn',
          verification: { status, file: 'locked.txt', command: 'pnpm test' },
        },
      ],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Recheck delivery' }))
    const modal = screen.getByRole('dialog')
    expect(modal).toHaveTextContent('src/api.ts')
    expect(modal).toHaveTextContent('node verify.js')
    expect(modal).not.toHaveTextContent('locked.txt')
    expect(modal).not.toHaveTextContent('pnpm test')
    expect(modal).toHaveTextContent(/remain blocked/)
    fireEvent.click(screen.getByRole('button', { name: 'Recheck and continue' }))
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0]).toMatchObject({ action: 'execute', runId: 'existing', confirmed: true })
    expect(requests[0]).not.toHaveProperty('verification')
  }
)

test('an unstarted member with an existing check cannot be repurposed by editing a paused run', async () => {
  const { onEditable } = await mount({
    ...ready,
    runId: 'paused',
    state: 'paused',
    members: [
      { ...ready.members[0], state: 'completed', address, turnId: 'first' },
      {
        ...ready.members[1],
        state: 'ready',
        verification: { command: 'node verify.js', status: 'pending' },
      },
      ready.members[2],
    ],
  })
  await waitFor(() =>
    expect(onEditable).toHaveBeenLastCalledWith({
      runId: 'paused',
      locked: ['implementation', 'test'],
      fixedMembers: false,
      canReviseLayout: false,
    })
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Continue remaining tasks' }))
  expect(screen.getByRole('dialog')).toHaveTextContent('node verify.js')
  expect(screen.queryByTestId('team-verification-toggle')).toBeNull()
})

test('strict mode offers only the independent unstarted task when the host permits continuation', async () => {
  const nodes = [
    reserveMember('a', 'A'),
    reserveMember('b', 'B'),
    reserveMember('c', 'C', ['b']),
    reserveMember('d', 'D', ['a']),
  ]
  const { requests } = await mount(
    {
      ...ready,
      runId: 'strict-run',
      strict: true,
      state: 'paused',
      members: [
        {
          nodeId: 'a',
          state: 'completed',
          verification: { command: 'check A', status: 'command_failed', exitCode: 7 },
        },
        { nodeId: 'b', state: 'completed', verification: { file: 'b.txt', status: 'verified' } },
        { nodeId: 'c', state: 'ready' },
        { nodeId: 'd', state: 'blocked' },
      ],
    },
    'en',
    { ...graph, nodes }
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Continue independent tasks' }))
  const modal = screen.getByRole('dialog')
  expect(modal).toHaveTextContent('Release')
  expect(modal).toHaveTextContent('check A')
  expect(modal).toHaveTextContent('b.txt')
  expect(
    within(modal)
      .getAllByRole('listitem')
      .map(row => row.textContent)
  ).toEqual(['C'])
  expect(requests).toHaveLength(0)
  fireEvent.click(within(modal).getByRole('button', { name: 'Confirm continuation' }))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toMatchObject({
    action: 'execute',
    runId: 'strict-run',
    strict: true,
    confirmed: true,
  })
  expect(requests[0]).not.toHaveProperty('verification')
})
