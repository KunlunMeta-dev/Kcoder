import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { reserveMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import { taskWorkspaceResources } from '../locales'
import { ProjectDraft } from './ProjectDraft'

afterEach(cleanup)
const graph = {
  title: 'Plan',
  nodes: [
    reserveMember('left', 'First'),
    reserveMember('api', 'API'),
    reserveMember('test', 'Test API', ['api']),
    reserveMember('downstream', 'Verify', ['test']),
  ],
}
async function mount(
  locked?: string[],
  suggest?: ReturnType<typeof vi.fn>,
  draft = graph,
  layout?: 'fixed' | 'revisable'
) {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const submit = vi.fn()
  const close = vi.fn()
  render(
    <I18nextProvider i18n={i18n}>
      <ProjectDraft
        graph={draft}
        suggest={suggest}
        choices={[]}
        paused={
          locked && {
            runId: 'prior',
            locked,
            fixedMembers: !!layout,
            canReviseLayout: layout === 'revisable',
          }
        }
        busy={false}
        policy
        native
        deferred
        submit={submit}
        close={close}
      />
    </I18nextProvider>
  )
  return { submit, close }
}

test('Q33 a paused run preserves submitted slots, previews impact and requires a separate confirmation', async () => {
  const { submit } = await mount(['api'])
  expect(screen.getByLabelText('Project title')).toBeDisabled()
  expect(screen.getByLabelText('Task 2')).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Remove First' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Remove API' })).toBeDisabled()
  expect(screen.getByLabelText('Task 3')).toBeEnabled()
  const priorities = screen.getAllByRole('button', { name: 'High' })
  expect(priorities[1]).toBeDisabled()
  fireEvent.click(priorities[2])
  fireEvent.change(screen.getByLabelText('Initial instruction'), {
    target: { value: 'Independent' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
  const diff = screen.getByTestId('team-draft-changes')
  expect(diff).toHaveTextContent('Independent')
  expect(diff).toHaveTextContent(/Normal.*High/)
  expect(diff).not.toHaveTextContent('Verify')
  fireEvent.change(screen.getByLabelText('Task 3'), { target: { value: 'Test v2' } })
  expect(diff).toHaveTextContent('Test v2')
  expect(diff).toHaveTextContent('Verify')
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(submit).toHaveBeenCalledWith(
    [
      ...graph.nodes.slice(0, 2),
      { ...graph.nodes[2], priority: 'high', title: 'Test v2' },
      graph.nodes[3],
      expect.objectContaining({ title: 'Independent', scopeRef: 'prepare', dependsOn: [] }),
    ],
    'Plan',
    true
  )
})

const button = (name: string) => screen.getByRole('button', { name })
const modelButton = 'Suggest dependencies with a model'

test('protected workspaces keep membership fixed unless the host supports read-only additions', async () => {
  await mount(['api'], undefined, graph, 'fixed')
  expect(screen.getByText(/cannot change the members/)).toBeTruthy()
  expect(button('Remove Verify')).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Add task' })).toBeNull()
  expect(screen.getByLabelText('Task 3')).toBeEnabled()
})

test('new members of a protected run require review and never change the locked slots', async () => {
  const { submit } = await mount(['api'], undefined, graph, 'revisable')
  expect(screen.getByText(/New tasks start with read-only access/)).toBeTruthy()
  expect(button('Remove First')).toBeDisabled()
  fireEvent.click(button('Remove Verify'))
  fireEvent.change(screen.getByLabelText('Initial instruction'), { target: { value: 'Review' } })
  fireEvent.click(button('Add task'))
  fireEvent.click(button('Save draft'))
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(button('Apply changes'))
  expect(submit).toHaveBeenCalledWith(
    [...graph.nodes.slice(0, 3), expect.objectContaining({ title: 'Review', scopeRef: 'prepare' })],
    'Plan',
    true
  )
})

test('Q50 three invalid proposals stop planning, including after changing modes', async () => {
  const suggest = vi
    .fn()
    .mockResolvedValue({ nodes: graph.nodes, order: ['left', 'left', 'test', 'api'] })
  const { submit } = await mount(undefined, suggest)
  for (let i = 0; i < 3; i++) {
    fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Scope ' + i } })
    fireEvent.click(button(modelButton))
    await act(async () => {
      fireEvent.click(button('Authorize one request'))
    })
    expect(button(modelButton)).toBeDisabled()
    expect(screen.queryByTestId('team-draft-changes')).toHaveTextContent('Project title')
  }
  fireEvent.click(button('Off'))
  fireEvent.click(button('Suggest only'))
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'Changed again' } })
  expect(button(modelButton)).toBeDisabled()
  expect(suggest).toHaveBeenCalledTimes(3)
  expect(screen.getByTestId('team-coordination-history')).toHaveTextContent('Rejected as invalid')
  expect(submit).not.toHaveBeenCalled()
})

