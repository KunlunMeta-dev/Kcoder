import { beforeEach, describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import i18n from '@/i18n'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { GroupAdvancedDrawer } from './GroupAdvancedDrawer'

const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState

function snapshot(events: PublicGroupEvent[]): GroupRoomFeedSnapshot {
  return {
    room,
    events,
    cursor: events.at(-1)?.sequence ?? 1,
    observedThrough: events.at(-1)?.sequence ?? 1,
    readOnly: false,
    hasOlderEvents: false,
  }
}

describe('GroupAdvancedDrawer', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })

  it('defaults to closed and projects only safe call fields', () => {
    const memberId = room.members[0].profile.memberId
    const events: PublicGroupEvent[] = [
      {
        kind: 'CallStarted',
        schemaVersion: 1,
        sequence: 2,
        atMs: 2,
        payload: {
          callId: 'private-failure-handle',
          memberId,
          modelSelection: { provider: 'hidden-provider', model: 'hidden-model' },
          purpose: { type: 'ballot', ballotRevision: 1 },
          snapshot: {
            phase: 'voting',
            charterRevision: 1,
            phaseGeneration: 2,
            inputEventWatermark: 1,
          },
        },
      },
      {
        kind: 'CallSettled',
        schemaVersion: 1,
        sequence: 3,
        atMs: 3,
        payload: {
          callId: 'private-failure-handle',
          memberId,
          purpose: { type: 'ballot', ballotRevision: 1 },
          outcome: 'cancelled',
          cancelReason: 'step_abandoned',
          usage: { accuracy: 'unknown' },
          responseEffect: 'not_counted',
          durationMs: 16,
          submission: { type: 'ballots_sealed', receipts: [], untrusted: 'private-ballot-canary' },
        },
      } as unknown as PublicGroupEvent,
      { schemaVersion: 1, sequence: 4, atMs: 4, withheld: 'unknown_kind' },
    ]
    render(<GroupAdvancedDrawer snapshot={snapshot(events)} room={room} />)
    const drawer = screen.getByTestId('group-chat-advanced')
    const title = within(drawer).getByText('Advanced scheduling')
    expect(title).toBeVisible()
    expect(drawer).not.toHaveAttribute('open')
    expect(within(drawer).getByText(/Ballot · Cancelled/)).not.toBeVisible()
    expect(within(drawer).getByText('Step abandoned')).not.toBeVisible()
    expect(within(drawer).getByText('Usage unavailable')).not.toBeVisible()
    expect(drawer).not.toHaveTextContent(
      /hidden-provider|hidden-model|private-ballot-canary|private-failure-handle/
    )
    expect(within(drawer).queryByText('Event 4')).not.toBeInTheDocument()
  })

  it('limits the view to the most recent confirmed scheduling rows', () => {
    const events: PublicGroupEvent[] = Array.from({ length: 40 }, (_, index) => ({
      kind: 'BidsCleared',
      schemaVersion: 1,
      sequence: index + 2,
      atMs: index + 2,
      payload: { bidGeneration: index + 2, reason: 'user_message' },
    }))
    render(<GroupAdvancedDrawer snapshot={snapshot(events)} room={room} />)
    const drawer = screen.getByTestId('group-chat-advanced')
    expect(drawer.querySelectorAll('ol > li')).toHaveLength(32)
    expect(within(drawer).getByText('Event 41')).toBeInTheDocument()
    expect(within(drawer).queryByText('Event 9')).not.toBeInTheDocument()
    expect(within(drawer).getByText('Event 10')).toBeInTheDocument()
  })
})
