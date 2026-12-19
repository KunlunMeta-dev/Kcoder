import { reduceWorkbenchMessages } from '@wegent/chat-core'
import type { ProcessingBlock, WorkbenchMessage } from '@/types/workbench'
import { reconcileRuntimeConversationMessages } from './pane/paneMessageReducer'

/** Synthetic timeline. A history refresh lands between two completed tool calls. */
export function activeToolHistory() {
  const start = Date.parse('2025-01-01T00:00:00Z')
  const stream = 'sample-turn'
  const cursor = 'sample-thread:history:1'
  const turn = { turnId: stream, attemptId: stream, createdAt: new Date(start).toISOString() }
  const thought = (id: string, at: number, subtaskId = stream): ProcessingBlock => ({
    id, subtaskId, type: 'thinking', content: '检查配置', status: 'done', createdAt: start + at,
  })
  const tool = (id: string, at: number, subtaskId = stream): ProcessingBlock => ({
    id, subtaskId, type: 'tool', toolName: 'read', status: 'done',
    createdAt: start + at, completedAt: start + at + 5000,
  })
  const input: WorkbenchMessage = { ...turn, id: 'input', role: 'user', status: 'done',
    content: '检查当前服务配置。', runtimeMessageIndex: 0 }
  const prefix = [thought('stream-thought', 1000), tool('call-one', 1000)]
  const live: WorkbenchMessage = { ...turn, role: 'assistant', status: 'streaming', content: '',
    id: 'live', subtaskId: stream, blocks: prefix }
  const stored: WorkbenchMessage = { ...turn, role: 'assistant', status: 'done', content: '',
    id: 'stored', subtaskId: cursor, runtimeMessageIndex: 1,
    blocks: [thought('native-thought', 1000, cursor), tool('call-one', 1000, cursor)] }
  const restored = reconcileRuntimeConversationMessages([input, stored], [input, live], true)
  const finalText = '检查完成，两项配置均已核对。'
  const finished = reduceWorkbenchMessages(restored, {
    type: 'assistant_done', turnId: stream, attemptId: stream, subtaskId: stream,
    content: finalText, occurredAtMs: start + 15000,
    blocks: [...prefix, thought('next', 8000), tool('call-two', 8000), thought('finish', 15000)],
  })
  return { input, restored, finished, finalText }
}