test('Q50 a prior proposal or exhausted phase never overwrites the draft on reopen', async () => {
  const suggest = vi
    .fn()
    .mockResolvedValueOnce({ planningRefusal: 'duplicate' })
    .mockResolvedValueOnce({ planningRefusal: 'limit' })
  const { submit } = await mount(undefined, suggest)
  const propose = async () => {
    fireEvent.click(button(modelButton))
    await act(async () => {
      fireEvent.click(button('Authorize one request'))
    })
  }
  await propose()
  expect(screen.getByTestId('team-planning-refusal')).toHaveTextContent('already requested')
  expect(button(modelButton)).toBeDisabled()
  expect(screen.queryByTestId('team-coordination-history')).toBeNull()
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'New facts' } })
  await propose()
  expect(screen.getByTestId('team-planning-refusal')).toHaveTextContent('Three requests')
  fireEvent.change(screen.getByLabelText('Project title'), { target: { value: 'New scope' } })
  expect(button(modelButton)).toBeDisabled()
  fireEvent.click(button('Save draft'))
  expect(submit).toHaveBeenCalledWith(graph.nodes, 'New scope', true)
  expect(suggest).toHaveBeenCalledTimes(2)
})

test('Q51 stale expert blocks model use, and paused slots disable automatic changes', async () => {
  const suggest = vi.fn()
  await mount(undefined, suggest, {
    ...graph,
    nodes: graph.nodes.map(n => ({
      ...n,
      expert: { id: 'stale', version: '2', definitionSha256: 'a'.repeat(64) },
    })),
  })
  expect(button(modelButton)).toBeDisabled()
  expect(suggest).not.toHaveBeenCalled()
  cleanup()
  await mount(['api'], suggest)
  expect(button('Limited auto-adjustment')).toBeDisabled()
  expect(screen.queryByRole('button', { name: modelButton })).toBeNull()
})

test('Q51 limited mode only promotes the unstarted root with more dependents and never saves', async () => {
  const suggest = vi.fn()
  const { submit } = await mount(undefined, suggest)
  expect(button('Suggest only')).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(button('Suggest a priority change'))
  expect(screen.getByTestId('team-coordination-preview')).toHaveTextContent('API · Normal → High')
  expect(screen.queryByTestId('team-draft-changes')).toBeNull()
  fireEvent.click(button('Limited auto-adjustment'))
  expect(await screen.findByTestId('team-draft-changes')).toHaveTextContent('API · Normal → High')
  expect(screen.getByTestId('team-coordination-history')).toHaveTextContent('Adjusted in draft')
  expect(submit).not.toHaveBeenCalled()
  expect(suggest).not.toHaveBeenCalled()
  fireEvent.click(button('Undo local change'))
  expect(screen.queryByTestId('team-draft-changes')).toBeNull()
  expect(screen.getByTestId('team-coordination-history')).toHaveTextContent('Undone')
  fireEvent.click(button('Save draft'))
  expect(submit).toHaveBeenCalledWith(graph.nodes, 'Plan', true)
})

