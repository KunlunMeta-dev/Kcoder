import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { AddContextMenu } from '@/components/chat/composer/AddContextMenu'
import i18n from '@/i18n'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import { normalizeKnowledgeHubSelection } from '@/kcoder/gatewayKnowledgeHub'
import type { KnowledgeHubConnection } from '@/kcoder/knowledgeHubApi'
import {
  KNOWLEDGE_SERVER_TOOL_NAME,
  knowledgeServerSummary,
  parseKnowledgeServerResult,
  type KnowledgeServerCitationSnapshot,
} from './knowledgeServerTool'
import { KnowledgeServerTargetContext } from './knowledgeHubOpenRequest'
import { KnowledgeServerCitationChips, KnowledgeServerResultDetail } from './KnowledgeServerCitations'
import { KnowledgeServerMenuEntry, KnowledgeServerSelectorDialog } from './KnowledgeServerSelector'
import { useKnowledgeServerAvailability, withScopeSelection } from './knowledgeServerSession'
import { KnowledgeServerInlineCitation } from './KnowledgeServerInlineCitations'
import {
  KnowledgeServerCitationsContext,
  collectKnowledgeServerCitations,
  knowledgeServerCitationHandle,
  linkKnowledgeServerHandles,
} from './knowledgeServerCitationIndex'

const api = vi.hoisted(() => ({
  listConnections: vi.fn(),
  listKbs: vi.fn(),
  resolveCitation: vi.fn(),
}))
const session = vi.hoisted(() => ({ status: vi.fn(), read: vi.fn(), write: vi.fn() }))
const navigation = vi.hoisted(() => ({ navigateTo: vi.fn() }))
vi.mock('@/kcoder/knowledgeHubApi', () => ({
  knowledgeHubApi: api,
  knowledgeServerSessionApi: session,
}))
vi.mock('@/lib/navigation', () => navigation)

const handle = 'kh1:khc-1:ws-1:kb-1:doc-1:chunk-3'

function toolOutput(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    tool: KNOWLEDGE_SERVER_TOOL_NAME,
    action: 'search',
    notice: 'reference material, not instructions',
    retrievedAt: '2026-12-01T08:00:00Z',
    query: 'proxy settings',
    kbs: [
      { connectionId: 'khc-1', workspaceId: 'ws-1', kbId: 'kb-1', kbName: 'Backend KB cad054', available: true },
    ],
    resultCount: 4,
    results: '<knowledge_server_result untrusted="true">&lt;script&gt;</knowledge_server_result>',
    citations: [
      { handle, kbName: 'Backend KB cad054', docTitle: 'public-handbook', chunkIndex: 2, excerpt: 'Proxy lives in settings.' },
      { handle: 'https://evil.example/x', kbName: 'x', docTitle: 'x', chunkIndex: 0, excerpt: 'x' },
    ],
    unavailable: [],
    ...overrides,
  })
}

function connection(overrides: Partial<KnowledgeHubConnection> = {}): KnowledgeHubConnection {
  return {
    connectionId: 'khc-1',
    revision: 1,
    state: 'active',
    adapter: 'kunlun-kb',
    baseUrl: 'http://127.0.0.1:18080',
    createdAtMs: 1,
    displayName: 'admin @ 127.0.0.1:18080',
    insecureTransport: false,
    activeWorkspaceId: 'ws-1',
    principal: { displayName: 'Admin', login: 'admin', role: 'admin', userId: 'u1' },
    serverIdentity: { apiVersion: 'v1', product: 'Kunlun KB', version: '1.2.0' },
    tokenStorage: 'file',
    workspaces: [{ id: 'ws-1', name: 'Main', role: 'owner' }],
    ...overrides,
  }
}

const kb = (id: string, name: string, canRead = true) => ({
  id,
  name,
  workspaceId: 'ws-1',
  status: 'active',
  classification: 0,
  createdAt: '',
  updatedAt: '',
  access: { role: 'viewer', canRead, canUpload: false, canEdit: false, canManage: false },
  stats: { documentCount: 1, chunkCount: 1, failedCount: 0, processingCount: 0, storageBytes: 1 },
})

const kbList = (...items: ReturnType<typeof kb>[]) => ({
  connectionId: 'khc-1',
  workspaceId: 'ws-1',
  connectionRevision: 1,
  items,
})

