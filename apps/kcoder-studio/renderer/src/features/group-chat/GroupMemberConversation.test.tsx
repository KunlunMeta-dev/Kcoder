import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { CallStarted, GroupChatCallProcessResult, GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { GroupMemberConversation } from './GroupMemberConversation'
import { memberCalls, memberTranscript } from './groupMemberTranscript'

vi.mock('@/components/chat/AssistantMarkdown', () => ({
  AssistantMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}))

const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
const memberId = room.members[1].profile.memberId
const call: CallStarted = {
  callId: 'call-1', memberId, purpose: { type: 'consult_answer', questionSequence: 1 },
  modelSelection: { provider: 'fixture', model: 'review-model' },
  snapshot: { phase: 'configuring', phaseGeneration: 1, charterRevision: 1, inputEventWatermark: 1 },
}
const row = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: 1780000000000 + sequence * 1000 })
const events: PublicGroupEvent[] = [
  { ...row(1), kind: 'ConsultAsked', payload: { clientRequestId: 'question-1', question: 'Inspect the recovery journal.', targets: [memberId], meetingFollowUp: true } },
  { ...row(2), kind: 'CallStarted', payload: call },
  { ...row(3), kind: 'CallSettled', payload: { callId: call.callId, memberId, purpose: call.purpose,
    outcome: 'submitted', usage: { accuracy: 'unknown' }, submission: { type: 'consult_answered', markdown: 'The journal is intact.' } } },
]
const connection = (request: ReturnType<typeof vi.fn>) => ({
  roomId: room.roomId, ready: true,
  client: { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient,
})
const page = (entries: GroupChatCallProcessResult['entries'], nextOffset: number, hasMore = false) => ({
  roomId: room.roomId, callId: call.callId, available: true, entries, nextOffset, hasMore,
})

beforeEach(async () => { await i18n.changeLanguage('en') })

it('renders user and assistant messages with the ordinary conversation disclosures and complete tool output', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(page([
      { type: 'model_request', number: 1 },
      { type: 'text', request: 1, block: 1, thinking: true, text: 'Check ' },
      { type: 'tool_started', toolUseId: 'read-1', name: 'read', input: '{"file_path":"journal.md"}' },
    ], 255, true))
    .mockResolvedValueOnce(page([
      { type: 'text', request: 1, block: 1, thinking: true, text: 'the journal.' },
      { type: 'text_finished', request: 1, block: 1, interrupted: false },
      { type: 'tool_output', toolUseId: 'read-1', text: 'The journal has three entries.' },
      { type: 'tool_finished', toolUseId: 'read-1', isError: false },
      { type: 'model_request', number: 2 },
      { type: 'text', request: 2, block: 0, thinking: false, text: 'The journal is intact.' },
      { type: 'text_finished', request: 2, block: 0, interrupted: false },
      { type: 'capture_finished', truncated: false },
    ], 714))
  render(<GroupMemberConversation connection={connection(request)} room={room} events={events} memberId={memberId} onClose={() => {}} />)
  expect(within(await screen.findByTestId('message-user')).getByText('Inspect the recovery journal.')).toBeVisible()
  const assistant = within(await screen.findByTestId('message-assistant'))
  expect(assistant.getByText('The journal is intact.')).toBeVisible()
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  expect(request.mock.calls.map(([, params]) => params.afterOffset)).toEqual([0, 255])
  const summary = await assistant.findByTestId('final-processing-toggle')
  if (summary.getAttribute('aria-expanded') === 'false') fireEvent.click(summary)
  const activity = assistant.queryByTestId('process-activity-toggle')
  if (activity?.getAttribute('aria-expanded') === 'false') fireEvent.click(activity)
  const thinking = await assistant.findByTestId('assistant-thinking-toggle')
  if (thinking.getAttribute('aria-expanded') === 'false') fireEvent.click(thinking)
  expect(await assistant.findByText('Check the journal.')).toBeVisible()
  const tool = screen.getByTestId('message-assistant').querySelector<HTMLButtonElement>('[data-tool-detail-toggle]')!
  expect(tool).toBeVisible()
  if (tool.getAttribute('aria-expanded') === 'false') fireEvent.click(tool)
  expect(await assistant.findByText('The journal has three entries.')).toBeVisible()
  expect(assistant.getAllByText('The journal is intact.')).toHaveLength(1)
})

