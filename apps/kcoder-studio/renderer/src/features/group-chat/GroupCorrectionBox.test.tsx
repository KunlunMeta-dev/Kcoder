import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupChatControlResult, GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupCorrectionBox } from './GroupCorrectionBox'
import { GroupAttachmentUploaderProvider } from './groupAttachments'
import { correctionCharter } from './groupRoomRecord'

const control = fixtures.GroupChatControlResult[0].value as unknown as GroupChatControlResult
const room: GroupRoomState = {
  ...control.room,
  phase: 'discussing',
  lastSequence: 7,
  charter: {
    topic: 'Storage',
    goal: '',
    background: '',
    attachments: [{ path: 'docs/plan.md', contentSha256: 'a'.repeat(64) }],
    corrections: ['Keep a rollback path'],
  },
}

function gateway(request: ReturnType<typeof vi.fn>): GatewayClient {
  return {
    connect: vi.fn(async () => undefined),
    supportsExperimental: () => true,
    request,
  } as unknown as GatewayClient
}

describe('group correction box attachments', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })
  afterEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it.each([true, false])('Enter asks for progress exactly once, including during pause (%s)', async paused => {
    const request = vi.fn(async () => ({room, messageSequence: 8}))
    render(<GroupCorrectionBox client={gateway(request)} room={{...room, paused:paused ? 'user' : undefined}}
      writable refresh={vi.fn()} />)
    if (!paused) {
      fireEvent.contextMenu(screen.getByTestId('group-chat-correction'))
      fireEvent.click(screen.getByTestId('group-redirect-option'))
    }
    const input = screen.getByRole('textbox')
    fireEvent.change(input, {target:{value:'当前进度是？'}})
    fireEvent.keyDown(input, {key:'Enter', shiftKey:true})
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, {key:'Enter'})
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, {key:'Enter', keyCode:229})
    expect(request).not.toHaveBeenCalled()
    fireEvent.keyDown(input, {key:'Enter'})
    fireEvent.keyDown(input, {key:'Enter', repeat:true})
    await waitFor(() => expect(input).toHaveValue(''))
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('group/consult/ask',expect.objectContaining({
      question:'当前进度是？', meetingFollowUp:!paused
    }),expect.anything())
  })

  it('replaces the running goal immediately on an explicit Kaggle correction', async () => {
    const request = vi.fn(async () => ({room}))
    render(<GroupCorrectionBox client={gateway(request)} room={room} writable refresh={vi.fn()} />)
    const input = screen.getByRole('textbox')
    const value = '搞错了，应该是搜索整理下kaggle上的有趣的比较新的比赛。'
    fireEvent.change(input, {target:{value}})
    fireEvent.keyDown(input, {key:'Enter'})
    await waitFor(() => expect(input).toHaveValue(''))
    expect(request.mock.calls.map(([method]) => method)).toEqual(['group/charter/update'])
    expect(request.mock.calls[0][1].charter.corrections.at(-1)).toBe(value)
    expect(screen.getByRole('status')).toHaveTextContent('New direction received')
  })

  it('adds files to the charter without inventing a correction', () => {
    expect(correctionCharter(room, '', ['group-attachments/x.md', 'docs/plan.md'])).toEqual({
      topic: 'Storage',
      goal: '',
      background: '',
      attachments: ['docs/plan.md', 'group-attachments/x.md'],
      corrections: ['Keep a rollback path'],
    })
  })

  it('lets a user consult a member before sending a separate answer to the waiting host', async () => {
    const request = vi.fn(async () => ({room, messageSequence: 8}))
    const member = {...room.members[0], profile:{...room.members[0].profile, displayName:'Riley'}}
    render(<GroupCorrectionBox client={gateway(request)} room={{...room, members:[member]}} writable answering refresh={vi.fn()} />)
    const box = screen.getByRole('textbox')
    fireEvent.change(box, {target:{value:'@Riley Which option is cheaper?'}})
    fireEvent.keyDown(box, {key:'Enter'})
    await waitFor(() => expect(request).toHaveBeenCalledWith('group/consult/ask',expect.objectContaining({
      targets:[member.profile.memberId],meetingFollowUp:false,
    }),expect.anything()))
    await waitFor(() => expect(box).toHaveValue(''))
    fireEvent.change(box, {target:{value:'Choose option B'}})
    fireEvent.keyDown(box, {key:'Enter'})
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(request.mock.calls[1]).toEqual(['group/message/send', expect.objectContaining({content:'Choose option B'}), expect.anything()])
  })

  it('submits the selected inline mention as a public message with its member identity', async () => {
    const request = vi.fn(async () => ({room, messageSequence: 8}))
    const member = {...room.members[0], profile:{...room.members[0].profile, displayName:'Riley'}}
    render(<GroupCorrectionBox client={gateway(request)} room={{...room,members:[member]}} writable refresh={vi.fn()}/>)
    const input = screen.getByRole('textbox')
    fireEvent.change(input,{target:{value:'@'}})
    expect(screen.getByRole('option',{name:'@Riley'})).toBeVisible()
    fireEvent.keyDown(input,{key:'Enter'})
    expect(request).not.toHaveBeenCalled()
    expect(input).toHaveValue('@Riley ')
    fireEvent.change(input,{target:{value:'@Riley Please check.'}})
    fireEvent.click(screen.getByRole('button',{name:'Send message'}))
    await waitFor(()=>expect(request).toHaveBeenCalledWith('group/consult/ask',expect.objectContaining({
      question:'@Riley Please check.',targets:[member.profile.memberId],meetingFollowUp:true
    }),expect.anything()))
  })

  it('sends attached files alone, or together with a correction, as one charter update', async () => {
    const request = vi.fn(async () => ({ room: { ...room, lastSequence: 8 } }))
    const uploader = vi.fn(async (file: File) => `group-attachments/tag-${file.name}`)
    const refresh = vi.fn()
    render(
      <GroupAttachmentUploaderProvider value={uploader}>
        <GroupCorrectionBox client={gateway(request)} room={room} writable refresh={refresh} />
      </GroupAttachmentUploaderProvider>
    )
    const submit = screen.getByRole('button', { name: 'Send message' })
    expect(submit).toBeDisabled()
    fireEvent.drop(screen.getByTestId('group-chat-correction'), {
      dataTransfer: { types: ['Files'], files: [new File(['n'], 'numbers.csv')] },
    })
    await waitFor(() => expect(submit).toBeEnabled())
    fireEvent.click(submit)
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(request).toHaveBeenCalledWith(
      'group/charter/update',
      {
        roomId: room.roomId,
        expectedSequence: 7,
        charter: {
          topic: 'Storage',
          goal: '',
          background: '',
          attachments: ['docs/plan.md', 'group-attachments/tag-numbers.csv'],
          corrections: ['Keep a rollback path'],
        },
      },
      expect.anything()
    )
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Files to send' })).toBeNull())
  })
})
