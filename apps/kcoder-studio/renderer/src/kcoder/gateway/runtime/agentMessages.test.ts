import { expect, test, vi } from 'vitest'
import { requestAgentMessages } from './agentMessages'
import type { GatewayRuntimeCore } from './core'

test('the desktop adapter requires final capability and preserves the original message on the owning connection', async () => {
  const task = { threadId: 'source', serverId: 'fixture', workspacePath: '/owned' }
  const server = { id: task.serverId, transport: 'local' }
  const supported = new Set(['crossSessionMessagesV1', 'peerAgentMessagesV1'])
  const send = vi.fn()
  const client = {
    diagnosticConnection: { connectionId: 'held' },
    supportsExperimental: (feature: string) => supported.has(feature),
    requestOnConnection: send,
  }
  const runtime = {
    tasks: new Map([['owned', task]]), clientByTask: new Map([['owned', client]]),
    appServerDisconnectedClients: new Set(), resolveTaskId: (id: string) => id,
    taskConnection: async () => ({ taskId: 'owned', task, server, client }),
    assertCommandTarget: async () => {},
  } as unknown as GatewayRuntimeCore
  const message = { targetThreadId: 'peer', clientMessageId: 'cid', mode: 'enqueue_only', response: 'final', text: 'question' }
  const invoke = () => requestAgentMessages(runtime, { taskId: 'owned', operation: 'send', message })
  await expect(invoke()).rejects.toThrow('agent_messages_update_required')
  expect(send).not.toHaveBeenCalled()
  supported.add('crossSessionMessageFinalResponseV1')
  const receipt = { messageId: 'message', clientMessageId: 'cid', targetThreadId: 'peer', revision: 1, status: 'queued' }
  send.mockResolvedValueOnce(receipt)
  await expect(invoke()).rejects.toThrow('agent_messages_receipt_mismatch')
  const accepted = { ...receipt, response: { status: 'pending' } }
  send.mockResolvedValueOnce(accepted)
  await expect(invoke()).resolves.toEqual(accepted)
  expect(send).toHaveBeenLastCalledWith('held', 'thread/agentMessage/send', { sourceThreadId: 'source', message })
})
