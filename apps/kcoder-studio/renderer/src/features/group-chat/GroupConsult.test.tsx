import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type {
  GroupMember,
  GroupRoomState,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'
import { GroupAttachmentUploaderProvider } from './groupAttachments'
import { GroupConsult } from './GroupConsultPanel'

vi.mock('@/components/chat/AssistantMarkdown', () => ({
  AssistantMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}))

const base = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
const [architect, reviewer] = base.members
const scribe: GroupMember = {
  ...architect,
  profile: { ...architect.profile, memberId: '9', displayName: 'Scribe', role: 'recorder' },
}
const running = {
  ...base,
  phase: 'discussing',
  paused: null,
  lastSequence: 7,
  members: [...base.members, scribe],
} as GroupRoomState

function client(
  request: (...args: unknown[]) => Promise<unknown> = async () => ({
    room: running,
    messageSequence: 8,
  }),
  capabilities = ['groupChatRuntimeV1', 'groupChatConsultV1']
) {
  return {
    request: vi.fn(request),
    connect: async () => {},
    supportsExperimental: (name: string) => capabilities.includes(name),
  } as unknown as GatewayClient & { request: ReturnType<typeof vi.fn> }
}

function feed(room: GroupRoomState, events: PublicGroupEvent[] = []): GroupRoomFeedSnapshot {
  return {
    room,
    events,
    cursor: room.lastSequence,
    observedThrough: room.lastSequence,
    readOnly: false,
    hasOlderEvents: false,
  }
}

function view(room: GroupRoomState, gateway: GatewayClient, events: PublicGroupEvent[] = [], refresh = () => {}) {
  return (
    <GroupConsult client={gateway} snapshot={feed(room, events)} room={room} ready refresh={refresh} />
  )
}

const envelope = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: sequence })
const purpose = (questionSequence: number) => ({
  type: 'consult_answer' as const,
  questionSequence,
})
const asked = (
  sequence: number,
  question: string,
  clientRequestId = `r${sequence}`,
  targets?: string[]
): PublicGroupEvent => ({
  ...envelope(sequence),
  kind: 'ConsultAsked',
  payload: { clientRequestId, question, ...(targets ? { targets } : {}) },
})
const settled = (
  sequence: number,
  questionSequence: number,
  memberId: string,
  outcome: 'submitted' | 'rate_limited',
  markdown?: string
): PublicGroupEvent => ({
  ...envelope(sequence),
  kind: 'CallSettled',
  payload: {
    callId: `call-${questionSequence}-${memberId}`,
    memberId,
    purpose: purpose(questionSequence),
    outcome,
    usage: { accuracy: 'unknown' },
    submission: markdown === undefined ? null : { type: 'consult_answered', markdown },
  },
})

const input = () => screen.getByRole('textbox', { name: 'Your question' })
const chip = (name: string) => {
  const toggle = screen.getByTestId('group-chat-mention-toggle')
  if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle)
  return screen.getByRole('button', { name: '@' + name })
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