it('keeps one assistant response when settlement arrives before the trace is finished', async () => {
  const request = vi.fn().mockResolvedValueOnce(page([
    { type: 'model_request', number: 1 },
    { type: 'text', request: 1, block: 0, thinking: false, text: 'The journal is intact.' },
  ], 255)).mockImplementation(() => new Promise(() => {}))
  const transport = connection(request)
  const view = (visible: PublicGroupEvent[]) => <GroupMemberConversation connection={transport} room={room}
    events={visible} memberId={memberId} onClose={() => {}} />
  const screenView = render(view(events.slice(0, 2)))
  const answer = await screen.findByTestId('message-assistant')
  expect(await within(answer).findByText('The journal is intact.')).toBeVisible()
  screenView.rerender(view(events))
  expect(screen.getByTestId('message-assistant')).toBe(answer)
  expect(within(answer).getAllByText('The journal is intact.')).toHaveLength(1)
  expect(within(answer).queryByTestId('final-processing-toggle')).toBeNull()
})

it('shares the charter source between the opening consultation and the proposal while retaining a later real question', () => {
  const question = 'Inspect the recovery journal.'
  const opening: CallStarted = { ...call, purpose: { type: 'consult_answer', questionSequence: 4 },
    snapshot: { phase: 'proposing', phaseGeneration: 2, charterRevision: 2, inputEventWatermark: 4 } }
  const proposal: CallStarted = { ...opening, callId: 'proposal-1', purpose: { type: 'proposal' },
    snapshot: { ...opening.snapshot, inputEventWatermark: 2 } }
  const direct: CallStarted = { ...opening, callId: 'follow-up', purpose: { type: 'consult_answer', questionSequence: 11 },
    snapshot: { ...opening.snapshot, inputEventWatermark: 11 } }
  const history: PublicGroupEvent[] = [
    { ...row(2), kind: 'CharterUpdated', payload: { from: 'configuring', revised: { revision: 2,
      charter: { topic: question, goal: '', background: '', attachments: [] } } } },
    { ...row(4), kind: 'ConsultAsked', payload: { clientRequestId: 'chair-opening-2-2', question,
      targets: [memberId], meetingFollowUp: true } },
    { ...row(5), kind: 'CallStarted', payload: opening },
    { ...row(7), kind: 'CallSettled', payload: { callId: opening.callId, memberId, purpose: opening.purpose,
      outcome: 'submitted', usage: { accuracy: 'unknown' }, submission: { type: 'consult_answered', markdown: 'Which journal?' } } },
    { ...row(8), kind: 'UserMessage', payload: { clientMessageId: 'chair-reply-4', content: 'The latest journal.', mentions: [], interrupt: false } },
    { ...row(9), kind: 'CallStarted', payload: proposal },
    { ...row(10), kind: 'CallSettled', payload: { callId: proposal.callId, memberId, purpose: proposal.purpose,
      outcome: 'provider_error', providerFailure: 'invalid_parameter', usage: { accuracy: 'unknown' } } },
    { ...row(11), kind: 'ConsultAsked', payload: { clientRequestId: 'question-2', question, targets: [memberId] } },
    { ...row(12), kind: 'CallStarted', payload: direct },
  ]
  const project = (source: PublicGroupEvent[]) => memberTranscript(memberCalls(source, memberId), source, room, new Map(), key => key)
  const messages = project(history)
  expect(messages.filter(message => message.role === 'user').map(message => message.content)).toEqual([question, question])
  expect(messages.map(message => [message.id, message.status])).toEqual([
    [`${opening.callId}:source`, 'done'], [opening.callId, 'done'], [proposal.callId, 'failed'],
    [`${direct.callId}:source`, 'done'], [direct.callId, 'streaming'],
  ])
  expect(project(history.slice(1)).slice(0, 2).map(message => message.content)).toEqual([question, 'Which journal?'])
})

