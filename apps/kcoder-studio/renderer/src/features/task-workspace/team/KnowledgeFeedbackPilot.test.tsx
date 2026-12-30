import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { taskWorkspaceResources } from '../locales'
import { requestLocalExecutor } from '@/host/localExecutor'
import { copyTextToClipboard } from '@/lib/clipboard'
import { ProjectWorkspace } from './ProjectWorkspace'

vi.mock('@/lib/clipboard', () => ({ copyTextToClipboard: vi.fn() }))
vi.mock('@/host/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

const root = { deviceId: 'dev', workspacePath: '/repo', threadId: 'root', workId: 'root-work' }
const graph = {
  graphId: 'g',
  graphRevision: 1,
  threadId: 'root',
  workId: 'root-work',
  title: 'Pilot',
  state: 'completed',
  resultId: 'r',
  attempts: [],
  nodes: ['build', 'check'].map(nodeId => ({
    nodeId,
    workId: 'w-' + nodeId,
    sourceThreadId: 't-' + nodeId,
    dependsOn: [],
  })),
}
async function mount(knowledge = false, localCheck = false, revision = 1) {
  const instance = createInstance()
  await instance.init({
    lng: 'en',
    resources: { en: { taskWorkspace: taskWorkspaceResources.en } },
  })
  return render(
    <I18nextProvider i18n={instance}>
      <ProjectWorkspace
        root={root}
        graph={{ ...graph, graphRevision: revision }}
        isCurrent={() => true}
        active
        labels={knowledge ? new Map([['build', 'Fix login']]) : undefined}
        knowledge={knowledge}
        localCheck={localCheck}
      >
        {null}
      </ProjectWorkspace>
    </I18nextProvider>
  )
}

test('feedback starts locally with eight synthetic sources, six groups and two eligible issues', async () => {
  await mount()
  fireEvent.click(screen.getByText('Feedback review'))
  fireEvent.click(screen.getByText('Load 8 synthetic reports'))
  expect(screen.getByText('8 reports · 6 groups · 2 candidates')).toBeTruthy()
  expect(screen.getByText(/^F07$/)).toBeTruthy()
  expect(screen.getByText(/^F01 · F02$/)).toBeTruthy()
  expect(requestLocalExecutor).not.toHaveBeenCalled()
})

test('a reviewed issue creates one bounded draft and uses a receipt after a lost reply', async () => {
  type Input = { method: string; body: { requestId: string; nodes: { dependsOn: string[] }[] } }
  const calls: Input[] = []
  let saved: { requestId: string; graphId: string; state: string; method: string } | undefined
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, payload) => {
    const params = payload as Input
    calls.push(params)
    if (params.method === 'team/read') return { graph }
    if (params.method === 'team/operation/read') return { operation: saved }
    if (params.method === 'team/plan/save') {
      saved = {
        requestId: params.body.requestId,
        graphId: 'followup',
        state: 'accepted',
        method: params.method,
      }
      throw Error('lost acknowledgement')
    }
    throw Error('unexpected')
  })
  await mount()
  fireEvent.click(screen.getByText('Feedback review'))
  fireEvent.click(screen.getByText('Load 8 synthetic reports'))
  fireEvent.click(screen.getByText('F01 · F02'))
  fireEvent.change(screen.getByLabelText('Implementation work'), { target: { value: 'build' } })
  fireEvent.change(screen.getByLabelText('Independent review work'), { target: { value: 'check' } })
  fireEvent.click(screen.getByLabelText('I checked the source and approve this follow-up draft.'))
  fireEvent.click(screen.getByText('Save follow-up draft'))
  await waitFor(() => expect(screen.getByText('Check original receipt')).toBeTruthy())
  fireEvent.click(screen.getByText('Check original receipt'))
  await waitFor(() => expect(screen.getByText(/^Draft saved$/)).toBeTruthy())
  expect(screen.getByText('8 reports · 6 groups · 1 candidate')).toBeTruthy()
  expect(
    screen.getByLabelText('Daily report draft', { selector: 'textarea' }).textContent
  ).toContain('F01, F02 · Draft saved · followup')
  expect(calls.filter(c => c.method === 'team/plan/save')).toHaveLength(1)
  expect(calls.find(c => c.method === 'team/plan/save')?.body.nodes[1].dependsOn).toEqual([
    'implement',
  ])
  expect(
    calls.every(c => ['team/plan/save', 'team/read', 'team/operation/read'].includes(c.method))
  ).toBe(true)
})

test('editing a search discards old text and rechecks the original source before revealing it', async () => {
  const row = { nodeId: 'build', attemptId: 'one', text: 'Original evidence' }
  let revoked = false
  vi.mocked(requestLocalExecutor).mockImplementation(async () => {
    if (revoked) throw Error('source revoked')
    return { graph, outputs: [row] }
  })
  await mount(true)
  fireEvent.click(screen.getByText('Project knowledge'))
  fireEvent.click(screen.getByText('Check published references'))
  await waitFor(() => expect(screen.getByText('Original evidence')).toBeTruthy())
  revoked = true
  fireEvent.change(screen.getByLabelText('Find in published results'), {
    target: { value: 'evidence' },
  })
  expect(screen.queryByText('Original evidence')).toBeNull()
  fireEvent.click(screen.getByText('Check published references'))
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
  expect(screen.queryByText('Original evidence')).toBeNull()
})

