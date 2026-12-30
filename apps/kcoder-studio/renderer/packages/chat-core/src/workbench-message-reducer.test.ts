import { describe, expect, test, vi } from 'vitest'
import {
  normalizeWorkbenchBlockStatus,
  decodeWorkbenchBlockStatus,
  reduceWorkbenchMessages,
  type WorkbenchMessage,
} from './index'

describe('reduceWorkbenchMessages', () => {
  test('a repeated legacy failure event stays with the latest input when the subtask ID is reused', () => {
    const answer: WorkbenchMessage = { id: 'old-answer', role: 'assistant', status: 'done',
      subtaskId: 'reused', content: 'previous answer', createdAt: '2026-01-01T00:00:00Z' }
    const input: WorkbenchMessage = { id: 'new-input', role: 'user', status: 'done',
      content: 'new question', createdAt: '2026-01-01T00:00:01Z' }
    const error = { type: 'assistant_error' as const, subtaskId: 'reused', error: 'failure' }
    const failed = reduceWorkbenchMessages([answer, input], error)
    const replayed = reduceWorkbenchMessages(failed, error)
    expect(replayed).toHaveLength(3)
    expect(replayed[0]).toEqual(answer)
    expect(replayed[2]).toMatchObject({ id: failed[2].id, role: 'assistant', status: 'failed' })
  })

  test('an incoming peer message does not rewrite an unknown earlier outcome', () => {
    const earlier: WorkbenchMessage = { id: 'unknown', role: 'assistant', status: 'unknown',
      subtaskId: 'attempt', turnId: 'turn', content: 'prior result', createdAt: '2026-01-01T00:00:00Z' }
    const peer: WorkbenchMessage = { id: 'peer', role: 'system', status: 'done',
      content: 'new peer input', createdAt: '2026-01-01T00:00:01Z' }
    const messages = reduceWorkbenchMessages([earlier], { type: 'peer_added', subtaskId: 'attempt', message: peer })
    expect(messages).toEqual([earlier, peer])
  })
  test('keeps a hydrated screenshot when a compact terminal receipt is replayed', () => {
    const output = {
      output: 'Screen state',
      images: [{ mimeType: 'image/png', data: 'YWJj' }],
      imagesOmitted: false,
    }
    const history = reduceWorkbenchMessages([], {
      type: 'block_created',
      subtaskId: 'history',
      block: {
        id: 'screenshot',
        subtaskId: 'history',
        type: 'tool',
        toolName: 'mcp__kcoder_computer_use__Screenshot',
        status: 'done',
        toolOutput: output,
        createdAt: 1,
      },
    })
    const replayed = reduceWorkbenchMessages(history, {
      type: 'block_updated',
      subtaskId: 'resumed-stream',
      blockId: 'screenshot',
      updates: {
        status: 'done',
        toolOutput: { output: 'Screen state', images: [], imagesOmitted: true },
      },
    })
    expect(replayed[0].blocks?.[0]).toMatchObject({ status: 'done', toolOutput: output })
  })

  test('keeps only a preview window for very long assistant content', () => {
    const longPrefix = 'a'.repeat(200_010)
    const state = reduceWorkbenchMessages([], {
      type: 'assistant_chunk',
      subtaskId: 'long-text',
      content: `${longPrefix}tail`,
    })

    expect(state[0].content.length).toBe(200_000)
    expect(state[0].content.endsWith('tail')).toBe(true)
    expect(state[0]).toMatchObject({
      contentTruncated: true,
      contentOriginalChars: 200_014,
      contentLoadRef: {
        messageId: 'assistant-long-text',
        subtaskId: 'long-text',
        kind: 'message_content',
      },
    })
  })

  test('does not restore full long assistant content on done', () => {
    const done = reduceWorkbenchMessages([], {
      type: 'assistant_done',
      subtaskId: 'done-long-text',
      content: `${'b'.repeat(200_010)}final`,
    })

    expect(done[0].content.length).toBe(200_000)
    expect(done[0].content.endsWith('final')).toBe(true)
    expect(done[0].contentTruncated).toBe(true)
  })

  test('clears stale stream truncation metadata when done supplies short content', () => {
    const streamed = reduceWorkbenchMessages([], {
      type: 'assistant_chunk',
      subtaskId: 'short-final-content',
      content: 'partial response',
      offset: 20_000,
    })

    expect(streamed[0]).toMatchObject({
      content: 'partial response',
      contentTruncated: undefined,
      contentOriginalChars: undefined,
      contentLoadRef: undefined,
    })

    const done = reduceWorkbenchMessages(streamed, {
      type: 'assistant_done',
      subtaskId: 'short-final-content',
      content: 'final response',
    })

    expect(done[0]).toMatchObject({
      content: 'final response',
      contentTruncated: undefined,
      contentOriginalChars: undefined,
      contentLoadRef: undefined,
    })
  })

  test('keeps growing assistant original length after content is unloaded', () => {
    const truncated = reduceWorkbenchMessages([], {
      type: 'assistant_chunk',
      subtaskId: 'growing-long-text',
      content: `${'a'.repeat(200_010)}tail`,
      offset: 0,
    })
    const next = reduceWorkbenchMessages(truncated, {
      type: 'assistant_chunk',
      subtaskId: 'growing-long-text',
      content: 'next',
      offset: 200_014,
    })

    expect(next[0].content.length).toBe(200_000)
    expect(next[0].content.endsWith('tailnext')).toBe(true)
    expect(next[0].contentOriginalChars).toBe(200_018)
  })

  test('keeps only a preview window for very long tool output', () => {
    const state = reduceWorkbenchMessages(
      reduceWorkbenchMessages([], {
        type: 'block_created',
        subtaskId: '9',
        block: {
          id: 'call_1',
          subtaskId: '9',
          type: 'tool',
          toolName: 'bash',
          status: 'pending',
          createdAt: 1770000000000,
        },
      }),
      {
        type: 'block_updated',
        subtaskId: '9',
        blockId: 'call_1',
        updates: {
          status: 'streaming',
          toolOutputDelta: `${'x'.repeat(120_010)}tail`,
        },
      }
    )

    expect(state[0].blocks?.[0]).toMatchObject({
      id: 'call_1',
      type: 'tool',
      toolOutputTruncated: true,
      toolOutputOriginalChars: 120_014,
      toolOutputLoadRef: {
        subtaskId: '9',
        blockId: 'call_1',
        kind: 'tool_output',
      },
    })
    const output = state[0].blocks?.[0]?.type === 'tool' ? state[0].blocks[0].toolOutput : ''
    expect(typeof output).toBe('string')
    expect((output as string).length).toBe(64 * 1024)
    expect((output as string).endsWith('tail')).toBe(true)
  })

  test('keeps growing tool output original length after output is unloaded', () => {
    const truncated = reduceWorkbenchMessages(
      reduceWorkbenchMessages([], {
        type: 'block_created',
        subtaskId: '9',
        block: {
          id: 'call_1',
          subtaskId: '9',
          type: 'tool',
          toolName: 'bash',
          status: 'pending',
          createdAt: 1770000000000,
        },
      }),
      {
        type: 'block_updated',
        subtaskId: '9',
        blockId: 'call_1',
        updates: {
          status: 'streaming',
          toolOutputDelta: `${'x'.repeat(120_010)}tail`,
        },
      }
    )

    const next = reduceWorkbenchMessages(truncated, {
      type: 'block_updated',
      subtaskId: '9',
      blockId: 'call_1',
      updates: {
        status: 'streaming',
        toolOutputDelta: 'next',
      },
    })

    const block = next[0].blocks?.[0]
    expect(block?.type).toBe('tool')
    if (block?.type !== 'tool') return
    expect(block.toolOutputOriginalChars).toBe(120_018)
    expect(String(block.toolOutput).length).toBe(64 * 1024)
    expect(String(block.toolOutput).endsWith('tailnext')).toBe(true)
  })

  test('adds user message and streams assistant chunks into one message', () => {
    const initial: WorkbenchMessage[] = []
    const withUser = reduceWorkbenchMessages(initial, {
      type: 'user_added',
      message: {
        id: 'local-1',
        role: 'user',
        content: 'hello',
        status: 'done',
        createdAt: '2026-05-25T00:00:00.000Z',
      },
    })
    const withStart = reduceWorkbenchMessages(withUser, {
      type: 'assistant_started',
      taskId: '1',
      subtaskId: '9',
      shellType: 'ClaudeCode',
    })
    const withChunk = reduceWorkbenchMessages(withStart, {
      type: 'assistant_chunk',
      subtaskId: '9',
      content: 'hi',
    })

    expect(withChunk).toHaveLength(2)
    expect(withChunk[1]).toMatchObject({
      id: 'assistant-9',
      role: 'assistant',
      content: 'hi',
      status: 'streaming',
      shellType: 'ClaudeCode',
    })
  })

  test('retains started turn and attempt identity to reject another attempt tool update', () => {
    const started = reduceWorkbenchMessages([], {
      type: 'assistant_started',
      messageId: 'message-1',
      taskId: 'task-1',
      subtaskId: 'attempt-1',
      turnId: 'turn-1',
      attemptId: 'attempt-1',
    })
    expect(started[0]).toMatchObject({ turnId: 'turn-1', attemptId: 'attempt-1' })
    const withBlock = reduceWorkbenchMessages(started, {
      type: 'block_created',
      messageId: 'message-1',
      subtaskId: 'attempt-1',
      block: {
        id: 'call-1',
        subtaskId: 'attempt-1',
        type: 'tool',
        toolName: 'read',
        status: 'pending',
        createdAt: 1,
      },
    })
    const late = reduceWorkbenchMessages(withBlock, {
      type: 'block_updated',
      messageId: 'message-1',
      subtaskId: 'attempt-1',
      turnId: 'turn-1',
      attemptId: 'attempt-2',
      blockId: 'call-1',
      updates: { status: 'done' },
    })
    expect(late[0]).toEqual(withBlock[0])
    expect(late[0].blocks?.[0].status).toBe('pending')
  })

  test('fills started identity on an existing row and retains it on a legacy duplicate', () => {
    const initial = reduceWorkbenchMessages([], {
      type: 'assistant_started',
      messageId: 'message-1',
      subtaskId: 'attempt-1',
    })
    const identified = reduceWorkbenchMessages(initial, {
      type: 'assistant_started',
      messageId: 'message-1',
      subtaskId: 'attempt-1',
      turnId: 'turn-1',
      attemptId: 'attempt-1',
    })
    const duplicate = reduceWorkbenchMessages(identified, {
      type: 'assistant_started',
      messageId: 'message-1',
      subtaskId: 'attempt-1',
    })
    expect(duplicate).toHaveLength(1)
    expect(duplicate[0]).toMatchObject({ turnId: 'turn-1', attemptId: 'attempt-1' })
  })

  test('merges a late live completion into the persisted message for the same turn', () => {
    const persisted: WorkbenchMessage[] = [
      {
        id: 'persisted-assistant',
        role: 'assistant',
        subtaskId: 'thread-1:history:1',
        turnId: 'turn-1',
        content: 'Complete response',
        status: 'done',
        createdAt: '2026-05-25T00:00:00.000Z',
      },
    ]

    const completed = reduceWorkbenchMessages(persisted, {
      type: 'assistant_done',
      subtaskId: 'turn-1',
      turnId: 'turn-1',
      content: 'Complete response',
    })

    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({
      id: 'persisted-assistant',
      subtaskId: 'thread-1:history:1',
      turnId: 'turn-1',
      content: 'Complete response',
      status: 'done',
    })
  })

  test('only updates the last persisted assistant when a turn contains multiple messages', () => {
    const persisted: WorkbenchMessage[] = [
      {
        id: 'persisted-assistant-1',
        role: 'assistant',
        subtaskId: 'thread-1:history:1',
        turnId: 'turn-1',
        content: 'First response segment',
        status: 'done',
        createdAt: '2026-05-25T00:00:00.000Z',
      },
      {
        id: 'persisted-assistant-2',
        role: 'assistant',
        subtaskId: 'thread-1:history:2',
        turnId: 'turn-1',
        content: 'Second response segment',
        status: 'done',
        createdAt: '2026-05-25T00:00:01.000Z',
      },
    ]

    const completed = reduceWorkbenchMessages(persisted, {
      type: 'assistant_done',
      subtaskId: 'turn-1',
      turnId: 'turn-1',
      content: 'Authoritative final segment',
    })

    expect(completed).toHaveLength(2)
    expect(completed[0]?.content).toBe('First response segment')
    expect(completed[1]).toMatchObject({
      id: 'persisted-assistant-2',
      content: 'Authoritative final segment',
      turnId: 'turn-1',
    })
  })

  test('keeps repeated optimistic user message delivery idempotent', () => {
    const message: WorkbenchMessage = {
      id: 'runtime-local-pane-1',
      role: 'user',
      content: 'inspect the latest screenshot',
      status: 'done',
      createdAt: '2026-05-25T00:00:00.000Z',
    }

    const optimistic = reduceWorkbenchMessages([], {
      type: 'user_added',
      message,
    })
    const reconciled = reduceWorkbenchMessages(optimistic, {
      type: 'user_added',
      message: {
        ...message,
        subtaskId: 'runtime-worktree-0',
      },
    })

    expect(reconciled).toHaveLength(1)
    expect(reconciled[0]).toMatchObject({
      id: 'runtime-local-pane-1',
      content: 'inspect the latest screenshot',
      subtaskId: 'runtime-worktree-0',
    })
  })

  test('uses chunk offsets to ignore duplicate assistant chunks', () => {
    const started = reduceWorkbenchMessages([], {
      type: 'assistant_started',
      subtaskId: '9',
    })
    const withHello = reduceWorkbenchMessages(started, {
      type: 'assistant_chunk',
      subtaskId: '9',
      content: '你好',
      offset: 0,
    })
    const duplicated = reduceWorkbenchMessages(withHello, {
      type: 'assistant_chunk',
      subtaskId: '9',
      content: '你好',
      offset: 0,
    })
    const completed = reduceWorkbenchMessages(duplicated, {
      type: 'assistant_chunk',
      subtaskId: '9',
      content: '，世界',
      offset: 2,
    })

    expect(completed[0]).toMatchObject({
      role: 'assistant',
      content: '你好，世界',
      status: 'streaming',
    })
  })

  test('uses chunk offsets to append only uncovered overlap suffixes', () => {
    const started = reduceWorkbenchMessages([], {
      type: 'assistant_started',
      subtaskId: '10',
    })
    const withPrefix = reduceWorkbenchMessages(started, {
      type: 'assistant_chunk',
      subtaskId: '10',
      content: 'abcdef',
      offset: 0,
    })
    const overlapped = reduceWorkbenchMessages(withPrefix, {
      type: 'assistant_chunk',
      subtaskId: '10',
      content: 'defghi',
      offset: 3,
    })

    expect(overlapped[0]).toMatchObject({
      role: 'assistant',
      content: 'abcdefghi',
      status: 'streaming',
    })
  })

  test('tracks chunk offsets when a chunk creates the assistant message', () => {
    const withHello = reduceWorkbenchMessages([], {
      type: 'assistant_chunk',
      subtaskId: '11',
      content: 'hello',
      offset: 0,
    })
    const duplicated = reduceWorkbenchMessages(withHello, {
      type: 'assistant_chunk',
      subtaskId: '11',
      content: 'hello',
      offset: 0,
    })

    expect(duplicated[0]).toMatchObject({
      role: 'assistant',
      content: 'hello',
      status: 'streaming',
    })
  })

  test('late assistant stream creates an assistant message when a user message has the same subtask id', () => {
    const state: WorkbenchMessage[] = [
      {
        id: 'user-9',
        role: 'user',
        subtaskId: '9',
        content: 'hello',
        status: 'done',
        createdAt: '2026-05-25T00:00:00.000Z',
      },
    ]

    const withTool = reduceWorkbenchMessages(state, {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call_1',
        subtaskId: '9',
        type: 'tool',
        toolName: 'bash',
        status: 'pending',
        createdAt: 1770000000000,
      },
    })
    const withChunk = reduceWorkbenchMessages(withTool, {
      type: 'assistant_chunk',
      subtaskId: '9',
      content: 'Hi',
    })
    const done = reduceWorkbenchMessages(withChunk, {
      type: 'assistant_done',
      subtaskId: '9',
      turnId: 'turn-9',
      content: 'Hi',
    })

    expect(done).toHaveLength(2)
    expect(done[0]).toMatchObject({
      role: 'user',
      content: 'hello',
      status: 'done',
    })
    expect(done[1]).toMatchObject({
      role: 'assistant',
      turnId: 'turn-9',
      content: 'Hi',
      status: 'done',
      blocks: [{ type: 'tool', toolName: 'bash', status: 'done' }],
    })
  })

  test('ignores late chunks after an assistant message is done', () => {
    const streaming = reduceWorkbenchMessages([], {
      type: 'assistant_chunk',
      subtaskId: '9',
      content: 'Done.',
    })
    const done = reduceWorkbenchMessages(streaming, {
      type: 'assistant_done',
      subtaskId: '9',
      content: 'Done.',
    })
    const afterLateChunk = reduceWorkbenchMessages(done, {
      type: 'assistant_chunk',
      subtaskId: '9',
      content: 'Done.',
    })

    expect(afterLateChunk).toHaveLength(1)
    expect(afterLateChunk[0]).toMatchObject({
      role: 'assistant',
      subtaskId: '9',
      content: 'Done.',
      status: 'done',
    })
  })

  test('ends reasoning on the first text chunk without settling concurrent tools or usage-only chunks', () => {
    const startedAt = 1770000000000
    let messages = reduceWorkbenchMessages([], { type: 'assistant_chunk', subtaskId: 'phase',
      content: '', reasoningChunk: 'Checking the request.', occurredAtMs: startedAt })
    messages = reduceWorkbenchMessages(messages, { type: 'assistant_chunk', subtaskId: 'phase',
      content: '', occurredAtMs: startedAt + 1000 })
    expect(messages[0].blocks?.[0].status).toBe('streaming')
    messages = reduceWorkbenchMessages(messages, { type: 'assistant_chunk', subtaskId: 'phase',
      content: 'I will run a check.', occurredAtMs: startedAt + 2000 })
    expect(messages[0].blocks?.[0]).toMatchObject({ type: 'thinking', status: 'done',
      completedAt: startedAt + 2000 })
    messages = reduceWorkbenchMessages(messages, { type: 'block_created', subtaskId: 'phase',
      block: { id: 'parallel-tool', subtaskId: 'phase', type: 'tool', toolName: 'bash',
        status: 'pending', createdAt: startedAt + 3000 } })
    messages = reduceWorkbenchMessages(messages, { type: 'assistant_chunk', subtaskId: 'phase',
      content: '', reasoningChunk: 'A second check.', occurredAtMs: startedAt + 4000 })
    expect(messages[0].blocks?.at(-1)).toMatchObject({ type: 'thinking', status: 'streaming' })
    messages = reduceWorkbenchMessages(messages, { type: 'assistant_chunk', subtaskId: 'phase',
      content: 'The tool is still running.', occurredAtMs: startedAt + 5000 })
    expect(messages[0].blocks?.at(-1)).toMatchObject({ type: 'thinking', status: 'done',
      completedAt: startedAt + 5000 })
    expect(messages[0].blocks?.find(block => block.id === 'parallel-tool')?.status).toBe('pending')
  })

  test('finalizes thinking blocks when a tool block is created', () => {
    const state = reduceWorkbenchMessages(
      reduceWorkbenchMessages([], {
        type: 'assistant_started',
        taskId: '1',
        subtaskId: '9',
      }),
      {
        type: 'assistant_chunk',
        subtaskId: '9',
        content: '',
        reasoningChunk: 'Running a command',
      }
    )

    const withTool = reduceWorkbenchMessages(state, {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call_1',
        subtaskId: '9',
        type: 'tool',
        toolName: 'bash',
        toolInput: { command: 'pwd' },
        status: 'pending',
        createdAt: 1770000000000,
      },
    })

    expect(withTool[0].blocks).toMatchObject([
      { type: 'thinking', status: 'done' },
      { type: 'tool', toolName: 'bash', status: 'pending' },
    ])
  })

  test('orders tool blocks by creation time when create events arrive out of order', () => {
    const withLaterTool = reduceWorkbenchMessages([], {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call-later',
        subtaskId: '9',
        type: 'tool',
        toolName: 'bash',
        toolInput: { command: 'second' },
        status: 'pending',
        createdAt: 1770000002000,
      },
    })
    const withEarlierTool = reduceWorkbenchMessages(withLaterTool, {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call-earlier',
        subtaskId: '9',
        type: 'tool',
        toolName: 'bash',
        toolInput: { command: 'first' },
        status: 'pending',
        createdAt: 1770000001000,
      },
    })

    expect(withEarlierTool[0].blocks?.map(block => block.id)).toEqual([
      'call-earlier',
      'call-later',
    ])
  })

  test('keeps tool arrival order when creation times are equal', () => {
    const withFirstTool = reduceWorkbenchMessages([], {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call-first',
        subtaskId: '9',
        type: 'tool',
        toolName: 'bash',
        status: 'pending',
        createdAt: 1770000001000,
      },
    })
    const withSecondTool = reduceWorkbenchMessages(withFirstTool, {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call-second',
        subtaskId: '9',
        type: 'tool',
        toolName: 'bash',
        status: 'pending',
        createdAt: 1770000001000,
      },
    })

    expect(withSecondTool[0].blocks?.map(block => block.id)).toEqual(['call-first', 'call-second'])
  })

  test('orders completed response blocks by creation time', () => {
    const done = reduceWorkbenchMessages([], {
      type: 'assistant_done',
      subtaskId: '9',
      blocks: [
        {
          id: 'call-later',
          subtaskId: '9',
          type: 'tool',
          toolName: 'bash',
          status: 'done',
          createdAt: 1770000002000,
        },
        {
          id: 'call-earlier',
          subtaskId: '9',
          type: 'tool',
          toolName: 'bash',
          status: 'done',
          createdAt: 1770000001000,
        },
      ],
    })

    expect(done[0].blocks?.map(block => block.id)).toEqual(['call-earlier', 'call-later'])
  })

  test('moves streamed content into a text block before a tool block', () => {
    const state = reduceWorkbenchMessages(
      reduceWorkbenchMessages([], {
        type: 'assistant_started',
        taskId: '1',
        subtaskId: '9',
      }),
      {
        type: 'assistant_chunk',
        subtaskId: '9',
        content: 'Let me inspect the repository first.',
      }
    )

    const withTool = reduceWorkbenchMessages(state, {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call_1',
        subtaskId: '9',
        type: 'tool',
        toolName: 'bash',
        toolInput: { command: 'ls' },
        status: 'pending',
        createdAt: 1770000000000,
      },
    })

    expect(withTool[0].content).toBe('')
    expect(withTool[0].blocks).toMatchObject([
      {
        type: 'text',
        content: 'Let me inspect the repository first.',
        status: 'done',
      },
      { type: 'tool', toolName: 'bash', status: 'pending' },
    ])
  })

  test('resets the text offset after moving content before a tool block', () => {
    const firstPreamble = '找到了关键错误。看一下失败前后的上下文：'
    const secondPreamble = '本地分支落后于 main，CI 跑的提交是 `719f99694 fix(wework)`。'
    const withFirstPreamble = reduceWorkbenchMessages(
      reduceWorkbenchMessages([], {
        type: 'assistant_started',
        taskId: '1',
        subtaskId: '9',
      }),
      {
        type: 'assistant_chunk',
        subtaskId: '9',
        content: firstPreamble,
        offset: 0,
      }
    )

    const withTool = reduceWorkbenchMessages(withFirstPreamble, {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call_1',
        subtaskId: '9',
        type: 'tool',
        toolName: 'bash',
        toolInput: { command: 'grep error' },
        status: 'pending',
        createdAt: 1770000000000,
      },
    })
    const withSecondPreamble = reduceWorkbenchMessages(withTool, {
      type: 'assistant_chunk',
      subtaskId: '9',
      content: secondPreamble,
      offset: 0,
    })

    expect(withTool[0]).toMatchObject({
      content: '',
      streamTextOffset: undefined,
    })
    expect(withSecondPreamble[0].content).toBe(secondPreamble)
    expect(withSecondPreamble[0].blocks).toMatchObject([
      {
        type: 'text',
        content: firstPreamble,
        status: 'done',
      },
      { type: 'tool', toolName: 'bash', status: 'pending' },
    ])
  })

  test('finalizes incoming processing blocks on done', () => {
    const state = reduceWorkbenchMessages([], {
      type: 'assistant_started',
      taskId: '1',
      subtaskId: '9',
    })

    const done = reduceWorkbenchMessages(state, {
      type: 'assistant_done',
      subtaskId: '9',
      content: 'Final',
      blocks: [
        {
          id: 'thinking-real',
          subtaskId: '9',
          type: 'thinking',
          content: 'Drafting',
          status: 'streaming',
          createdAt: 1770000000000,
        },
        {
          id: 'call_1',
          subtaskId: '9',
          type: 'tool',
          toolName: 'bash',
          status: 'pending',
          createdAt: 1770000001000,
        },
        {
          id: 'text-real',
          subtaskId: '9',
          type: 'text',
          content: 'Final text',
          status: 'streaming',
          createdAt: 1770000002000,
        },
      ],
    })

    expect(done[0].blocks).toMatchObject([
      { id: 'thinking-real', type: 'thinking', status: 'done' },
      { id: 'call_1', type: 'tool', status: 'done' },
      { id: 'text-real', type: 'text', status: 'done' },
    ])
  })

  test('settles a streamed assistant message without replacing its content', () => {
    const state = reduceWorkbenchMessages(
      reduceWorkbenchMessages([], {
        type: 'assistant_started',
        taskId: '1',
        subtaskId: '9',
      }),
      {
        type: 'assistant_chunk',
        subtaskId: '9',
        content: 'streamed answer',
      }
    )

    const done = reduceWorkbenchMessages(state, {
      type: 'assistant_done',
      subtaskId: '9',
    })

    expect(done[0]).toMatchObject({
      content: 'streamed answer',
      status: 'done',
    })
  })

  test('a scoped old cancellation never cancels a newer assistant when history changed its identity', () => {
    const old: WorkbenchMessage = {
      id: 'history-old',
      role: 'assistant',
      content: 'old partial',
      status: 'done',
      turnId: 'turn-1',
      subtaskId: 'history:1',
      createdAt: '2026-09-23T00:00:00Z',
    }
    const running = reduceWorkbenchMessages([old], {
      type: 'assistant_started',
      subtaskId: 'turn-2',
    })
    const cancelled = reduceWorkbenchMessages(running, {
      type: 'assistant_cancelled',
      subtaskId: 'turn-1',
    })
    const continued = reduceWorkbenchMessages(cancelled, {
      type: 'assistant_chunk',
      subtaskId: 'turn-2',
      content: 'new partial',
      offset: 0,
    })
    expect(continued.find(message => message.subtaskId === 'turn-2')).toMatchObject({
      status: 'streaming',
      content: 'new partial',
    })
    expect(continued.find(message => message.id === 'history-old')).toMatchObject({
      runtimeStatus: 'cancelled',
      stoppedNotice: true,
    })
  })

  test('a scoped absent cancellation cannot fall back to every streaming assistant', () => {
    const running = reduceWorkbenchMessages([], { type: 'assistant_started', subtaskId: 'turn-2' })
    const cancelled = reduceWorkbenchMessages(running, {
      type: 'assistant_cancelled',
      messageId: 'old-no-longer-visible',
      subtaskId: 'turn-1',
    })
    expect(cancelled.find(message => message.subtaskId === 'turn-2')?.status).toBe('streaming')
    expect(cancelled.find(message => message.subtaskId === 'turn-1')?.stoppedNotice).toBe(true)
  })

  test('marks all streaming assistant messages cancelled when no subtask is specified', () => {
    const state = [
      {
        id: 'user-1',
        role: 'user' as const,
        content: 'stop',
        status: 'done' as const,
        createdAt: '2026-05-25T00:00:00.000Z',
      },
      {
        id: 'assistant-old',
        role: 'assistant' as const,
        content: 'persisted streaming',
        status: 'streaming' as const,
        createdAt: '2026-05-25T00:00:00.000Z',
      },
      {
        id: 'assistant-new',
        role: 'assistant' as const,
        content: '',
        status: 'streaming' as const,
        subtaskId: '9',
        createdAt: '2026-05-25T00:00:01.000Z',
      },
    ]

    const cancelled = reduceWorkbenchMessages(state, {
      type: 'assistant_cancelled',
    })

    expect(cancelled[0]).toMatchObject({ role: 'user', status: 'done' })
    expect(cancelled[1]).toMatchObject({
      status: 'done',
      runtimeStatus: 'cancelled',
      stoppedNotice: true,
    })
    expect(cancelled[2]).toMatchObject({
      status: 'done',
      runtimeStatus: 'cancelled',
      stoppedNotice: true,
    })
  })

  test('clears stale stream error when an active block update arrives after disconnect', () => {
    const state = reduceWorkbenchMessages(
      reduceWorkbenchMessages([], {
        type: 'assistant_started',
        taskId: '1',
        subtaskId: '9',
      }),
      {
        type: 'assistant_error',
        subtaskId: '9',
        error: 'Device disconnected',
        errorType: 'container_error',
      }
    )

    const withTool = reduceWorkbenchMessages(state, {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call_1',
        subtaskId: '9',
        type: 'tool',
        toolName: 'bash',
        status: 'pending',
        createdAt: 1770000000000,
      },
    })
    const resumed = reduceWorkbenchMessages(withTool, {
      type: 'block_updated',
      subtaskId: '9',
      blockId: 'call_1',
      updates: {
        status: 'streaming',
        toolOutput: 'still running',
      },
    })

    expect(resumed[0].status).toBe('streaming')
    expect(resumed[0].error).toBeUndefined()
    expect(resumed[0].errorType).toBeUndefined()
    expect(resumed[0].blocks).toMatchObject([
      {
        id: 'call_1',
        type: 'tool',
        status: 'streaming',
        toolOutput: 'still running',
      },
    ])
  })

  test('applies a late terminal tool update after the assistant message has settled', () => {
    const withTool = reduceWorkbenchMessages([], {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'call-agent-1',
        subtaskId: '9',
        type: 'tool',
        toolName: 'spawn_agent',
        status: 'done',
        toolOutput: { agent_id: 'agent-1', status: 'running' },
        createdAt: 1770000000000,
      },
    })
    const settled = reduceWorkbenchMessages(withTool, {
      type: 'assistant_done',
      subtaskId: '9',
      content: '',
    })

    const interrupted = reduceWorkbenchMessages(settled, {
      type: 'block_updated',
      subtaskId: '9',
      blockId: 'call-agent-1',
      updates: {
        status: 'error',
        toolOutput: { agent_id: 'agent-1', status: 'interrupted' },
      },
    })

    expect(interrupted[0]).toMatchObject({
      status: 'done',
      blocks: [
        {
          id: 'call-agent-1',
          status: 'error',
          toolOutput: { agent_id: 'agent-1', status: 'interrupted' },
        },
      ],
    })
  })

  test('locates a late tool update by block id after transcript reset changed the subtask id', () => {
    const historical = reduceWorkbenchMessages([], {
      type: 'reset',
      messages: [
        {
          id: 'history-message-1',
          role: 'assistant',
          subtaskId: 'thread-1:history:0',
          content: '',
          status: 'done',
          createdAt: '2026-07-29T00:00:00.000Z',
          blocks: [
            {
              id: 'call-agent-1',
              subtaskId: 'thread-1:history:0',
              type: 'tool',
              toolName: 'spawn_agent',
              status: 'done',
              toolOutput: { agent_id: 'agent-1', status: 'completed' },
              createdAt: 1770000000000,
            },
          ],
        },
      ],
    })

    const interrupted = reduceWorkbenchMessages(historical, {
      type: 'block_updated',
      subtaskId: 'real-turn-1',
      blockId: 'call-agent-1',
      updates: {
        status: 'error',
        toolOutput: { agent_id: 'agent-1', status: 'interrupted' },
      },
    })

    expect(interrupted[0].blocks).toMatchObject([
      {
        id: 'call-agent-1',
        status: 'error',
        toolOutput: { agent_id: 'agent-1', status: 'interrupted' },
      },
    ])
  })

  test('appends tool output deltas without replacing existing output', () => {
    const state = reduceWorkbenchMessages(
      reduceWorkbenchMessages([], {
        type: 'block_created',
        subtaskId: '9',
        block: {
          id: 'call_1',
          subtaskId: '9',
          type: 'tool',
          toolName: 'bash',
          status: 'pending',
          createdAt: 1770000000000,
        },
      }),
      {
        type: 'block_updated',
        subtaskId: '9',
        blockId: 'call_1',
        updates: {
          status: 'streaming',
          toolOutputDelta: 'hello',
        },
      }
    )

    const next = reduceWorkbenchMessages(state, {
      type: 'block_updated',
      subtaskId: '9',
      blockId: 'call_1',
      updates: {
        status: 'streaming',
        toolOutputDelta: ' world',
      },
    })

    expect(next[0].blocks).toMatchObject([
      {
        id: 'call_1',
        type: 'tool',
        status: 'streaming',
        toolOutput: 'hello world',
      },
    ])
  })

  test('preserves custom tool render payload on block create and update', () => {
    const requestPayload = {
      kind: 'request_user_input',
      request_id: 12,
      questions: [{ id: 'goal', question: 'What should I prioritize?' }],
    }
    const updatedPayload = {
      ...requestPayload,
      submitted: true,
    }

    const state = reduceWorkbenchMessages([], {
      type: 'block_created',
      subtaskId: '9',
      block: {
        id: 'request-1',
        subtaskId: '9',
        type: 'tool',
        toolName: 'request_user_input',
        renderPayload: requestPayload,
        status: 'pending',
        createdAt: 1770000000000,
      },
    })
    const updated = reduceWorkbenchMessages(state, {
      type: 'block_updated',
      subtaskId: '9',
      blockId: 'request-1',
      updates: {
        status: 'done',
        renderPayload: updatedPayload,
      },
    })

    expect(state[0].blocks?.[0]).toMatchObject({
      type: 'tool',
      toolName: 'request_user_input',
      renderPayload: requestPayload,
    })
    expect(updated[0].blocks?.[0]).toMatchObject({
      type: 'tool',
      status: 'done',
      renderPayload: updatedPayload,
    })
  })

  test('keeps a specific assistant error when a later generic task status error arrives', () => {
    const state = reduceWorkbenchMessages(
      reduceWorkbenchMessages([], {
        type: 'assistant_started',
        taskId: '1',
        subtaskId: '9',
      }),
      {
        type: 'assistant_error',
        subtaskId: '9',
        error: 'Codex CLI failed to resume thread: session not found',
        errorType: 'execution_error',
      }
    )

    const next = reduceWorkbenchMessages(state, {
      type: 'assistant_error',
      subtaskId: '9',
      error: 'Task failed with status: FAILED',
      errorType: 'execution_error',
    })

    expect(next[0]).toMatchObject({
      status: 'failed',
      error: 'Codex CLI failed to resume thread: session not found',
      errorType: 'execution_error',
    })
  })

  test('preserves state for unknown runtime actions', () => {
    const state: WorkbenchMessage[] = [
      {
        id: 'assistant-9',
        role: 'assistant',
        content: 'hello',
        status: 'done',
        createdAt: '2026-05-25T00:00:00.000Z',
      },
    ]

    const next = reduceWorkbenchMessages(state, {
      type: 'unexpected',
    } as unknown as Parameters<typeof reduceWorkbenchMessages>[1])

    expect(next).toBe(state)
  })
})

