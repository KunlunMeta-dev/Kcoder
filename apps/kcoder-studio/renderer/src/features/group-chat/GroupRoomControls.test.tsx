import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { RetainedPageActive } from '@/components/layout/retainedPageState'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { groupMessageRows } from './groupRoomPresentation'
import { GroupBudgetExtension } from './GroupBudgetExtension'
import { GroupRoomControls } from './GroupRoomControls'

const room = {
  ...fixtures.GroupChatCreateResult[0].value.room,
  policy: { ...fixtures.GroupChatCreateResult[0].value.room.policy, decisionPolicyVersion: 2 },
  phase: 'discussing',
} as GroupRoomState
const snapshot: GroupRoomFeedSnapshot = {
  room,
  cursor: room.lastSequence,
  observedThrough: room.lastSequence,
  readOnly: false,
  hasOlderEvents: false,
  events: [],
}

it('retains a model failure across resume until that member settles again', () => {
  const stalled = { ...room, paused: 'insufficient_results' } as const
  const member = room.members[0].profile
  const error = { sequence: 12, kind: 'CallSettled', payload: {
    memberId: member.memberId, purpose: { type: 'proposal' }, providerFailure: 'provider_error',
    outcome: 'provider_error', responseEffect: 'not_counted', usage: { accuracy: 'unknown' },
  } } as PublicGroupEvent
  const control = (events: PublicGroupEvent[]) => <GroupRoomControls client={null} room={stalled}
    snapshot={{ ...snapshot, room: stalled, events }} ready refresh={() => {}} />
  const {rerender} = render(control([error]))
  expect(screen.getByText(/Last model error/)).toHaveTextContent(member.modelSelection.model)
  const other = stalled.members.find(m => m.profile.memberId !== member.memberId && m.profile.role !== 'recorder')!.profile
  rerender(control([error, { ...error, sequence: 13, payload: { ...error.payload, memberId: other.memberId } } as PublicGroupEvent]))
  expect(screen.getAllByText(/Last model error/).map(line => line.textContent?.includes(other.displayName))).toContain(true)
  expect(screen.getAllByText(/Last model error/)).toHaveLength(2)
  rerender(control([error, { ...error, sequence: 13, payload: { ...error.payload, outcome: 'cancelled', providerFailure: undefined } } as PublicGroupEvent]))
  expect(screen.getByText(/Last model error/)).toHaveTextContent(member.displayName)
  rerender(control([error, { sequence: 13, kind: 'Resumed', payload: { reason: 'insufficient_results' } } as PublicGroupEvent]))
  expect(screen.getByText(/Last model error/)).toHaveTextContent(member.modelSelection.model)
  rerender(control([error, { ...error, sequence: 14, payload: { ...error.payload, providerFailure: undefined, outcome: 'submitted' } } as PublicGroupEvent]))
  expect(screen.queryByText(/Last model error/)).toBeNull()
  expect(screen.getByText(/Configured models/)).toHaveTextContent(member.modelSelection.model)
  rerender(control([]))
  expect(screen.getByText(/Configured models/)).toHaveTextContent(member.modelSelection.model)
})

it('explains a failed decision list and offers to retry the author in the same room', () => {
  const paused = { ...room, phase: 'listing_decisions', paused: 'author_unavailable' } as const
  const member = room.members[0].profile
  const failure = { sequence: 12, kind: 'CallSettled', payload: {
    memberId: member.memberId, purpose: { type: 'list_decisions' }, providerFailure: 'model_protocol_error',
    outcome: 'provider_error', responseEffect: 'missed', usage: { accuracy: 'unknown' },
  } } as PublicGroupEvent
  render(<GroupRoomControls client={null} room={paused} ready refresh={() => {}}
    snapshot={{ ...snapshot, room: paused, events: [failure] }} />)
  expect(screen.getByText(/could not be read/)).toHaveTextContent(member.modelSelection.model)
  expect(screen.getByRole('button', { name: 'Ask the author to retry' })).toBeVisible()
})

