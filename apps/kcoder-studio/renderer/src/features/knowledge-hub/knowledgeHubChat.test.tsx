import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import { publishKnowledgeHubChatEvent } from '@/kcoder/gatewayKnowledgeHub'
import type {
  KnowledgeHubChatEvent,
  KnowledgeHubChatReference,
  KnowledgeHubKnowledgeBase,
} from '@/kcoder/knowledgeHubApi'
import { KnowledgeHubChat } from './KnowledgeHubChat'
import {
  applyChatEvent,
  beginKnowledgeHubChatTurn,
  resetKnowledgeHubChatStoreForTests,
} from './knowledgeHubChatStore'
import { linkAnswerCitations, visibleHistory } from './knowledgeHubChatLogic'

const chat = vi.hoisted(() => ({
  listSessions: vi.fn(),
  createSession: vi.fn(),
  updateSession: vi.fn(),
  deleteSession: vi.fn(),
  messages: vi.fn(),
  start: vi.fn(),
  attach: vi.fn(),
  stop: vi.fn(),
  detach: vi.fn(),
}))
const hub = vi.hoisted(() => ({ resolveCitation: vi.fn() }))
vi.mock('@/kcoder/knowledgeHubApi', () => ({ knowledgeHubChatApi: chat, knowledgeHubApi: hub }))

const scope = { connectionId: 'c1', workspaceId: 'w1', connectionRevision: 1 }
const kb = (id: string, name: string): KnowledgeHubKnowledgeBase => ({
  id,
  name,
  workspaceId: 'w1',
  status: 'active',
  classification: 0,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-02T00:00:00Z',
  access: { role: 'viewer', canRead: true, canUpload: false, canEdit: false, canManage: false },
  stats: { documentCount: 1, chunkCount: 3, failedCount: 0, processingCount: 0, storageBytes: 1 },
})
const reference = (index: number): KnowledgeHubChatReference => ({
  index,
  kbId: 'kb1',
  kbName: 'Backend KB',
  docId: 'd1',
  docTitle: 'Expense policy',
  chunkId: `chunk-${index}`,
  chunkIndex: index - 1,
  excerpt: 'Receipts are required.',
  available: true,
  citationHandle: `kh1:c1:w1:kb1:d1:chunk-${index}`,
})
const session = (id: string, running = false) => ({
  id,
  workspaceId: 'w1',
  title: id === 's1' ? 'Expenses' : '',
  kbIds: ['kb1'],
  running,
  createdAt: '2026-11-30T08:00:00Z',
  updatedAt: '2026-11-30T08:00:00Z',
})

let alive = true
const fence = () => ({
  current: () => alive,
  accept: (result: { connectionId: string }) => alive && result.connectionId === 'c1',
})

function emit(streamId: string, seq: number, event: KnowledgeHubChatEvent, sessionId = 's-new') {
  act(() =>
    publishKnowledgeHubChatEvent({
      serverId: 'ssh-1',
      streamId,
      connectionId: 'c1',
      sessionId,
      seq,
      event,
    })
  )
}

function renderChat(onFailure = vi.fn(), options: { retrySupported?: boolean; mixedModels?: boolean } = {}) {
  function Chat() {
    const [selection, setSelection] = useState<string[]>(options.mixedModels ? ['kb1', 'kb2'] : ['kb1'])
    const first = kb('kb1', 'Backend KB')
    const second = kb('kb2', 'Frontend KB')
    if (options.mixedModels) {
      first.chatModelId = 'model-a'
      second.chatModelId = 'model-b'
    }
    return <KnowledgeHubChat
      serverId="ssh-1"
      connectionId="c1"
      connectionRevision={scope.connectionRevision}
      workspaceId="w1"
      kb={first}
      kbs={[first, second]}
      selectedKbIds={selection}
      onSelectionChange={setSelection}
      fence={fence}
      targetName="Build host"
      onFailure={onFailure}
      retrySupported={options.retrySupported}
    />
  }
  return render(<Chat />)
}