it('aborts a pending read when the page closes and excludes sealed ballot calls', async () => {
  const ballot: CallStarted = { ...call, callId: 'sealed-vote', purpose: { type: 'ballot', ballotRevision: 1 } }
  const active: PublicGroupEvent[] = [...events.slice(0, 2), { ...row(3), kind: 'CallStarted', payload: ballot }]
  expect(memberCalls(active, memberId).map(item => item.start.payload.callId)).toEqual([call.callId])
  const request = vi.fn().mockImplementation(() => new Promise(() => {}))
  const { unmount } = render(<GroupMemberConversation connection={connection(request)} room={room} events={active} memberId={memberId} onClose={() => {}} />)
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  unmount()
  expect(request.mock.calls[0][2].signal.aborted).toBe(true)
})

function callHistory(): PublicGroupEvent[] {
  return Array.from({ length: 5 }, (_, index) => {
    const sequence = index * 3 + 1
    const purpose = { type: 'consult_answer' as const, questionSequence: sequence }
    const callId = `history-${index}`
    return [
      { ...row(sequence), kind: 'ConsultAsked', payload: { clientRequestId: `request-${index}`, question: `Question ${index}`, targets: [memberId] } },
      { ...row(sequence + 1), kind: 'CallStarted', payload: { ...call, callId, purpose } },
      { ...row(sequence + 2), kind: 'CallSettled', payload: { callId, memberId, purpose,
        outcome: 'submitted', usage: { accuracy: 'unknown' }, submission: { type: 'consult_answered', markdown: `Answer ${index}` } } },
    ] satisfies PublicGroupEvent[]
  }).flat()
}