it('asks a manual room how to proceed, while keeping failed audits on the review path', async () => {
  const request = vi.fn().mockResolvedValue({ room })
  const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
  const view = (phase: GroupRoomState['phase'], autoAdoptDecisions: boolean) => {
    const paused = { ...room, phase, paused: 'insufficient_results' as const, policy: { ...room.policy, autoAdoptDecisions } }
    return <GroupRoomControls client={client} room={paused} snapshot={{ ...snapshot, room: paused }} ready refresh={() => {}} />
  }
  const { rerender } = render(view('proposing', false))
  const card = () => within(screen.getByRole('complementary', { name: 'Meeting needs your attention' }))
  expect(card().getByText('Question from the host')).toBeVisible()
  fireEvent.click(card().getByRole('button', { name: 'Continue with available material' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('group/advance', { roomId: room.roomId, expectedSequence: room.lastSequence }, expect.anything()))
  rerender(view('auditing', false))
  expect(card().queryByRole('button', { name: 'Continue with available material' })).toBeNull()
  expect(card().getByText(/More audit responses/)).toBeVisible()
  rerender(view('proposing', true))
  expect(card().queryByText('Question from the host')).toBeNull()
  expect(card().getByRole('button', { name: 'Retry unfinished responses' })).toBeVisible()
})

it('shows the zero-review count and returns a legacy plan to the review workflow', async () => {
  const legacy: GroupRoomState = { ...room, phase: 'awaiting_final', plan: {
    version: 3, sha256: 'a'.repeat(64), markdown: 'Plan', audits: [], editedByUserAfterAudit: false,
  } }
  const request = vi.fn().mockResolvedValue({ room: { ...legacy, phase: 'drafting' } })
  const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
  render(<GroupRoomControls client={client} room={legacy} snapshot={{ ...snapshot, room: legacy }} ready refresh={() => {}} />)
  expect(screen.getByText('This version has received 0 independent reviews.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Redraft and request review' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('group/advance', {
    roomId: legacy.roomId, expectedSequence: legacy.lastSequence,
  }, expect.anything()))
})

it('offers a new draft for a rejected plan without finalizing it or reopening the vote', async () => {
  const sha256 = 'a'.repeat(64)
  const rejected: GroupRoomState = { ...room, phase: 'awaiting_final', plan: {
    version: 3, sha256, markdown: 'Plan', conclusion: 'Conclusion', actions: [],
    editedByUserAfterAudit: false, audits: [{ memberId: 'member-2', callId: 'audit-3',
      report: { planVersion: 3, planSha256: sha256, faithful: false, issues: [{ problem: 'Conflicting criteria' }] } }],
  } }
  const request = vi.fn().mockResolvedValue({ room: { ...rejected, phase: 'drafting' } })
  const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
  const refresh = vi.fn()
  render(<GroupRoomControls client={client} room={rejected} snapshot={{ ...snapshot, room: rejected }} ready refresh={refresh} />)
  expect((screen.getByTestId('group-chat-more') as HTMLDetailsElement).open).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Revise rejected plan' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ['group/advance', { roomId: room.roomId, expectedSequence: room.lastSequence }],
  ])
})

it('hands the author role over after a definite usage-only stale rejection', async () => {
  const member = room.members.find(item => item.profile.memberId !== room.author)!.profile
  const newer = { ...room, lastSequence: room.lastSequence + 1,
    usage: { ...room.usage, measuredTokens: room.usage.measuredTokens + 1 } }
  const request = vi.fn().mockRejectedValueOnce(new Error('GROUP_CHAT_STALE'))
    .mockResolvedValueOnce({ ...fixtures.GroupChatReadResult[0].value, room: newer,
      observedThrough: newer.lastSequence, readOnly: false })
    .mockResolvedValueOnce({ room: { ...newer, author: member.memberId } })
  const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
  const refresh = vi.fn()
  render(<GroupRoomControls client={client} room={room} snapshot={snapshot} ready refresh={refresh} />)
  ;(screen.getByTestId('group-chat-more') as HTMLDetailsElement).open = true
  fireEvent.click(screen.getByRole('button', { name: `Make ${member.displayName} the author` }))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ['group/author/set', { roomId: room.roomId, expectedSequence: room.lastSequence, memberId: member.memberId }],
    ['group/read', { roomId: room.roomId, afterSequence: room.lastSequence, limit: 16 }],
    ['group/author/set', { roomId: room.roomId, expectedSequence: newer.lastSequence, memberId: member.memberId }],
  ])
})