async function ask(text: string) {
  fireEvent.change(screen.getByTestId('knowledge-hub-chat-input'), { target: { value: text } })
  fireEvent.click(screen.getByTestId('knowledge-hub-chat-send'))
}

beforeEach(async () => {
  vi.resetAllMocks()
  alive = true
  resetKnowledgeHubChatStoreForTests()
  await i18n.changeLanguage('zh-CN')
  chat.listSessions.mockResolvedValue({ ...scope, items: [session('s1')], nextCursor: null })
  chat.messages.mockResolvedValue({ ...scope, sessionId: 's-new', items: [], nextCursor: null })
  chat.createSession.mockResolvedValue({ ...scope, session: session('s-new') })
  chat.detach.mockResolvedValue({ streamId: 'x', detached: true })
})

afterEach(() => {
  resetKnowledgeHubChatStoreForTests()
})

test.each([false, true])('only retries a stored failed answer in place when negotiated (%s)', async retrySupported => {
  const oldQuestion = { id: 'u1', sessionId: 's1', role: 'user', status: 'complete', references: [], content: 'Original question' }
  const oldAnswer = { id: 'a1', sessionId: 's1', role: 'assistant', status: 'failed', references: [], content: 'Old failure' }
  chat.messages.mockResolvedValue({ ...scope, sessionId: 's1', items: [oldQuestion, oldAnswer], nextCursor: null })
  chat.start.mockResolvedValue({ ...scope, sessionId: 's1', streamId: 'retry-stream' })
  renderChat(vi.fn(), { retrySupported })

  fireEvent.click(await screen.findByTestId('knowledge-hub-chat-session-s1'))
  await screen.findByText('Old failure')
  const retry = screen.queryByTestId('knowledge-hub-chat-retry-answer')
  if (!retrySupported) {
    expect(retry).toBeNull()
    expect(chat.start).not.toHaveBeenCalled()
    return
  }
  fireEvent.click(retry!)
  await waitFor(() => expect(chat.start).toHaveBeenCalledExactlyOnceWith('ssh-1', {
    connectionId: 'c1', sessionId: 's1', kbIds: ['kb1'], query: 'Original question', retryMessageId: 'a1',
  }))
  expect(screen.getAllByText('Original question')).toHaveLength(1)
  expect(screen.queryByText('Old failure')).not.toBeInTheDocument()
  expect(chat.createSession).not.toHaveBeenCalled()
})

test('blocks a question spanning known different chat models and caps the query at 2000 characters', async () => {
  const mismatch = renderChat(vi.fn(), { mixedModels: true })
  await ask('one question')
  expect(screen.getByTestId('knowledge-hub-chat-model-mismatch')).toBeInTheDocument()
  expect(screen.getByTestId('knowledge-hub-chat-send')).toBeDisabled()
  expect(chat.start).not.toHaveBeenCalled()
  mismatch.unmount()
  renderChat()
  await ask('问'.repeat(2001))
  expect(screen.getByTestId('knowledge-hub-chat-send')).toBeDisabled()
  expect(chat.start).not.toHaveBeenCalled()
})

