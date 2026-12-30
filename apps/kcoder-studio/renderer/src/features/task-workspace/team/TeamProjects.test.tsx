import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import {
  requestLocalExecutor,
  subscribeLocalExecutorEvents,
  type LocalExecutorEvent,
} from '@/host/localExecutor'
import {
  notifyAccountContextChange,
  updateVerifiedAccountContextScope,
} from '@/kcoder/accountContextEvents'
import { taskWorkspaceResources } from '../locales'
import { TeamProjects } from './TeamProjects'
import { ProjectExecution } from './ProjectExecution'
import { workspaceStop } from './workspaceStop'

vi.mock('@/host/localExecutor', async original => ({
  ...(await original<object>()),
  requestLocalExecutor: vi.fn(),
  subscribeLocalExecutorEvents: vi.fn(),
}))

const directory = { supported: true, projects: [], incomplete: false, workspacePath: '/demo' }
async function mount(locale: 'en' | 'zh-CN' = 'en') {
  const i18n = createInstance()
  await i18n.init({
    lng: locale,
    resources: { [locale]: { taskWorkspace: taskWorkspaceResources[locale] } },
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
  return (visible: boolean) => rerender(view(visible))
}

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

test('empty board supports drafting, dependencies and deleting a prerequisite without a model call', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue(directory)
  await mount()
  await screen.findByRole('heading', { name: 'Create your first team project' })
  fireEvent.click(screen.getByRole('button', { name: 'New project' }))
  const [project, first, second] = screen.getAllByRole('textbox')
  fireEvent.change(project, { target: { value: 'Release' } })
  fireEvent.change(first, { target: { value: 'Collect' } })
  fireEvent.change(second, { target: { value: 'Review' } })
  expect(screen.getByTestId('team-plan-stages').querySelectorAll('[data-edge]')).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: /1 Collect/ }))
  expect(screen.getByTestId('team-plan-stages').querySelector('[data-edge="1-2"]')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Remove.*Collect/ }))
  expect(screen.getByRole('alert')).toHaveTextContent('Review')
  expect(screen.getAllByRole('textbox')).toHaveLength(3)
  fireEvent.click(screen.getByRole('button', { name: /1 Collect/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Run in sequence' }))
  expect(screen.getByTestId('team-plan-stages').querySelector('[data-edge="1-2"]')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Undo sequence' }))
  fireEvent.click(screen.getByRole('button', { name: /Remove.*Collect/ }))
  expect(screen.getAllByRole('textbox')).toHaveLength(2)
  expect(requestLocalExecutor).toHaveBeenCalledTimes(1)
  vi.mocked(requestLocalExecutor).mockRejectedValue(new Error('connection lost'))
  fireEvent.click(screen.getByRole('button', { name: 'Save project' }))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Check and continue saving' }))
  await waitFor(() => expect(requestLocalExecutor).toHaveBeenCalledTimes(3))
  const [, before, retry] = vi.mocked(requestLocalExecutor).mock.calls.map(c => c[1])
  expect(before).toMatchObject({
    action: 'create',
    plan: { title: 'Release', tasks: [{ title: 'Review', dependsOn: [] }] },
    recover: false,
  })
  expect(retry).toEqual({ ...before, recover: true })
})

test('the drawn prerequisites for 3 and its saved IDs agree when only 2 is selected', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue(directory)
  await mount()
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }))
  fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
  const inputs = screen.getAllByRole('textbox')
  for (const [i, name] of ['Research', 'Market', 'Supply', 'Summary'].entries())
    fireEvent.change(inputs[i], { target: { value: name } })
  const graph = screen.getByTestId('team-plan-stages')
  const edges = () =>
    Array.from(graph.querySelectorAll('[data-edge]'), item => item.getAttribute('data-edge'))
  const task = (index: number) => graph.querySelector('[data-node="' + index + '"]')!
  fireEvent.click(screen.getByRole('button', { name: '2 Supply' }))
  expect(edges()).toEqual(['2-3'])
  expect(task(3)).toHaveTextContent('Waits only for 2')
  fireEvent.click(task(1))
  fireEvent.click(task(3))
  expect(new Set(edges())).toEqual(new Set(['1-3', '2-3']))
  expect(task(3)).toHaveTextContent('Waits for all of 1, 2')
  fireEvent.click(task(1))
  fireEvent.click(task(3))
  expect(edges()).toEqual(['2-3'])
  vi.mocked(requestLocalExecutor).mockRejectedValue(new Error('no response'))
  fireEvent.click(screen.getByRole('button', { name: 'Save project' }))
  await screen.findByRole('alert')
  const submission = vi.mocked(requestLocalExecutor).mock.calls.at(-1)![1] as {
    plan: { tasks: { id: string; dependsOn: string[] }[] }
  }
  const [one, two, three] = submission.plan.tasks
  expect(one.dependsOn).toEqual([])
  expect(two.dependsOn).toEqual([])
  expect(three.dependsOn).toEqual([two.id])
})