describe('normalizeWorkbenchBlockStatus', () => {
  test('keeps supported statuses and normalizes legacy or unknown statuses', () => {
    expect(normalizeWorkbenchBlockStatus('generating_arguments')).toBe('generating_arguments')
    expect(normalizeWorkbenchBlockStatus('pending')).toBe('pending')
    expect(normalizeWorkbenchBlockStatus('streaming')).toBe('streaming')
    expect(normalizeWorkbenchBlockStatus('done')).toBe('done')
    expect(normalizeWorkbenchBlockStatus('error')).toBe('error')
    expect(normalizeWorkbenchBlockStatus('completed')).toBe('done')
    expect(normalizeWorkbenchBlockStatus('succeeded')).toBe('done')
    expect(normalizeWorkbenchBlockStatus('failed')).toBe('error')
    expect(normalizeWorkbenchBlockStatus('running')).toBe('pending')
    expect(normalizeWorkbenchBlockStatus('inProgress')).toBe('pending')
    expect(normalizeWorkbenchBlockStatus('unsupported')).toBe('unknown')
    expect(normalizeWorkbenchBlockStatus()).toBe('unknown')
  })
})

describe('tool lifecycle unknown and late events', () => {
  const history = (status: 'done' | 'unknown', rawStatus?: string): WorkbenchMessage[] => [
    {
      id: 'history',
      taskId: 'task',
      turnId: 'turn-1',
      attemptId: 'attempt-1',
      role: 'assistant',
      status: 'done',
      content: '',
      createdAt: '2026-01-01',
      blocks: [
        {
          id: 'call',
          subtaskId: 'turn-1',
          type: 'tool',
          toolName: 'Read',
          status,
          rawStatus,
          createdAt: 1,
        },
      ],
    },
  ]
  test.each(['generating_arguments', 'pending', 'streaming'] as const)(
    'cancellation without a receipt never claims the %s write completed', status => {
      const running = history('done')
      const call = { id: 'call', subtaskId: 'turn-1', type: 'tool' as const, toolName: 'write', status, createdAt: 1 }
      running[0].status = 'streaming'
      running[0].blocks = [
        call,
        { ...call, id: 'saved', status: 'done', toolOutput: 'saved' },
        { ...call, id: 'failed', status: 'error', toolOutput: 'read-only' },
      ]
      const cancelled = reduceWorkbenchMessages(running, {
        type: 'assistant_cancelled', subtaskId: 'attempt-1', occurredAtMs: 10,
      })
      expect(cancelled[0].blocks).toMatchObject([
        { status: 'unknown', rawStatus: 'result_unrecorded', completedAt: 10 },
        { status: 'done', toolOutput: 'saved' },
        { status: 'error', toolOutput: 'read-only' },
      ])
      const update = {
        type: 'block_updated' as const, taskId: 'task', turnId: 'turn-1', attemptId: 'attempt-1',
        blockId: 'call', subtaskId: 'turn-1', updates: { status: 'done' as const, toolOutput: 'receipt' },
      }
      const unrelated = reduceWorkbenchMessages(cancelled, { ...update, attemptId: 'attempt-2' })
      expect(unrelated[0].blocks?.[0].status).toBe('unknown')
      const replay = reduceWorkbenchMessages(cancelled, { ...update, updates: { status: 'pending' } })
      expect(replay[0].blocks?.[0].status).toBe('unknown')
      const settled = reduceWorkbenchMessages(cancelled, update)
      expect(settled[0].blocks?.[0]).toMatchObject({ status: 'done', toolOutput: 'receipt' })
      expect(settled[0].blocks?.[0].rawStatus).toBeUndefined()
      expect(settled[0].runtimeStatus).toBe('cancelled')
    }
  )
  test('preserves the exact future label without active/completed projection', () => {
    expect(decodeWorkbenchBlockStatus('Waiting-for-Future')).toEqual({
      status: 'unknown',
      rawStatus: 'Waiting-for-Future',
    })
    const messages = history('unknown', 'Waiting-for-Future')
    const settled = reduceWorkbenchMessages(messages, {
      type: 'assistant_done',
      messageId: 'history',
      content: '',
    })
    expect(settled[0].blocks?.[0]).toMatchObject({
      status: 'unknown',
      rawStatus: 'Waiting-for-Future',
    })
    expect(settled[0].blocks?.[0].completedAt).toBeUndefined()
    const guessed = reduceWorkbenchMessages(settled, {
      type: 'block_updated',
      messageId: 'history',
      blockId: 'call',
      updates: { status: 'done' },
    })
    expect(guessed[0].blocks?.[0].status).toBe('unknown')
  })
  test('ignores late activity updates and duplicate creation after a tool stopped', () => {
    const messages = history('done')
    const late = reduceWorkbenchMessages(messages, {
      type: 'block_updated',
      messageId: 'history',
      blockId: 'call',
      updates: { status: 'streaming' },
    })
    expect(late[0]).toEqual(messages[0])
    const recreated = reduceWorkbenchMessages(messages, {
      type: 'block_created',
      messageId: 'history',
      block: { ...messages[0].blocks![0], status: 'pending' },
    })
    expect(recreated[0]).toEqual(messages[0])
  })
  test.each([{ taskId: 'other-task' }, { turnId: 'turn-2' }, { attemptId: 'attempt-2' }])(
    'isolates a colliding call ID with conflicting known identity %j',
    identity => {
      const messages = history('done')
      const late = reduceWorkbenchMessages(messages, {
        type: 'block_updated',
        blockId: 'call',
        ...identity,
        updates: { status: 'error' },
      })
      expect(late[0]).toEqual(messages[0])
    }
  )
})