test('permission loss removes stream text, reasoning, citations and diagnostics', async () => {
  chat.start.mockResolvedValue({ ...scope, sessionId: 's-new', streamId: 's-permission' })
  renderChat()
  await ask('Question')
  await waitFor(() => expect(chat.start).toHaveBeenCalledTimes(1))
  emit('s-permission', 1, { kind: 'diagnostics', rerankOutcome: 'model_error', vectorSkipped: true })
  emit('s-permission', 2, { kind: 'references', references: [reference(1)] })
  emit('s-permission', 3, { kind: 'thinking', delta: 'Private reasoning' })
  emit('s-permission', 4, { kind: 'answer', delta: 'Private fragment [^1]' })
  await screen.findByText(/Private fragment/)
  expect(screen.getByTestId('knowledge-hub-chat-diagnostics')).toBeInTheDocument()
  emit('s-permission', 4, { kind: 'interrupted', error: { code: 'forbidden', message: '', retryable: false } })
  await screen.findByTestId('knowledge-hub-chat-access-lost')
  expect(screen.queryByText(/Private fragment/)).not.toBeInTheDocument()
  expect(screen.queryByText('Private reasoning')).not.toBeInTheDocument()
  expect(screen.queryByTestId('knowledge-hub-chat-diagnostics')).not.toBeInTheDocument()
  expect(screen.queryByTestId('knowledge-hub-chat-interrupted')).not.toBeInTheDocument()
  expect(chat.start).toHaveBeenCalledTimes(1)
})

test('an expired replay reads saved messages without attaching or submitting the turn again', async () => {
  chat.start.mockResolvedValue({ ...scope, sessionId: 's-new', streamId: 's-expired' })
  renderChat()
  await ask('Question')
  await waitFor(() => expect(chat.start).toHaveBeenCalledTimes(1))
  emit('s-expired', 1, { kind: 'answer', delta: 'Discarded partial' })
  await screen.findByText('Discarded partial')
  chat.messages.mockResolvedValue({ ...scope, sessionId: 's-new', nextCursor: null, items: [
    { id: 'a', sessionId: 's-new', role: 'assistant', status: 'complete', references: [], content: 'Saved canonical answer' },
  ] })
  emit('s-expired', 1, { kind: 'interrupted', error: { code: 'conflict', reason: 'replay_unavailable', message: '', retryable: false } })
  await screen.findByText('Saved canonical answer')
  expect(screen.queryByText('Discarded partial')).not.toBeInTheDocument()
  expect(chat.attach).not.toHaveBeenCalled()
  expect(chat.start).toHaveBeenCalledTimes(1)
})

test('renaming updates the existing conversation without creating or executing it', async () => {
  chat.updateSession.mockResolvedValue({ ...session('s1'), title: 'New title' })
  renderChat()
  await screen.findByTestId('knowledge-hub-chat-session-s1')
  fireEvent.click(screen.getByRole('button', { name: '重命名“Expenses”' }))
  const dialog = screen.getByTestId('knowledge-hub-chat-rename-dialog')
  fireEvent.change(within(dialog).getByRole('textbox', { name: '会话标题' }), { target: { value: ' New title ' } })
  fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
  await waitFor(() => expect(screen.queryByTestId('knowledge-hub-chat-rename-dialog')).not.toBeInTheDocument())
  expect(chat.updateSession).toHaveBeenCalledExactlyOnceWith('ssh-1', { connectionId: 'c1', sessionId: 's1', title: 'New title' })
  expect(screen.getByTestId('knowledge-hub-chat-session-s1')).toHaveTextContent('New title')
  expect(chat.createSession).not.toHaveBeenCalled()
  expect(chat.start).not.toHaveBeenCalled()
})