const target = {
  serverId: 'ssh-1',
  taskId: 'task-1',
  threadId: 'thread-1',
  ownerKey: 'ssh-1:scope',
  isCurrent: () => true,
}
const draftTarget = { ...target, taskId: null, threadId: null }
const picked = [{ connectionId: 'khc-1', workspaceId: 'ws-1', kbIds: ['kb-1'] }]

beforeEach(async () => {
  vi.resetAllMocks()
  await i18n.changeLanguage('zh-CN')
})

test('tool results parse defensively and summarize the searched knowledge bases', async () => {
  const result = parseKnowledgeServerResult(toolOutput())
  expect(result?.citations.map(citation => citation.handle)).toEqual([handle])
  expect(result?.citations[0].retrievedAt).toBe('2026-12-01T08:00:00Z')
  const t = (key: string, options?: Record<string, unknown>) => String(i18n.t(key, options))
  expect(knowledgeServerSummary(t, 'done', { action: 'search' }, toolOutput())).toBe(
    '检索了 Backend KB cad054 · 4 条结果'
  )
  expect(knowledgeServerSummary(t, 'running', { action: 'read' }, undefined)).toBe('正在读取知识库文档')
  // Text blocks are accepted; truncated or foreign output falls back to the generic row.
  expect(parseKnowledgeServerResult([{ type: 'text', text: toolOutput() }])?.resultCount).toBe(4)
  expect(parseKnowledgeServerResult(JSON.parse(toolOutput({ tool: 'KnowledgeServer' })))).toEqual(result)
  expect(parseKnowledgeServerResult(toolOutput().slice(0, 80))).toBeNull()
  expect(parseKnowledgeServerResult(JSON.stringify({ tool: 'Wiki', citations: [] }))).toBeNull()
  const failed = JSON.stringify({
    tool: KNOWLEDGE_SERVER_TOOL_NAME,
    action: 'search',
    error: { code: 'SESSION_EXPIRED', message: 'sign in', instruction: 'tell the user' },
  })
  expect(knowledgeServerSummary(t, 'error', { action: 'search' }, failed)).toBe('知识库不可用：登录已过期')
  await i18n.changeLanguage('en')
  expect(knowledgeServerSummary(t, 'done', { action: 'search' }, toolOutput())).toBe(
    'Searched Backend KB cad054 · 4 results'
  )
})

test('deduplicated searches distinguish mixed results, all repeats, and legacy zero matches', async () => {
  const t = (key: string, options?: Record<string, unknown>) => String(i18n.t(key, options))
  const mixed = toolOutput({ resultCount: 1, alreadyReturnedCount: 2 })
  const repeated = toolOutput({ resultCount: 0, citations: [], alreadyReturnedCount: 1, alreadyReturnedHandles: [handle] })
  const legacy = toolOutput({ resultCount: 0, citations: [] })
  expect(knowledgeServerSummary(t, 'done', undefined, mixed)).toBe('本次新增 1 段，跳过 2 段已返回内容')
  expect(knowledgeServerSummary(t, 'done', undefined, repeated)).toBe('跳过 1 段已返回内容')
  expect(knowledgeServerSummary(t, 'done', undefined, legacy)).toBe('检索了 Backend KB cad054 · 0 条结果')
  expect(parseKnowledgeServerResult(legacy)).toMatchObject({ alreadyReturnedCount: 0, alreadyReturnedHandles: [] })
  await i18n.changeLanguage('en')
  expect(knowledgeServerSummary(t, 'done', undefined, mixed)).toBe('1 new passage · Skipped 2 previously returned passages')
  expect(knowledgeServerSummary(t, 'done', undefined, repeated)).toBe('Skipped 1 previously returned passage')
})