test('Q51 a local split requires acceptance, exposes cost, and never sends a request before save', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue({ ...directory, canSetPriority: true })
  await mount()
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }))
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Release notes' } })
  click('Limited auto-adjustment')
  click('Suggest a task split')
  expect(screen.getByTestId('team-coordination-preview')).toHaveTextContent('may incur charges')
  expect(screen.getByLabelText('Task 1')).toHaveValue('')
  expect(screen.queryByLabelText('Task 3')).toBeNull()
  click('Add to draft')
  expect(screen.getByLabelText('Task 2')).toHaveValue('Release notes')
  expect((screen.getByLabelText('Task 3') as HTMLInputElement).value).toContain('Check')
  expect(screen.getByTestId('team-plan-stages').querySelectorAll('[data-edge]')).toHaveLength(2)
  expect(requestLocalExecutor).toHaveBeenCalledTimes(1)
  vi.mocked(requestLocalExecutor).mockRejectedValue(new Error('no response'))
  click('Save project')
  await screen.findByRole('alert')
  expect(requestLocalExecutor).toHaveBeenCalledTimes(2)
  const input = vi.mocked(requestLocalExecutor).mock.calls[1][1] as {
    plan: { tasks: { id: string; dependsOn: string[] }[] }
  }
  const [scope, work, review] = input.plan.tasks
  expect(work.dependsOn).toEqual([scope.id])
  expect(review.dependsOn).toEqual([work.id])
})

test('a declined split is retained as a choice, with manual input intact and no model request', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue(directory)
  await mount()
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }))
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Scope' } })
  fireEvent.click(screen.getByRole('button', { name: 'Suggest a task split' }))
  fireEvent.click(screen.getByRole('button', { name: 'Keep manual plan' }))
  expect(screen.getByTestId('team-coordination-history')).toHaveTextContent('Kept manual plan')
  fireEvent.change(screen.getByLabelText('Task 1'), { target: { value: 'Original task' } })
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'New scope' } })
  expect(screen.queryByRole('button', { name: 'Suggest a task split' })).toBeNull()
  expect(screen.getByLabelText('Task 1')).toHaveValue('Original task')
  expect(requestLocalExecutor).toHaveBeenCalledTimes(1)
})

test('a refused assignment remains visible until an explicit receipt refresh', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const root = {
    deviceId: 'demo',
    workspacePath: '/demo',
    threadId: 'root',
    workId: 'team-project-demo',
  }
  const node = {
    nodeId: 'one',
    title: 'Review',
    sourceThreadId: 'first',
    workId: 'work-one',
    dependsOn: [],
  }
  const ready = {
    state: 'ready',
    members: [{ nodeId: 'one', state: 'ready' }],
    canStart: true,
    scheduled: false,
  }
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(ready)
    .mockResolvedValueOnce({
      state: 'blocked',
      members: [{ nodeId: 'one', state: 'busy' }],
      canStart: false,
      scheduled: false,
    })
    .mockResolvedValue(ready)
  render(
    <I18nextProvider i18n={i18n}>
      <ProjectExecution
        root={root}
        graph={{
          threadId: root.threadId,
          workId: root.workId,
          graphId: 'graph',
          graphRevision: 1,
          state: 'draft',
          title: 'Demo',
          nodes: [node],
          attempts: [],
        }}
        open={vi.fn()}
        current={() => true}
        active
      />
    </I18nextProvider>
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Run in workspace' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm execution' }))
  await screen.findByText('Conversation busy')
  expect(requestLocalExecutor).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', { name: 'Refresh execution' }))
  await screen.findByRole('button', { name: 'Run in workspace' })
  expect(requestLocalExecutor).toHaveBeenCalledTimes(3)
})

