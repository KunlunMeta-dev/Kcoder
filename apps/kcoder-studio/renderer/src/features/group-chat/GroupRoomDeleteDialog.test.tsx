import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import examples from '../../../../shared/generated/examples.group-chat.json'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupRoomDeleteDialog } from './GroupRoomDeleteDialog'

const room = examples.GroupChatCreateResult[0].value.room as GroupRoomState
const closed = { ...room, phase: 'closed' as const, lastSequence: room.lastSequence + 1 }
const deletion = examples.GroupChatDeleteResult[0].value
const groupRoomRead = {
  room: closed,
  events: [{
    ...examples.GroupChatReadResult[0].value.events[0],
    sequence: closed.lastSequence,
    kind: 'RoomEnded',
    payload: { closedFrom: room.phase },
  }],
  nextAfterSequence: closed.lastSequence,
  observedThrough: closed.lastSequence,
  readOnly: false,
}

beforeEach(async () => { await i18n.changeLanguage('en') })
afterEach(async () => { await i18n.changeLanguage('zh-CN') })

function renderDelete(request: ReturnType<typeof vi.fn>, options: {
  room?: GroupRoomState; writable?: boolean; isCurrent?: () => boolean
} = {}) {
  const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
  const onDeleted = vi.fn()
  render(<GroupRoomDeleteDialog client={client} room={options.room ?? room} writable={options.writable ?? true}
    isCurrent={options.isCurrent ?? (() => true)} onClose={vi.fn()} onDeleted={onDeleted} refresh={vi.fn()} />)
  return onDeleted
}

it('deletes an active room using the sequence from the confirmed close', async () => {
  const request = vi.fn().mockResolvedValueOnce({ room: closed }).mockResolvedValueOnce(deletion)
  const onDeleted = renderDelete(request)
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'End and delete permanently' }))
  await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(room.roomId))
  expect(request.mock.calls.map(([method, fields]) => [method, fields])).toEqual([
    ['group/close', { roomId: room.roomId, expectedSequence: room.lastSequence }],
    ['group/delete', { roomId: room.roomId, expectedSequence: closed.lastSequence, confirmed: true }],
  ])
})

it('checks a lost close reply without replaying it or deleting before reconfirmation', async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error('GROUP_CHAT_COMMAND_UNCONFIRMED'))
    .mockResolvedValueOnce({ ...groupRoomRead, readOnly: true }).mockResolvedValueOnce(groupRoomRead)
    .mockResolvedValueOnce(deletion)
  const onDeleted = renderDelete(request)
  fireEvent.click(screen.getByRole('button', { name: 'End and delete permanently' }))
  const check = await screen.findByRole('button', { name: 'Check room status' })
  fireEvent.click(check)
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(check).toBeEnabled())
  expect(onDeleted).not.toHaveBeenCalled()
  fireEvent.click(check)
  const confirm = await screen.findByRole('button', { name: 'Delete permanently' })
  expect(request.mock.calls.map(([method]) => method)).toEqual(['group/close', 'group/read', 'group/read'])
  expect(onDeleted).not.toHaveBeenCalled()
  fireEvent.click(confirm)
  await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(room.roomId))
  expect(request).toHaveBeenLastCalledWith('group/delete',
    { roomId: room.roomId, expectedSequence: closed.lastSequence, confirmed: true }, expect.anything())
})

it('leaves the new scope untouched if ownership changes while closing', async () => {
  let current = true
  let finishClose!: (value: { room: GroupRoomState }) => void
  const close = new Promise<{ room: GroupRoomState }>(resolve => { finishClose = resolve })
  const request = vi.fn().mockReturnValueOnce(close)
  const onDeleted = renderDelete(request, { isCurrent: () => current })
  fireEvent.click(screen.getByRole('button', { name: 'End and delete permanently' }))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  current = false
  await act(async () => finishClose({ room: closed }))
  expect(request).toHaveBeenCalledTimes(1)
  expect(onDeleted).not.toHaveBeenCalled()
})

it('checks a lost terminal-room deletion using the same original sequence', async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error('GROUP_CHAT_DELETE_UNCONFIRMED')).mockResolvedValueOnce(deletion)
  const onDeleted = renderDelete(request, { room: closed })
  fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Check original deletion' }))
  await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(room.roomId))
  const expected = ['group/delete', { roomId: room.roomId, expectedSequence: closed.lastSequence, confirmed: true }]
  expect(request.mock.calls.map(([method, fields]) => [method, fields])).toEqual([expected, expected])
})

it('keeps the delete action disabled when the room is read-only', () => {
  const request = vi.fn()
  renderDelete(request, { writable: false })
  const confirm = screen.getByRole('button', { name: 'End and delete permanently' })
  expect(confirm).toBeDisabled()
  fireEvent.click(confirm)
  expect(request).not.toHaveBeenCalled()
})