test('the optional topology check shows bounded units and does not send instructions', async () => {
  const fn = vi.mocked(requestLocalExecutor)
  fn.mockResolvedValue({
    localCheck: { state: 'released', starts: 1, available: 4, actual: 2, order: [1, 0] },
  })
  await mount(false, true)
  fireEvent.click(screen.getByText('Local verification pilot'))
  fireEvent.click(screen.getByText('Check local execution order'))
  await waitFor(() => expect(screen.getByText(/check → build/)).toBeTruthy())
  expect(fn).toHaveBeenCalledTimes(1)
  expect(fn.mock.calls[0][1]).toMatchObject({
    method: 'team/local-check',
    body: { graphId: 'g', graphRevision: 1, action: 'run' },
  })
  expect(JSON.stringify(fn.mock.calls)).not.toContain('w-build')
})

test('older version can be reconciled without attributing its order to the current project', async () => {
  const fn = vi.mocked(requestLocalExecutor)
  fn.mockResolvedValue({
    localCheck: { state: 'released', starts: 1, available: 3, actual: 3, order: [] },
  })
  await mount(false, true, 2)
  fireEvent.click(screen.getByText('Local verification pilot'))
  fireEvent.change(screen.getByLabelText('Receipt revision'), { target: { value: '1' } })
  const launch = screen.getByText('Check local execution order') as HTMLButtonElement
  expect(launch.disabled).toBe(true)
  fireEvent.click(screen.getByText('Check verification receipt'))
  await waitFor(() => expect(screen.getByText(/Earlier revision 1/)).toBeTruthy())
  expect(fn.mock.calls[0][1]).toMatchObject({
    method: 'team/local-check',
    body: { graphRevision: 1, action: 'reconcile' },
  })
})

test('revoking a previously observed reference does not need permission to read its source again', async () => {
  const row = { nodeId: 'build', attemptId: 'one', text: 'Original evidence' }
  const methods: string[] = []
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, payload) => {
    const { method, body } = payload as { method: string; body: { requestId: string } }
    methods.push(method)
    if (method === 'team/knowledge/read') return { graph, outputs: [row] }
    if (method === 'team/knowledge/set')
      return {
        operation: { method, graphId: graph.graphId, requestId: body.requestId, state: 'accepted' },
      }
    throw Error('source revoked')
  })
  await mount(true)
  fireEvent.click(screen.getByText('Project knowledge'))
  fireEvent.click(screen.getByText('Check published references'))
  await waitFor(() => expect(screen.getByText('Original evidence')).toBeTruthy())
  fireEvent.click(screen.getByText('Revoke reference'))
  await waitFor(() => expect(methods).toEqual(['team/knowledge/read', 'team/knowledge/set']))
  expect(screen.queryByText('Original evidence')).toBeNull()
})

test('the report omits private identifiers and stays selectable if clipboard access fails', async () => {
  await mount()
  fireEvent.click(screen.getByText('Feedback review'))
  fireEvent.click(screen.getByText('Load 8 synthetic reports'))
  vi.mocked(copyTextToClipboard).mockRejectedValueOnce(Error('denied')).mockResolvedValueOnce()
  const copy = screen.getByRole('button', { name: 'Copy draft' })
  fireEvent.click(copy)
  await screen.findByText(/Select and copy the text below/)
  const report = screen.getByRole('textbox', { name: 'Daily report draft' }) as HTMLTextAreaElement
  expect(report.readOnly).toBe(true)
  expect(report.value).not.toContain('F07')
  expect(report.value).not.toContain('Private information')
  expect(report.value).toContain('F01, F02')
  expect(copyTextToClipboard).toHaveBeenCalledWith(report.value)
  fireEvent.click(copy)
  await screen.findByText('Copied')
  expect(requestLocalExecutor).not.toHaveBeenCalled()
})

test('Enter rechecks the source and filters knowledge by the visible task title', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue({
    graph,
    outputs: [
      { nodeId: 'build', attemptId: 'one', text: 'Evidence' },
      { nodeId: 'check', attemptId: 'two', text: 'Unrelated' },
    ],
  })
  await mount(true)
  fireEvent.click(screen.getByText('Project knowledge'))
  const search = screen.getByLabelText('Find in published results')
  fireEvent.change(search, { target: { value: 'LOGIN' } })
  fireEvent.submit(search.closest('form')!)
  await screen.findByText('Evidence')
  expect(screen.queryByText('Unrelated')).toBeNull()
  expect(requestLocalExecutor).toHaveBeenCalledTimes(1)
})