test('switching accounts retires visible projects and unconfirmed drafts immediately', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue(directory)
  await mount()
  await screen.findByRole('heading', { name: 'Create your first team project' })
  fireEvent.click(screen.getByRole('button', { name: 'New project' }))
  fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'Previous draft' } })
  vi.mocked(requestLocalExecutor).mockResolvedValue({ ...directory, supported: false })
  act(() => notifyAccountContextChange('demo'))
  await waitFor(() => expect(screen.queryByDisplayValue('Previous draft')).toBeNull())
  await waitFor(() => expect(requestLocalExecutor).toHaveBeenCalledTimes(2))
  expect(screen.getByRole('button', { name: 'New project' }).hasAttribute('disabled')).toBe(true)
})

test('more pages do not claim the workspace is empty and keep the original matching row', async () => {
  const row = { threadId: 'root', workId: 'team-project-one', title: 'Research' }
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce({ ...directory, nextCursor: 'p2' })
    .mockResolvedValueOnce({ ...directory, projects: [row], nextCursor: 'p3' })
    .mockResolvedValueOnce({
      ...directory,
      projects: [row, { ...row, workId: 'team-project-two', threadId: 'two', title: 'Analysis' }],
    })
  await mount()
  const more = await screen.findByRole('button', { name: 'Find more team projects' })
  expect(screen.queryByText('Create your first team project')).toBeNull()
  fireEvent.click(more)
  await screen.findByText('Research')
  fireEvent.click(more)
  await screen.findByText('Analysis')
  expect(screen.getAllByText('Research')).toHaveLength(1)
  expect(screen.queryByRole('button', { name: 'Find more team projects' })).toBeNull()
})

test('hiding a pending page releases the read and ignores its late result after returning', async () => {
  let resolve!: (value: unknown) => void
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce({ ...directory, projects: [primary], nextCursor: 'page2' })
    .mockImplementationOnce(
      () =>
        new Promise(done => {
          resolve = done
        })
    )
    .mockResolvedValueOnce({ ...directory, projects: [primary] })
  const visibility = await mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Find more team projects' }))
  const signal = vi.mocked(requestLocalExecutor).mock.calls[1][2]?.signal
  visibility(false)
  expect(signal?.aborted).toBe(true)
  visibility(true)
  await waitFor(() => expect(requestLocalExecutor).toHaveBeenCalledTimes(3))
  await act(async () => resolve({ ...directory, projects: [other] }))
  expect(screen.queryByText('Follow up')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Find more team projects' })).toBeNull()
})

const primary = {
  deviceId: 'demo',
  workspacePath: '/demo',
  threadId: 'registration',
  workId: 'team-project-one',
  title: 'Release',
}
const other = { ...primary, threadId: 'other', workId: 'team-project-two', title: 'Follow up' }

const running = {
  ...primary,
  overview: {
    threadId: primary.threadId,
    workId: primary.workId,
    mode: 'workspace',
    active: true,
    completed: 1,
    total: 4,
    running: 2,
    attention: 0,
    updatedAtMs: 1700000000000,
  },
}
const waiting = {
  ...other,
  overview: {
    ...running.overview,
    threadId: other.threadId,
    workId: other.workId,
    mode: 'report',
    active: false,
    running: 0,
    attention: 2,
    updatedAtMs: null,
  },
}
const currentPage = {
  ...directory,
  canArchive: true,
  canOverview: true,
  projects: [running, waiting],
}

const run = {
  graphId: 'graph-one',
  graphRevision: 7,
  runId: 'first-run',
  state: 'running',
  canStop: true,
}
const stoppable = { ...running, archived: false, overview: { ...running.overview, run } }
const stopPage = { ...currentPage, projects: [stoppable] }
const stopId = 'team-list-stop-' + primary.workId

test('a broken member history does not prevent a confirmed stop from the directory', async () => {
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(stopPage)
    .mockRejectedValueOnce(Error('history unreadable'))
    .mockResolvedValueOnce({ hosted: true, state: 'stopped', runId: run.runId })
    .mockResolvedValueOnce({ ...currentPage, projects: [primary] })
  await mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Release' }))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByTestId(stopId))
  expect(screen.getByRole('dialog')).toHaveTextContent('Release')
  expect(screen.getByRole('dialog')).toHaveTextContent('Manual turns are unaffected')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(requestLocalExecutor).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByTestId(stopId))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm stop' }))
  await waitFor(() => expect(screen.queryByTestId(stopId)).toBeNull())
  await waitFor(() => expect(requestLocalExecutor).toHaveBeenCalledTimes(4))
  const calls = vi.mocked(requestLocalExecutor).mock.calls.map(call => call[1])
  expect(calls.map(request => request?.action)).toEqual(['list', 'open', 'stopExecution', 'list'])
  expect(calls[2]).toEqual({
    action: 'stopExecution',
    confirmed: true,
    requestId: expect.any(String),
    deviceId: primary.deviceId,
    workspacePath: primary.workspacePath,
    threadId: primary.threadId,
    workId: primary.workId,
    graphId: run.graphId,
    graphRevision: run.graphRevision,
    runId: run.runId,
  })
})