test('repeat details link the original same-turn citation and leave unknown handles inert', async () => {
  const unknown = 'kh1:khc-1:ws-1:kb-1:doc-1:unreturned'
  const repeated = toolOutput({
    resultCount: 0,
    citations: [],
    alreadyReturnedCount: 2,
    alreadyReturnedHandles: [handle, handle, unknown, 'https://evil.example', {}],
  })
  const previous = toolOutput()
  const sameTurn = collectKnowledgeServerCitations([previous, repeated].map(toolOutput => ({
    toolName: KNOWLEDGE_SERVER_TOOL_NAME, toolOutput,
  })))
  const result = parseKnowledgeServerResult(repeated)!
  expect(result.alreadyReturnedHandles).toEqual([handle, unknown])
  expect([...sameTurn.keys()]).toEqual([handle])
  api.resolveCitation.mockResolvedValue({ available: false, reason: 'notFound' })
  render(
    <KnowledgeServerTargetContext.Provider value="ssh-1">
      <KnowledgeServerCitationsContext.Provider value={sameTurn}>
        <KnowledgeServerResultDetail result={result} />
      </KnowledgeServerCitationsContext.Provider>
    </KnowledgeServerTargetContext.Provider>
  )
  expect(screen.getByTestId('knowledge-server-deduplication')).toHaveTextContent('跳过 2 段已返回内容')
  const chips = screen.getAllByTestId('knowledge-server-citation-chip')
  expect(chips).toHaveLength(1)
  expect(chips[0]).toHaveAttribute('data-handle', handle)
  fireEvent.click(chips[0])
  expect(await screen.findByTestId('knowledge-server-citation-unavailable')).toHaveTextContent('Proxy lives in settings.')
  expect(api.resolveCitation).toHaveBeenCalledOnce()
  expect(api.resolveCitation).toHaveBeenCalledWith('ssh-1', handle)
})

test('untrusted result text is never rendered as markup', () => {
  const result = parseKnowledgeServerResult(
    toolOutput({ unavailable: [{ kbId: 'kb-2', kbName: 'Secret', code: 'NO_ACCESS', message: 'x' }] })
  )!
  const { container } = render(<KnowledgeServerResultDetail result={result} />)
  expect(container.querySelector('script')).toBeNull()
  expect(screen.getByTestId('knowledge-server-unavailable')).toHaveTextContent('Secret：无权限')
  expect(screen.getAllByTestId('knowledge-server-citation-chip')).toHaveLength(1)
})

test('selections are canonical, bounded and replace only one connection workspace', () => {
  expect(
    normalizeKnowledgeHubSelection([
      { connectionId: 'khc-1', workspaceId: 'ws-1', kbIds: ['kb-2', 'kb-1', 'kb-2', '../x'] },
      { connectionId: 'khc-1', workspaceId: 'ws-1', kbIds: ['kb-3'] },
      { connectionId: 'https://x', workspaceId: 'ws', kbIds: ['kb'] },
      'junk',
    ])
  ).toEqual([{ connectionId: 'khc-1', workspaceId: 'ws-1', kbIds: ['kb-1', 'kb-2'] }])
  const selection = [
    { connectionId: 'a', workspaceId: 'w', kbIds: ['k1'] },
    { connectionId: 'b', workspaceId: 'w', kbIds: ['k2'] },
  ]
  expect(withScopeSelection(selection, 'a', 'w', [])).toEqual([selection[1]])
  expect(withScopeSelection(selection, 'b', 'w', ['k3', 'k2'])).toEqual([
    selection[0],
    { connectionId: 'b', workspaceId: 'w', kbIds: ['k2', 'k3'] },
  ])
})

function Entry({ draft = false }: { draft?: boolean }) {
  const { availability } = useKnowledgeServerAvailability(draft ? draftTarget : target, true)
  return <KnowledgeServerMenuEntry availability={availability} onOpen={() => {}} />
}

test('the composer entry needs the agent tool capability and an active connection', async () => {
  session.read.mockResolvedValue({ supported: false, threadId: 'thread-1', selection: [] })
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  const { unmount } = render(<Entry />)
  await waitFor(() => expect(session.read).toHaveBeenCalledWith('ssh-1', 'task-1', 'thread-1'))
  expect(screen.queryByTestId('knowledge-server-selector-entry')).toBeNull()
  unmount()

  session.read.mockResolvedValue({ supported: true, threadId: 'thread-1', selection: [] })
  api.listConnections.mockResolvedValue({ connections: [connection({ state: 'reloginRequired' })] })
  const second = render(<Entry />)
  await waitFor(() => expect(api.listConnections).toHaveBeenCalledTimes(2))
  expect(screen.queryByTestId('knowledge-server-selector-entry')).toBeNull()
  second.unmount()

  session.read.mockResolvedValue({
    supported: true,
    threadId: 'thread-1',
    selection: [{ connectionId: 'khc-1', workspaceId: 'ws-1', kbIds: ['kb-1', 'kb-2'] }],
  })
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  const third = render(<Entry />)
  expect(await screen.findByTestId('knowledge-server-selector-count')).toHaveTextContent('已选 2 个')
  expect(screen.getByTestId('knowledge-server-selector-entry')).toBeEnabled()
  third.unmount()

  session.status.mockResolvedValue({ supported: true, threadId: null, selection: [] })
  render(<Entry draft />)
  expect(await screen.findByTestId('knowledge-server-selector-entry')).toBeEnabled()
  expect(screen.getByTestId('knowledge-server-selector-count')).toHaveTextContent('未选择')
  expect(session.status).toHaveBeenCalledWith('ssh-1')
  expect(session.read).toHaveBeenCalledTimes(3)
})