test('session history loads past 50 through either layout and retries the failed cursor in place', async () => {
  const first = Array.from({ length: 50 }, (_, index) => session(`history-${index + 1}`))
  let rejectPage!: (cause: Error) => void
  chat.listSessions.mockResolvedValueOnce({ ...scope, items: first, nextCursor: 'older' })
    .mockReturnValueOnce(new Promise((_, reject) => { rejectPage = reject }))
    .mockResolvedValueOnce({ ...scope, items: [first[49], session('history-51')], nextCursor: null })
  renderChat()

  const more = await screen.findByTestId('knowledge-hub-chat-sessions-more')
  const compact = screen.getByTestId('knowledge-hub-chat-sessions-more-compact')
  act(() => { fireEvent.click(more); fireEvent.click(compact) })
  expect(chat.listSessions).toHaveBeenCalledTimes(2)
  expect(compact).toBeDisabled()
  await act(async () => rejectPage(new Error('synthetic page failure')))
  expect(screen.getByTestId('knowledge-hub-chat-session-history-50')).toBeInTheDocument()
  const sidebar = screen.getByRole('complementary')
  fireEvent.click(within(sidebar).getByRole('button', { name: '重试' }))

  fireEvent.click(await screen.findByTestId('knowledge-hub-chat-session-history-51'))
  expect(screen.getAllByTestId('knowledge-hub-chat-session-history-50')).toHaveLength(1)
  expect(screen.queryByTestId('knowledge-hub-chat-sessions-more')).not.toBeInTheDocument()
  expect(chat.listSessions).toHaveBeenLastCalledWith('ssh-1', {
    connectionId: 'c1', pageSize: 50, cursor: 'older',
  })
  await waitFor(() => expect(chat.messages).toHaveBeenCalledWith('ssh-1', {
    connectionId: 'c1', sessionId: 'history-51', pageSize: 30,
  }))
})

test('a question streams progress, ordered answer text and numbered citation chips', async () => {
  let resolveStart: (value: unknown) => void = () => {}
  chat.start.mockReturnValue(new Promise(resolve => (resolveStart = resolve)))
  renderChat()
  await screen.findByTestId('knowledge-hub-chat-session-s1')
  await ask('报销政策是什么？')
  await waitFor(() => expect(chat.start).toHaveBeenCalled())
  expect(chat.createSession).toHaveBeenCalledWith('ssh-1', { connectionId: 'c1', kbIds: ['kb1'] })
  expect(chat.start).toHaveBeenCalledWith('ssh-1', {
    connectionId: 'c1',
    sessionId: 's-new',
    query: '报销政策是什么？',
    kbIds: ['kb1'],
  })
  // Events that arrive before the start response settles are held, then replayed in order.
  emit('khs-1', 1, { kind: 'started', userMessageId: 'm1', assistantMessageId: 'm2' })
  emit('khs-1', 2, { kind: 'progress', stage: 'retrieving' })
  expect(screen.getByTestId('knowledge-hub-chat-question')).toHaveTextContent('报销政策是什么？')
  await act(async () =>
    resolveStart({ ...scope, sessionId: 's-new', active: true, streamId: 'khs-1' })
  )
  expect(await screen.findByTestId('knowledge-hub-chat-progress')).toHaveTextContent(
    '正在检索知识库'
  )
  emit('khs-1', 3, { kind: 'references', references: [reference(1), reference(2), reference(3)] })
  emit('khs-1', 4, { kind: 'thinking', delta: 'Checking the policy' })
  emit('khs-1', 5, { kind: 'answer', delta: 'Receipts are required[^1]' })
  emit('khs-1', 5, { kind: 'answer', delta: 'DUPLICATE' })
  emit('khs-1', 3, { kind: 'answer', delta: 'STALE' })
  emit('khs-1', 6, { kind: 'toolCall', delta: 'UNKNOWN' } as unknown as KnowledgeHubChatEvent)
  emit('khs-1', 7, { kind: 'answer', delta: ' and travel needs approval[^2].' })
  expect(screen.getByTestId('knowledge-hub-chat-stop')).toBeEnabled()
  const answer = screen.getByTestId('knowledge-hub-chat-answer-text')
  await waitFor(() => expect(answer.textContent).toContain('travel needs approval'))
  expect(answer.textContent).not.toMatch(/DUPLICATE|STALE|UNKNOWN/)
  expect(
    within(answer)
      .getAllByTestId('knowledge-server-citation-chip')
      .map(chip => chip.textContent)
  ).toEqual([expect.stringContaining('[1]'), expect.stringContaining('[2]')])
  expect(
    within(screen.getByTestId('knowledge-hub-chat-sources')).getAllByTestId(
      'knowledge-server-citation-chip'
    )
  ).toHaveLength(2)
  expect(screen.getByTestId('assistant-thinking-details')).toBeInTheDocument()
  expect(screen.queryByTestId('knowledge-citation-summary')).not.toBeInTheDocument()

  // Completion re-reads the saved messages, which then replace the live turn.
  chat.messages.mockResolvedValue({
    ...scope,
    sessionId: 's-new',
    items: [
      {
        id: 'm1',
        sessionId: 's-new',
        role: 'user',
        content: '报销政策是什么？',
        references: [],
        status: 'complete',
        createdAt: 'x',
      },
      {
        id: 'm2',
        sessionId: 's-new',
        role: 'assistant',
        content: 'Saved answer[^1].',
        references: [reference(1)],
        status: 'complete',
        createdAt: 'y',
      },
    ],
    nextCursor: null,
  })
  emit('khs-1', 8, {
    kind: 'complete',
    messageId: 'm2',
    finishReason: 'stop',
    unknownEvents: 1,
    duplicateEvents: 2,
  })
  await waitFor(() =>
    expect(screen.queryByTestId('knowledge-hub-chat-live')).not.toBeInTheDocument()
  )
  expect(screen.getByTestId('knowledge-hub-chat-answer-text')).toHaveTextContent('Saved answer')
  expect(screen.getByTestId('knowledge-citation-summary')).toHaveTextContent('Backend KB · 1 条')
  expect(screen.getAllByTestId('knowledge-hub-chat-question')).toHaveLength(1)
  expect(chat.stop).not.toHaveBeenCalled()
})