test('a refused stop checks the list again and requires confirmation for a new run', async () => {
  updateVerifiedAccountContextScope(primary.deviceId, 'review-stop')
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(stopPage)
    .mockRejectedValueOnce(Error('TEAM_PROJECT_CHANGED'))
    .mockResolvedValueOnce(stopPage)
  try {
    await mount()
    fireEvent.click(await screen.findByTestId(stopId))
    fireEvent.click(screen.getByTestId('team-list-stop-submit'))
    await screen.findByText(/The project or its owner changed/)
    await waitFor(() => expect(screen.getByTestId(stopId)).toBeEnabled())
    expect(vi.mocked(requestLocalExecutor).mock.calls.map(call => call[1]?.action)).toEqual([
      'list',
      'stopExecution',
      'list',
    ])
  } finally {
    cleanup()
    notifyAccountContextChange(primary.deviceId)
  }
})

test('a stalled directory stop checks the same receipt on explicit retry and refreshes on settlement', async () => {
  updateVerifiedAccountContextScope(primary.deviceId, 'retry-stop')
  let attempts = 0
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, params) => {
    if (params?.action === 'list')
      return attempts ? { ...currentPage, projects: [primary] } : stopPage
    if (params?.action !== 'stopExecution') throw Error('unexpected')
    if (++attempts <= 8) throw Error('offline')
    return { hosted: true, runId: run.runId, state: 'stopped' }
  })
  try {
    await mount()
    fireEvent.click(await screen.findByTestId(stopId))
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId('team-list-stop-submit'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180000)
    })
    expect(attempts).toBe(8)
    expect(screen.queryByTestId(stopId)).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Check stop request' }))
    })
    expect(attempts).toBe(9)
    const stops = vi
      .mocked(requestLocalExecutor)
      .mock.calls.map(call => call[1])
      .filter(c => c?.action === 'stopExecution')
    expect(new Set(stops.map(c => c?.requestId)).size).toBe(1)
    expect(screen.queryByRole('button', { name: 'Check stop request' })).toBeNull()
    expect(screen.queryByTestId(stopId)).toBeNull()
  } finally {
    cleanup()
    notifyAccountContextChange(primary.deviceId)
    vi.useRealTimers()
  }
})

test.each([
  { runId: 'replacement' },
  { graphRevision: run.graphRevision + 1 },
  { graphId: 'other-graph' },
])('a changed run or graph retires the open stop confirmation %#', async change => {
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(stopPage)
    .mockResolvedValueOnce({
      ...currentPage,
      projects: [
        {
          ...stoppable,
          overview: {
            ...stoppable.overview,
            run: { ...run, ...change },
          },
        },
      ],
    })
  await mount()
  fireEvent.click(await screen.findByTestId(stopId))
  expect(screen.getByRole('button', { name: 'Confirm stop' })).toBeEnabled()
  fireEvent.click(screen.getByTestId('team-refresh-projects'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByTestId(stopId)).toBeEnabled()
  expect(requestLocalExecutor).toHaveBeenCalledTimes(2)
})

test('an account change dismisses the stop prompt without creating a request', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValueOnce(stopPage).mockResolvedValueOnce(directory)
  await mount()
  fireEvent.click(await screen.findByTestId(stopId))
  expect(screen.getByRole('dialog')).toBeTruthy()
  act(() => notifyAccountContextChange(primary.deviceId))
  expect(screen.queryByRole('dialog')).toBeNull()
  await screen.findByRole('heading', { name: 'Create your first team project' })
  expect(vi.mocked(requestLocalExecutor).mock.calls.map(call => call[1]?.action)).toEqual([
    'list',
    'list',
  ])
})

