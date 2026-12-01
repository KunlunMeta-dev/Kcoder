import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { getAppPreferences } from '@/host/appPreferences'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupAttentionBanner } from './GroupAttentionBanner'

vi.mock('@/host/appPreferences', () => ({ getAppPreferences: vi.fn() }))

const initial = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
const room: GroupRoomState = {
  ...initial,
  phase: 'listing_decisions',
  phaseGeneration: initial.phaseGeneration + 1,
}
const readyRoom: GroupRoomState = {
  ...room,
  decisions: [
    {
      draft: {
        decisionId: 'decision',
        optionRevision: 1,
        question: 'Continue?',
        options: [
          { optionId: 'yes', label: 'Yes' },
          { optionId: 'no', label: 'No' },
        ],
      },
      state: 'draft',
    },
  ],
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(() => {
  Reflect.deleteProperty(window, 'kcoderDesktopHost')
  vi.resetAllMocks()
})

function renderRoom(next: GroupRoomState, isCurrent = () => true, readOnly = false) {
  return (
    <GroupAttentionBanner
      snapshot={{
        room: next,
        events: [],
        cursor: 1,
        observedThrough: 1,
        readOnly,
        hasOlderEvents: false,
      }}
      ready
      isCurrent={isCurrent}
    />
  )
}

it('announces a newly confirmed gate once and still shows the banner on reopening', async () => {
  const notify = vi.fn(async () => true)
  Object.assign(window, { kcoderDesktopHost: { notifyGroupAttention: notify } })
  vi.mocked(getAppPreferences).mockResolvedValue({
    taskCompletionNotificationsEnabled: true,
  } as Awaited<ReturnType<typeof getAppPreferences>>)
  const current = () => true
  const { rerender, unmount } = render(renderRoom(room, current))
  expect(screen.queryByRole('status')).toBeNull()
  rerender(renderRoom(readyRoom, current))
  expect(screen.getByRole('status')).toHaveTextContent('Review and confirm the decisions')
  await waitFor(() => expect(notify).toHaveBeenCalledWith('confirm', 'en'))
  rerender(renderRoom(readyRoom, current))
  unmount()
  render(renderRoom(readyRoom, current))
  expect(screen.getByRole('status')).toBeVisible()
  expect(notify).toHaveBeenCalledTimes(1)
})

it('drops a pending native notice when the confirmed room becomes read-only', async () => {
  const notify = vi.fn(async () => true)
  Object.assign(window, { kcoderDesktopHost: { notifyGroupAttention: notify } })
  type Preferences = Awaited<ReturnType<typeof getAppPreferences>>
  let resolve!: (value: Preferences) => void
  vi.mocked(getAppPreferences).mockReturnValue(
    new Promise(done => {
      resolve = done
    })
  )
  const current = () => true
  const { rerender } = render(renderRoom(room, current))
  rerender(renderRoom(readyRoom, current))
  rerender(renderRoom(readyRoom, current, true))
  await act(async () => {
    resolve({ taskCompletionNotificationsEnabled: true } as Preferences)
  })
  expect(screen.queryByRole('status')).toBeNull()
  expect(notify).not.toHaveBeenCalled()
})