describe('consult the room', () => {
  it('sends a post-meeting message with typed mentions and only the selected workspace references', async () => {
    const gateway = client(undefined, ['groupChatRuntimeV1', 'groupChatConsultV1', 'groupChatFollowUpV1'])
    const room = { ...running, phase: 'finalized' as const }
    const upload = vi.fn(async (file: File) => 'group-attachments/12345678-' + file.name)
    render(<GroupAttachmentUploaderProvider value={upload}>
      <GroupConsult composerOnly client={gateway} snapshot={feed(room)} room={room} ready refresh={() => {}} />
    </GroupAttachmentUploaderProvider>)
    const file = new File(['secret contents'], 'evidence.txt')
    fireEvent.change(screen.getByTestId('group-chat-attachment-input'), { target: { files: [file] } })
    await screen.findByText('evidence.txt')
    fireEvent.change(input(), { target: { value: '@Reviewer review this' } })
    const send = screen.getByTestId('group-chat-consult-submit')
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    await waitFor(() => expect(gateway.request).toHaveBeenCalledWith('group/consult/ask',
      expect.objectContaining({ meetingFollowUp: true, question: '@Reviewer review this', targets: [reviewer.profile.memberId],
        attachments: ['group-attachments/12345678-evidence.txt'] }), expect.anything()))
    await waitFor(() => expect(screen.queryByText('evidence.txt')).toBeNull())
  })

  it('asks the recorder by default with a fresh request id at the current sequence', async () => {
    const gateway = client()
    const refresh = vi.fn()
    render(view(running, gateway, [], refresh))
    expect(screen.queryByTestId('group-chat-consult-audience')).toBeNull()
    fireEvent.change(input(), { target: { value: '  What was decided?  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(gateway.request).toHaveBeenCalledWith(
      'group/consult/ask',
      {
        roomId: running.roomId,
        expectedSequence: 7,
        clientRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        question: 'What was decided?',
      },
      expect.anything()
    )
    expect(input()).toHaveValue('')
  })

  it('names the mentioned members as targets in room order and says the arbiter answers without a recorder', async () => {
    const gateway = client()
    const { rerender } = render(view({ ...running, members: base.members }, gateway))
    expect(screen.queryByTestId('group-chat-consult-audience')).toBeNull()
    rerender(view(running, gateway))
    fireEvent.click(chip('Reviewer'))
    fireEvent.click(chip('Architect'))
    expect(chip('Reviewer')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('group-chat-consult-audience')).toHaveTextContent(
      'To Architect and Reviewer'
    )
    fireEvent.change(input(), { target: { value: 'Which risk matters most?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(gateway.request).toHaveBeenCalled())
    const [[, params]] = gateway.request.mock.calls as [string, { targets?: string[] }][]
    expect(params.targets).toEqual([architect.profile.memberId, reviewer.profile.memberId])
    // A sent question clears the selection for the next one.
    await waitFor(() => expect(chip('Reviewer')).toHaveAttribute('aria-pressed', 'false'))
  })

  it('offers only online members and drops one that went offline from the selection', () => {
    const gateway = client()
    const { rerender } = render(view(running, gateway))
    fireEvent.click(chip('Reviewer'))
    const offline = {
      ...running,
      members: [
        architect,
        { ...reviewer, status: { state: 'offline' as const, reason: 'model_unavailable' as const } },
        scribe,
      ],
    }
    rerender(view(offline, gateway))
    expect(screen.queryByRole('button', { name: '@Reviewer' })).toBeNull()
    expect(screen.queryByTestId('group-chat-consult-audience')).toBeNull()
  })

  it('allows five discussing members plus their recorder within the six-recipient limit', () => {
    const many = [1, 2, 3, 4, 5, 6, 7].map(index => ({
      ...architect,
      profile: { ...architect.profile, memberId: `m${index}`, displayName: `Member ${index}` },
    }))
    render(view({ ...running, members: many }, client()))
    for (let index = 1; index <= 6; index++) fireEvent.click(chip(`Member ${index}`))
    expect(chip('Member 7')).toBeDisabled()
    expect(chip('Member 6')).toBeEnabled()
    expect(screen.getByTestId('group-chat-consult-audience')).toHaveTextContent('Up to 6 members.')
  })

  it('checks an unconfirmed question with the original request, targets included', async () => {
    const gateway = client(async () => {
      throw new Error('GROUP_CHAT_COMMAND_UNCONFIRMED')
    })
    const { rerender } = render(view(running, gateway))
    fireEvent.click(chip('Reviewer'))
    fireEvent.change(input(), { target: { value: 'Who drafts the plan?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Check original question' }))
    await waitFor(() => expect(gateway.request).toHaveBeenCalledTimes(2))
    const [[, first], [, second]] = gateway.request.mock.calls as [
      string,
      { clientRequestId: string; targets?: string[] },
    ][]
    expect(second).toEqual(first)
    expect(first.targets).toEqual([reviewer.profile.memberId])
    expect(input()).toBeDisabled()
    expect(chip('Reviewer')).toBeDisabled()

    // Once the recorded question arrives, the box is free for a new one.
    const later = { ...running, lastSequence: 8 }
    rerender(
      view(later, gateway, [asked(8, 'Who drafts the plan?', first.clientRequestId, first.targets)])
    )
    expect(input()).toBeEnabled()
    expect(input()).toHaveValue('')
    expect(chip('Reviewer')).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled()
  })

  it('keeps the draft and its targets after a refusal so it can be asked afresh', async () => {
    const gateway = client(async () => {
      throw new Error('GROUP_CHAT_STALE')
    })
    render(view(running, gateway))
    fireEvent.click(chip('Architect'))
    fireEvent.change(input(), { target: { value: 'Status?' } })
    fireEvent.keyDown(input(), {key:'Enter'})
    expect(await screen.findByText(/The room changed/)).toBeVisible()
    expect(input()).toHaveValue('Status?')
    expect(chip('Architect')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Ask' })).toBeEnabled()
  })

  it.each([
    ['configuring', { ...running, phase: 'configuring' }, 'Start the room before asking a question.'],
  ])('disables asking while the room is %s', (_, room, explanation) => {
    render(view(room as GroupRoomState, client()))
    expect(input()).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled()
    expect(screen.getByTestId('group-chat-consult-blocked')).toHaveTextContent(explanation)
  })

  it('keeps the draft editable at the budget limit and sends only after recovery', () => {
    const gateway = client()
    const { rerender } = render(view({ ...running, paused: 'budget_reached' }, gateway))
    fireEvent.change(input(), { target: { value: 'Explain this proposal' } })
    expect(input()).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled()
    rerender(view(running, gateway))
    expect(input()).toHaveValue('Explain this proposal')
    expect(screen.getByRole('button', { name: 'Ask' })).toBeEnabled()
  })

  it.each(['closed', 'finalized'] as const)('keeps consultations writable after %s', phase => {
    render(view({ ...running, phase }, client()))
    expect(input()).toBeEnabled()
    fireEvent.change(input(), { target: { value: 'Which file was reviewed?' } })
    expect(screen.getByRole('button', { name: 'Ask' })).toBeEnabled()
  })

  it('disables asking when the host does not support it', () => {
    render(view(running, client(undefined, ['groupChatRuntimeV1'])))
    expect(input()).toBeDisabled()
    expect(screen.getByTestId('group-chat-consult-blocked')).toHaveTextContent(
      "This KCoder host doesn't support consultations."
    )
  })

  it('lists questions oldest first with one answer slot per target', () => {
    render(
      view(running, client(), [
        settled(2, 1, scribe.profile.memberId, 'submitted', 'Earlier answer'),
        asked(3, 'First question'),
        settled(4, 3, scribe.profile.memberId, 'submitted', 'The plan is **pending**'),
        asked(5, 'Two members', 'r5', [architect.profile.memberId, reviewer.profile.memberId]),
        settled(6, 5, architect.profile.memberId, 'rate_limited'),
        asked(7, 'Third question'),
      ])
    )
    const items = within(screen.getByTestId('group-chat-consult-thread')).getAllByTestId(
      'group-chat-consult-exchange'
    )
    expect(items.map(item => item.dataset.questionSequence)).toEqual(['1', '3', '5', '7'])
    expect(items[0]).toHaveTextContent('This question is older than the loaded history.')
    expect(items[0]).toHaveTextContent('Earlier answer')
    expect(items[1]).toHaveTextContent('First question')
    expect(items[1]).toHaveTextContent('The plan is **pending**')
    expect(items[2]).toHaveTextContent('To Architect and Reviewer')
    const slots = within(items[2]).getAllByTestId('group-chat-consult-answer')
    expect(slots.map(slot => [slot.dataset.memberId, slot.dataset.state])).toEqual([
      [architect.profile.memberId, 'failed'],
      [reviewer.profile.memberId, 'pending'],
    ])
    expect(slots[0]).toHaveTextContent("Couldn't answer (Rate limited)")
    expect(within(slots[1]).getByRole('status')).toHaveTextContent('Answering…')
    expect(within(items[3]).getByTestId('group-chat-consult-answer')).toHaveTextContent('Scribe')
  })
})