test('settlement refreshes the directory even if the user changed the filter while offline', async () => {
  const stop = Promise.withResolvers<unknown>()
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(stopPage)
    .mockImplementationOnce(() => stop.promise)
    .mockResolvedValueOnce({ ...currentPage, projects: [primary] })
  await mount('zh-CN')
  const button = await screen.findByTestId(stopId)
  expect(button).toHaveAccessibleName('停止项目「Release」')
  fireEvent.click(button)
  fireEvent.click(screen.getByTestId('team-list-stop-submit'))
  fireEvent.click(screen.getByTestId('team-show-attention'))
  expect(screen.queryByText('Release')).toBeNull()
  await act(async () => stop.resolve({ hosted: true, runId: run.runId, state: 'stopped' }))
  await waitFor(() => expect(requestLocalExecutor).toHaveBeenCalledTimes(3))
  fireEvent.click(screen.getByTestId('team-show-current'))
  expect(screen.getByText('Release')).toBeTruthy()
  expect(screen.queryByTestId(stopId)).toBeNull()
})

test('archived, stale and unconfirmed runs provide no direct stop authority', async () => {
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(stopPage)
    .mockResolvedValueOnce({ ...currentPage, projects: [primary] })
    .mockResolvedValueOnce({ ...currentPage, projects: [{ ...stoppable, archived: true }] })
    .mockResolvedValueOnce({ ...currentPage, projects: [{ ...stoppable, archiveUnknown: true }] })
    .mockResolvedValueOnce({
      ...currentPage,
      projects: [
        {
          ...stoppable,
          overview: {
            ...stoppable.overview,
            run: { ...run, canStop: false, state: 'stopping' },
          },
        },
      ],
    })
    .mockResolvedValueOnce(stopPage)
    .mockRejectedValueOnce(Error('offline'))
  await mount()
  expect(await screen.findByTestId(stopId)).toBeEnabled()
  const refresh = async () => {
    fireEvent.click(screen.getByTestId('team-refresh-projects'))
    await waitFor(() =>
      expect(screen.getByTestId('team-projects')).toHaveAttribute('aria-busy', 'false')
    )
  }
  await refresh()
  expect(screen.getByText('Last confirmed')).toBeTruthy()
  expect(screen.queryByTestId(stopId)).toBeNull()
  await refresh()
  fireEvent.click(screen.getByTestId('team-show-archived'))
  expect(screen.getByText('Release')).toBeTruthy()
  expect(screen.queryByTestId(stopId)).toBeNull()
  fireEvent.click(screen.getByTestId('team-show-current'))
  await refresh()
  expect(screen.queryByTestId(stopId)).toBeNull()
  await refresh()
  expect(screen.queryByTestId(stopId)).toBeNull()
  await refresh()
  expect(screen.getByTestId(stopId)).toBeEnabled()
  await refresh()
  expect(screen.queryByTestId(stopId)).toBeNull()
  expect(requestLocalExecutor).toHaveBeenCalledTimes(7)
})

test('a restored stop reconciles the original receipt from a verified summary, without opening sessions', async () => {
  updateVerifiedAccountContextScope(primary.deviceId, 'isolated-account')
  const { deviceId, workspacePath, threadId, workId } = primary
  const root = {
    deviceId,
    workspacePath,
    threadId,
    workId,
    graphId: run.graphId,
    graphRevision: run.graphRevision,
  }
  vi.mocked(requestLocalExecutor).mockRejectedValueOnce(Error('offline'))
  expect(workspaceStop(root).confirm(run.runId)).toBe(true)
  const request = vi.mocked(requestLocalExecutor).mock.calls[0][1]
  const key = Object.keys(sessionStorage).find(k => k.startsWith('kcoder.team-stop.'))!
  const value = sessionStorage.getItem(key)!
  notifyAccountContextChange(deviceId)
  sessionStorage.setItem(key, value)
  updateVerifiedAccountContextScope(deviceId, 'isolated-account')
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(stopPage)
    .mockResolvedValueOnce({ hosted: true, state: 'stopping', runId: run.runId, canStop: false })
    .mockResolvedValue({ ...currentPage, projects: [primary] })
  try {
    await mount()
    await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
    await waitFor(() => expect(requestLocalExecutor).toHaveBeenCalledTimes(4))
    expect(vi.mocked(requestLocalExecutor).mock.calls[2][1]).toEqual(request)
    expect(
      vi
        .mocked(requestLocalExecutor)
        .mock.calls.every(call => ['list', 'stopExecution'].includes(String(call[1]?.action)))
    ).toBe(true)
  } finally {
    cleanup()
    notifyAccountContextChange(deviceId)
    sessionStorage.removeItem(key)
  }
})

