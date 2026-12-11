import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { CallStarted, GroupChatCallProcessResult, GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { GroupMemberConversation } from './GroupMemberConversation'
import { memberCalls } from './groupMemberTranscript'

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

it('shows recent calls in chronological order and prepends earlier messages in the same conversation', async () => {
  const history: PublicGroupEvent[] = Array.from({ length: 5 }, (_, index) => {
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
  const request = vi.fn(async (_method, params) => ({ ...page([], 0), callId: params.callId, available: false }))
  render(<GroupMemberConversation connection={connection(request)} room={room} events={history} memberId={memberId} onClose={() => {}} />)
  const texts = () => screen.getAllByTestId('user-message-content').map(message => message.textContent)
  expect(texts()).toEqual(['Question 1', 'Question 2', 'Question 3', 'Question 4'])
  await waitFor(() => expect(request).toHaveBeenCalledTimes(4))
  fireEvent.click(screen.getByTestId('load-older-runtime-transcript-button'))
  expect(texts()).toEqual(['Question 0', 'Question 1', 'Question 2', 'Question 3', 'Question 4'])
  await waitFor(() => expect(request).toHaveBeenCalledTimes(5))
})