describe('unrecognized turn history is read-only', () => {
  const future: WorkbenchMessage = {
    id: 'future',
    role: 'assistant',
    content: 'Saved partial',
    status: 'unknown',
    rawStatus: 'future_cleanup',
    turnId: 'turn-1',
    attemptId: 'attempt-1',
    createdAt: '2026-01-01',
  }
  test('late streaming and terminal events cannot invent an outcome', () => {
    const state = [future]
    expect(
      reduceWorkbenchMessages(state, {
        type: 'assistant_done',
        subtaskId: 'turn-1',
        content: 'Guessed success',
      })
    ).toBe(state)
    expect(
      reduceWorkbenchMessages(state, {
        type: 'assistant_chunk',
        messageId: 'future',
        content: 'Late delta',
      })
    ).toBe(state)
    expect(reduceWorkbenchMessages(state, { type: 'assistant_started', subtaskId: 'turn-1' })).toBe(
      state
    )
    expect(
      reduceWorkbenchMessages(state, {
        type: 'assistant_failed',
        messageId: 'future',
        error: 'Guessed failure',
      })
    ).toBe(state)
  })
  test('new authoritative history can supply a known current status', () => {
    const current = { ...future, status: 'done' as const, rawStatus: undefined }
    expect(
      reduceWorkbenchMessages([future], { type: 'reset', messages: [current] })[0].status
    ).toBe('done')
  })
})

