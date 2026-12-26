import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupMember, GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupMemberList } from './GroupMemberList'

const base = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
const [first, second] = base.members
const member = (
  memberId: string,
  displayName: string,
  extra: Partial<GroupMember['profile']> = {},
  status: GroupMember['status'] = { state: 'online' }
): GroupMember => ({
  ...first,
  profile: { ...first.profile, memberId, displayName, alias: displayName, ...extra },
  status,
})
const room: GroupRoomState = {
  ...base,
  phase: 'discussing',
  author: first.profile.memberId,
  members: [
    first,
    second,
    member('offline', 'Away', {}, { state: 'offline', reason: 'missed_responses' }),
    member('recorder', 'Recorder', { role: 'recorder' }),
  ],
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

function item(name: string) {
  return screen.getAllByRole('listitem').find(row => within(row).queryByText(name))!
}

it('offers an author handoff only to online deliberating members other than the arbiter', () => {
  const onSetAuthor = vi.fn()
  const { rerender } = render(
    <GroupMemberList
      room={room}
      writable
      onRemove={vi.fn()}
      onRestore={vi.fn()}
      onSetAuthor={onSetAuthor}
    />
  )
  const handoffs = () => screen.queryAllByRole('button', { name: /^Make .* the author$/ })
  expect(handoffs().map(button => button.getAttribute('aria-label'))).toEqual([
    `Make ${second.profile.displayName} the author`,
  ])
  expect(within(item(first.profile.displayName)).getByText(/· Arbiter$/)).toBeVisible()
  expect(item(first.profile.displayName).querySelector('.group-member-avatar')).toHaveTextContent(
    first.profile.displayName[0].toUpperCase()
  )
  expect(within(item('Recorder')).queryByText(/Arbiter/)).toBeNull()
  fireEvent.click(handoffs()[0])
  expect(onSetAuthor).toHaveBeenCalledWith(second.profile.memberId)

  // A handoff back to the earlier arbiter is allowed; the recorder is never offered.
  rerender(
    <GroupMemberList
      room={{ ...room, author: second.profile.memberId }}
      writable
      onRemove={vi.fn()}
      onRestore={vi.fn()}
      onSetAuthor={onSetAuthor}
    />
  )
  expect(handoffs().map(button => button.getAttribute('aria-label'))).toEqual([
    `Make ${first.profile.displayName} the author`,
  ])
  expect(screen.queryByRole('button', { name: 'Make Recorder the author' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Make Away the author' })).toBeNull()

  // Without the author control capability nothing is offered.
  rerender(<GroupMemberList room={room} writable onRemove={vi.fn()} onRestore={vi.fn()} />)
  expect(handoffs()).toHaveLength(0)
})
