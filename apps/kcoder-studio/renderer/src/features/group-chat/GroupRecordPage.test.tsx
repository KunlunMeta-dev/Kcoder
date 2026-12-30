import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type {
  Decision,
  GroupRoomState,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'
import { GroupCorrectionBox } from './GroupCorrectionBox'
import { GroupRecordPage } from './GroupRecordPage'

const base = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState

function decision(id: string, state: Decision['state'], extra: Partial<Decision> = {}): Decision {
  return {
    draft: {
      decisionId: id,
      optionRevision: 1,
      question: `Question ${id}`,
      options: [
        { optionId: 'a', label: 'Option A', detail: '' },
        { optionId: 'b', label: 'Option B', detail: '' },
      ],
    },
    state,
    ...extra,
  }
}

function client(request = vi.fn(async () => ({ room: base }))) {
  return {
    request,
    connect: async () => {},
    supportsExperimental: () => true,
  } as unknown as GatewayClient
}

function renderRecord(room: GroupRoomState, events: PublicGroupEvent[] = []) {
  const snapshot: GroupRoomFeedSnapshot = {
    room,
    events,
    cursor: room.lastSequence,
    observedThrough: room.lastSequence,
    readOnly: false,
    hasOlderEvents: false,
  }
  return render(
    <GroupRecordPage
      client={client()}
      snapshot={snapshot}
      room={room}
      ready
      refresh={() => {}}
      feedSequences={new Set()}
      onShowSource={() => {}}
    />
  )
}

const tally = {
  abstained: 0,
  distinctModels: 2,
  method: 'simple_majority' as const,
  noResponse: 0,
  scores: [
    { optionId: 'a', score: 2 },
    { optionId: 'b', score: 0 },
  ],
  suggested: 'a',
  validBallots: 2,
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

describe('group record page', () => {
  it('hides manual decision confirmation in rooms the host adopts automatically', () => {
    const listing = {
      ...base,
      phase: 'listing_decisions',
      decisions: [decision('one', 'draft')],
    } as GroupRoomState
    const { unmount } = renderRecord({
      ...listing,
      policy: { ...listing.policy, autoAdoptDecisions: true },
    })
    expect(screen.getByText('Question one')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Confirm decisions' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit decision' })).toBeNull()
    unmount()
    // Older rooms without the policy keep the manual controls.
    renderRecord(listing)
    expect(screen.getByRole('button', { name: 'Confirm decisions' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Edit decision' })).toBeVisible()
  })

  it('marks host-adopted resolutions and offers a choice only for decisions that wait', () => {
    const adopted = decision('adopted', 'resolved', {
      tally,
      resolution: {
        decisionId: 'adopted',
        optionRevision: 1,
        chosen: 'a',
        overrodeTally: false,
        source: 'tally',
      },
    })
    const tie = decision('tie', 'tallied', { tally: { ...tally, suggested: null } })
    const room = {
      ...base,
      phase: 'user_resolving',
      policy: { ...base.policy, autoAdoptDecisions: true },
      decisions: [adopted, tie],
    } as GroupRoomState
    const { unmount } = renderRecord(room)
    const cards = screen.getAllByRole('listitem').filter(item => item.dataset.decisionId)
    const [adoptedCard, tieCard] = cards
    expect(within(adoptedCard).getByText(/Adopted from the vote/)).toBeVisible()
    expect(within(adoptedCard).queryByRole('button', { name: 'Resolve decision' })).toBeNull()
    expect(within(tieCard).getByText('Waiting for your choice')).toBeVisible()
    expect(within(tieCard).getByRole('button', { name: 'Resolve decision' })).toBeVisible()
    unmount()
    renderRecord({ ...room, phase: 'drafting' } as GroupRoomState)
    expect(screen.queryByRole('button', { name: 'Resolve decision' })).toBeNull()
  })

  it('labels each resolution by who settled it and names the arbiter that settled it', () => {
    const [first, second] = base.members.map(member => member.profile)
    const resolved = (id: string, resolution: Partial<NonNullable<Decision['resolution']>>) =>
      decision(id, 'resolved', {
        tally,
        resolution: {
          decisionId: id,
          optionRevision: 1,
          chosen: 'a',
          overrodeTally: false,
          ...resolution,
        },
      })
    const room = {
      ...base,
      // The author changed after the arbitration; the label names the member that settled it.
      author: first.memberId,
      phase: 'drafting',
      decisions: [
        resolved('tally', { source: 'tally' }),
        resolved('arbiter', { source: 'arbiter', rationale: 'Smaller migration' }),
        resolved('user', { source: 'user' }),
        resolved('legacy', {}),
      ],
    } as GroupRoomState
    const settled = {
      schemaVersion: 1,
      sequence: 7,
      atMs: 7,
      kind: 'CallSettled',
      payload: {
        callId: 'arbitrate-1',
        memberId: second.memberId,
        purpose: { type: 'arbitrate' },
        outcome: 'submitted',
        usage: { accuracy: 'unknown' },
        submission: {
          type: 'decisions_arbitrated',
          resolutions: [
            { decisionId: 'arbiter', optionRevision: 1, chosen: 'a', rationale: 'Smaller migration' },
          ],
        },
      },
    } as PublicGroupEvent
    const { unmount } = renderRecord(room, [settled])
    const card = (id: string) =>
      screen.getAllByRole('listitem').find(item => item.dataset.decisionId === id)!
    expect(within(card('tally')).getByTestId('group-chat-decision-adopted')).toHaveTextContent(
      'Adopted from the vote'
    )
    expect(within(card('arbiter')).getByTestId('group-chat-decision-arbitrated')).toHaveTextContent(
      `Settled by ${second.displayName}`
    )
    expect(within(card('arbiter')).getByText('Smaller migration')).toBeVisible()
    expect(within(card('user')).getByTestId('group-chat-decision-chosen')).toHaveTextContent(
      'Chosen by you'
    )
    // An absent source is the user's own choice.
    expect(within(card('legacy')).getByText('Chosen by you')).toBeVisible()
    expect(within(card('tally')).queryByTestId('group-chat-decision-arbitrated')).toBeNull()
    unmount()
    // Without the settling call in view, the current author is named.
    renderRecord(room)
    expect(within(card('arbiter')).getByTestId('group-chat-decision-arbitrated')).toHaveTextContent(
      `Settled by ${first.displayName}`
    )
  })

  it('lists corrections prominently, newest last', () => {
    renderRecord({
      ...base,
      charter: { ...base.charter, corrections: ['Older correction', 'Newest correction'] },
    })
    const list = within(screen.getByTestId('group-chat-corrections')).getAllByRole('listitem')
    expect(list.map(item => item.textContent?.trim())).toEqual([
      'Older correction',
      'Newest correction',
    ])
  })

  it('keeps finalize available while the plan waits for the user', () => {
    renderRecord({
      ...base,
      phase: 'awaiting_final',
      plan: { audits: [], editedByUserAfterAudit: false, markdown: 'Plan', sha256: 'x', version: 2 },
    } as GroupRoomState)
    expect(screen.getByRole('button', { name: 'Finalize plan' })).toBeEnabled()
  })
})

describe('group correction box', () => {
  it('sends the current charter with existing corrections preserved and the new one appended', async () => {
    const room: GroupRoomState = {
      ...base,
      phase: 'voting',
      charter: {
        ...base.charter,
        background: 'Context',
        attachments: [{ path: 'docs/a.md', contentSha256: 'a'.repeat(64) }],
        corrections: ['Keep the API stable'],
      },
    }
    const request = vi.fn(async () => ({ room }))
    const refresh = vi.fn()
    render(<GroupCorrectionBox client={client(request)} room={room} writable refresh={refresh} />)
    fireEvent.contextMenu(screen.getByTestId('group-chat-correction'))
    fireEvent.click(screen.getByTestId('group-redirect-option'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Correct the room' }), {
      target: { value: '  Do not touch the database  ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send correction' }))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(request).toHaveBeenCalledWith(
      'group/charter/update',
      {
        roomId: room.roomId,
        expectedSequence: room.lastSequence,
        charter: {
          topic: room.charter.topic,
          goal: room.charter.goal,
          background: 'Context',
          attachments: ['docs/a.md'],
          corrections: ['Keep the API stable', 'Do not touch the database'],
        },
      },
      expect.anything()
    )
    expect(screen.getByRole('textbox', { name: 'Group message' })).toHaveValue('')
  })

  it('retries an unconfirmed correction with the original request only', async () => {
    const request = vi.fn(async () => {
      throw new Error('GROUP_CHAT_COMMAND_UNCONFIRMED')
    })
    render(<GroupCorrectionBox client={client(request)} room={base} writable refresh={() => {}} />)
    fireEvent.contextMenu(screen.getByTestId('group-chat-correction'))
    fireEvent.click(screen.getByTestId('group-redirect-option'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Correct the room' }), {
      target: { value: 'Refocus' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send correction' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Check original update' }))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    const calls = request.mock.calls as unknown as [string, unknown][]
    expect(calls[1][1]).toEqual(calls[0][1])
  })
})