test('status filters use confirmed project facts, can overlap and exclude archived plans', async () => {
  const archived = { ...primary, workId: 'team-project-old', title: 'Old', archived: true }
  const both = {
    ...running,
    workId: 'team-project-both',
    threadId: 'both',
    title: 'Both',
    overview: {
      ...running.overview,
      workId: 'team-project-both',
      threadId: 'both',
      mode: 'mixed',
      active: true,
      running: 0,
      attention: 1,
    },
  }
  vi.mocked(requestLocalExecutor).mockResolvedValue({
    ...currentPage,
    projects: [...currentPage.projects, both, archived],
  })
  await mount()
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  const release = await screen.findByRole('button', { name: 'Release' })
  expect(release).toHaveAccessibleDescription(
    /Workspace.*1 of 4 complete.*2 running.*0 need attention/
  )
  expect(release).toHaveTextContent(new Date(1700000000000).toLocaleString('en'))
  expect(screen.getByRole('button', { name: 'Follow up' })).toHaveTextContent('Report only')
  expect(screen.getByRole('button', { name: 'Both' })).toHaveTextContent('Mixed modes')
  expect(screen.queryByText('Old')).toBeNull()
  click('Running')
  expect(screen.queryByText('Follow up')).toBeNull()
  expect(screen.getByText('Release')).toBeTruthy()
  expect(screen.getByText('Both')).toBeTruthy()
  click('Needs my attention')
  expect(screen.queryByText('Release')).toBeNull()
  expect(screen.getByText('Follow up')).toBeTruthy()
  expect(screen.getByText('Both')).toBeTruthy()
  click('Archived')
  expect(screen.getByText('Old')).toBeTruthy()
  expect(screen.queryByText('Both')).toBeNull()
  click('All')
  expect(screen.getByText('Release')).toBeTruthy()
  expect(screen.getByText('Follow up')).toBeTruthy()
  expect(requestLocalExecutor).toHaveBeenCalledTimes(1)
})

test('partial refreshes preserve filtered rows, focus and the latest confirmed snapshot', async () => {
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(currentPage)
    .mockResolvedValueOnce({ ...currentPage, projects: [primary], incomplete: true })
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce({ ...currentPage, projects: [waiting] })
  await mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Running' }))
  const refresh = screen.getByTestId('team-refresh-projects')
  const row = screen.getByRole('button', { name: 'Release' })
  refresh.focus()
  fireEvent.click(refresh)
  await screen.findByText(/Last confirmed/)
  expect(document.activeElement).toBe(refresh)
  expect(screen.getByRole('button', { name: 'Release' })).toBe(row)
  expect(row).toHaveTextContent('2 running')
  expect(screen.queryByText('No projects are running.')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'All' }))
  expect(screen.getByText('Follow up')).toBeTruthy()
  fireEvent.click(refresh)
  await screen.findByRole('alert')
  expect(screen.getByRole('button', { name: 'Release' })).toBe(row)
  expect(screen.queryByRole('button', { name: 'Archive Follow up' })).toBeNull()
  fireEvent.click(refresh)
  await waitFor(() => expect(screen.queryByText('Release')).toBeNull())
  expect(screen.queryByText(/Last confirmed/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Running' }))
  expect(screen.getByText('No projects are running.')).toBeTruthy()
})