test('stop is an explicit action; the stream then ends as cancelled', async () => {
  chat.start.mockResolvedValue({ ...scope, sessionId: 's-new', active: true, streamId: 'khs-2' })
  chat.stop.mockResolvedValue({ streamId: 'khs-2', stopped: true })
  renderChat()
  await ask('q')
  await waitFor(() => expect(screen.getByTestId('knowledge-hub-chat-stop')).toBeEnabled())
  emit('khs-2', 1, { kind: 'answer', delta: 'Partial' })
  fireEvent.click(screen.getByTestId('knowledge-hub-chat-stop'))
  await waitFor(() => expect(chat.stop).toHaveBeenCalledWith('ssh-1', 'khs-2'))
  expect(screen.getByTestId('knowledge-hub-chat-stop')).toBeDisabled()
  emit('khs-2', 2, {
    kind: 'complete',
    finishReason: 'cancelled',
    unknownEvents: 0,
    duplicateEvents: 0,
  })
  expect(await screen.findByTestId('knowledge-hub-chat-note')).toHaveAttribute(
    'data-reason',
    'cancelled'
  )
  expect(screen.getByTestId('knowledge-hub-chat-send')).toBeInTheDocument()
})

test('an interrupted stream reconnects after the last received event', async () => {
  chat.start.mockResolvedValue({ ...scope, sessionId: 's-new', active: true, streamId: 'khs-3' })
  chat.attach.mockResolvedValue({ ...scope, sessionId: 's-new', active: true, streamId: 'khs-4' })
  renderChat()
  await ask('q')
  await waitFor(() => expect(screen.getByTestId('knowledge-hub-chat-stop')).toBeInTheDocument())
  emit('khs-3', 1, { kind: 'answer', delta: 'Half' })
  emit('khs-3', 1, {
    kind: 'interrupted',
    error: { code: 'unreachable', message: 'lost', retryable: true, reason: 'idleTimeout' },
    unknownEvents: 0,
    duplicateEvents: 0,
  })
  fireEvent.click(await screen.findByRole('button', { name: '重新连接' }))
  await waitFor(() =>
    expect(chat.attach).toHaveBeenCalledWith('ssh-1', {
      connectionId: 'c1',
      sessionId: 's-new',
      afterSeq: 1,
    })
  )
  emit('khs-4', 1, { kind: 'answer', delta: 'REPLAYED' })
  emit('khs-4', 2, { kind: 'answer', delta: ' done' })
  await waitFor(() =>
    expect(screen.getByTestId('knowledge-hub-chat-answer-text')).toHaveTextContent('Half done')
  )
  expect(screen.getByTestId('knowledge-hub-chat-answer-text').textContent).not.toContain('REPLAYED')
  expect(chat.stop).not.toHaveBeenCalled()
})

