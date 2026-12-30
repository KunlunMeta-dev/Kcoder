import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupRoomView } from './GroupRoomView'

vi.mock('@/components/chat/AssistantMarkdown', () => ({
  AssistantMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}))

beforeEach(async () => { await i18n.changeLanguage('en') })
afterEach(async () => { await i18n.changeLanguage('zh-CN') })

it('keeps questions and meeting work in one feed with one visible composer', () => {
  const base = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
  const room = {
    ...base, phase: 'discussing', members: [...base.members, {
      ...base.members[0],
      profile: { ...base.members[0].profile, memberId: 'recorder', displayName: 'Recorder', role: 'recorder' },
    }],
  } as GroupRoomState
  const snapshot: GroupRoomFeedSnapshot = {
    room, cursor: room.lastSequence, observedThrough: room.lastSequence,
    readOnly: false, hasOlderEvents: false, events: [],
  }
  const request = vi.fn()
  const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
  render(<GroupRoomView client={client} room={room} snapshot={snapshot} ready
    isCurrent={() => true} joining={false} onJoinMember={() => {}} refresh={() => {}} />)
  const meeting = screen.getByTestId('group-chat-meeting')
  const correction = screen.getByRole('textbox', { name: 'Group message' })
  expect(meeting.compareDocumentPosition(correction) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.change(correction, { target: { value: 'Keep a rollback path.' } })
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
  expect(correction).toBeVisible()
  expect(correction).toHaveValue('Keep a rollback path.')
  expect(request).not.toHaveBeenCalled()
})

it('shows a chat composer with uploads and no meeting phases or arbitration in a new room', () => {
  const base = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
  const room: GroupRoomState = { ...base, phase:'configuring', charter:{...base.charter, topic:''} }
  const snapshot: GroupRoomFeedSnapshot = { room, events:[], cursor:1, observedThrough:1, readOnly:false, hasOlderEvents:false }
  const client = { supportsExperimental: () => true } as unknown as GatewayClient
  render(<GroupRoomView client={client} snapshot={snapshot} room={room} ready isCurrent={() => true}
    joining={false} onJoinMember={() => {}} refresh={() => {}} />)
  expect(screen.getByTestId('group-chat-welcome')).toBeVisible()
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
  const form = screen.getByTestId('group-chat-topic-composer')
  expect(within(form).getByRole('button', {name:/Decision permissions/})).toBeVisible()
  expect(screen.queryByTestId('group-chat-phase')).toBeNull()
  expect(within(form).getByTestId('group-composer-add')).toBeVisible()
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(screen.queryByTestId('group-chat-minutes-dialog')).toBeNull()
})
