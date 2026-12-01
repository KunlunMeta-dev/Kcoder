import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupChatControlResult, GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupPlanHandoff } from './GroupPlanHandoff'
import { GroupPlanTaskProvider, readPendingPlanTask, type GroupPlanTaskTarget } from './groupPlanTask'

const control = fixtures.GroupChatControlResult[0].value as unknown as GroupChatControlResult
const room: GroupRoomState = { ...control.room, phase: 'finalized', plan: {
  version: 1, sha256: 'a'.repeat(64), markdown: 'Final plan', audits: [], editedByUserAfterAudit: false,
} }
const receipt = { clientRequestId: 'pending-handoff', taskThreadId: 'accepted-task', planVersion: 1, planSha256: 'a'.repeat(64) }
const snapshot = (extra: Partial<GroupRoomFeedSnapshot> = {}): GroupRoomFeedSnapshot => ({
  room, events: [], cursor: 10, observedThrough: 20, readOnly: false, hasOlderEvents: false, ...extra,
})

beforeEach(async () => { localStorage.clear(); await i18n.changeLanguage('en') })
afterEach(async () => { vi.restoreAllMocks(); localStorage.clear(); await i18n.changeLanguage('zh-CN') })

function setup() {
  const createTask = vi.fn(async () => { throw new Error('Unexpected task creation') })
  const openTask = vi.fn(async () => {})
  const request = vi.fn()
  const client = { supportsExperimental: () => true, request } as unknown as GatewayClient
  const target: GroupPlanTaskTarget = {
    scopeKey: 'handoff-scope', deviceId: 'local', workspacePath: '/owned',
    service: { createTask, openTask, teamId: 1 },
  }
  const view = (value: GroupRoomFeedSnapshot, ready = true) => (
    <GroupPlanTaskProvider value={target}>
      <GroupPlanHandoff client={client} room={room} snapshot={value} ready={ready} refresh={() => {}} />
    </GroupPlanTaskProvider>
  )
  return { view, createTask, openTask, request }
}

it('explains a storage failure without sending task creation', async () => {
  const { view, createTask, request } = setup()
  render(view(snapshot({ cursor: 20 })))
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError')
  })
  fireEvent.click(screen.getByTestId('group-chat-plan-handoff-start'))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No new task was created this time.'))
  expect(createTask).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('waits for complete history before reconciling an unconfirmed handoff', async () => {
  const pending = { clientRequestId: receipt.clientRequestId, planVersion: 1, planSha256: 'a'.repeat(64) }
  localStorage.setItem(`kcoder.groupPlanTask.v1:handoff-scope:${room.roomId}`, JSON.stringify(pending))
  const { view, createTask, openTask, request } = setup()
  const { rerender } = render(view(snapshot(), false))
  const start = screen.getByTestId('group-chat-plan-handoff-start')
  expect(start).toBeDisabled()
  expect(screen.queryByText('Checked; hand off again')).not.toBeInTheDocument()
  fireEvent.click(start)
  rerender(view(snapshot(), true))
  expect(start).toBeDisabled()
  expect(readPendingPlanTask('handoff-scope', room.roomId)).toEqual(pending)
  expect(createTask).not.toHaveBeenCalled()
  // A replayed receipt resolves the unknown result; no task or record is replayed.
  rerender(view(snapshot({ cursor: 20, planTasks: [receipt] })))
  expect(start).toBeEnabled()
  expect(start).toHaveTextContent('Continue the hand-off')
  fireEvent.click(start)
  await waitFor(() => expect(openTask).toHaveBeenCalledWith({
    deviceId: 'local', taskId: 'kcoder:local:accepted-task', workspacePath: '/owned',
  }))
  await waitFor(() => expect(start).toHaveTextContent('Hand to another agent'))
  expect(readPendingPlanTask('handoff-scope', room.roomId)).toBeNull()
  expect(createTask).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('shows retained receipts while a read-only room cannot create another task', () => {
  const { view, createTask, openTask } = setup()
  render(view(snapshot({ cursor: 20, readOnly: true, hasOlderEvents: true, planTasks: [receipt] })))
  expect(screen.getByTestId('group-chat-plan-handoff-start')).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('This meeting can only be viewed.')
  fireEvent.click(screen.getByTestId('group-chat-plan-handoff-start'))
  expect(createTask).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Open task 1' }))
  expect(openTask).toHaveBeenCalledTimes(1)
})

it('keeps recovery controls hidden while the original task creation is still in flight', async () => {
  const { view, createTask } = setup()
  let rejectCreation!: (reason: Error) => void
  createTask.mockImplementationOnce(() => new Promise<never>((_resolve, reject) => { rejectCreation = reject }))
  render(view(snapshot({ cursor: 20 })))
  fireEvent.click(screen.getByTestId('group-chat-plan-handoff-start'))
  try {
    expect(screen.queryByText('Checked; hand off again')).not.toBeInTheDocument()
    expect(screen.getByTestId('group-chat-plan-handoff-start')).toBeDisabled()
  } finally {
    rejectCreation(new Error('Owned creation ended without a receipt'))
    await waitFor(() => expect(screen.getByText('Checked; hand off again')).toBeVisible())
  }
})