it('switches calls and recent activity through the shared menu without leaving the member', async () => {
  const user = userEvent.setup()
  const onClose = vi.fn()
  const request = vi.fn(async (_method, params) => ({ ...page([], 0), callId: params.callId, available: false }))
  render(<GroupMemberConversation connection={connection(request)} room={room} events={callHistory()}
    memberId={memberId} initialCallId="history-4" onClose={onClose} />)
  const select = screen.getByRole('combobox', { name: 'Member call' })
  fireEvent.mouseDown(select)
  const menu = screen.getByRole('listbox', { name: 'Member call' })
  expect(menu).toHaveAttribute('data-settings-select-popup')
  const options = within(menu).getAllByRole('option')
  expect(options.map(option => option.getAttribute('data-value'))).toEqual([
    '', 'history-4', 'history-3', 'history-2', 'history-1', 'history-0',
  ])
  expect(options[1]).toHaveFocus()
  await user.click(options[4])
  expect(select).toHaveValue('history-1')
  expect(select).toHaveFocus()
  expect(screen.getAllByTestId('user-message-content').map(node => node.textContent))
    .toEqual(['Question 0', 'Question 1'])
  await user.keyboard('{ArrowDown}{Escape}')
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  expect(onClose).not.toHaveBeenCalled()
  expect(select).toHaveValue('history-1')
  await user.keyboard('{ArrowDown}{Home}{Enter}')
  expect(select).toHaveValue('')
  expect(screen.getAllByTestId('user-message-content').map(node => node.textContent))
    .toEqual(['Question 1', 'Question 2', 'Question 3', 'Question 4'])
  await user.keyboard('{Escape}')
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('shows recent calls in chronological order and prepends earlier messages in the same conversation', async () => {
  const history = callHistory()
  const request = vi.fn(async (_method, params) => ({ ...page([], 0), callId: params.callId, available: false }))
  render(<GroupMemberConversation connection={connection(request)} room={room} events={history} memberId={memberId} onClose={() => {}} />)
  const texts = () => screen.getAllByTestId('user-message-content').map(message => message.textContent)
  expect(texts()).toEqual(['Question 1', 'Question 2', 'Question 3', 'Question 4'])
  await waitFor(() => expect(request).toHaveBeenCalledTimes(4))
  fireEvent.click(screen.getByTestId('load-older-runtime-transcript-button'))
  expect(texts()).toEqual(['Question 0', 'Question 1', 'Question 2', 'Question 3', 'Question 4'])
  await waitFor(() => expect(request).toHaveBeenCalledTimes(5))
})

it('shows public peer replies in order only through the snapshot, without private answers or repeats', () => {
  const peer = room.members[0].profile
  const answer = (sequence: number, questionSequence: number, markdown: string): PublicGroupEvent => ({
    ...row(sequence), kind: 'CallSettled', payload: { callId: 'peer-' + sequence, memberId: peer.memberId,
      purpose: { type: 'consult_answer', questionSequence }, outcome: 'submitted', usage: { accuracy: 'unknown' },
      submission: { type: 'consult_answered', markdown } },
  })
  const active = { ...call, snapshot: { ...call.snapshot, inputEventWatermark: 4 } }
  const history: PublicGroupEvent[] = [events[0],
    { ...row(2), kind: 'ConsultAsked', payload: { clientRequestId: 'private', question: 'Private?', targets: [peer.memberId] } },
    answer(3, 2, 'Private answer'), answer(4, 1, 'Check the backup.'),
    { ...row(5), kind: 'CallStarted', payload: active }, answer(6, 1, 'Later answer'),
    { ...row(7), kind: 'CallStarted', payload: { ...active, callId: 'retry' } },
  ]
  const messages = memberTranscript(memberCalls(history, memberId), history, room, new Map(), (_, args) => String(args?.name))
  expect(messages.filter(item => item.role === 'user').map(item => item.content)).toEqual([
    'Inspect the recovery journal.', peer.displayName + '\n\nCheck the backup.',
  ])
})

it('keeps multiple user inputs and acknowledged directions while excluding unconfirmed and unrelated guidance', () => {
  const message = (n: number, mentions: string[] = []): PublicGroupEvent => ({ ...row(n), kind: 'UserMessage',
    payload: { content: 'Note ' + n, clientMessageId: 'id-' + n, mentions, interrupt: false } })
  const history: PublicGroupEvent[] = [message(1), message(2),
    { ...row(3), kind: 'CallStarted', payload: { ...call, purpose: { type: 'proposal' },
      snapshot: { ...call.snapshot, phase: 'proposing', inputEventWatermark: 2 } } },
    message(4, [memberId]), message(5, ['other']), message(6, [memberId]),
    { ...row(7), kind: 'CallActivity', payload: { callId: call.callId, activity: 'reading', step: 0, instructionSequence: 6 } },
    message(8, [memberId]),
    { ...row(9), kind: 'CallActivity', payload: { callId: call.callId, activity: 'chair_check_in', step: 0 } },
  ]
  const messages = memberTranscript(memberCalls(history, memberId), history, room, new Map(), key => key)
  expect(messages.filter(item => item.role === 'user').map(item => item.content)).toEqual([
    'Note 1', 'Note 2', 'process.guidance\n\nNote 4', 'process.guidance\n\nNote 6', 'work.chairCheckIn',
  ])
})

it('keeps calls that roll out after the initial render', () => {
  const history = callHistory()
  const transport = connection(vi.fn(() => new Promise(() => {})))
  const view = (events: PublicGroupEvent[]) => <GroupMemberConversation connection={transport} room={room}
    events={events} memberId={memberId} onClose={() => {}} />
  const live = render(view(history.slice(0, 3)))
  live.rerender(view(history.slice(3, 6)))
  live.rerender(view(history.slice(6, 9)))
  expect(screen.getAllByTestId('user-message-content').map(node => node.textContent))
    .toEqual(['Question 0', 'Question 1', 'Question 2'])
})