test('Q52 turning off the coordinator cancels consent and leaves the original plan editable', async () => {
  const suggest = vi.fn()
  const { submit } = await mount(undefined, suggest)
  fireEvent.click(button(modelButton))
  fireEvent.click(button('Off'))
  expect(screen.queryByRole('button', { name: 'Authorize one request' })).toBeNull()
  expect(screen.queryByRole('button', { name: modelButton })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Suggest a priority change' })).toBeNull()
  fireEvent.click(button('Save draft'))
  expect(submit).toHaveBeenCalledWith(graph.nodes, 'Plan', true)
  expect(suggest).not.toHaveBeenCalled()
})

test('Q52 turning off automatic priority before the draft settles cancels pending changes', async () => {
  const { submit } = await mount()
  vi.useFakeTimers()
  try {
    fireEvent.click(button('Limited auto-adjustment'))
    fireEvent.click(button('Off'))
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.queryByTestId('team-coordination-history')).toBeNull()
    expect(screen.queryByTestId('team-draft-changes')).toBeNull()
    fireEvent.click(button('Save draft'))
    expect(submit).toHaveBeenCalledWith(graph.nodes, 'Plan', true)
  } finally {
    vi.useRealTimers()
  }
})

test('a delayed proposal cannot overwrite a more recent edit', async () => {
  const result = Promise.withResolvers<unknown>()
  const suggest = vi.fn(() => result.promise)
  await mount(undefined, suggest)
  fireEvent.click(button(modelButton))
  fireEvent.click(button('Authorize one request'))
  fireEvent.change(screen.getByLabelText('Task 2'), { target: { value: 'Changed' } })
  await act(async () => {
    result.resolve({ nodes: graph.nodes, order: graph.nodes.map(n => n.nodeId) })
  })
  expect(screen.getByLabelText('Task 2')).toHaveValue('Changed')
  expect(screen.queryByTestId('team-coordination-history')).toBeNull()
})

test('Q34 removing a prerequisite requires rewiring its direct dependents first', async () => {
  const { submit, close } = await mount()
  fireEvent.click(screen.getByRole('button', { name: 'Remove API' }))
  expect(screen.getByRole('alert')).toHaveTextContent('Test API')
  expect(screen.getByLabelText('Task 2')).toHaveValue('API')
  const group = screen.getByRole('group', { name: 'Test API · Depends on' })
  fireEvent.click(within(group).getByLabelText('First'))
  fireEvent.click(within(group).getByLabelText('API'))
  fireEvent.click(screen.getByRole('button', { name: 'Remove API' }))
  const diff = screen.getByTestId('team-draft-changes')
  expect(diff).toHaveTextContent(/Removed.*API/)
  expect(diff).toHaveTextContent(/API.*First/)
  expect(diff).toHaveTextContent('Verify')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(close).toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
  expect(graph.nodes[2].dependsOn).toEqual(['api'])
})

test('locked graph links cannot change and cyclic previews cannot be saved', async () => {
  const { submit } = await mount(['api'])
  const stage = screen.getByTestId('team-plan-stages')
  fireEvent.click(stage.querySelector('[data-node="1"]')!)
  fireEvent.click(stage.querySelector('[data-node="2"]')!)
  expect(stage.querySelector('[data-edge="1-2"]')).toBeNull()
  const group = screen.getByRole('group', { name: 'Test API · Depends on' })
  fireEvent.click(within(group).getByLabelText('Verify'))
  expect(screen.getByText(/There is a cycle/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled()
  expect(submit).not.toHaveBeenCalled()
})

test('serial edits add ordering edges explicitly and undo restores the original plan', async () => {
  const { submit } = await mount()
  const selected = () =>
    screen.getAllByRole('checkbox').filter(el => (el as HTMLInputElement).checked).length
  expect(selected()).toBe(2)
  fireEvent.click(screen.getByRole('button', { name: 'Run in sequence' }))
  expect(selected()).toBe(3)
  expect(screen.getByRole('group', { name: 'API · Depends on' })).toHaveTextContent('First')
  fireEvent.click(screen.getByRole('button', { name: 'Undo sequence' }))
  expect(selected()).toBe(2)
  expect(submit).not.toHaveBeenCalled()
})