test('opening a session with a running answer attaches from the start', async () => {
  chat.listSessions.mockResolvedValue({ ...scope, items: [session('s1', true)], nextCursor: null })
  chat.messages.mockResolvedValue({
    ...scope,
    sessionId: 's1',
    items: [
      {
        id: 'm1',
        sessionId: 's1',
        role: 'user',
        content: 'Earlier question',
        references: [],
        status: 'complete',
        createdAt: 'x',
      },
      {
        id: 'm2',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        references: [],
        status: 'streaming',
        createdAt: 'y',
      },
    ],
    nextCursor: null,
  })
  chat.attach.mockResolvedValue({ ...scope, sessionId: 's1', active: true, streamId: 'khs-5' })
  renderChat()
  fireEvent.click(await screen.findByTestId('knowledge-hub-chat-session-s1'))
  await waitFor(() =>
    expect(chat.attach).toHaveBeenCalledWith('ssh-1', {
      connectionId: 'c1',
      sessionId: 's1',
      afterSeq: 0,
    })
  )
  expect(screen.getByTestId('knowledge-hub-chat-question')).toHaveTextContent('Earlier question')
  emit('khs-5', 1, { kind: 'started', userMessageId: 'm1', assistantMessageId: 'm2' }, 's1')
  emit('khs-5', 2, { kind: 'answer', delta: 'Resumed' }, 's1')
  await waitFor(() =>
    expect(screen.getByTestId('knowledge-hub-chat-answer-text')).toHaveTextContent('Resumed')
  )
  expect(screen.getAllByTestId('knowledge-hub-chat-question')).toHaveLength(1)
})

test('results for a stale view are dropped and their stream detached', async () => {
  let resolveStart: (value: unknown) => void = () => {}
  chat.start.mockReturnValue(new Promise(resolve => (resolveStart = resolve)))
  renderChat()
  await ask('q')
  await waitFor(() => expect(chat.start).toHaveBeenCalled())
  alive = false
  await act(async () =>
    resolveStart({ ...scope, sessionId: 's-new', active: true, streamId: 'khs-6' })
  )
  expect(chat.detach).toHaveBeenCalledWith('ssh-1', 'khs-6')
  expect(chat.stop).not.toHaveBeenCalled()
  emit('khs-6', 1, { kind: 'answer', delta: 'Ghost' })
  expect(screen.queryByText('Ghost')).not.toBeInTheDocument()
})

test('a busy session reports the conflict and keeps the question', async () => {
  chat.start.mockRejectedValue(
    new GatewayRpcError('busy', -32040, {
      knowledgeHubError: {
        code: 'conflict',
        message: 'busy',
        retryable: false,
        reason: 'sessionBusy',
      },
    })
  )
  const onFailure = vi.fn()
  renderChat(onFailure)
  await ask('Retry me')
  expect(await screen.findByTestId('knowledge-hub-chat-failure')).toHaveTextContent(
    '已有回答正在生成'
  )
  expect(screen.getByTestId('knowledge-hub-chat-input')).toHaveValue('Retry me')
  expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sessionBusy' }))
})

test('the knowledge base picker selects knowledge bases for one turn', async () => {
  chat.start.mockResolvedValue({ ...scope, sessionId: 's-new', active: true, streamId: 'khs-7' })
  renderChat()
  fireEvent.click(screen.getByTestId('knowledge-hub-chat-kbs'))
  const only = screen.getByTestId('knowledge-hub-chat-kb-kb1')
  expect(only).toBeDisabled()
  fireEvent.click(screen.getByTestId('knowledge-hub-chat-kb-kb2'))
  expect(screen.getByTestId('knowledge-hub-chat-kbs')).toHaveTextContent('2 个知识库')
  await ask('q')
  await waitFor(() =>
    expect(chat.start).toHaveBeenCalledWith(
      'ssh-1',
      expect.objectContaining({ kbIds: ['kb1', 'kb2'] })
    )
  )
})