test('Chinese filters explain unconfirmed progress without reporting zero or losing a page', async () => {
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce({
      ...currentPage,
      nextCursor: 'second',
      projects: [{ ...primary, archiveUnknown: true }],
    })
    .mockResolvedValueOnce({ ...currentPage, projects: [waiting] })
  await mount('zh-CN')
  const row = await screen.findByRole('button', { name: 'Release' })
  expect(row).toHaveTextContent('执行进度待核实')
  expect(row).not.toHaveTextContent('0')
  expect(screen.queryByTestId('team-archive-' + primary.workId)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '需要我处理' }))
  expect(screen.getByText(/筛选结果可能不完整/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '继续查找团队项目' }))
  expect(await screen.findByRole('button', { name: 'Follow up' })).toHaveTextContent('2 项待处理')
  expect(screen.queryByText('Release')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '全部' }))
  expect(screen.getByText('Release')).toBeTruthy()
})

test('matching hints coalesce into one read and stop with the page lifetime', async () => {
  let changed!: (event: LocalExecutorEvent) => void
  const unlisten = vi.fn()
  vi.mocked(subscribeLocalExecutorEvents).mockImplementation(async callback => {
    changed = callback
    return unlisten
  })
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce({ ...currentPage, events: true })
    .mockResolvedValueOnce([{ ...running.overview, running: 1 }])
  const visibility = await mount()
  await screen.findByText('Release')
  const hint = (workspacePath: string, graphRevision: number) =>
    changed({
      event: 'response.team.changed',
      payload: {
        deviceId: primary.deviceId,
        workspacePath,
        change: {
          threadId: primary.threadId,
          workId: primary.workId,
          graphId: 'plan',
          graphRevision,
        },
      },
    })
  act(() => {
    hint('/another', 5)
    hint(primary.workspacePath, 1)
    hint(primary.workspacePath, 2)
    hint(primary.workspacePath, 1)
  })
  await screen.findByText('1 running')
  expect(requestLocalExecutor).toHaveBeenCalledTimes(2)
  expect(vi.mocked(requestLocalExecutor).mock.calls[1][1]).toEqual({
    action: 'overview',
    deviceId: primary.deviceId,
    workspacePath: primary.workspacePath,
    projects: [{ threadId: primary.threadId, workId: primary.workId }],
  })
  visibility(false)
  await waitFor(() => expect(unlisten).toHaveBeenCalledTimes(1))
  act(() => hint(primary.workspacePath, 3))
  expect(requestLocalExecutor).toHaveBeenCalledTimes(2)
})

test('refreshing progress preserves an open archive confirmation and its focus', async () => {
  const page = { ...currentPage, projects: [waiting] }
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({
      ...page,
      projects: [{ ...waiting, overview: { ...waiting.overview, attention: 1 } }],
    })
  await mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Archive Follow up' }))
  const cancel = screen.getByRole('button', { name: 'Cancel' })
  expect(document.activeElement).toBe(cancel)
  fireEvent.click(screen.getByTestId('team-refresh-projects'))
  await screen.findByText('1 needs attention')
  expect(screen.getByRole('button', { name: 'Cancel' })).toBe(cancel)
  expect(document.activeElement).toBe(cancel)
  fireEvent.keyDown(cancel, { key: 'Escape' })
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Archive Follow up' }))
  expect(requestLocalExecutor).toHaveBeenCalledTimes(2)
})

test('losing the account during a refresh never exposes earlier project or progress rows', async () => {
  let resolve!: (page: unknown) => void
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce(currentPage)
    .mockImplementationOnce(
      () =>
        new Promise(done => {
          resolve = done
        })
    )
    .mockResolvedValueOnce(directory)
  await mount()
  fireEvent.click(await screen.findByTestId('team-refresh-projects'))
  act(() => notifyAccountContextChange('demo'))
  expect(screen.queryByText('Release')).toBeNull()
  await screen.findByRole('heading', { name: 'Create your first team project' })
  await act(async () => resolve(currentPage))
  expect(screen.queryByText('Release')).toBeNull()
  expect(screen.queryByText('2 running')).toBeNull()
})