it.each(['GROUP_CHAT_COMMAND_UNCONFIRMED', 'GROUP_CHAT_AUTHORITY_UNAVAILABLE'])(
  'does not replay a handoff after %s', async reason => {
    const member = room.members.find(item => item.profile.memberId !== room.author)!.profile
    const request = vi.fn().mockRejectedValue(new Error(reason))
    const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
    const refresh = vi.fn()
    render(<GroupRoomControls client={client} room={room} snapshot={snapshot} ready refresh={refresh} />)
    ;(screen.getByTestId('group-chat-more') as HTMLDetailsElement).open = true
    fireEvent.click(screen.getByRole('button', { name: `Make ${member.displayName} the author` }))
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
    expect(request).toHaveBeenCalledOnce()
  }
)

it('does not hand off across a new correction after a stale rejection', async () => {
  const member = room.members.find(item => item.profile.memberId !== room.author)!.profile
  const changed = { ...room, lastSequence: room.lastSequence + 1, charterRevision: room.charterRevision + 1 }
  const request = vi.fn().mockRejectedValueOnce(new Error('GROUP_CHAT_STALE'))
    .mockResolvedValueOnce({ ...fixtures.GroupChatReadResult[0].value, room: changed,
      observedThrough: changed.lastSequence, readOnly: false })
  const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
  const refresh = vi.fn()
  render(<GroupRoomControls client={client} room={room} snapshot={snapshot} ready refresh={refresh} />)
  ;(screen.getByTestId('group-chat-more') as HTMLDetailsElement).open = true
  fireEvent.click(screen.getByRole('button', { name: `Make ${member.displayName} the author` }))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(request.mock.calls.filter(([method]) => method === 'group/author/set')).toHaveLength(1)
})

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

it('dismisses floating advanced controls when returning to the composer and on Escape', () => {
  render(<GroupRoomControls client={null} room={room} snapshot={snapshot} ready refresh={() => {}}>
    <textarea aria-label="Owned composer" />
  </GroupRoomControls>)
  const more = screen.getByTestId('group-chat-more') as HTMLDetailsElement
  const composer = screen.getByRole('textbox', { name: 'Owned composer' })
  more.open = true
  composer.focus()
  expect(more.open).toBe(false)
  more.open = true
  fireEvent.pointerDown(document.body)
  expect(more.open).toBe(false)
  more.open = true
  const summary = more.querySelector('summary')!
  summary.focus()
  fireEvent.keyDown(summary, { key: 'Escape' })
  expect(more.open).toBe(false)
  expect(summary).toHaveFocus()
})

it('dismisses advanced controls without hiding a separate editor', () => {
  render(<><GroupRoomControls client={null} room={room} snapshot={snapshot} ready refresh={() => {}} />
    <div role="dialog"><input aria-label="Owned editor" /></div></>)
  const more = screen.getByTestId('group-chat-more') as HTMLDetailsElement
  more.open = true
  const editor = screen.getByRole('textbox', { name: 'Owned editor' })
  editor.focus()
  fireEvent.pointerDown(editor)
  fireEvent.keyDown(editor, { key: 'Escape' })
  expect(more.open).toBe(false)
  expect(editor).toHaveFocus()
})

it('closes the floating menu for its charter editor and restores focus to the visible toggle', async () => {
  const client = { request: vi.fn(), connect: async () => {},
    supportsExperimental: (name: string) => name === 'groupChatCharterUpdateV1' } as unknown as GatewayClient
  render(<GroupRoomControls client={client} room={room} snapshot={snapshot} ready refresh={() => {}} />)
  const more = screen.getByTestId('group-chat-more') as HTMLDetailsElement
  more.open = true
  fireEvent.click(within(more).getByRole('button', { name: 'Edit charter' }))
  const editor = await screen.findByTestId('group-chat-charter-editor')
  expect(more.open).toBe(false)
  expect(editor).toBeVisible()
  fireEvent.click(within(editor).getByRole('button', { name: 'Close', exact: true }))
  await waitFor(() => expect(screen.queryByTestId('group-chat-charter-editor')).toBeNull())
  expect(more.querySelector('summary')).toHaveFocus()
  expect(client.request).not.toHaveBeenCalled()
})

