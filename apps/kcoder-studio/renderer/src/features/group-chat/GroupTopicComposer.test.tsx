import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupChatControlResult, GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupTopicComposer } from './GroupTopicComposer'
import { splitTopic } from './groupChatDraft'
import { GroupAttachmentError, GroupAttachmentUploaderProvider } from './groupAttachments'

const control = fixtures.GroupChatControlResult[0].value as unknown as GroupChatControlResult
const blank: GroupRoomState = {
  ...control.room,
  phase: 'configuring',
  lastSequence: 1,
  charter: { topic: '', goal: '', background: '', attachments: [] },
}

function gateway(request: ReturnType<typeof vi.fn>): GatewayClient {
  return {
    connect: vi.fn(async () => undefined),
    supportsExperimental: () => true,
    request,
  } as unknown as GatewayClient
}

function confirmMeeting(agenda: string) {
  const field = screen.getByRole('textbox', {name: 'What should this meeting cover?'})
  expect(field).toHaveValue('')
  const start = screen.getByRole('button', {name:'Start meeting'})
  expect(start).toBeDisabled()
  fireEvent.change(field, {target:{value:agenda}})
  fireEvent.click(start)
}

describe('group topic composer', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })
  afterEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it('splits the first line as the topic and keeps the rest as background', () => {
    expect(splitTopic('\n  Storage plan  \nCompare two\noptions\n')).toEqual({
      topic: 'Storage plan',
      background: 'Compare two\noptions',
    })
    expect(splitTopic('   \n ')).toEqual({ topic: '', background: '' })
  })

  it('sends unmentioned and everyone messages as chat without starting any phase', async () => {
    const request = vi.fn(async () => ({room: blank, messageSequence: 4}))
    render(<GroupTopicComposer client={gateway(request)} room={blank} writable refresh={vi.fn()} />)
    const input = screen.getByRole('textbox', {name: 'Group message'})
    fireEvent.change(input, {target:{value:'1+1?'}})
    fireEvent.keyDown(input, {key:'Enter'})
    await waitFor(() => expect(input).toHaveValue(''))
    expect(request.mock.calls[0].slice(0, 2)).toMatchObject(['group/consult/ask', expect.objectContaining({targets:[], meetingFollowUp:true})])
    fireEvent.change(input, {target:{value:'@everyone Answer please'}})
    fireEvent.click(screen.getByRole('button', {name:'Send message'}))
    await waitFor(() => expect(input).toHaveValue(''))
    expect(request.mock.calls[1].slice(0, 2)).toMatchObject(['group/consult/ask', expect.objectContaining({targets:blank.members.filter(m=>m.status.state==='online').map(m=>m.profile.memberId)})])
  })

  it.each([true, false])('waits for consent after a suggestion with auto arbitration %s', async autoAdoptDecisions => {
    const room = {...blank, policy: {...blank.policy, autoAdoptDecisions}}
    const request = vi.fn(async () => ({room}))
    render(<GroupTopicComposer client={gateway(request)} room={room} writable refresh={vi.fn()}
      suggestion={{questionSequence: 2, question:'Compare two delivery schedules', targets:[], slots:[]}} />)
    expect(screen.getByText(/confirm in the \+ menu/i)).toBeVisible()
    fireEvent.click(screen.getByTestId('group-composer-add'))
    expect(screen.getByRole('menuitem', {name:'Add files'})).toBeVisible()
    expect(request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('group-composer-start-meeting'))
    expect(request).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', {name:'What should this meeting cover?'})).toHaveValue('Compare two delivery schedules')
    fireEvent.click(screen.getByRole('button',{name:'Start meeting'}))
    await waitFor(() => expect(request.mock.calls.map(([method]) => method)).toEqual(['group/charter/update', 'group/start']))
  })

  it('preserves the chat draft when the fresh meeting agenda is cancelled', () => {
    const request = vi.fn()
    render(<GroupTopicComposer client={gateway(request)} room={blank} writable refresh={vi.fn()} />)
    const chat = screen.getByRole('textbox', {name:'Group message'})
    fireEvent.change(chat, {target:{value:'unrelated chat draft'}})
    fireEvent.click(screen.getByTestId('group-composer-add'))
    fireEvent.click(screen.getByTestId('group-composer-start-meeting'))
    const agenda = screen.getByRole('textbox', {name:'What should this meeting cover?'})
    expect(agenda).toHaveValue('')
    fireEvent.change(agenda, {target:{value:'new meeting topic'}})
    fireEvent.keyDown(agenda, {key:'Escape'})
    expect(chat).toHaveValue('unrelated chat draft')
    expect(request).not.toHaveBeenCalled()
  })

  it('sends a vague request in ordinary chat without opening a meeting or a scope dialog', async () => {
    const request=vi.fn(async () => ({room:blank, messageSequence:4}))
    render(<GroupTopicComposer client={gateway(request)} room={blank} writable refresh={vi.fn()} />)
    const input=screen.getByRole('textbox', {name:'Group message'})
    fireEvent.change(input,{target:{value:'帮我修复这个 bug'}})
    fireEvent.keyDown(input,{key:'Enter'})
    await waitFor(() => expect(input).toHaveValue(''))
    expect(request).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('group-meeting-agenda')).toBeNull()
    expect(screen.queryByTestId('request-user-input-card')).toBeNull()
  })

  it('writes the topic to the charter and then starts from the confirmed sequence', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'group/charter/update')
        return {
          room: { ...blank, lastSequence: 2, charter: { ...blank.charter, topic: 'Storage' } },
        }
      return { room: { ...blank, phase: 'proposing', lastSequence: 3 } }
    })
    const refresh = vi.fn()
    render(<GroupTopicComposer client={gateway(request)} room={blank} writable refresh={refresh} />)
    fireEvent.click(screen.getByTestId('group-composer-add'))
    const send = screen.getByRole('menuitem', { name: 'Start meeting' })
    expect(send).toBeEnabled()
    fireEvent.click(send)
    confirmMeeting('Storage\nKeep a rollback path')
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
      [
        'group/charter/update',
        {
          roomId: blank.roomId,
          expectedSequence: 1,
          charter: {
            topic: 'Storage',
            goal: '',
            background: 'Keep a rollback path',
            corrections: [],
          },
        },
      ],
      ['group/start', { roomId: blank.roomId, expectedSequence: 2 }],
    ])
  })

  it('shows a model admission reason and retains the agenda after start is refused', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'group/start') {
        throw new GatewayRpcError('GROUP_CHAT_MODEL_UNAVAILABLE', -32000, {
          reason: 'GROUP_CHAT_MODEL_CREDENTIAL_UNAVAILABLE',
        })
      }
      return { room: { ...blank, lastSequence: 2 } }
    })
    render(<GroupTopicComposer client={gateway(request)} room={blank} writable refresh={vi.fn()} />)
    fireEvent.click(screen.getByTestId('group-composer-add'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start meeting' }))
    confirmMeeting('Storage plan')
    const agenda = within(screen.getByTestId('group-meeting-agenda'))
    expect(await agenda.findByRole('status')).toHaveTextContent('Provider needs credentials')
    expect(agenda.getByRole('textbox')).toHaveValue('Storage plan')
  })

  it.each([
    ['复核刚才的读书节安排', false, true],
    ['复核刚才的读书节安排', true, false],
    ['New subject', false, false],
    ['New subject', true, true],
  ] as const)('includes a visible room exchange according to the agenda and user choice (%s, toggle %s)', async (agenda, toggle, included) => {
    const request = vi.fn(async () => ({ room: blank }))
    render(<GroupTopicComposer client={gateway(request)} room={blank} writable refresh={vi.fn()}
      latestChat={{meetingFollowUp: true, questionSequence: 3, question: '读书节怎么安排？', targets: [],
        slots: [{memberId: blank.author, state: 'answered', answerSequence: 6, markdown: '下雨改在银杏厅。'}]}} />)
    fireEvent.click(screen.getByTestId('group-composer-add'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start meeting' }))
    fireEvent.change(screen.getByRole('textbox', {name:'What should this meeting cover?'}), {target:{value:agenda}})
    const choice = screen.getByRole('checkbox', {name:/Include the last exchange/})
    if (toggle) fireEvent.click(choice)
    expect((choice as HTMLInputElement).checked).toBe(included)
    fireEvent.click(screen.getByRole('button', {name:'Start meeting'}))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(request).toHaveBeenCalledWith('group/charter/update', expect.objectContaining({
      charter: expect.objectContaining(included ? {topic: agenda, background: expect.stringContaining('下雨改在银杏厅。')} : {topic: agenda}),
    }), expect.anything())
    if (!included) expect(JSON.stringify(request.mock.calls)).not.toContain('银杏厅')
  })

  it('keeps the source conversation background and constraints when starting an existing topic', async () => {
    const charter = { ...blank.charter, topic: 'Saturday opening', goal: 'Cut queues', background: 'Two volunteers', corrections: ['Paper fallback'] }
    const room = { ...blank, charter }
    const request = vi.fn(async () => ({ room }))
    render(<GroupTopicComposer client={gateway(request)} room={room} writable refresh={vi.fn()} />)
    fireEvent.click(screen.getByTestId('group-composer-add'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start meeting' }))
    confirmMeeting('Saturday opening')
    await waitFor(() => expect(request).toHaveBeenCalledWith('group/start', expect.anything(), expect.anything()))
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reports a rejected topic without starting', async () => {
    const request = vi.fn(async () => {
      throw new Error('GROUP_CHAT_CHARTER_TOO_LARGE')
    })
    render(<GroupTopicComposer client={gateway(request)} room={blank} writable refresh={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Group message' }), {
      target: { value: 'Storage' },
    })
    fireEvent.click(screen.getByTestId('group-composer-add'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start meeting' }))
    confirmMeeting('Storage')
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    expect(request.mock.calls[0][0]).toBe('group/charter/update')
  })
})

describe('group topic composer attachments', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })
  afterEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it('uploads added and dropped files and sends them with the topic', async () => {
    let finish: (path: string) => void = () => {}
    const uploader = vi.fn(
      (file: File) =>
        new Promise<string>(resolve => {
          if (file.name === 'slow.md') finish = resolve
          else resolve(`group-attachments/tag-${file.name}`)
        })
    )
    const request = vi.fn(async (method: string) =>
      method === 'group/charter/update'
        ? { room: { ...blank, lastSequence: 2, charter: { ...blank.charter, topic: 'Storage' } } }
        : { room: { ...blank, phase: 'proposing', lastSequence: 3 } }
    )
    const refresh = vi.fn()
    render(
      <GroupAttachmentUploaderProvider value={uploader}>
        <GroupTopicComposer client={gateway(request)} room={blank} writable refresh={refresh} />
      </GroupAttachmentUploaderProvider>
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Group message' }), {
      target: { value: 'Storage' },
    })
    fireEvent.change(screen.getByTestId('group-chat-attachment-input'), {
      target: { files: [new File(['a'], 'notes.md')] },
    })
    fireEvent.drop(screen.getByTestId('group-chat-topic-composer'), {
      dataTransfer: { types: ['Files'], files: [new File(['b'], 'slow.md')] },
    })
    const list = await screen.findByRole('list', { name: 'Files to send' })
    expect(list).toHaveTextContent('notes.md')
    expect(list).toHaveTextContent('slow.md')
    fireEvent.click(screen.getByTestId('group-composer-add'))
    const send = screen.getByRole('menuitem', { name: 'Start meeting' })
    // Nothing is sent while a file is still uploading.
    await waitFor(() => expect(list).toHaveTextContent('Uploading'))
    expect(send).toBeDisabled()
    act(() => finish('group-attachments/tag-slow.md'))
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    confirmMeeting('Storage')
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(request.mock.calls[0][1]).toMatchObject({
      charter: {
        topic: 'Storage',
        attachments: ['group-attachments/tag-notes.md', 'group-attachments/tag-slow.md'],
      },
    })
    expect(uploader.mock.calls.map(([file, room]) => [file.name, room])).toEqual([
      ['notes.md', blank.roomId],
      ['slow.md', blank.roomId],
    ])
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Files to send' })).toBeNull())
  })

  it('shows a failed upload, keeps it out of the charter and lets the user remove it', async () => {
    const uploader = vi.fn(async () => {
      throw new GroupAttachmentError('tooLarge')
    })
    render(
      <GroupAttachmentUploaderProvider value={uploader}>
        <GroupTopicComposer client={gateway(vi.fn())} room={blank} writable refresh={vi.fn()} />
      </GroupAttachmentUploaderProvider>
    )
    fireEvent.change(screen.getByTestId('group-chat-attachment-input'), {
      target: { files: [new File(['a'], 'big.bin')] },
    })
    expect(await screen.findByText('Larger than 2 MB')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Remove big.bin' }))
    expect(screen.queryByText('big.bin')).toBeNull()
  })

  it('keeps the upload button visible and disabled without an upload service', () => {
    render(<GroupTopicComposer client={gateway(vi.fn())} room={blank} writable refresh={vi.fn()} />)
    fireEvent.click(screen.getByTestId('group-composer-add'))
    expect(screen.getByRole('menuitem', { name: 'Add files' })).toBeDisabled()
  })
})
