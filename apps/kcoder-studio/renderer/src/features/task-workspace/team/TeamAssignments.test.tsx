import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { taskWorkspaceResources } from '../locales'
import { requestLocalExecutor } from '@/host/localExecutor'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import { TeamAssignments } from './TeamAssignments'

vi.mock('@/host/localExecutor', async original => ({
  ...(await original<object>()),
  requestLocalExecutor: vi.fn(),
}))
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

test('remote summary needs explicit placement, confirmation and reconciliation after a lost reply', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const root = {
    threadId: 'parent',
    workId: 'team-project-review',
    workspacePath: '/source',
    deviceId: 'source',
  }
  const graph = {
    ...root,
    graphId: 'graph',
    graphRevision: 1,
    title: 'Project',
    state: 'draft' as const,
    attempts: [],
    nodes: [{ nodeId: 'member', sourceThreadId: 'source', workId: 'work', dependsOn: [] }],
  }
  const calls: string[] = []
  const ticket = '1'.repeat(64)
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, value) => {
    const { method, body } = value as unknown as {
      method: string
      body: { action: string; ticket?: string; requestId: string }
    }
    expect(method).toBe('team/assignment')
    calls.push(body.action)
    expect(
      Object.keys(body).some(key =>
        ['path', 'targetId', 'workspace', 'user', 'model'].includes(key)
      )
    ).toBe(false)
    if (body.action === 'run') {
      expect(body.ticket).toBe(ticket)
      throw Error('lost reply')
    }
    const completed = calls.includes('run')
    return {
      assignment: {
        ...body,
        assignmentId: 'a'.repeat(64),
        targetId: 'reader',
        account: 'user',
        workspace: '/approved',
        artifact: 'f'.repeat(64),
        workerId: 'worker',
        state: completed ? 'completed' : 'queued',
        reason: completed ? 'settled' : 'ready',
        actual: completed ? 1 : null,
        actions: completed ? [] : ['run'],
        connection: 'ready',
        ticket: completed ? null : ticket,
        available: 3,
        held: 0,
        queued: 1,
        slots: 1,
        idle: 1,
        failed: 0,
        summary: completed ? { files: 1, bytes: 21, words: 4, lines: 2 } : null,
      },
    }
  })
  render(
    <I18nextProvider i18n={i18n}>
      <TeamAssignments root={root} graph={graph} active current={() => true} />
    </I18nextProvider>
  )
  fireEvent.click(screen.getByText('Remote read-only tasks'))
  fireEvent.change(screen.getByRole('combobox', { name: 'Select member' }), {
    target: { value: 'member' },
  })
  expect(calls).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Check host and receipt' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Start task' }))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(calls).toEqual(['inspect'])
  fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
  await screen.findByText(/Outcome unknown/)
  expect(screen.queryByRole('button', { name: 'Start task' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Check host and receipt' }))
  await screen.findByText(/4 whitespace-separated words/)
  expect(calls).toEqual(['inspect', 'run', 'inspect'])
  act(() => notifyAccountContextChange('account-directory'))
  expect(screen.queryByText(/4 whitespace-separated words/)).toBeNull()
})

test('stopping an in-flight assignment reads its current ticket and ignores the late run response', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const root = {
    threadId: 'parent',
    workId: 'team-project-review',
    workspacePath: '/source',
    deviceId: 'source',
  }
  const graph = {
    ...root,
    graphId: 'graph',
    graphRevision: 1,
    title: 'Project',
    state: 'draft' as const,
    attempts: [],
    nodes: [{ nodeId: 'member', sourceThreadId: 'source', workId: 'work', dependsOn: [] }],
  }
  const calls: string[] = []
  let finish!: () => void
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, value) => {
    const { body } = value as unknown as {
      body: { action: string; ticket?: string; requestId: string }
    }
    calls.push(body.action)
    if (body.action === 'run')
      await new Promise<void>(resolve => {
        finish = resolve
      })
    if (body.action === 'stop') expect(body.ticket).toBe('2'.repeat(64))
    const stopped = body.action === 'stop'
    return {
      assignment: {
        ...body,
        assignmentId: 'a'.repeat(64),
        targetId: 'reader',
        account: 'user',
        workspace: '/approved',
        artifact: 'f'.repeat(64),
        workerId: 'worker',
        state: stopped ? 'stopping' : 'queued',
        reason: stopped ? 'stop_pending' : 'ready',
        actual: null,
        actions: stopped ? [] : ['run', 'stop'],
        connection: 'ready',
        ticket: (calls.length > 1 ? '2' : '1').repeat(64),
        available: 3,
        held: 0,
        queued: 1,
        slots: 1,
        idle: 1,
        failed: 0,
        summary: null,
      },
    }
  })
  render(
    <I18nextProvider i18n={i18n}>
      <TeamAssignments root={root} graph={graph} active current={() => true} />
    </I18nextProvider>
  )
  fireEvent.click(screen.getByText('Remote read-only tasks'))
  fireEvent.change(screen.getByRole('combobox', { name: 'Select member' }), {
    target: { value: 'member' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Check host and receipt' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Start task' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
  fireEvent.click(screen.getByRole('button', { name: 'Stop task' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
  await screen.findByText(/Stop unconfirmed/)
  await act(async () => finish())
  expect(screen.getByText(/Stop unconfirmed/)).toBeTruthy()
  expect(calls).toEqual(['inspect', 'run', 'inspect', 'stop'])
})

test('archived assignments only expose original stop and settlement without a summary', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const root = {
    threadId: 'parent',
    workId: 'team-project-review',
    workspacePath: '/source',
    deviceId: 'source',
  }
  const graph = {
    ...root,
    graphId: 'graph',
    graphRevision: 1,
    title: 'Project',
    state: 'draft' as const,
    attempts: [],
    nodes: [{ nodeId: 'member', sourceThreadId: 'source', workId: 'work', dependsOn: [] }],
  }
  const calls: string[] = []
  vi.mocked(requestLocalExecutor).mockImplementation(async (_, value) => {
    const { body } = value as unknown as { body: { action: string; ticket?: string } }
    calls.push(body.action)
    const settled = body.action === 'reconcile'
    return {
      assignment: {
        ...body,
        assignmentId: 'a'.repeat(64),
        targetId: 'replacement-host',
        account: 'user',
        workspace: '/approved',
        artifact: 'f'.repeat(64),
        workerId: 'worker',
        state: settled ? 'completed' : 'running',
        reason: settled ? 'settled' : 'check_result',
        actual: settled ? 1 : null,
        actions: settled ? [] : ['queue', 'approve', 'run', 'stop', 'reconcile'],
        connection: 'ready',
        ticket: settled ? null : '1'.repeat(64),
        summary: settled ? { files: 1, bytes: 21, words: 4, lines: 2 } : null,
      },
    }
  })
  render(
    <I18nextProvider i18n={i18n}>
      <TeamAssignments root={root} graph={graph} active archived current={() => true} />
    </I18nextProvider>
  )
  fireEvent.click(screen.getByText('Remote read-only tasks'))
  fireEvent.change(screen.getByRole('combobox', { name: 'Select member' }), {
    target: { value: 'member' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Check host and receipt' }))
  await screen.findByRole('button', { name: 'Stop task' })
  for (const name of ['Join queue', 'Approve task', 'Start task']) {
    expect(screen.queryByRole('button', { name })).toBeNull()
  }
  fireEvent.click(screen.getByRole('button', { name: 'Reconcile and settle' }))
  expect(screen.getAllByText(/replacement-host/)).toHaveLength(2)
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
  await screen.findByText(/Settled/)
  expect(screen.queryByText(/4 whitespace-separated words/)).toBeNull()
  expect(calls).toEqual(['inspect', 'reconcile'])
})