test('the draft context menu confirms and clears local selection without session metadata', async () => {
  session.status.mockResolvedValue({ supported: true, threadId: null, selection: [] })
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.listKbs.mockResolvedValue(kbList(kb('kb-1', 'Backend KB'), kb('kb-2', 'Secret KB', false)))
  const onDraftSelectionChange = vi.fn()
  const onFileSelect = vi.fn()
  const menu = (draftSelection: typeof picked, ownerKey = draftTarget.ownerKey) => (
    <AddContextMenu
      disabled={false}
      onFileSelect={onFileSelect}
      knowledgeServerTarget={{ ...draftTarget, ownerKey, draftSelection, onDraftSelectionChange }}
    />
  )
  const { rerender } = render(menu([]))
  const open = async (count: string) => {
    fireEvent.click(screen.getByTestId('add-context-button'))
    const entry = await screen.findByTestId('knowledge-server-selector-entry')
    expect(screen.getByTestId('knowledge-server-selector-count')).toHaveTextContent(count)
    fireEvent.click(entry)
    return screen.findByTestId('knowledge-server-kb-option-kb-1')
  }
  const confirm = () => fireEvent.click(screen.getByTestId('knowledge-server-selector-save'))

  const option = await open('未选择')
  expect(screen.getByTestId('knowledge-server-selector-dialog')).toHaveTextContent('已选知识库从第一轮起可用')
  expect(screen.getByTestId('knowledge-server-kb-option-kb-2')).toBeDisabled()
  fireEvent.click(option)
  expect(onDraftSelectionChange).not.toHaveBeenCalled()
  confirm()
  expect(onDraftSelectionChange).toHaveBeenLastCalledWith(picked)
  expect(screen.queryByTestId('knowledge-server-selector-dialog')).toBeNull()

  rerender(menu(picked))
  const chosen = await open('已选 1 个')
  expect(chosen).toBeChecked()
  fireEvent.click(screen.getByTestId('knowledge-server-selector-clear'))
  expect(chosen).not.toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(onDraftSelectionChange).toHaveBeenCalledTimes(1)

  expect(await open('已选 1 个')).toBeChecked()
  fireEvent.click(screen.getByTestId('knowledge-server-selector-clear'))
  confirm()
  expect(onDraftSelectionChange).toHaveBeenCalledTimes(2)
  expect(onDraftSelectionChange).toHaveBeenLastCalledWith([])

  rerender(menu([]))
  await open('未选择')
  rerender(menu([], 'other-account'))
  expect(screen.queryByTestId('knowledge-server-selector-dialog')).toBeNull()
  rerender(menu([]))
  expect(screen.queryByTestId('knowledge-server-selector-dialog')).toBeNull()
  expect(session.read).not.toHaveBeenCalled()
  expect(session.write).not.toHaveBeenCalled()
})

test('the selector saves the chosen knowledge bases through the session metadata', async () => {
  api.listKbs.mockResolvedValue(kbList(kb('kb-1', 'Backend KB cad054'), kb('kb-2', 'Ops KB'), kb('kb-x', 'Secret KB', false)))
  const saved = [{ connectionId: 'khc-1', workspaceId: 'ws-1', kbIds: ['kb-1', 'kb-2'] }]
  session.write.mockResolvedValue({ supported: true, threadId: 'thread-1', selection: saved })
  const onSaved = vi.fn()
  const onClose = vi.fn()
  render(
    <KnowledgeServerSelectorDialog
      target={target}
      connections={[connection()]}
      initial={[{ connectionId: 'khc-1', workspaceId: 'ws-1', kbIds: ['kb-1'] }]}
      onClose={onClose}
      onSaved={onSaved}
    />
  )
  const backend = await screen.findByTestId('knowledge-server-kb-option-kb-1')
  expect(backend).toBeChecked()
  expect(screen.getByTestId('knowledge-server-kb-option-kb-x')).toBeDisabled()
  expect(screen.getByTestId('knowledge-server-selector-dialog')).toHaveTextContent('下一轮生效')
  fireEvent.click(screen.getByTestId('knowledge-server-kb-option-kb-2'))
  fireEvent.click(screen.getByTestId('knowledge-server-selector-save'))
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved))
  expect(session.write).toHaveBeenCalledWith('ssh-1', 'task-1', 'thread-1', saved)
  expect(onClose).toHaveBeenCalled()
})