test('event application is monotonic and terminal events end the turn', () => {
  const turn = beginKnowledgeHubChatTurn({
    serverId: 's',
    connectionId: 'c',
    workspaceId: 'w',
    sessionId: 'x',
    question: 'q',
  })
  const one = applyChatEvent(turn, 1, { kind: 'answer', delta: 'a' })!
  expect(one.answer).toBe('a')
  expect(applyChatEvent(one, 1, { kind: 'answer', delta: 'b' })).toBeNull()
  const done = applyChatEvent(one, 2, {
    kind: 'complete',
    finishReason: 'noMatch',
    unknownEvents: 0,
    duplicateEvents: 0,
  })!
  expect(done.status).toBe('complete')
  expect(applyChatEvent(done, 3, { kind: 'answer', delta: 'late' })).toBeNull()
  expect(applyChatEvent(one, 1, { kind: 'mystery' } as unknown as KnowledgeHubChatEvent)).toBeNull()
})

test('citation markers link only known references outside code', () => {
  const refs = [reference(1)]
  expect(linkAnswerCitations('See[^1] and[^9]. `[^1]`\n```\n[^1]\n```', refs)).toBe(
    'See[kh1](#kh-cite:kh1:c1:w1:kb1:d1:chunk-1) and[^9]. `[^1]`\n```\n[^1]\n```'
  )
  const turn = {
    ...beginKnowledgeHubChatTurn({
      serverId: 's',
      connectionId: 'c',
      workspaceId: 'w',
      sessionId: 'y',
      question: null,
    }),
    assistantMessageId: 'm2',
    userMessageId: 'm1',
  }
  const history = visibleHistory(
    [
      {
        id: 'm1',
        sessionId: 'y',
        role: 'user',
        content: 'q',
        references: [],
        status: 'complete',
        createdAt: '',
      },
      {
        id: 'm2',
        sessionId: 'y',
        role: 'assistant',
        content: '',
        references: [],
        status: 'streaming',
        createdAt: '',
      },
    ],
    turn
  )
  expect(history.map(message => message.id)).toEqual(['m1'])
})

test('a start with an unknown outcome reconciles from the server instead of resending', async () => {
  chat.start.mockRejectedValue(new GatewayRpcError('timeout', -1, undefined, 'unknown', 'timeout'))
  chat.attach.mockResolvedValue({ ...scope, sessionId: 's-new', active: true, streamId: 'khs-8' })
  // The run does exist on the server: its answer is still streaming.
  chat.messages.mockResolvedValue({
    ...scope,
    sessionId: 's-new',
    items: [
      {
        id: 'm1',
        sessionId: 's-new',
        role: 'user',
        content: 'Did it start?',
        references: [],
        status: 'complete',
        createdAt: 'x',
      },
      {
        id: 'm2',
        sessionId: 's-new',
        role: 'assistant',
        content: '',
        references: [],
        status: 'streaming',
        createdAt: 'y',
      },
    ],
    nextCursor: null,
  })
  renderChat()
  await ask('Did it start?')
  await waitFor(() =>
    expect(chat.attach).toHaveBeenCalledWith('ssh-1', {
      connectionId: 'c1',
      sessionId: 's-new',
      afterSeq: 0,
    })
  )
  expect(chat.start).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('knowledge-hub-chat-input')).toHaveValue('')
  emit('khs-8', 1, { kind: 'answer', delta: 'Recovered' })
  await waitFor(() =>
    expect(screen.getByTestId('knowledge-hub-chat-answer-text')).toHaveTextContent('Recovered')
  )
})
