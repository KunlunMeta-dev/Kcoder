import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { taskWorkspaceResources } from '../locales'
import { requestLocalExecutor } from '@/host/localExecutor'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import { FeedbackDesk } from './FeedbackDesk'
import { feedbackGroups, sampleRows } from './feedback'
import { feedbackFingerprint, sourceSelection } from './feedbackEvidence'

vi.mock('@/host/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})
const root = {
  deviceId: 'case-target',
  workspacePath: '/repo',
  threadId: 'root',
  workId: 'root-work',
}
const graph: TeamGraph = {
  threadId: 'root',
  workId: 'root-work',
  graphId: 'g',
  graphRevision: 1,
  title: 'Demo',
  state: 'draft',
  attempts: [],
  nodes: ['a', 'b'].map(nodeId => ({
    nodeId,
    workId: 'work-' + nodeId,
    sourceThreadId: 'thread-' + nodeId,
    dependsOn: [],
  })),
}
async function mount(initial = graph) {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const view = (value: TeamGraph) => (
    <I18nextProvider i18n={i18n}>
      <FeedbackDesk root={root} graph={value} isCurrent={() => true} active open />
    </I18nextProvider>
  )
  const instance = render(view(initial))
  return (value: TeamGraph) => instance.rerender(view(value))
}
function file(name: string, content: string) {
  const bytes = new TextEncoder().encode(content)
  return { size: bytes.byteLength, name, arrayBuffer: async () => bytes.buffer } as File
}
const click = (text: string) => fireEvent.click(screen.getByRole('button', { name: text }))
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

test.each([
  ['approve', true, /recorded approval and commit/],
  ['return', true, /returned this work for changes/],
  ['approve', false, /original receipt is for reference/],
] as const)(
  'a %s receipt with current=%s cannot prompt another signature',
  async (decision, current, hint) => {
    const linked: TeamGraph = {
      ...graph,
      title: '[P1][login] F01',
      state: 'completed',
      resultId: 'result',
      nodes: graph.nodes.map((node, i) => ({ ...node, nodeId: i ? 'review' : 'implement' })),
    }
    const methods: string[] = []
    vi.mocked(requestLocalExecutor).mockImplementation(async (_, value) => {
      const { method } = value as unknown as { method: string }
      methods.push(method)
      if (method === 'team/feedback/read')
        return {
          graph: linked,
          feedback: {
            graphId: linked.graphId,
            graphRevision: 1,
            current,
            head: 'a'.repeat(40),
            record: {
              assignment: {
                spec: { issue: 'login', sources: ['F01'], path: 'login.ts', line: 2, grade: 'P1' },
                reviewer: 'verifier',
                base: 'a'.repeat(40),
              },
              receipt: { decision, head: 'a'.repeat(40), requestId: 'key', revision: 1 },
            },
          },
        }
      if (method === 'team/result/read')
        return {
          graph: linked,
          outputs: linked.nodes.map(n => ({
            nodeId: n.nodeId,
            attemptId: n.nodeId + '-try',
            text: 'original report',
          })),
        }
      throw Error('Unexpected call')
    })
    await mount(linked)
    expect(screen.getByText(/Inspect the follow-up to check/)).toBeTruthy()
    click('Inspect follow-up')
    await screen.findByText(hint)
    expect(screen.queryByText(/before downloading the review file/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Download review file' })).toBeNull()
    expect(methods).toEqual(
      current ? ['team/feedback/read', 'team/result/read'] : ['team/feedback/read']
    )
  }
)

test('a newer graph revision invalidates consent even when both work IDs are the same', async () => {
  const update = await mount()
  click('Load 8 synthetic reports')
  click('F01 · F02')
  change('Priority', 'P0')
  change('Implementation work', 'a')
  change('Independent review work', 'b')
  fireEvent.change(screen.getByTestId('feedback-source-file'), {
    target: { files: [file('source.ts', 'return false')] },
  })
  await screen.findByText(/return false/)
  fireEvent.click(screen.getByRole('checkbox'))
  const save = () =>
    screen.getByRole('button', { name: 'Save follow-up draft' }) as HTMLButtonElement
  expect(save().disabled).toBe(false)
  update({ ...graph, graphRevision: 2 })
  expect(save().disabled).toBe(true)
  expect(requestLocalExecutor).not.toHaveBeenCalled()
})

test('case fingerprint binds all original descriptions, independent of import order', async () => {
  const rows = sampleRows(i => 'Sample ' + i)
  const original = feedbackGroups(rows)[0]
  const reversed = feedbackGroups([...rows].reverse()).find(group => group.issue === 'login')!
  expect(feedbackFingerprint(original)).toBe(feedbackFingerprint(reversed))
  rows[1].title = 'Updated'
  expect(feedbackFingerprint(original)).not.toBe(feedbackFingerprint(feedbackGroups(rows)[0]))
  expect(() =>
    feedbackFingerprint(feedbackGroups(rows).find(group => group.kind === 'private')!)
  ).toThrow()
  for (const source of [
    file('secrets.env', 'text'),
    file('empty.ts', '   '),
    file('binary.ts', 'bad\0input'),
    file('big.ts', 'x'.repeat(262145)),
  ])
    await expect(sourceSelection(source)).rejects.toThrow()
})

test('a human grade, selected file, line and two independent works precede a single durable assignment', async () => {
  const calls: { method: string; body: Record<string, unknown> }[] = []
  let spec: Record<string, unknown> | undefined
  let stored: Record<string, unknown> | undefined
  const linked = { ...graph, graphId: 'followup' }
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, value) => {
    const { method, body } = value as unknown as (typeof calls)[number]
    calls.push({ method, body })
    if (method === 'team/read') return { graph }
    if (method === 'team/operation/read') return { operation: stored }
    if (method === 'team/feedback/assign') {
      spec = body.spec as typeof spec
      stored = { method, requestId: body.requestId, graphId: 'followup', state: 'accepted' }
      throw Error('Lost receipt')
    }
    if (method === 'team/feedback/read')
      return {
        graph: linked,
        feedback: {
          graphId: 'followup',
          graphRevision: 1,
          current: true,
          head: 'f'.repeat(40),
          record: {
            assignment: {
              parentId: 'g',
              parentRevision: 1,
              base: 'f'.repeat(40),
              spec,
              reviewer: 'verifier',
              reviewerKey: '1'.repeat(64),
            },
          },
        },
      }
    throw Error('Unexpected call')
  })
  await mount()
  click('Load 8 synthetic reports')
  expect(screen.queryByText('F07')).toBeNull()
  click('F01 · F02')
  const confirm = () => screen.getByRole('checkbox') as HTMLInputElement
  expect(confirm().disabled).toBe(true)
  change('Implementation work', 'a')
  change('Independent review work', 'b')
  change('Priority', 'P1')
  expect(confirm().disabled).toBe(true)
  const source = file('login.ts', 'function retry(){\n  return false;\n}')
  fireEvent.change(screen.getByTestId('feedback-source-file'), { target: { files: [source] } })
  await screen.findByText(/return false/)
  change('Line', '2')
  fireEvent.click(confirm())
  expect(confirm().checked).toBe(true)
  change('Priority', 'P2')
  expect(confirm().checked).toBe(false)
  fireEvent.click(confirm())
  click('Save follow-up draft')
  fireEvent.click(await screen.findByText('Check original receipt'))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Inspect follow-up' })).toBeTruthy()
  )
  expect(calls.filter(c => c.method === 'team/feedback/assign')).toHaveLength(1)
  expect(spec).toMatchObject({
    grade: 'P2',
    sources: ['F01', 'F02'],
    path: 'login.ts',
    line: 2,
    implement: 'a',
    review: 'b',
  })
  expect(JSON.stringify(calls)).not.toMatch(/return false|Login fails|F07|Private information/)
  const daily = (screen.getByLabelText('Daily report draft') as HTMLTextAreaElement).value
  expect(daily).toMatch(/F01, F02.*P2.*followup/)
  expect(daily).not.toMatch(/F07|return false|Login fails/)
  expect(
    calls.every(c =>
      ['team/read', 'team/feedback/assign', 'team/feedback/read', 'team/operation/read'].includes(
        c.method
      )
    )
  ).toBe(true)
  act(() => notifyAccountContextChange(root.deviceId))
  expect(screen.queryByText('F01 · F02')).toBeNull()
})

test('invalid imported material and stale target changes cannot authorize a draft', async () => {
  await mount()
  for (const reports of [
    [{ id: 'F01', issue: 'login', title: 'Open', kind: 'bug', send: 'send now' }],
    [],
  ]) {
    const input = screen.getByTestId('feedback-input-file')
    fireEvent.change(input, { target: { files: [file('input.json', JSON.stringify(reports))] } })
    await screen.findByText(/Check the file format/)
    expect(screen.queryByText('F01')).toBeNull()
  }
  expect(requestLocalExecutor).not.toHaveBeenCalled()
})