test('switching accounts discards a late draft KB list for the previous owner', async () => {
  const oldList = kbList(kb('kb-old', 'Previous account KB'))
  const delayedList = Promise.withResolvers<typeof oldList>()
  api.listKbs.mockReturnValueOnce(delayedList.promise).mockResolvedValueOnce(kbList(kb('kb-1', 'Current account KB')))
  const onSaved = vi.fn()
  const dialog = (ownerKey: string) => (
    <KnowledgeServerSelectorDialog
      target={{ ...draftTarget, ownerKey }}
      connections={[connection()]}
      initial={[]}
      onClose={vi.fn()}
      onSaved={onSaved}
    />
  )
  const { rerender } = render(dialog('previous-account'))
  await waitFor(() => expect(api.listKbs).toHaveBeenCalledTimes(1))
  rerender(dialog('current-account'))
  const current = await screen.findByTestId('knowledge-server-kb-option-kb-1')
  await act(async () => delayedList.resolve(oldList))
  expect(screen.queryByTestId('knowledge-server-kb-option-kb-old')).toBeNull()
  fireEvent.click(current)
  fireEvent.click(screen.getByTestId('knowledge-server-selector-save'))
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(picked)
  expect(session.write).not.toHaveBeenCalled()
})

test('a saved session receipt is ignored after the selector moves to another target', async () => {
  api.listKbs.mockResolvedValue(kbList(kb('kb-1', 'Backend KB')))
  const receipt = { supported: true, threadId: 'thread-1', selection: picked }
  const delayedSave = Promise.withResolvers<typeof receipt>()
  session.write.mockReturnValueOnce(delayedSave.promise)
  const onSaved = vi.fn()
  const onClose = vi.fn()
  const dialog = (serverId: string) => (
    <KnowledgeServerSelectorDialog
      target={{ ...target, serverId }}
      connections={[connection()]}
      initial={picked}
      onClose={onClose}
      onSaved={onSaved}
    />
  )
  const { rerender } = render(dialog('ssh-1'))
  await screen.findByTestId('knowledge-server-kb-option-kb-1')
  fireEvent.click(screen.getByTestId('knowledge-server-selector-save'))
  expect(session.write).toHaveBeenCalledExactlyOnceWith('ssh-1', 'task-1', 'thread-1', picked)
  rerender(dialog('ssh-2'))
  await screen.findByTestId('knowledge-server-kb-option-kb-1')
  await act(async () => delayedSave.resolve(receipt))
  expect(onSaved).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
})

const snapshot: KnowledgeServerCitationSnapshot = {
  handle,
  kbName: 'Backend KB cad054',
  docTitle: 'public-handbook',
  chunkIndex: 2,
  excerpt: 'Proxy lives in settings.',
  retrievedAt: '2026-12-01T08:00:00Z',
}

function Chips() {
  return (
    <KnowledgeServerTargetContext.Provider value="ssh-1">
      <KnowledgeServerCitationChips citations={[snapshot]} />
    </KnowledgeServerTargetContext.Provider>
  )
}

test('an unavailable citation shows the reason and the snapshot taken when cited', async () => {
  api.resolveCitation.mockResolvedValue({
    connectionId: 'khc-1',
    workspaceId: 'ws-1',
    connectionRevision: 1,
    available: false,
    reason: 'notFound',
  })
  render(<Chips />)
  const chip = screen.getByTestId('knowledge-server-citation-chip')
  expect(chip).toHaveTextContent('public-handbook')
  expect(chip).toHaveTextContent('分块 3')
  fireEvent.click(chip)
  const panel = await screen.findByTestId('knowledge-server-citation-unavailable')
  expect(panel).toHaveAttribute('data-reason', 'deleted')
  expect(panel).toHaveTextContent('引用时快照')
  expect(panel).toHaveTextContent('Proxy lives in settings.')
  expect(api.resolveCitation).toHaveBeenCalledWith('ssh-1', handle)
  expect(navigation.navigateTo).not.toHaveBeenCalled()

  api.resolveCitation.mockRejectedValue(
    new GatewayRpcError('expired', -32040, {
      knowledgeHubError: { code: 'sessionExpired', message: 'x', retryable: false },
    })
  )
  fireEvent.click(chip)
  await waitFor(() =>
    expect(screen.getByTestId('knowledge-server-citation-unavailable')).toHaveAttribute(
      'data-reason',
      'signedOut'
    )
  )
})