describe('incremental streaming length accounting', () => {
  test('multi-byte chunks keep code-point limits without rescanning prior content', () => {
    let state = reduceWorkbenchMessages([], {
      type: 'assistant_chunk',
      subtaskId: 'cjk',
      content: '汉'.repeat(199_990),
    })
    expect(state[0].contentTruncated).toBeUndefined()
    // Surrogate pairs count as one visible character each.
    state = reduceWorkbenchMessages(state, {
      type: 'assistant_chunk',
      subtaskId: 'cjk',
      content: '😀'.repeat(20),
    })
    expect(Array.from(state[0].content)).toHaveLength(200_000)
    expect(state[0]).toMatchObject({ contentTruncated: true, contentOriginalChars: 200_010 })
    state = reduceWorkbenchMessages(state, { type: 'assistant_chunk', subtaskId: 'cjk', content: '字x' })
    expect(Array.from(state[0].content)).toHaveLength(200_000)
    expect(state[0].content.endsWith('😀字x')).toBe(true)
    expect(state[0].contentOriginalChars).toBe(200_012)
  })

  test('streamed reasoning keeps the block window in code points', () => {
    let state = reduceWorkbenchMessages([], {
      type: 'assistant_chunk',
      subtaskId: 'thinking',
      content: '',
      reasoningChunk: '思'.repeat(119_999),
    })
    state = reduceWorkbenchMessages(state, {
      type: 'assistant_chunk',
      subtaskId: 'thinking',
      content: '',
      reasoningChunk: '😀😀',
    })
    const block = state[0].blocks?.find(item => item.type === 'thinking')
    expect(block).toMatchObject({ contentTruncated: true, contentOriginalChars: 120_001 })
    const content = (block as { content: string }).content
    expect(Array.from(content)).toHaveLength(120_000)
    expect(content.endsWith('思😀😀')).toBe(true)
    state = reduceWorkbenchMessages(state, {
      type: 'assistant_chunk', subtaskId: 'thinking', content: '', reasoningChunk: '还有😀',
    })
    expect(state[0].blocks?.[0]).toMatchObject({ contentOriginalChars: 120_004 })
  })

  test('appending to a full mixed-Unicode preview does not enumerate the entire preview each time', () => {
    let state = reduceWorkbenchMessages([], {
      type: 'assistant_chunk', subtaskId: 'long', content: '😀a'.repeat(100_000),
    })
    const enumeration = vi.spyOn(Array, 'from')
    try {
      for (let i = 0; i < 10; i++) {
        state = reduceWorkbenchMessages(state, { type: 'assistant_chunk', subtaskId: 'long', content: '汉😀' })
      }
      expect(enumeration.mock.calls.filter(([value]) => typeof value === 'string' && value.length >= 200_000)).toHaveLength(0)
    } finally {
      enumeration.mockRestore()
    }
    expect(state[0].content).toBe('😀a'.repeat(99_990) + '汉😀'.repeat(10))
    expect(state[0].contentOriginalChars).toBe(200_020)
  })
})