test('Q30 archives only the confirmed project and restores it without a launch', async () => {
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce({ ...directory, canArchive: true, projects: [primary, other] })
    .mockResolvedValueOnce({ archived: true })
    .mockResolvedValueOnce({ archived: false })
  await mount()
  const archive = await screen.findByRole('button', { name: 'Archive Release' })
  fireEvent.click(archive)
  expect(screen.getByText(/every plan in this project/)).toBeTruthy()
  fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' })
  expect(document.activeElement).toBe(archive)
  expect(requestLocalExecutor).toHaveBeenCalledTimes(1)
  fireEvent.click(archive)
  fireEvent.click(screen.getByRole('button', { name: 'Archive project' }))
  await screen.findByText(/moved to Archived/)
  expect(screen.getByRole('button', { name: 'Follow up' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Release' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Archived' }))
  expect(screen.queryByRole('button', { name: 'Follow up' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Restore Release' }))
  fireEvent.click(screen.getByRole('button', { name: 'Restore project' }))
  await screen.findByText(/No tasks were started/)
  fireEvent.click(screen.getByRole('button', { name: 'All' }))
  expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy()
  const writes = vi
    .mocked(requestLocalExecutor)
    .mock.calls.slice(1)
    .map(c => c[1])
  expect(writes).toEqual(
    ['archive', 'restore'].map(action => ({
      action,
      deviceId: 'demo',
      workspacePath: '/demo',
      threadId: primary.threadId,
      workId: primary.workId,
      confirmed: true,
      requestId: expect.any(String),
    }))
  )
  expect(writes[0]?.requestId).not.toBe(writes[1]?.requestId)
})

test('a lost archive receipt keeps the row until a manual read confirms its state', async () => {
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce({ ...directory, canArchive: true, projects: [primary] })
    .mockRejectedValueOnce(new Error('socket closed'))
    .mockResolvedValueOnce({
      ...directory,
      canArchive: true,
      projects: [{ ...primary, archived: true }],
    })
  await mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Archive Release' }))
  fireEvent.click(screen.getByRole('button', { name: 'Archive project' }))
  await screen.findByRole('alert')
  expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Archive Release' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }))
  await screen.findByText(/All projects in this workspace are archived/)
  fireEvent.click(screen.getByRole('button', { name: 'Archived' }))
  expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy()
  expect(vi.mocked(requestLocalExecutor).mock.calls.map(c => c[1]?.action)).toEqual([
    'list',
    'archive',
    'list',
  ])
})

test.each([
  ['zh-CN', '请先停止或结算未完成的远端任务后再归档'],
  ['en', 'Stop or settle outstanding remote tasks before archiving.'],
] as const)(
  'a confirmed pending-assignment refusal names the next action in %s',
  async (locale, hint) => {
    vi.mocked(requestLocalExecutor)
      .mockResolvedValueOnce({ ...directory, canArchive: true, projects: [primary] })
      .mockResolvedValueOnce({ assignmentPending: true })
    await mount(locale)
    fireEvent.click(await screen.findByTestId('team-archive-' + primary.workId))
    fireEvent.click(
      screen.getByRole('button', { name: locale === 'en' ? 'Archive project' : '归档项目' })
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(hint)
    expect(screen.getByText('Release')).toBeTruthy()
    expect(requestLocalExecutor).toHaveBeenCalledTimes(2)
  }
)

test('archived multi-plan roots open read-only and retain individual plans', async () => {
  const root = { ...primary, archived: true }
  const plans = ['First', 'Second'].map(title => ({
    threadId: root.threadId,
    workId: root.workId,
    graphId: title,
    title,
    state: 'draft',
    graphRevision: 1,
    nodes: [
      {
        nodeId: 'a',
        title: 'API',
        workId: 'slot-a',
        sourceThreadId: 'slot-a',
        scopeRef: 'prepare',
        dependsOn: [],
      },
    ],
    attempts: [],
  }))
  vi.mocked(requestLocalExecutor)
    .mockResolvedValueOnce({ ...directory, canArchive: true, projects: [root] })
    .mockResolvedValueOnce({ root, graphs: plans })
    .mockResolvedValueOnce({ read: true, plan: true, run: true, attached: true })
    .mockResolvedValueOnce({ read: true, plan: true, run: true, attached: true })
    .mockResolvedValueOnce({ graph: plans[0] })
  await mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Archived' }))
  fireEvent.click(screen.getByRole('button', { name: 'Release' }))
  await screen.findByText(/This archived project is read-only/)
  expect(await screen.findByRole('button', { name: 'Second' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'New project' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'First' }))
  await screen.findByText('API', { selector: 'h4' })
  expect(screen.queryByRole('button', { name: 'Edit draft' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Start project' })).toBeNull()
  expect(vi.mocked(requestLocalExecutor).mock.calls.map(c => c[1]?.method ?? c[1]?.action)).toEqual(
    ['list', 'open', 'capabilities', 'capabilities', 'team/read']
  )
})