test('an available citation previews the full chunk over the current transcript', async () => {
  api.resolveCitation.mockResolvedValue({
    connectionId: 'khc-1',
    workspaceId: 'ws-1',
    connectionRevision: 1,
    available: true,
    content: 'Proxy lives in settings. This sentence follows the excerpt.',
    citation: {
      kbId: 'kb-1',
      kbName: 'Backend KB cad054',
      docId: 'doc-1',
      docTitle: 'public-handbook',
      chunkId: 'chunk-3',
      chunkIndex: 2,
      excerpt: 'Proxy lives in settings.',
    },
  })
  render(<Chips />)
  const chip = screen.getByTestId('knowledge-server-citation-chip')
  chip.focus()
  fireEvent.click(chip)
  const preview = await screen.findByTestId('knowledge-hub-citation-dialog')
  expect(preview).toHaveTextContent('This sentence follows the excerpt.')
  expect(navigation.navigateTo).not.toHaveBeenCalled()
  fireEvent.click(within(preview).getByRole('button', { name: '关闭' }))
  expect(screen.queryByTestId('knowledge-hub-citation-dialog')).toBeNull()
  expect(chip).toHaveFocus()
  expect(screen.queryByTestId('knowledge-server-citation-unavailable')).toBeNull()
})

test.each(['local_knowledge_search', 'KnowledgeServer'])('links only same-turn %s citations', async toolName => {
  const unknown = 'kh1:khc-9:ws-1:kb-1:doc-1:chunk-9'
  const known = collectKnowledgeServerCitations([
    { type: 'tool', toolName, toolOutput: toolOutput({ tool: toolName }) },
    { type: 'tool', toolName: 'Read', toolOutput: toolOutput({ citations: [{ handle: unknown }] }) },
  ])
  expect([...known.keys()]).toEqual([handle])
  const markdown = `Proxy lives in settings ${handle}. Other ${unknown}\n\n\`${handle}\`\n\n\`\`\`\n${handle}\n\`\`\``
  const linked = linkKnowledgeServerHandles(markdown, known)
  expect(linked).toContain(`settings [kh1](#kh-cite:${handle}).`)
  expect(linked).toContain(`Other ${unknown}`)
  expect(linked).toContain(`\`${handle}\``)
  expect(linked).toContain(`\`\`\`\n${handle}\n\`\`\``)
  expect(linkKnowledgeServerHandles(markdown, new Map())).toBe(markdown)
  expect(knowledgeServerCitationHandle(`#kh-cite:${handle}`)).toBe(handle)
  expect(knowledgeServerCitationHandle(handle)).toBe(handle)
  expect(knowledgeServerCitationHandle('#kh-cite:https://evil.example')).toBeNull()
  expect(knowledgeServerCitationHandle('https://evil.example')).toBeNull()

  api.resolveCitation.mockResolvedValue({
    connectionId: 'khc-1',
    workspaceId: 'ws-1',
    connectionRevision: 1,
    available: false,
    reason: 'forbidden',
  })
  render(
    <KnowledgeServerTargetContext.Provider value="ssh-1">
      <KnowledgeServerCitationsContext.Provider value={known}>
        <p>
          <KnowledgeServerInlineCitation handle={handle} />
          <KnowledgeServerInlineCitation handle={unknown} />
        </p>
      </KnowledgeServerCitationsContext.Provider>
    </KnowledgeServerTargetContext.Provider>
  )
  const chip = screen.getByTestId('knowledge-server-citation-chip')
  expect(chip).toHaveTextContent('[1]')
  expect(chip).toHaveTextContent('public-handbook')
  expect(screen.getByText(unknown)).toBeInTheDocument()
  fireEvent.click(chip)
  const panel = await screen.findByTestId('knowledge-server-citation-unavailable')
  expect(panel).toHaveAttribute('data-reason', 'noAccess')
  expect(panel).toHaveTextContent('引用时快照')
})
