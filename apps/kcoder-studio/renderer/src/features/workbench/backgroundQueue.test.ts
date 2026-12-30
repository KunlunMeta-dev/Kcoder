import { beforeEach, expect, test, vi } from 'vitest'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import {
  advanceBackgroundQueue, attachQueueOwner, observeBackgroundInput, rememberQueuedInput,
} from './backgroundQueue'
import {
  cacheRuntimeConversationQueuedMessages as write,
  cacheRuntimeConversationQueuePaused as pause,
  clearRuntimeConversationCacheForTests,
  getRuntimeConversationQueuedMessages as read,
  runtimeConversationKey,
} from './runtimeConversationCache'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'

const address = { deviceId: 'queue-device', taskId: 'task', threadId: 'source', workspacePath: '/a' }
const store = { getTask: () => ({ continuable: true, derived: { isBusy: false } }) } as unknown as RuntimeTaskLifecycleStore
function row(id: string): RuntimePaneQueuedMessage {
  const item: RuntimePaneQueuedMessage = {
    ownerKey: runtimeConversationKey(address), content: 'follow up', modelId: 'original',
    createdAt: '2026-12-23T00:00:00Z', id, status: 'queued',
  }
  rememberQueuedInput(address, item)
  return item
}
beforeEach(() => clearRuntimeConversationCacheForTests())

test('settles only the matching turn, keeps the same owner and id, and advances once per completion', async () => {
  write(address, [{ ...row('start'), status: 'running', turnId: 't0' }, row('first'), row('second')])
  const sent: string[] = []
  const send: Parameters<typeof advanceBackgroundQueue>[3] = async (request, options) => {
    expect(request).toMatchObject({ address, modelId: 'original', message: 'follow up' })
    sent.push(request.clientMessageId!)
    options.onAccepted?.('t' + sent.length)
    return true
  }
  await advanceBackgroundQueue(address, 'other-turn', store, send)
  expect(sent).toEqual([])
  await Promise.all([advanceBackgroundQueue(address, 't0', store, send), advanceBackgroundQueue(address, 't0', store, send)])
  expect(sent).toEqual(['first'])
  await advanceBackgroundQueue(address, 't1', store, send)
  expect(sent).toEqual(['first', 'second'])
  await advanceBackgroundQueue(address, 't2', store, send)
  expect(read(address)).toEqual([])
})

test('a paused queue, a mounted pane, a restored draft and a different owner do not auto-submit', async () => {
  const send = vi.fn().mockResolvedValue(true)
  const item = row('first')
  write(address, [item])
  pause(address, true)
  await advanceBackgroundQueue(address, 't0', store, send)
  pause(address, false)
  const close = attachQueueOwner(address, vi.fn())
  await advanceBackgroundQueue(address, 't0', store, send)
  close()
  await advanceBackgroundQueue({ ...address, threadId: 'other' }, 't0', store, send)
  await advanceBackgroundQueue({ ...address, workspacePath: '/b' }, 't0', store, send)
  write(address, [{ ...item }])
  await advanceBackgroundQueue(address, 't0', store, send)
  write(address, [item])
  notifyAccountContextChange(address.deviceId)
  await advanceBackgroundQueue(address, 't0', store, send)
  expect(send).not.toHaveBeenCalled()
})

test('lost responses wait for receipts without replay, and a late failure cannot undo an observed receipt', async () => {
  const request = vi.fn().mockRejectedValue(new Error('lost'))
  write(address, [row('first'), row('second')])
  await advanceBackgroundQueue(address, 't0', store, request)
  await advanceBackgroundQueue(address, 't0', store, request)
  expect(request).toHaveBeenCalledOnce()
  expect(read(address)[0].status).toBe('unknown')
  observeBackgroundInput(address, 'first', { status: 'running', turnId: 't1' })
  await advanceBackgroundQueue(address, 't1', store, async () => {
    observeBackgroundInput(address, 'second', { status: 'running', turnId: 't2' })
    return false
  })
  expect(read(address)).toMatchObject([{ id: 'second', status: 'running', turnId: 't2' }])
})