it('handles Escape inside the disclosure before page shortcuts consume it', () => {
  const shortcut = vi.fn((event: KeyboardEvent) => event.preventDefault())
  document.addEventListener('keydown', shortcut)
  try {
    render(<GroupRoomControls client={null} room={room} snapshot={snapshot} ready refresh={() => {}} />)
    const more = screen.getByTestId('group-chat-more') as HTMLDetailsElement
    more.open = true
    const summary = more.querySelector('summary')!
    summary.focus()
    fireEvent.keyDown(summary, { key: 'Escape' })
    expect(more.open).toBe(false)
    expect(summary).toHaveFocus()
    expect(shortcut).not.toHaveBeenCalled()
  } finally {
    document.removeEventListener('keydown', shortcut)
  }
})

it('does not project sealed ballot submissions into the transcript', () => {
  const events = [
    {
      schemaVersion: 1,
      sequence: 1,
      atMs: 1,
      kind: 'CallSettled',
      payload: {
        memberId: room.members[0].profile.memberId,
        outcome: 'submitted',
        submission: { type: 'ballots_sealed' },
      },
    },
    {
      schemaVersion: 1,
      sequence: 2,
      atMs: 2,
      kind: 'UserMessage',
      payload: {
        clientMessageId: 'owned-user',
        content: 'Continue',
        mentions: [],
        interrupt: false,
      },
    },
  ] as unknown as PublicGroupEvent[]
  expect(groupMessageRows(events, room.members)).toEqual([
    { sequence: 2, label: 'you', body: 'Continue' },
  ])
})

