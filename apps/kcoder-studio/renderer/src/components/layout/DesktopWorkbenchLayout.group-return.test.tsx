import './DesktopWorkbenchLayout.test-mocks'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupChatReadResult, PublicGroupEvent } from '../../../../shared/generated/contracts'
import examples from '../../../../shared/generated/examples.group-chat.json'
import { DesktopWorkbenchLayout, baseProps } from './DesktopWorkbenchLayout.test-harness'

const current = vi.hoisted(() => ({ client: null as GatewayClient | null, scopeKey: 'owned-account/workspace' }))
vi.mock('@/features/group-chat/useGroupWorkspaceConnection', () => ({
  useGroupWorkspaceConnection: (_state: unknown, active: boolean) => ({
    available: true, scopeKey: current.scopeKey, target: { deviceId: 'local' },
    client: active ? current.client : null,
  }),
}))
// Exercise the real shell and feed lifetime, independently of Native event causality.
vi.mock('@/features/group-chat/GroupChatWorkspace', async () => {
  const { useGroupRoom } = await import('@/kcoder/useGroupRoom')
  return { GroupChatWorkspace: ({ connection }: { connection: { client: GatewayClient | null; scopeKey: string } }) => {
    const room = useGroupRoom(connection.client, connection.scopeKey, 'owned-room')
    return <div data-testid="owned-meeting">
      {room.snapshot?.planTasks?.map(task => <a key={task.clientRequestId} href="#owned-task">Accepted task</a>)}
    </div>
  } }
})

const fixture = examples.GroupChatCreateResult[0].decoded as { room: GroupChatReadResult['room'] }
const converted: PublicGroupEvent = { schemaVersion: 1, sequence: 1, atMs: 1, kind: 'PlanConverted',
  payload: { clientRequestId: 'owned-handoff', taskThreadId: 'owned-task', planVersion: 1, planSha256: 'a'.repeat(64) } }
function page(after: number): GroupChatReadResult {
  return { room: { ...fixture.room, roomId: 'owned-room', phase: 'closed', lastSequence: 1 },
    events: after === 0 ? [converted] : [], observedThrough: 1, nextAfterSequence: 1, readOnly: false }
}
function client(reads: number[], respond: (after: number) => GroupChatReadResult | Promise<GroupChatReadResult> = page): GatewayClient {
  return new class extends EventTarget implements GatewayClient {
    async connect() {}
    supportsExperimental() { return true }
    close() {}
    async request<T>(method: string, params: Record<string, unknown> = {}) {
      expect(method).toBe('group/read')
      const after = Number(params.afterSequence)
      reads.push(after)
      return await respond(after) as T
    }
  }()
}

test('returning from an agent task keeps confirmed links and resumes from the room cursor', async () => {
  const reads: number[] = []
  current.scopeKey = 'owned-account/workspace'
  current.client = client(reads)
  window.history.pushState({}, '', '/group-chat')
  const view = render(<DesktopWorkbenchLayout {...baseProps} />)
  try {
    await waitFor(() => expect(screen.getByRole('link', { name: 'Accepted task' })).toBeVisible())
    expect(reads).toEqual([0])
    act(() => { window.history.pushState({}, '', '/'); fireEvent.popState(window) })
    expect(screen.getByTestId('owned-meeting')).not.toBeVisible()
    current.client = client(reads)
    act(() => { window.history.pushState({}, '', '/group-chat'); fireEvent.popState(window) })
    expect(screen.getByRole('link', { name: 'Accepted task' })).toBeVisible()
    await waitFor(() => expect(reads).toEqual([0, 1]))
  } finally {
    view.unmount()
    window.history.replaceState({}, '', '/')
  }
})

test('a changed account or workspace cannot reveal retained room links from the old scope', async () => {
  current.scopeKey = 'owned-account/workspace'
  current.client = client([])
  let release!: (value: GroupChatReadResult) => void
  const pending = new Promise<GroupChatReadResult>(resolve => { release = resolve })
  window.history.pushState({}, '', '/group-chat')
  const view = render(<DesktopWorkbenchLayout {...baseProps} />)
  try {
    await waitFor(() => expect(screen.getByRole('link', { name: 'Accepted task' })).toBeVisible())
    act(() => { window.history.pushState({}, '', '/'); fireEvent.popState(window) })
    current.scopeKey = 'other-account/other-workspace'
    current.client = client([], () => pending)
    act(() => { window.history.pushState({}, '', '/group-chat'); fireEvent.popState(window) })
    expect(screen.queryByRole('link', { name: 'Accepted task' })).not.toBeInTheDocument()
  } finally {
    await act(async () => release({ ...page(0), events: [
      { schemaVersion: 1, sequence: 1, atMs: 1, kind: 'Paused', payload: { reason: 'user' } },
    ] }))
    view.unmount()
    window.history.replaceState({}, '', '/')
  }
})
