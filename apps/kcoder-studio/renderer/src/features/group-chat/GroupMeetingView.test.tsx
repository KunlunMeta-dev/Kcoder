import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type {
  AcceptedSubmission,
  GroupMember,
  GroupRoomState,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'
import { GroupMeetingView } from './GroupMeetingView'
import { groupFeed } from './groupRoomPresentation'

vi.mock('@/components/chat/AssistantMarkdown', () => ({
  AssistantMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}))

// Render every row: jsdom has no layout for the virtualizer to measure.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options: { count: number; getItemKey: (index: number) => number }) => ({
    getTotalSize: () => options.count * 100,
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: options.getItemKey(index),
        start: index * 100,
      })),
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}))

const base = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
const [architect, reviewer] = base.members
const scribe: GroupMember = {
  ...architect,
  profile: { ...architect.profile, memberId: '9', displayName: 'Scribe', role: 'recorder' },
}
const recorded = {
  ...base,
  phase: 'discussing',
  paused: null,
  members: [...base.members, scribe],
} as GroupRoomState

const envelope = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: sequence })
const call = (
  sequence: number,
  memberId: string,
  purpose: Extract<PublicGroupEvent, { kind: 'CallSettled' }>['payload']['purpose'],
  submission: AcceptedSubmission,
  extra: object = {}
): PublicGroupEvent => ({
  ...envelope(sequence),
  kind: 'CallSettled',
  payload: {
    callId: `call-${sequence}`,
    memberId,
    purpose,
    outcome: 'submitted',
    usage: { accuracy: 'unknown' },
    submission,
    ...extra,
  },
})
const message = (sequence: number, memberId: string, content: string) =>
  call(
    sequence,
    memberId,
    { type: 'speak', floorToken: `floor-${sequence}` },
    { type: 'member_message', content, evidence: [], mentions: [], questionForUser: false },
    {
      evidenceChecks: [
        {
          status: 'unverifiable',
          reason: 'not_found',
          reference: { path: 'src/storage.rs', startLine: 12, endLine: 14 },
        },
      ],
    }
  )
const proposal = (sequence: number, memberId: string, title: string) =>
  call(
    sequence,
    memberId,
    { type: 'proposal' },
    {
      type: 'proposal',
      title,
      summary: 'Short',
      markdown: 'Full proposal',
      assumptions: [],
      risks: ['Cost'],
    }
  )
const summary = (sequence: number, sourceSequence: number, markdown: string) =>
  call(
    sequence,
    scribe.profile.memberId,
    { type: 'message_summary', sourceSequence },
    { type: 'message_summarized', sourceSequence, markdown }
  )
const minutes = (sequence: number) =>
  call(
    sequence,
    scribe.profile.memberId,
    { type: 'minutes' },
    {
      type: 'minutes_updated',
      direction: 'Adopt the staged storage plan',
      consensus: ['Keep backups first'],
      openQuestions: ['Who owns rollback?'],
      markdown: '# Full minutes body',
      coversThroughSequence: 3,
    }
  )

function feed(room: GroupRoomState, events: PublicGroupEvent[]): GroupRoomFeedSnapshot {
  return {
    room,
    events,
    cursor: room.lastSequence,
    observedThrough: room.lastSequence,
    readOnly: false,
    hasOlderEvents: false,
  }
}

const client = {
  request: vi.fn(),
  connect: async () => {},
  supportsExperimental: () => true,
} as unknown as GatewayClient

function Meeting({ room, events, pendingQuestion }: { room: GroupRoomState; events: PublicGroupEvent[]; pendingQuestion?: string }) {
  const [selected, setSelected] = useState<number | null>(null)
  return (
    <GroupMeetingView
      client={client}
      snapshot={{ ...feed(room, events), pendingQuestion }}
      room={room}
      ready
      refresh={() => {}}
      selected={selected}
      onSelect={setSelected}
    />
  )
}

const articles = () => within(screen.getByTestId('group-chat-messages')).queryAllByRole('article')

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