it('reconciles an unknown budget extension without applying it against a newer sequence', async () => {
  const request = vi.fn<(method: string, params: unknown) => Promise<unknown>>(async () => {
    throw new Error('GROUP_CHAT_COMMAND_UNCONFIRMED')
  })
  const client = {
    request,
    connect: async () => {},
    supportsExperimental: () => true,
  } as unknown as GatewayClient
  const refresh = vi.fn()
  const renderBudget = (nextRoom: GroupRoomState, events: PublicGroupEvent[] = []) => (
    <GroupBudgetExtension
      client={client}
      room={nextRoom}
      events={events}
      writable
      refresh={refresh}
    />
  )
  const { rerender } = render(renderBudget(room))
  fireEvent.click(screen.getByRole('button', { name: 'Extend budget' }))
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Additional tokens' }), {
    target: { value: '500' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Confirm extension' }))
  await screen.findByText(/The extension is unconfirmed/)
  const advanced = { ...room, lastSequence: room.lastSequence + 3 }
  rerender(renderBudget(advanced))
  fireEvent.click(screen.getByRole('button', { name: 'Check original extension' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual(
    Array.from({ length: 2 }, () => [
      'group/budget/extend',
      {
        roomId: room.roomId,
        expectedSequence: room.lastSequence,
        totalTokens: 500,
        discussionMessages: 0,
      },
    ])
  )

  const budget = { ...room.budget, totalTokens: room.budget.totalTokens + 500 }
  rerender(
    renderBudget({ ...advanced, budget }, [
      {
        schemaVersion: 1,
        sequence: room.lastSequence + 1,
        atMs: 1,
        kind: 'BudgetExtended',
        payload: { budget, reason: 'user_extended' },
      },
    ])
  )
  expect(screen.getByText('Budget extension confirmed.')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Check original extension' })).not.toBeInTheDocument()
  expect(request).toHaveBeenCalledTimes(2)
})

it('discards an abandon confirmation when the room changes generation', () => {
  const request = vi.fn()
  const client = {
    request,
    connect: async () => {},
    supportsExperimental: (name: string) => name === 'groupChatAbandonStepV1',
  } as unknown as GatewayClient
  const renderControls = (current: GroupRoomState) => (
    <GroupRoomControls
      client={client}
      snapshot={{ ...snapshot, room: current }}
      room={current}
      ready
      refresh={() => {}}
    />
  )
  const voting = { ...room, phase: 'voting' } as const
  const { rerender } = render(renderControls(voting))
  // Step controls are progressive disclosure behind "More controls".
  fireEvent.click(screen.getByTestId('group-chat-more-toggle'))
  fireEvent.click(screen.getByRole('button', { name: 'Abandon step' }))
  expect(screen.getByRole('button', { name: 'Abandon and return to discussion' })).toBeVisible()
  rerender(
    renderControls({ ...voting, phase: 'drafting', phaseGeneration: voting.phaseGeneration + 1 })
  )
  expect(
    screen.queryByRole('button', { name: 'Abandon and return to discussion' })
  ).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Abandon step' })).toBeVisible()
  expect(request).not.toHaveBeenCalled()
})

it('offers an explicit advance during a discussion budget pause and reconciles the original result', async () => {
  const request = vi.fn(async () => {
    throw new Error('GROUP_CHAT_COMMAND_UNCONFIRMED')
  })
  const client = {
    request,
    connect: async () => {},
    supportsExperimental: () => true,
  } as unknown as GatewayClient
  const paused = { ...room, phase: 'discussing', paused: 'budget_reached' } as const
  const view = (current: GroupRoomState) => (
    <GroupRoomControls
      client={client}
      snapshot={{ ...snapshot, room: current }}
      room={current}
      ready
      refresh={() => {}}
    />
  )
  const { rerender } = render(view(paused))
  fireEvent.click(screen.getByRole('button', { name: 'Next step' }))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      'group/advance',
      { roomId: room.roomId, expectedSequence: room.lastSequence },
      expect.any(Object)
    )
  )
  await screen.findByText(/unconfirmed/i)
  rerender(
    view({
      ...paused,
      phase: 'listing_decisions',
      paused: undefined,
      phaseGeneration: room.phaseGeneration + 1,
    })
  )
  expect(screen.queryByText(/unconfirmed/i)).not.toBeInTheDocument()
  rerender(view({ ...paused, paused: 'user' }))
  expect(screen.queryByRole('button', { name: 'Next step' })).not.toBeInTheDocument()
})

it('pauses the same phase even when member activity races the recorder', async () => {
  const newer = { ...room, lastSequence: room.lastSequence + 1,
    members: room.members.map(member => ({ ...member, speakCount: member.speakCount + 1 })),
    usage: { ...room.usage, measuredTokens: room.usage.measuredTokens + 1 } }
  const request = vi.fn().mockRejectedValueOnce(new Error('GROUP_CHAT_STALE'))
    .mockResolvedValueOnce({ ...fixtures.GroupChatReadResult[0].value, room: newer,
      observedThrough: newer.lastSequence, readOnly: false })
    .mockResolvedValueOnce({ room: { ...newer, paused: 'user' } })
  const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
  const refresh = vi.fn()
  render(<GroupRoomControls client={client} room={room} snapshot={snapshot} ready refresh={refresh} />)
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ['group/pause', { roomId: room.roomId, expectedSequence: room.lastSequence }],
    ['group/read', { roomId: room.roomId, afterSequence: room.lastSequence, limit: 16 }],
    ['group/pause', { roomId: room.roomId, expectedSequence: newer.lastSequence }],
  ])
})

it.each(['GROUP_CHAT_COMMAND_UNCONFIRMED', 'GROUP_CHAT_AUTHORITY_UNAVAILABLE'])(
  'does not repeat a pause with %s', async reason => {
    const request = vi.fn().mockRejectedValue(new Error(reason))
    const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
    const refresh = vi.fn()
    render(<GroupRoomControls client={client} room={room} snapshot={snapshot} ready refresh={refresh} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
    expect(request).toHaveBeenCalledOnce()
  }
)

it('does not carry a rejected pause across a changed charter', async () => {
  const changed = { ...room, lastSequence: room.lastSequence + 1, charterRevision: room.charterRevision + 1 }
  const request = vi.fn().mockRejectedValueOnce(new Error('GROUP_CHAT_STALE'))
    .mockResolvedValueOnce({ ...fixtures.GroupChatReadResult[0].value, room: changed,
      observedThrough: changed.lastSequence, readOnly: false })
  const client = { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
  const refresh = vi.fn()
  render(<GroupRoomControls client={client} room={room} snapshot={snapshot} ready refresh={refresh} />)
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(request.mock.calls.map(([method]) => method)).toEqual(['group/pause', 'group/read'])
})

it('keeps discussion open by reporting activity and waits for the confirmed countdown cancellation', async () => {
  const durationMs = 20000
  const active = {
    ...room,
    floor: { ...room.floor, quiet: { durationMs, startedAtSequence: room.lastSequence } },
  }
  const quiet: PublicGroupEvent = {
    schemaVersion: 1,
    sequence: room.lastSequence,
    atMs: Date.now(),
    kind: 'QuietStarted',
    payload: { roundSequence: room.floor.roundSequence, durationMs },
  }
  const request = vi.fn<(method: string, params: unknown) => Promise<unknown>>(async () => ({
    room: active,
  }))
  const client = {
    request,
    connect: async () => {},
    supportsExperimental: () => true,
  } as unknown as GatewayClient
  const refresh = vi.fn()
  const renderControls = (nextRoom: GroupRoomState) => (
    <GroupRoomControls
      room={nextRoom}
      snapshot={{ ...snapshot, room: nextRoom, events: [quiet] }}
      client={client}
      ready
      refresh={refresh}
    />
  )
  const { rerender } = render(renderControls(active))
  fireEvent.click(screen.getByRole('button', { name: 'Continue discussion' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ['group/typing', { roomId: room.roomId }],
  ])
  expect(screen.getByRole('button', { name: 'Continue discussion' })).toBeVisible()
  expect(screen.getByText('Discussion', { exact: true })).toHaveFocus()
  rerender(renderControls(room))
  expect(screen.queryByRole('button', { name: 'Continue discussion' })).not.toBeInTheDocument()
})

it('idles the local discussion countdown while its retained page is hidden', () => {
  vi.useFakeTimers()
  const interval = vi.spyOn(globalThis, 'setInterval')
  const clear = vi.spyOn(globalThis, 'clearInterval')
  const durationMs = 20000
  const active = { ...room, floor: { ...room.floor, quiet: { durationMs, startedAtSequence: room.lastSequence } } }
  const quiet: PublicGroupEvent = { schemaVersion: 1, sequence: room.lastSequence, atMs: Date.now(),
    kind: 'QuietStarted', payload: { roundSequence: room.floor.roundSequence, durationMs } }
  const controls = (visible: boolean) => <RetainedPageActive.Provider value={visible}>
    <GroupRoomControls client={null} room={active} snapshot={{ ...snapshot, room: active, events: [quiet] }} ready={false} refresh={() => {}} />
  </RetainedPageActive.Provider>
  const view = render(controls(false))
  try {
    expect(interval.mock.calls.filter(([, ms]) => ms === 250)).toHaveLength(0)
    view.rerender(controls(true))
    expect(interval.mock.calls.filter(([, ms]) => ms === 250)).toHaveLength(1)
    const handle = interval.mock.results.at(-1)!.value
    view.rerender(controls(false))
    expect(clear).toHaveBeenCalledWith(handle)
  } finally {
    view.unmount()
    interval.mockRestore()
    clear.mockRestore()
    vi.useRealTimers()
  }
})

it('describes ordinary chat and explicit room redirection separately', () => {
  const client = {
    request: vi.fn(),
    connect: async () => {},
    supportsExperimental: () => true,
  } as unknown as GatewayClient
  render(
    <GroupRoomControls client={client} snapshot={snapshot} room={room} ready refresh={() => {}} />
  )
  expect(screen.queryByRole('textbox', { name: 'Message' })).not.toBeInTheDocument()
  const input = screen.getByRole('textbox', { name: 'Group message' })
  expect(input).toHaveAccessibleDescription(/Ask the host/)
  expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
  fireEvent.contextMenu(screen.getByTestId('group-chat-correction'))
  fireEvent.click(screen.getByTestId('group-redirect-option'))
  expect(input).toHaveAccessibleName('Correct the room')
  expect(input).toHaveAccessibleDescription(/interrupts the room/)
  fireEvent.contextMenu(screen.getByTestId('group-chat-correction'))
  fireEvent.click(screen.getByTestId('group-redirect-option'))
  expect(input).toHaveAccessibleName('Group message')
  expect(screen.getByRole('button', { name: 'Pause' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Extend budget' })).not.toBeVisible()
  expect(screen.getByRole('button', { name: 'Edit charter' })).not.toBeVisible()
  fireEvent.click(screen.getByTestId('group-chat-more-toggle'))
  expect(screen.getByRole('button', { name: 'Extend budget' })).toBeVisible()
})

it('sets model auto arbitration from the primary controls with the current sequence', async () => {
  const request = vi.fn<(method: string, params: unknown) => Promise<unknown>>(async () => ({
    room: { ...room, policy: { ...room.policy, autoAdoptDecisions: true } },
  }))
  const client = {
    request,
    connect: async () => {},
    supportsExperimental: () => true,
  } as unknown as GatewayClient
  const refresh = vi.fn()
  // Allowed while the room is paused.
  const paused = { ...room, paused: 'user' } as const
  render(
    <GroupRoomControls
      client={client}
      snapshot={{ ...snapshot, room: paused }}
      room={paused}
      ready
      refresh={refresh}
    />
  )
  const toggle = screen.getByTestId('group-chat-arbitration-menu')
  // Outside the "More controls" disclosure, which stays collapsed.
  expect(toggle).toBeVisible()
  expect(toggle).toHaveAccessibleName(/Manual arbitration/)
  expect(toggle).toBeEnabled()
  expect(screen.getByText('Every decision waits for your choice.')).toBeVisible()
  fireEvent.click(toggle)
  expect(screen.getByRole('menuitemradio', { name: 'Manual arbitration' })).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Model arbitration' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
    [
      'group/arbitration/set',
      { roomId: room.roomId, expectedSequence: room.lastSequence, enabled: true },
    ],
  ])
})

it('keeps legacy vote adoption distinct from model arbitration', () => {
  const legacy = { ...room, policy: { ...room.policy, decisionPolicyVersion: 1, autoAdoptDecisions: true } }
  const client = {
    supportsExperimental: (name: string) => name === 'groupChatArbitrationV1',
  } as unknown as GatewayClient
  render(<GroupRoomControls client={client} room={legacy} snapshot={{ ...snapshot, room: legacy }} ready refresh={() => {}} />)
  expect(screen.getByRole('button', { name: /Adopt vote suggestions automatically/ })).toBeEnabled()
  fireEvent.click(screen.getByTestId('group-chat-arbitration-menu'))
  expect(screen.getByRole('menuitemradio', {name: 'Adopt vote suggestions automatically'})).toHaveAttribute('aria-checked', 'true')
  expect(screen.getByText(/ties wait for your choice/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Decision permissions · Model arbitration/ })).not.toBeInTheDocument()
})

it('requires the versioned decision policy capability for a modern room switch', () => {
  const client = {
    supportsExperimental: (name: string) => name === 'groupChatArbitrationV1',
  } as unknown as GatewayClient
  render(<GroupRoomControls client={client} room={room} snapshot={snapshot} ready refresh={() => {}} />)
  expect(screen.getByTestId('group-chat-arbitration-menu')).toBeDisabled()
})

it('keeps model arbitration for an explicitly enabled historical summary meeting', () => {
  const legacy = { ...room, policy: { ...room.policy, decisionPolicyVersion: 1,
    displaySummaries: true, autoAdoptDecisions: true } }
  const client = {
    supportsExperimental: (name: string) => name === 'groupChatArbitrationV1',
  } as unknown as GatewayClient
  render(<GroupRoomControls client={client} room={legacy} snapshot={{ ...snapshot, room: legacy }} ready refresh={() => {}} />)
  expect(screen.getByTestId('group-chat-arbitration-menu')).toBeEnabled()
  expect(screen.queryByRole('button', { name: /Adopt vote suggestions automatically/ })).not.toBeInTheDocument()
})

it('settles a lost arbitration receipt from the room policy instead of resending', async () => {
  const request = vi.fn<(method: string, params: unknown) => Promise<unknown>>(async () => {
    throw new Error('GROUP_CHAT_COMMAND_UNCONFIRMED')
  })
  const client = {
    request,
    connect: async () => {},
    supportsExperimental: () => true,
  } as unknown as GatewayClient
  const refresh = vi.fn()
  const on = { ...room, policy: { ...room.policy, autoAdoptDecisions: true } }
  const view = (current: GroupRoomState) => (
    <GroupRoomControls
      client={client}
      snapshot={{ ...snapshot, room: current }}
      room={current}
      ready
      refresh={refresh}
    />
  )
  const { rerender } = render(view(on))
  const toggle = () => screen.getByTestId('group-chat-arbitration-menu')
  expect(toggle()).toHaveAccessibleName(/Model arbitration/)
  fireEvent.click(toggle())
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Manual arbitration' }))
  expect(await screen.findByText(/The change is unconfirmed/)).toBeVisible()
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith(
    'group/arbitration/set',
    { roomId: room.roomId, expectedSequence: room.lastSequence, enabled: false },
    expect.anything()
  )
  // The re-read room still has the old value: the outcome stays unconfirmed.
  rerender(view({ ...on, lastSequence: room.lastSequence }))
  expect(screen.getByText(/The change is unconfirmed/)).toBeVisible()
  // The re-read room already carries the requested value: treated as confirmed.
  const off = {
    ...room,
    lastSequence: room.lastSequence + 1,
    policy: { ...room.policy, autoAdoptDecisions: false },
  }
  rerender(view(off))
  expect(screen.queryByText(/The change is unconfirmed/)).not.toBeInTheDocument()
  expect(toggle()).toHaveAccessibleName(/Manual arbitration/)
  expect(request).toHaveBeenCalledTimes(1)
})

it('disables model auto arbitration with a reason when unsupported or ended', () => {
  const view = (current: GroupRoomState, supported: boolean) => (
    <GroupRoomControls
      client={
        {
          request: vi.fn(),
          connect: async () => {},
          supportsExperimental: (name: string) => supported || name !== 'groupChatArbitrationV1',
        } as unknown as GatewayClient
      }
      snapshot={{ ...snapshot, room: current }}
      room={current}
      ready
      refresh={() => {}}
    />
  )
  const { rerender } = render(view(room, false))
  const toggle = () => screen.getByTestId('group-chat-arbitration-menu')
  expect(toggle()).toBeDisabled()
  expect(screen.getByTestId('group-chat-auto-arbitration-blocked')).toHaveTextContent(
    "This KCoder host doesn't support model auto arbitration."
  )
  for (const phase of ['finalized', 'closed'] as const) {
    rerender(view({ ...room, phase }, true))
    expect(toggle()).toBeDisabled()
    expect(screen.getByTestId('group-chat-auto-arbitration-blocked')).toHaveTextContent(
      'This room has ended'
    )
  }
  rerender(view(room, true))
  expect(toggle()).toBeEnabled()
  expect(screen.queryByTestId('group-chat-auto-arbitration-blocked')).toBeNull()
})

it('explains a recorder pause and retries it through the ordinary resume control', async () => {
  const request = vi.fn<(method: string, params: unknown) => Promise<unknown>>(async () => ({
    room,
  }))
  const client = {
    request,
    connect: async () => {},
    supportsExperimental: () => true,
  } as unknown as GatewayClient
  const refresh = vi.fn()
  const stalled = { ...room, paused: 'recorder_unavailable' } as const
  const { rerender } = render(
    <GroupRoomControls
      client={client}
      snapshot={{ ...snapshot, room: stalled }}
      room={stalled}
      ready
      refresh={refresh}
    />
  )
  const banner = screen.getByTestId('group-chat-recorder-paused')
  expect(banner).toHaveAttribute('role', 'alert')
  expect(banner).toHaveTextContent('The recorder could not keep the record')
  expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  expect(request.mock.calls[0]).toEqual([
    'group/resume',
    { roomId: room.roomId, expectedSequence: room.lastSequence },
    expect.anything(),
  ])

  // A pause the user made keeps the ordinary resume and no recorder banner.
  const paused = { ...room, paused: 'user' } as const
  rerender(
    <GroupRoomControls
      client={client}
      snapshot={{ ...snapshot, room: paused }}
      room={paused}
      ready
      refresh={refresh}
    />
  )
  expect(screen.queryByTestId('group-chat-recorder-paused')).toBeNull()
  expect(screen.getByRole('button', { name: 'Resume' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
})
