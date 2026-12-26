import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupChatControlResult } from '../../../../shared/generated/contracts'
import { GroupQuestionDialog } from './GroupQuestionDialog'
import { readUserQuestion } from './groupUserQuestion'

it.each(['reply', 'skip'])('settles an opening question in place: %s', async action => {
  const {room} = fixtures.GroupChatControlResult[0].value as unknown as GroupChatControlResult
  const request = vi.fn(async () => ({room, messageSequence:19}))
  const client = {connect:vi.fn(), supportsExperimental:() => true, request} as unknown as GatewayClient
  render(<GroupQuestionDialog opening client={client} room={{...room,phase:'proposing'}} sequence={16}
    text="点击哪个按钮会出现问题？" writable refresh={vi.fn()} />)
  if (action === 'reply') {
    fireEvent.change(screen.getByTestId('request-user-input-custom-answer'), {target:{value:'点击保存后页面空白'}})
    fireEvent.click(screen.getByTestId('request-user-input-submit-button'))
  } else {
    fireEvent.click(screen.getByTestId('request-user-input-ignore-button'))
  }
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  expect(request.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({
    clientMessageId:'chair-reply-16', roomId:room.roomId, interrupt:false,
  })]))
})

it('extracts clickable alternatives when the chair puts the question after its sources or choices', () => {
  const options = 'A. **已核实纪录**\n\nB. **理论估计**'
  for (const text of [
    '来源 https://example.org/?id=3\n所以先请你选一个口径：\n' + options + '\n你选哪一项？',
    '两种口径如下。\n' + options + '\n你选哪一项？确认后我再查。',
  ]) {
    expect(readUserQuestion(text)?.options.map(option => option.label)).toEqual(['已核实纪录','理论估计'])
  }
})

it('preserves a pending question when deferred and sends the selected scope exactly once', async () => {
  const {room} = fixtures.GroupChatControlResult[0].value as unknown as GroupChatControlResult
  const request = vi.fn(async () => ({room, messageSequence:room.lastSequence + 1}))
  const client = {connect:vi.fn(), supportsExperimental:() => true, request} as unknown as GatewayClient
  render(<GroupQuestionDialog client={client} room={room} sequence={7} writable refresh={vi.fn()}
    text={'要查哪种口径？\nA. 已核实的纪录\nB. 理论上限'} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button'))
  fireEvent.click(screen.getByTestId('group-chair-question-close'))
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button'))
  fireEvent.click(screen.getByTestId('request-user-input-option-answer-0'))
  const submit = screen.getByTestId('request-user-input-submit-button')
  fireEvent.click(submit)
  fireEvent.click(submit)
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  expect(request.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({
    content:'已核实的纪录', interrupt:false, mentions:[], roomId:room.roomId,
  })]))
})

it('keeps a typed answer across room updates and skips the exact unanswered question', async () => {
  const {room} = fixtures.GroupChatControlResult[0].value as unknown as GroupChatControlResult
  const request = vi.fn(async () => ({room}))
  const client = {connect:vi.fn(), supportsExperimental:() => true, request} as unknown as GatewayClient
  const props = {client,room,sequence:7,writable:true,refresh:vi.fn(),text:'希望采用哪种口径？'}
  const view = render(<GroupQuestionDialog {...props} />)
  fireEvent.click(screen.getByRole('button'))
  const input = screen.getByTestId('request-user-input-custom-answer')
  input.focus()
  fireEvent.change(input, {target:{value:'保留两种口径'}})
  view.rerender(<GroupQuestionDialog {...props} room={{...room,lastSequence:17}} />)
  expect(input).toHaveFocus()
  expect(input).toHaveValue('保留两种口径')
  fireEvent.click(screen.getByTestId('request-user-input-ignore-button'))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  expect(request.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({messageSequence:7,expectedSequence:17})]))
})