describe('summarized meeting feed', () => {
  it('shows the recorded phase for a progress question while the chair is busy', () => {
    const events: PublicGroupEvent[] = [
      { ...envelope(1), kind: 'PhaseChanged', payload: { from: 'configuring', reason: 'user_advanced',
        snapshot: { phase: 'proposing', phaseGeneration: 2, charterRevision: 1, inputEventWatermark: 1 } } },
      { ...envelope(2), kind: 'ConsultAsked', payload: { clientRequestId: 'status', question: '现在做到哪一步了？', meetingFollowUp: true } },
    ]
    render(<Meeting room={{ ...recorded, phase: 'proposing' }} events={events} />)
    expect(screen.getByTestId('group-chat-status-snapshot')).toHaveTextContent(/proposal/i)
  })
  it('renders the actual public answer in its bubble, including when the room has a recorder', () => {
    const ask: PublicGroupEvent = {
      ...envelope(1), kind: 'ConsultAsked',
      payload: { clientRequestId: 'chat-1', question: 'What is one plus one?', meetingFollowUp: true },
    }
    const answer = call(2, recorded.author, { type: 'consult_answer', questionSequence: 1 },
      { type: 'consult_answered', markdown: 'One plus one is two.' })
    render(<Meeting room={{ ...recorded, phase: 'configuring' }} events={[ask, answer]} />)
    expect(within(articles()[1]).getByText('One plus one is two.')).toBeVisible()
  })

  it('keeps execution unavailable during audit even when a member caption asks the user to click', () => {
    const { profile } = recorded.members[0]
    const start = { ...envelope(1), kind: 'CallStarted', payload: {
      callId: 'audit-live', memberId: profile.memberId, modelSelection: profile.modelSelection,
      purpose: { type: 'audit' }, snapshot: { phase: 'auditing', phaseGeneration: recorded.phaseGeneration },
    } } as PublicGroupEvent
    const activity = (caption: string) => ({ ...envelope(2), kind: 'CallActivity',
      payload: { callId: 'audit-live', activity: 'reading', caption } } as PublicGroupEvent)
    const view = (caption: string) => <Meeting room={{ ...recorded, phase: 'auditing' }} events={[start, activity(caption)]} />
    const { rerender } = render(view('方案已定，当前等待用户点“执行”。'))
    const bubble = within(screen.getByTestId('group-chat-thinking'))
    expect(bubble.getByText(/Current meeting stage/)).toHaveTextContent(/audit/i)
    expect(bubble.queryByText(/等待用户/)).toBeNull()
    rerender(view('我正在检查点击执行后会发生什么。'))
    expect(bubble.getAllByText('我正在检查点击执行后会发生什么。')[0]).toBeVisible()
  })
  it('replaces the streamed proposal with one summary and keeps its original work steps', () => {
    const memberId = architect.profile.memberId
    const purpose = {type:'proposal'} as const
    const start = {...envelope(1),kind:'CallStarted',payload:{callId:'prop-1',memberId,purpose,snapshot:{phaseGeneration:recorded.phaseGeneration}}} as PublicGroupEvent
    const progress = {...envelope(2),kind:'CallActivity',payload:{callId:'prop-1',activity:'reading',plan:['Read sources','Compare results'],step:0}} as PublicGroupEvent
    const end = call(3,memberId,purpose,{type:'proposal',title:'Collect records',summary:'Collect signed records.',markdown:'I recommend collecting the signed records.',assumptions:[],risks:[]},{callId:'prop-1'})
    const live = render(<Meeting room={recorded} events={[start,progress]} />)
    expect(screen.getByTestId('group-chat-thinking')).toBeVisible()
    live.rerender(<Meeting room={recorded} events={[start,progress,end]} />)
    expect(screen.queryByTestId('group-chat-thinking')).toBeNull()
    expect(screen.queryByTestId('group-chat-work-record')).toBeNull()
    expect(screen.getAllByTestId('group-chat-item-summary')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button',{name:'Work history'}))
    expect(within(screen.getByTestId('group-work-reader')).getByText('Compare results')).toBeVisible()
  })

  it('keeps both member rows mounted while each live update becomes a published reply', () => {
    const building: PublicGroupEvent[] = recorded.members.slice(0, 2).flatMap(({ profile }, index) => {
      const callId = `discussion-${index}`
      return [
        { ...envelope(index * 2 + 1), kind: 'CallStarted', payload: {
          callId, memberId: profile.memberId, modelSelection: profile.modelSelection,
          purpose: { type: 'speak', floorToken: callId }, snapshot: { phase: 'discussing', phaseGeneration: recorded.phaseGeneration },
        } } as PublicGroupEvent,
        { ...envelope(index * 2 + 2), kind: 'CallActivity', payload: {
          callId, activity: 'streaming', caption: `${profile.displayName} is preparing a reply.`,
        } } as PublicGroupEvent,
      ]
    })
    const firstEnd = call(5, architect.profile.memberId, { type: 'speak', floorToken: 'discussion-0' },
      { type: 'member_message', content: 'Keep the signed record.', evidence: [], mentions: [], questionForUser: false },
      { callId: 'discussion-0' })
    const secondEnd = call(6, reviewer.profile.memberId, { type: 'speak', floorToken: 'discussion-1' },
      { type: 'member_message', content: 'Verify the record date.', evidence: [], mentions: [], questionForUser: false },
      { callId: 'discussion-1' })
    const view = (events: PublicGroupEvent[], room = recorded) => <Meeting room={room} events={events} />
    const { rerender } = render(view(building))
    const [first, second] = articles()
    expect(within(first).getByTestId('group-chat-thinking')).toBeVisible()
    expect(within(second).getByTestId('group-chat-thinking')).toBeVisible()

    rerender(view([...building, firstEnd]))
    expect(screen.getAllByText('Keep the signed record.')).toHaveLength(1)
    expect(within(first).getByText('Keep the signed record.')).toBeVisible()
    expect(within(second).getByTestId('group-chat-thinking')).toBeVisible()

    // A new room phase can be received before its final member outcome.
    const advancing = { ...recorded, phase: 'listing_decisions', phaseGeneration: recorded.phaseGeneration + 1 } as const
    rerender(view([...building, firstEnd], advancing))
    expect(within(second).getByTestId('group-chat-thinking')).toBeVisible()
    rerender(view([...building, firstEnd, secondEnd], advancing))
    expect(articles()).toEqual([first, second])
    expect(screen.getAllByText('Verify the record date.')).toHaveLength(1)
    expect(within(second).getByText('Verify the record date.')).toBeVisible()
    expect(screen.queryByTestId('group-chat-thinking')).toBeNull()
  })

  it('folds a settled consultation into its answer and keeps work history accessible', () => {
    const memberId = architect.profile.memberId
    const purpose = { type: 'consult_answer', questionSequence: 1 } as const
    const events: PublicGroupEvent[] = [
      { ...envelope(1), kind: 'ConsultAsked', payload: {question:'Compare costs', targets:[memberId], meetingFollowUp:true, attachments:[]} } as PublicGroupEvent,
      { ...envelope(2), kind: 'CallStarted', payload: {callId:'c', memberId, purpose, snapshot:{phaseGeneration:recorded.phaseGeneration}} } as PublicGroupEvent,
      { ...envelope(3), kind: 'CallActivity', payload: {callId:'c', activity:'reading', plan:['Check sources','Compare costs'], step:0} } as PublicGroupEvent,
    ]
    const answer = 'Local conditions determine costs.\n\n| Solar | Wind |'
    const end = { ...envelope(4), kind:'CallSettled', payload:{callId:'c', memberId, purpose, outcome:'submitted', submission:{type:'consult_answered', markdown:answer}} } as PublicGroupEvent
    const view = (records: PublicGroupEvent[]) => <Meeting room={recorded} events={records}/>
    const live = render(view(events))
    fireEvent.click(screen.getByRole('button', {name:'Work history'}))
    const reader = screen.getByTestId('group-work-reader')
    live.rerender(view([...events, end]))
    expect(screen.getByTestId('group-work-reader')).toBe(reader)
    expect(within(reader).getByText('Check sources')).toBeVisible()
    expect(screen.getAllByText(/Local conditions determine costs/)).toHaveLength(1)
    fireEvent.click(within(reader).getByRole('button'))
    expect(screen.queryByTestId('group-chat-work-record')).toBeNull()
    fireEvent.click(screen.getByRole('button', {name:'Work history'}))
    expect(within(screen.getByTestId('group-work-reader')).getByText('Check sources')).toBeVisible()
  })
  it('shows independent live bubbles and keeps the opened member and composer focus across updates', async () => {
    const starts = recorded.members.slice(0, 2).map(({ profile }, i) => ({
      ...envelope(i + 1), kind: 'CallStarted', payload: { memberId: profile.memberId, callId: 'live-' + i,
        purpose: { type: 'proposal' }, snapshot: { phaseGeneration: recorded.phaseGeneration }, modelSelection: profile.modelSelection },
    }) as PublicGroupEvent)
    const direction = { ...envelope(3), kind: 'UserMessage', payload: { mentions: [recorded.members[1].profile.memberId],
      interrupt: false, content: 'Verify the primary source', clientMessageId: 'test-direction' } } as PublicGroupEvent
    const update = { ...envelope(4), kind: 'CallActivity', payload: { callId: 'live-1',
      activity: 'reading', plan: ['Find the source', 'Read the statement'], step: 1, instructionSequence: 3 } } as PublicGroupEvent
    const view = (events: PublicGroupEvent[]) => <><Meeting events={events} room={recorded}/><textarea aria-label="Draft"/></>
    const screenView = render(view([...starts, direction]))
    expect(screen.getAllByTestId('group-chat-thinking')).toHaveLength(1)
    await waitFor(() => expect(screen.getAllByTestId('group-chat-thinking')).toHaveLength(2), {timeout: 3500})
    const bubbles = screen.getAllByTestId('group-chat-thinking')
    expect(bubbles).toHaveLength(2)
    expect(bubbles[0].dataset.memberColor).not.toBe(bubbles[1].dataset.memberColor)
    fireEvent.contextMenu(within(bubbles[1]).getByRole('status'))
    expect(screen.getByTestId('group-avatar-mention')).toBeVisible()
    expect(screen.getByTestId('group-avatar-steer')).toBeVisible()
    fireEvent.keyDown(document, {key:'Escape'})
    expect(within(bubbles[0]).queryByRole('status')).toBeNull()
    expect(within(bubbles[1]).getByRole('status')).toHaveTextContent('Received')
    fireEvent.click(within(bubbles[1]).getByRole('button', { name: 'Work history' }))
    const details = screen.getByTestId('group-work-reader')
    const close = within(details).getByRole('button')
    close.focus()
    screenView.rerender(view([...starts, direction, update]))
    expect(details).toBeVisible()
    expect(document.activeElement).toBe(close)
    expect(within(bubbles[1]).getByRole('status')).toHaveTextContent('Following your update')
    expect(within(details).getByText('Read the statement', { selector: 'li' })).toHaveAttribute('aria-current', 'step')
    fireEvent.click(close)
    const input = screen.getByRole('textbox')
    input.focus()
    expect(within(bubbles[1]).getByText(/2\. Read the statement/u)).toBeVisible()
    const addressed = { ...update, payload: { ...update.payload, caption: 'I found the statement.', directAnswer: 'The drink costs one dollar more.' } } as PublicGroupEvent
    screenView.rerender(view([...starts, direction, addressed]))
    expect(within(bubbles[1]).getByText('I found the statement.', { selector: 'li[aria-current=step] p' })).toBeVisible()
    expect(screen.getByText('The drink costs one dollar more.')).toBeVisible()
    const changed = { ...direction, sequence: 5, payload: { ...direction.payload, content: 'Switch to the price' } } as PublicGroupEvent
    screenView.rerender(view([...starts, direction, addressed, changed]))
    expect(within(bubbles[1]).queryByText(/Read the statement/u)).toBeNull()
    expect(within(bubbles[1]).queryByText('I found the statement.')).toBeNull()
    expect(screen.getAllByText('The drink costs one dollar more.')).toHaveLength(1)
    expect(document.activeElement).toBe(input)
  })

  it('keeps the returned version and its reasons accessible during redrafting', () => {
    const audit = call(4, reviewer.profile.memberId, { type: 'audit', planVersion: 1 }, {
      type: 'plan_audited', faithful: false, planVersion: 1, planSha256: 'a'.repeat(64),
      issues: [{ problem: 'A zero skipped count should pass.' }],
    })
    render(<Meeting room={{ ...recorded, phase: 'drafting' }} events={[audit, summary(5, 4, 'Use the TAP counts.')]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Version 1 returned · View reasons' }))
    expect(within(screen.getByTestId('group-chat-detail')).getByText('A zero skipped count should pass.', { selector: 'li' })).toBeVisible()
  })

  it('keeps finalization available only after the recorder catches up, without changing the plan', () => {
    const room: GroupRoomState = { ...recorded, phase: 'awaiting_final', plan: {
      version: 1, sha256: 'a'.repeat(64), markdown: 'Keep this final plan.', audits: [], editedByUserAfterAudit: false,
    } }
    const item = message(3, architect.profile.memberId, 'Last meeting evidence')
    const view = render(<Meeting room={room} events={[item]} />)
    fireEvent.click(screen.getByTestId('group-chat-minutes-open'))
    expect(screen.getByRole('button', { name: 'Finalize plan', exact: true })).toBeDisabled()
    expect(screen.getByText(/The recorder is completing/)).toBeVisible()
    view.rerender(<Meeting room={room} events={[item, summary(4, 3, 'Evidence summary')]} />)
    expect(screen.getByRole('button', { name: 'Finalize plan', exact: true })).toBeDisabled()
    view.rerender(<Meeting room={room} events={[item, summary(4, 3, 'Evidence summary'), minutes(5)]} />)
    expect(screen.getByRole('button', { name: 'Finalize plan', exact: true })).toBeEnabled()
    expect(screen.getByText('Keep this final plan.')).toBeVisible()
  })
  const events = [
    message(3, architect.profile.memberId, 'Full text of the architect message'),
    proposal(4, reviewer.profile.memberId, 'Reviewer proposal'),
    summary(5, 3, 'Architect wants the staged plan.'),
  ]

  it('shows each item as its summary under the original member, only once summarized, in source order', () => {
    const { rows, awaitingSummary } = groupFeed(
      [...events, summary(6, 4, 'Reviewer proposes a cheaper path.')],
      recorded.members,
      true
    )
    expect(rows.map(row => [row.sequence, row.speaker, row.tag, row.item?.summary])).toEqual([
      [3, 'Architect', undefined, 'Architect wants the staged plan.'],
      [4, 'Reviewer', 'proposal', 'Reviewer proposes a cheaper path.'],
    ])
    expect(awaitingSummary).toBe(0)
    // The recorder's own calls never become bubbles.
    expect(rows.some(row => row.memberId === scribe.profile.memberId)).toBe(false)

    render(<Meeting room={recorded} events={events} />)
    expect(articles()).toHaveLength(2)
    expect(articles()[1]).toHaveTextContent('Reviewer')
    expect(articles()[0]).toHaveTextContent('Architect')
    expect(articles()[0]).not.toHaveTextContent('Architect wants the staged plan.')
    expect(articles()[0]).toHaveTextContent('Full text of the architect message')
    expect(screen.queryByTestId('group-chat-awaiting-summary')).toBeNull()
  })

  it('keeps the same work reader and its four steps through a question, timeout and retry', () => {
    const profile = reviewer.profile
    const start = { ...envelope(511), kind: 'CallStarted', payload: {callId:'original', memberId:profile.memberId,
      purpose:{type:'audit', planVersion:3}, snapshot:{phaseGeneration:recorded.phaseGeneration}, modelSelection:profile.modelSelection} } as PublicGroupEvent
    const plan = ['Count sources', 'Verify claims', 'Check the votes', 'Review actions']
    const reported = { ...envelope(514), kind:'CallActivity', payload:{callId:'original', activity:'reading', step:1, plan} } as PublicGroupEvent
    const question = { ...envelope(538), kind:'ConsultAsked', payload:{question:'@Architect What is in v3?', targets:[architect.profile.memberId],
      meetingFollowUp:true, attachments:[]} } as PublicGroupEvent
    const timeout = { ...envelope(543), kind:'CallSettled', payload:{callId:'original', outcome:'timeout', purpose:{type:'audit',planVersion:3}} } as PublicGroupEvent
    const retry = { ...start, sequence:544, payload:{...start.payload, callId:'retry',retryOf:'original'} } as PublicGroupEvent
    const baseEvents = [start, reported, question]
    const view = (events: PublicGroupEvent[]) => <Meeting room={recorded} events={events}/>
    const screenView = render(view([start, reported]))
    fireEvent.click(screen.getByRole('button', {name:'Work history'}))
    const reader = screen.getByTestId('group-work-reader')
    const close = within(reader).getByRole('button')
    close.focus()
    for (const events of [baseEvents, [...baseEvents,timeout], [...baseEvents,timeout,retry]]) {
      screenView.rerender(view(events))
      if (events.at(-1) === timeout) {
        const archived = within(screen.getByTestId('group-chat-work-record'))
        expect(archived.getByText(/Timed out/)).toBeVisible()
        expect(archived.getByText(/Verify claims/u)).toBeVisible()
      }
      expect(screen.getByTestId('group-work-reader')).toBe(reader)
      expect(within(reader).getByText('Verify claims', {selector:'li'})).toHaveAttribute('aria-current','step')
      expect(within(reader).getByText('Review actions', {selector:'li'})).toBeVisible()
      expect(close).toHaveFocus()
    }
    expect(within(reader).getByText(/previous attempt/)).toBeVisible()
    expect(screen.queryByTestId('group-chat-work-record')).toBeNull()
    fireEvent.click(close)
    expect(within(screen.getByTestId('group-chat-thinking')).getByText(/2\. Verify claims/u)).toBeVisible()
    const next = { ...reported, sequence:545, payload:{...reported.payload,callId:'retry',plan:['Read correction','Verify correction'],step:0} } as PublicGroupEvent
    screenView.rerender(view([...baseEvents,timeout,retry,next]))
    const active = within(screen.getByTestId('group-chat-thinking'))
    expect(active.getByText(/1\. Read correction/u)).toHaveAttribute('aria-current','step')
    expect(active.queryByText(/previous attempt/)).toBeNull()
    const other = { ...start, sequence:546, payload:{...start.payload,callId:'unrelated'} } as PublicGroupEvent
    const separate = { ...next, sequence:547,payload:{...next.payload,callId:'unrelated',plan:[],caption:'Working on another task'} } as PublicGroupEvent
    screenView.rerender(view([...baseEvents,timeout,retry,next,other,separate]))
    const independent = screen.getByText('Working on another task').closest('article')!
    expect(within(independent).queryByText(/Verify claims|Read correction/u)).toBeNull()
  })

  it('keeps a report without an actual question behind the host clarification', () => {
    const report = '## Deployment plan\n\n1. Check the display\n2. Start the service'
    render(<Meeting room={recorded} events={events} pendingQuestion={report}/>)
    const card = within(screen.getByTestId('group-chat-host-question'))
    expect(card.getByText(/has not specified a question/)).toBeVisible()
    expect(card.getByText('Read the full message')).toBeVisible()
  })

  it('shows the host question until the room confirms a reply', () => {
    const view = render(<Meeting room={recorded} events={events} pendingQuestion="Which source should we verify?" />)
    expect(screen.getByTestId('group-chat-host-question')).toHaveTextContent('Which source should we verify?')
    view.rerender(<Meeting room={recorded} events={events} />)
    expect(screen.queryByTestId('group-chat-host-question')).toBeNull()
  })

  it('opens an item in a reading dialog and returns to the bubble', async () => {
    render(<Meeting room={recorded} events={events} />)
    expect(screen.getByTestId('group-chat-minutes-dialog')).not.toBeVisible()
    const open = screen.getByRole('button', { name: 'Details · Architect' })
    fireEvent.click(open)
    const detail = screen.getByTestId('group-chat-detail')
    expect(detail).toHaveAttribute('aria-modal', 'true')
    expect(within(detail).getByTestId('group-chat-detail-close')).toHaveFocus()
    expect(within(detail).getByTestId('group-chat-detail-summary')).toHaveTextContent(
      'Architect wants the staged plan.'
    )
    expect(within(detail).getByTestId('group-chat-detail-original')).toHaveTextContent(
      'Full text of the architect message'
    )
    expect(within(detail).getByTestId('group-chat-detail-sources')).toHaveTextContent(
      'src/storage.rs:12 · Evidence unavailable'
    )
    expect(articles()[0]).toHaveAttribute('data-selected', 'true')
    expect(screen.getByTestId('group-chat-minutes-dialog')).not.toBeVisible()

    fireEvent.click(within(detail).getByRole('button', { name: 'Back to the meeting' }))
    expect(screen.queryByTestId('group-chat-detail')).toBeNull()
    await waitFor(() => expect(open).toHaveFocus())

    // Clicking the bubble itself opens it too, and Escape goes back.
    fireEvent.click(within(articles()[0]).getByTestId('group-chat-item-summary'))
    expect(screen.getByTestId('group-chat-detail')).toBeVisible()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('group-chat-detail')).toBeNull()
  })

  it('also opens the original and its evidence in a room without a recorder', () => {
    render(<Meeting room={{ ...recorded, members: base.members }} events={events.slice(0, 2)} />)
    expect(articles()).toHaveLength(2)
    expect(articles()[0]).toHaveTextContent('Full text of the architect message')
    fireEvent.click(within(articles()[0]).getByRole('button', { name: /Details/ }))
    expect(screen.getByTestId('group-chat-detail-sources')).toHaveTextContent('src/storage.rs:12')
    expect(screen.queryByTestId('group-chat-awaiting-summary')).toBeNull()
  })
})

describe('minutes header', () => {
  it('keeps a shared summary in the phase that produced it after the room advances', () => {
    const events: PublicGroupEvent[] = [
      { ...envelope(1), kind: 'PhaseChanged', payload: { from: 'configuring', reason: 'user_advanced',
        snapshot: { phase: 'proposing', phaseGeneration: 2, charterRevision: 1, inputEventWatermark: 1 } } },
      call(4, scribe.profile.memberId, { type: 'summary' }, { type: 'summary_created',
        coversFromSequence: 2, coversThroughSequence: 3, markdown: 'Both sources support the same date.' }),
      { ...envelope(5), kind: 'PhaseChanged', payload: { from: 'proposing', reason: 'user_advanced',
        snapshot: { phase: 'discussing', phaseGeneration: 3, charterRevision: 1, inputEventWatermark: 4 } } },
    ]
    render(<Meeting room={recorded} events={events} />)
    fireEvent.click(screen.getByTestId('group-chat-minutes-open'))
    const summary = screen.getByTestId('group-chat-summary')
    expect(summary.closest('[data-phase]')).toHaveAttribute('data-phase', 'proposing')
    fireEvent.click(within(summary).getByText('Shared discussion summary'))
    expect(within(summary).getByText('Both sources support the same date.')).toBeVisible()
  })

  it('shows the direction, consensus and open questions and opens the full minutes', () => {
    render(<Meeting room={recorded} events={[minutes(6)]} />)
    const header = screen.getByTestId('group-chat-minutes')
    expect(within(header).getByTestId('group-chat-direction')).toHaveTextContent(
      'Adopt the staged storage plan'
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(within(header).getByRole('button', { name: 'Full minutes' }))
    const dialog = screen.getByRole('dialog', { name: 'Meeting minutes' })
    const recordMinutes = within(dialog).getByTestId('group-chat-record-minutes')
    expect(recordMinutes).not.toHaveAttribute('open')
    fireEvent.click(within(recordMinutes).getByText('Minutes', { selector: 'summary' }))
    expect(within(recordMinutes).getByTestId('group-chat-consensus')).toHaveTextContent('Keep backups first')
    expect(within(recordMinutes).getByTestId('group-chat-open-questions')).toHaveTextContent('Who owns rollback?')
    expect(recordMinutes).toHaveTextContent('Full minutes body')
    expect(within(dialog).getByTestId('group-chat-phase-record')).toHaveTextContent('Adopt the staged storage plan')
    expect(within(dialog).getAllByText('# Full minutes body')).toHaveLength(1)
    expect(within(dialog).queryByTestId('group-chat-final-record')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Back to chat' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows only the matching final plan while a rejected draft stays in the phase record', () => {
    const plan = {version:2,sha256:'a'.repeat(64),markdown:'Publish the agreed change.',audits:[],editedByUserAfterAudit:false}
    const {rerender}=render(<Meeting room={{...recorded,phase:'finalized',plan}} events={[minutes(6)]}/>)
    fireEvent.click(screen.getByTestId('group-chat-minutes-open'))
    expect(screen.getByTestId('group-chat-final-body')).toHaveTextContent(plan.markdown)
    expect(screen.queryByTestId('group-chat-phase-record')).toBeNull()
    expect(screen.queryByTestId('group-chat-decisions')).toBeNull()
    rerender(<Meeting room={{...recorded,phase:'awaiting_final',plan}} events={[minutes(6)]}/>)
    expect(screen.getByTestId('group-chat-phase-record')).toBeVisible()
    expect(screen.queryByTestId('group-chat-final-body')).toBeNull()
  })

  it('puts only execution steps at the end of the feed until the room reopens', () => {
    const plan = {version:2,sha256:'a'.repeat(64),markdown:'Discussion history and rationale',audits:[],editedByUserAfterAudit:false,
      actions:[{step:'Update the greeting',verification:'Check the new text'}]}
    const events = [message(3, architect.profile.memberId, 'I suggest a greeting.'), summary(4, 3, 'Architect suggests a greeting.')]
    const view = render(<Meeting room={{...recorded,phase:'finalized',plan}} events={events}/>)
    const last = articles().at(-1)!
    expect(last).toBe(screen.getByTestId('group-chat-final-message'))
    expect(last).toHaveTextContent('Update the greeting')
    expect(last).toHaveTextContent('Check the new text')
    expect(last).not.toHaveTextContent(plan.markdown)
    view.rerender(<Meeting room={{...recorded,phase:'discussing',plan}} events={events}/>)
    expect(screen.queryByTestId('group-chat-final-message')).toBeNull()
  })

  it('reads execution sections in a legacy plan without showing vote history', () => {
    const plan = { version: 1, sha256: 'a'.repeat(64), markdown: '## Decisions\nVote 3:0\n## Execution plan\nWrite greeting.txt\n## Verification\nCheck greeting.txt\n## Audit history\nOld objections', audits: [], editedByUserAfterAudit: false }
    render(<Meeting room={{...recorded, phase:'finalized', plan}} events={[]}/>)
    const card = screen.getByTestId('group-chat-final-message')
    expect(card).toHaveTextContent('Write greeting.txt')
    expect(card).toHaveTextContent('Check greeting.txt')
    expect(card).not.toHaveTextContent('Vote 3:0')
    expect(card).not.toHaveTextContent('Old objections')
  })

  it('puts a correction the minutes have not caught up with ahead of their direction', () => {
    const corrected = {
      ...recorded,
      charter: { ...recorded.charter, corrections: ['Drop the migration'] },
    }
    const update: PublicGroupEvent = {
      ...envelope(7),
      kind: 'CharterUpdated',
      payload: {
        from: 'discussing',
        revised: { revision: 2, charter: corrected.charter },
      },
    }
    const created: PublicGroupEvent = {
      ...envelope(1),
      kind: 'RoomCreated',
      payload: {
        roomId: recorded.roomId,
        charter: { ...recorded.charter, corrections: [] },
        charterRevision: 1,
        members: recorded.members.map(member => member.profile),
        author: recorded.author,
        baseline: recorded.baseline,
        budget: recorded.budget,
        policy: recorded.policy,
        webEnabled: recorded.webEnabled,
        language: recorded.language,
      },
    }
    const { rerender } = render(<Meeting room={corrected} events={[created, minutes(6), update]} />)
    expect(screen.getByTestId('group-chat-direction')).toHaveTextContent('Drop the migration')
    expect(screen.getByTestId('group-chat-direction')).toHaveAttribute('title', 'Drop the migration')
    // A late settlement still describes its old input, so it cannot undo the correction.
    rerender(<Meeting room={corrected} events={[created, update, minutes(8)]} />)
    expect(screen.getByTestId('group-chat-direction')).toHaveTextContent('Drop the migration')
  })

  it('says the minutes are pending in a running recorder room and uses the goal meanwhile', () => {
    render(<Meeting room={recorded} events={[]} />)
    expect(screen.getByTestId('group-chat-direction')).toHaveTextContent(recorded.charter.goal)
    fireEvent.click(screen.getByRole('button', { name: 'Full minutes' }))
    expect(screen.getByTestId('group-chat-phase-record')).toBeVisible()
  })
})

describe('unified room chat', () => {
  it.each(['topic', 'meeting', 'closed'] as const)(
    'keeps the %s draft, caret and focus during background reads',
    async mode => {
      const { GroupRoomView } = await import('./GroupRoomView')
      const room = mode === 'topic'
        ? { ...recorded, phase: 'configuring' as const, charter: { ...recorded.charter, topic: '' } }
        : mode === 'closed' ? { ...recorded, phase: 'closed' as const } : recorded
      const view = (ready: boolean) => (
        <GroupRoomView client={client} room={room} snapshot={feed(room, [])} ready={ready}
          isCurrent={() => true} joining={false} onJoinMember={() => {}} refresh={() => {}} />
      )
      const { rerender } = render(view(true))
      const input = screen.getByRole('textbox') as HTMLTextAreaElement
      input.focus()
      fireEvent.change(input, { target: { value: '已有草稿' } })
      input.setSelectionRange(2, 2)
      fireEvent.compositionStart(input)
      rerender(view(false))
      expect(input).toBeEnabled()
      expect(input).toHaveFocus()
      expect(input.selectionStart).toBe(2)
      expect(input.closest('form')?.querySelector('button[type=submit]')).toBeDisabled()
      fireEvent.change(input, { target: { value: '已有中文草稿' } })
      fireEvent.compositionEnd(input, { data: '中文' })
      rerender(view(true))
      expect(input).toHaveFocus()
      expect(input).toHaveValue('已有中文草稿')
    }
  )

  it('keeps the meeting visible while the user drafts a question', async () => {
    const { GroupRoomView } = await import('./GroupRoomView')
    render(
      <GroupRoomView
        client={client}
        snapshot={feed(recorded, [])}
        room={recorded}
        ready
        isCurrent={() => true}
        joining={false}
        onJoinMember={() => {}}
        refresh={() => {}}
      />
    )
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'How far have we got?' } })
    expect(screen.getByTestId('group-chat-meeting')).toBeVisible()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(input).toHaveValue('How far have we got?')
  })
})

describe('chat bubbles', () => {
  const branded = {
    ...recorded,
    members: [
      {
        ...architect,
        profile: {
          ...architect.profile,
          modelSelection: { provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
      {
        ...reviewer,
        profile: { ...reviewer.profile, modelSelection: { provider: 'local', model: 'mystery' } },
      },
    ],
  } as GroupRoomState
  const events = [
    message(3, architect.profile.memberId, 'Keep the journal.'),
    message(4, reviewer.profile.memberId, 'Measure first.'),
  ]

  it('shows member monograms and colors independently of the model, along with the time', () => {
    render(<Meeting room={branded} events={events} />)
    const [first, second] = articles()
    const firstAvatar = first.querySelector('.group-member-avatar')
    const secondAvatar = second.querySelector('.group-member-avatar')
    expect(firstAvatar).toHaveTextContent(architect.profile.displayName[0].toUpperCase())
    expect(secondAvatar).toHaveTextContent(reviewer.profile.displayName[0].toUpperCase())
    expect(firstAvatar?.closest('[data-member-color]')).toHaveAttribute('data-member-color', '0')
    expect(secondAvatar?.closest('[data-member-color]')).toHaveAttribute('data-member-color', '1')
    expect(first.querySelector('img')).toBeNull()
    expect(second.querySelector('img')).toBeNull()
    expect(first.querySelector('time')).toHaveAttribute('dateTime', new Date(3).toISOString())
  })

  it('quotes a message in the same chat without sending it', async () => {
    const { GroupRoomView } = await import('./GroupRoomView')
    const request = vi.fn()
    render(
      <GroupRoomView
        client={{ ...client, request } as unknown as GatewayClient}
        snapshot={feed(branded, events)}
        room={branded}
        ready
        isCurrent={() => true}
        joining={false}
        onJoinMember={() => {}}
        refresh={() => {}}
      />
    )
    const avatar = within(articles()[0]).getByRole('button', {name: /Avatar menu/})
    fireEvent.contextMenu(avatar, { clientX: 20, clientY: 20 })
    fireEvent.click(await screen.findByTestId('group-avatar-mention'))
    fireEvent.contextMenu(avatar, { clientX: 20, clientY: 20 })
    fireEvent.click(await screen.findByTestId('group-avatar-consult'))
    expect(screen.getByTestId('group-chat-meeting')).toBeVisible()
    expect(screen.queryByRole('button', { name: '1 selected text fragment' })).toBeNull()
    fireEvent.click(within(screen.getByTestId('group-chat-follow-up')).getByRole('button', { name: 'Close' }))
    expect(screen.getByTestId('group-chat-correction').querySelector('textarea')?.value).toContain('@' + architect.profile.displayName)
    fireEvent.contextMenu(articles()[0], { clientX: 20, clientY: 20 })
    fireEvent.click(await screen.findByTestId('group-chat-message-consult'))
    expect(screen.queryByRole('tablist')).toBeNull()
    const question = screen.getByRole('textbox', { name: 'Your question' })
    expect(question).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: '1 selected text fragment' }))
    expect(screen.getByText(/Keep the journal\./, {selector:'p.max-h-24'})).toBeVisible()
    expect(request).not.toHaveBeenCalledWith(
      'group/consult/ask',
      expect.anything(),
      expect.anything()
    )
  })

  it('preserves the active composer and its selection when a member replies during composition', async () => {
    const { GroupRoomView } = await import('./GroupRoomView')
    const view = (room: GroupRoomState, rows: PublicGroupEvent[]) => (
      <GroupRoomView client={client as unknown as GatewayClient} room={room}
        snapshot={feed(room, rows)} ready isCurrent={() => true} joining={false}
        onJoinMember={() => {}} refresh={() => {}} />
    )
    const { rerender } = render(view(branded, events))
    const composer = () => within(screen.getByTestId('group-chat-correction')).getByRole<HTMLTextAreaElement>('textbox')
    const original = composer()
    original.focus()
    fireEvent.change(original, { target: { value: '前文拼音后文' } })
    original.setSelectionRange(2, 4)
    fireEvent.compositionStart(original)
    const next = message(branded.lastSequence + 1, reviewer.profile.memberId, 'Another live reply')
    rerender(view({ ...branded, lastSequence: next.sequence }, [...events, next]))
    expect(composer()).toBe(original)
    expect(original).toHaveFocus()
    expect(original).toHaveValue('前文拼音后文')
    expect([original.selectionStart, original.selectionEnd]).toEqual([2, 4])
    fireEvent.compositionEnd(original, { data: '选词' })
  })
})
