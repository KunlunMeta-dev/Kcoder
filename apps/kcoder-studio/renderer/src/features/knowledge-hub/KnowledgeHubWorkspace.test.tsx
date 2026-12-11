import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import { KnowledgeHubUnsupportedError } from '@/kcoder/gatewayKnowledgeHub'
import type {
  KnowledgeHubCapabilities,
  KnowledgeHubConnection,
  KnowledgeHubDocument,
  KnowledgeHubKnowledgeBase,
} from '@/kcoder/knowledgeHubApi'
import { KnowledgeHubWorkspace } from './KnowledgeHubWorkspace'
import { openKnowledgeHubCitation, peekKnowledgeHubOpenRequest } from './knowledgeHubOpenRequest'

const api = vi.hoisted(() => ({
  listConnections: vi.fn(),
  refreshConnection: vi.fn(),
  features: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  remove: vi.fn(),
  selectWorkspace: vi.fn(),
  capabilities: vi.fn(),
  listKbs: vi.fn(),
  readKb: vi.fn(),
  listDocs: vi.fn(),
  statusBatch: vi.fn(),
  preview: vi.fn(),
  listChunks: vi.fn(),
  searchTest: vi.fn(),
  readKbDocument: vi.fn(),
}))
vi.mock('@/kcoder/knowledgeHubApi', () => ({
  knowledgeHubApi: api,
  // A target without knowledgeHubWriteV1: write actions stay hidden.
  knowledgeHubFeaturesApi: { read: api.features },
}))
vi.mock('@/features/workbench/useWorkbench', () => ({
  useWorkbench: () => ({
    state: {
      devices: [
        {
          device_id: 'ssh-1',
          name: 'Build host',
          device_type: 'remote',
          capabilities: ['kcoder-gateway', 'kcoder-gateway-local'],
        },
      ],
    },
  }),
}))
vi.mock('@/kcoder/usePluginTargetScope', () => ({
  usePluginTargetScope: (id: string) => ({ key: id, isCurrent: () => true }),
}))

const scope = { connectionId: 'c1', workspaceId: 'w1', connectionRevision: 1 }

function connection(overrides: Partial<KnowledgeHubConnection> = {}): KnowledgeHubConnection {
  return {
    connectionId: 'c1',
    revision: 1,
    state: 'active',
    adapter: 'kunlun-kb',
    baseUrl: 'http://127.0.0.1:18080',
    createdAtMs: 1,
    displayName: 'admin @ 127.0.0.1:18080',
    insecureTransport: false,
    activeWorkspaceId: 'w1',
    principal: { displayName: 'Admin', login: 'admin', role: 'admin', userId: 'u1' },
    serverIdentity: { apiVersion: 'v1', product: 'Kunlun KB', version: '1.2.0' },
    tokenStorage: 'file',
    workspaces: [{ id: 'w1', name: 'Research', role: 'owner' }],
    ...overrides,
  }
}

function capabilities(operations: Record<string, boolean | string> = {}): KnowledgeHubCapabilities {
  const names = new Set(['kb.read', 'doc.read', 'doc.preview', 'chunk.read', 'search', ...Object.keys(operations)])
  const entries = [...names].map(name => {
    const value = operations[name] ?? true
    return [name, value === true ? { supported: true } : { supported: false, reason: value }]
  })
  return {
    operations: Object.fromEntries(entries),
    limits: { maxBatchIds: 50, maxPageSize: 100, maxSearchTopK: 30, maxUploadBytes: 1 },
    classificationLevels: [{ key: 'internal', label: 'Internal', level: 1 }],
  }
}

const kb: KnowledgeHubKnowledgeBase = {
  id: 'kb1',
  name: 'Backend KB',
  workspaceId: 'w1',
  status: 'active',
  classification: 1,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-02T00:00:00Z',
  access: { role: 'owner', canRead: true, canUpload: true, canEdit: true, canManage: true },
  stats: { documentCount: 1, chunkCount: 3, failedCount: 0, processingCount: 1, storageBytes: 2048 },
}

const document = (status: KnowledgeHubDocument['status']): KnowledgeHubDocument => ({
  id: 'd1',
  kbId: 'kb1',
  workspaceId: 'w1',
  title: 'Expense policy',
  sourceType: 'file',
  status,
  classification: 1,
  chunkCount: 3,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-02T00:00:00Z',
})

const hubError = (code: string, extra: Record<string, unknown> = {}) =>
  new GatewayRpcError('failure', -32040, {
    knowledgeHubError: { code, message: 'adapter message', retryable: false, ...extra },
  })

beforeEach(async () => {
  vi.resetAllMocks()
  window.localStorage.clear()
  await i18n.changeLanguage('zh-CN')
  api.features.mockResolvedValue({ supported: true, chat: true, write: false })
  api.capabilities.mockResolvedValue({ ...scope, capabilities: capabilities() })
  api.listKbs.mockResolvedValue({ ...scope, items: [kb], nextCursor: null })
  api.listDocs.mockResolvedValue({ ...scope, items: [document('ready')], nextCursor: null })
})

afterEach(() => {
  vi.useRealTimers()
})

test('without a connection only the prerequisite and the connect action are shown', async () => {
  api.listConnections.mockResolvedValue({ connections: [] })
  render(<KnowledgeHubWorkspace />)
  const gate = await screen.findByTestId('knowledge-hub-gate')
  expect(within(gate).getByText(/Kunlun KB/)).toBeInTheDocument()
  expect(screen.getByTestId('knowledge-hub-connect')).toBeEnabled()
  expect(screen.queryByTestId('knowledge-hub-kb-list')).toBeNull()
  expect(screen.queryByTestId('knowledge-hub-loading')).toBeNull()
  expect(screen.queryByTestId('knowledge-hub-source')).toBeNull()
  expect(api.listKbs).not.toHaveBeenCalled()
})

test('an older target asks for an upgrade instead of showing an empty state', async () => {
  api.listConnections.mockRejectedValue(new KnowledgeHubUnsupportedError())
  render(<KnowledgeHubWorkspace />)
  expect(await screen.findByTestId('knowledge-hub-upgrade')).toHaveTextContent('请升级')
  expect(screen.queryByTestId('knowledge-hub-connect')).toBeNull()
})

test('sign-in clears the password, shows one error line per class and then opens the workspace', async () => {
  api.listConnections.mockResolvedValue({ connections: [] })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-connect'))
  const address = screen.getByTestId('knowledge-hub-address')
  fireEvent.change(address, { target: { value: 'http://192.168.10.5:8080' } })
  expect(screen.getByTestId('knowledge-hub-insecure-warning')).toBeInTheDocument()
  fireEvent.change(address, { target: { value: 'http://127.0.0.1:18080' } })
  expect(screen.queryByTestId('knowledge-hub-insecure-warning')).toBeNull()
  fireEvent.change(screen.getByTestId('knowledge-hub-username'), { target: { value: 'admin' } })
  const password = screen.getByTestId('knowledge-hub-password')
  fireEvent.change(password, { target: { value: 'wrong' } })
  api.login.mockRejectedValueOnce(hubError('invalidCredentials', { requestId: 'req-9' }))
  fireEvent.click(screen.getByTestId('knowledge-hub-login-submit'))
  expect(password).toHaveValue('')
  const error = await screen.findByTestId('knowledge-hub-login-error')
  expect(error).toHaveAttribute('data-failure-kind', 'invalidCredentials')
  expect(error).toHaveTextContent('用户名或密码错误')
  expect(within(error).getByText('req-9')).not.toBeVisible()
  expect(api.login).toHaveBeenCalledWith('ssh-1', {
    baseUrl: 'http://127.0.0.1:18080',
    username: 'admin',
    password: 'wrong',
  })

  fireEvent.change(password, { target: { value: 'x' } })
  api.login.mockRejectedValueOnce(hubError('unreachable', { reason: 'timeout' }))
  fireEvent.click(screen.getByTestId('knowledge-hub-login-submit'))
  await waitFor(() =>
    expect(screen.getByTestId('knowledge-hub-login-error')).toHaveTextContent('「Build host」')
  )

  fireEvent.change(password, { target: { value: 'right' } })
  api.login.mockResolvedValueOnce({ created: true, connection: connection() })
  fireEvent.click(screen.getByTestId('knowledge-hub-login-submit'))
  expect(await screen.findByTestId('knowledge-hub-kb-kb1')).toBeInTheDocument()
  expect(screen.queryByTestId('knowledge-hub-login-dialog')).toBeNull()
  expect(screen.getByTestId('knowledge-hub-source')).toHaveTextContent('127.0.0.1:18080 · Admin · Research')
})

test('an expired session offers a password-only sign-in bound to the same connection', async () => {
  api.listConnections.mockResolvedValue({
    connections: [connection({ state: 'reloginRequired', revision: 2 })],
  })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-relogin'))
  expect(screen.getByTestId('knowledge-hub-address')).toHaveAttribute('readonly')
  expect(screen.getByTestId('knowledge-hub-username')).toHaveAttribute('readonly')
  expect(screen.getByTestId('knowledge-hub-username')).toHaveValue('admin')
  expect(api.listKbs).not.toHaveBeenCalled()
  fireEvent.change(screen.getByTestId('knowledge-hub-password'), { target: { value: 'secret' } })
  api.login.mockResolvedValueOnce({ created: false, connection: connection({ revision: 3 }) })
  api.listKbs.mockResolvedValue({ ...scope, connectionRevision: 3, items: [kb], nextCursor: null })
  fireEvent.click(screen.getByTestId('knowledge-hub-login-submit'))
  await screen.findByTestId('knowledge-hub-kb-kb1')
  expect(api.login).toHaveBeenCalledWith('ssh-1', {
    baseUrl: 'http://127.0.0.1:18080',
    username: 'admin',
    password: 'secret',
    connectionId: 'c1',
  })
  expect(screen.queryByTestId('knowledge-hub-relogin-banner')).toBeNull()
})

test('results echoing another revision are discarded and the connection list is reloaded', async () => {
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.listKbs.mockResolvedValueOnce({ ...scope, connectionRevision: 2, items: [kb], nextCursor: null })
  render(<KnowledgeHubWorkspace />)
  await waitFor(() => expect(api.listConnections).toHaveBeenCalledTimes(2))
  expect(screen.queryByTestId('knowledge-hub-kb-kb1')).toBeNull()
  api.listKbs.mockResolvedValueOnce({ ...scope, connectionId: 'other', items: [kb], nextCursor: null })
  fireEvent.change(screen.getByTestId('knowledge-hub-kb-filter'), { target: { value: 'Back' } })
  await waitFor(() => expect(api.listKbs).toHaveBeenCalledTimes(2))
  expect(screen.queryByTestId('knowledge-hub-kb-kb1')).toBeNull()
})

test('an unreachable refresh keeps the last projection with the failure time', async () => {
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  render(<KnowledgeHubWorkspace />)
  await screen.findByTestId('knowledge-hub-kb-kb1')
  api.listKbs.mockRejectedValueOnce(hubError('unreachable'))
  fireEvent.change(screen.getByTestId('knowledge-hub-kb-filter'), { target: { value: 'x' } })
  expect(await screen.findByTestId('knowledge-hub-stale')).toHaveTextContent('数据可能已过期，最近一次连接失败于')
  expect(screen.getByTestId('knowledge-hub-kb-kb1')).toBeInTheDocument()
})

test('status polling runs only for non-terminal documents and stops at a terminal state', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.listDocs.mockResolvedValue({ ...scope, items: [document('processing')], nextCursor: null })
  api.statusBatch
    .mockResolvedValueOnce({
      ...scope,
      items: [{ id: 'd1', status: 'processing', chunkCount: 0, updatedAt: '2' }],
      missing: [],
    })
    .mockResolvedValueOnce({
      ...scope,
      items: [{ id: 'd1', status: 'ready', chunkCount: 3, updatedAt: '3' }],
      missing: [],
    })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  await screen.findByTestId('knowledge-hub-doc-d1')
  expect(api.statusBatch).not.toHaveBeenCalled()
  await act(() => vi.advanceTimersByTimeAsync(2_000))
  expect(api.statusBatch).toHaveBeenCalledWith('ssh-1', 'c1', ['d1'])
  await act(() => vi.advanceTimersByTimeAsync(2_000))
  expect(api.statusBatch).toHaveBeenCalledTimes(2)
  await waitFor(() =>
    expect(screen.getByTestId('knowledge-hub-doc-d1').querySelector('[data-status]')).toHaveAttribute(
      'data-status',
      'ready'
    )
  )
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(api.statusBatch).toHaveBeenCalledTimes(2)
})

test('capabilities hide unsupported features with the reason', async () => {
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.capabilities.mockImplementation(async (_server: string, _connection: string, kbId?: string) => ({
    ...scope,
    capabilities: kbId ? capabilities({ search: 'roleRequired' }) : capabilities(),
  }))
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  await screen.findByTestId('knowledge-hub-doc-d1')
  await waitFor(() => expect(api.capabilities).toHaveBeenCalledWith('ssh-1', 'c1', 'kb1'))
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-search'))
  expect(await screen.findByTestId('knowledge-hub-unavailable')).toHaveTextContent('需要该知识库的读取权限')
  expect(screen.queryByTestId('knowledge-hub-search-run')).toBeNull()
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-details'))
  expect(screen.getByTestId('knowledge-hub-kb-access')).toHaveTextContent('owner')
})

test('a retrieval test sends bounded parameters and offers citation handles', async () => {
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.searchTest.mockResolvedValue({
    ...scope,
    tookMs: 12,
    rewrittenQuery: 'Expense handbook',
    hits: [
      {
        chunkId: 'k1',
        citationHandle: 'kh1:c1:w1:kb1:d1:k1',
        content: 'Expense policy text',
        docId: 'd1',
        docTitle: 'Expense policy',
        index: 0,
        kbId: 'kb1',
        kbName: 'Backend KB',
        matchType: 'hybrid',
        score: 0.8123,
      },
    ],
  })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  await screen.findByTestId('knowledge-hub-doc-d1')
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-search'))
  fireEvent.change(await screen.findByTestId('knowledge-hub-search-query'), {
    target: { value: 'expense policy' },
  })
  fireEvent.change(screen.getByTestId('knowledge-hub-search-topk'), { target: { value: '99' } })
  fireEvent.click(screen.getByTestId('knowledge-hub-search-run'))
  await waitFor(() => expect(api.searchTest).toHaveBeenCalled())
  expect(screen.getByTestId('knowledge-hub-search-query-rewrite')).toBeDisabled()
  expect(screen.getByText(/请升级当前运行目标的 KCoder，以使用查询改写/)).toBeInTheDocument()
  expect(api.refreshConnection).not.toHaveBeenCalled()
  expect(api.searchTest.mock.calls.at(-1)?.[1]).not.toHaveProperty('queryRewrite')
  const hit = await screen.findByTestId('knowledge-hub-search-hit')
  expect(screen.getByTestId('knowledge-hub-search-rewrites')).toHaveTextContent('Expense handbook')
  expect(api.searchTest).toHaveBeenCalledWith('ssh-1', expect.objectContaining({
    connectionId: 'c1',
    kbIds: ['kb1'],
    query: 'expense policy',
    mode: 'hybrid',
    topK: 30,
    rerank: true,
  }))
  expect(hit).toHaveTextContent('Expense policy')
  expect(within(hit).getByTestId('knowledge-hub-copy-citation')).toHaveAttribute('title', 'kh1:c1:w1:kb1:d1:k1')
})

test('query rewriting is opt-in and shows all alternatives plus original-query fallback', async () => {
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.features.mockResolvedValue({ supported: true, chat: true, write: false, queryRewrite: true })
  api.capabilities.mockResolvedValue({ ...scope, capabilities: capabilities({ 'search.queryRewrite': true }) })
  api.searchTest
    .mockResolvedValueOnce({ ...scope, hits: [] })
    .mockResolvedValueOnce({
      ...scope, hits: [], rewrittenQuery: 'Proxy setup', queryRewrites: ['Proxy setup', 'Configure proxy'],
      diagnostics: { queryRewriteOutcome: 'ok' },
    })
    .mockResolvedValueOnce({ ...scope, hits: [], diagnostics: { queryRewriteOutcome: 'no_model' } })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-search'))
  const rewrite = await screen.findByTestId('knowledge-hub-search-query-rewrite')
  await waitFor(() => expect(rewrite).toBeEnabled())
  expect(api.refreshConnection).not.toHaveBeenCalled()
  expect(rewrite).not.toBeChecked()
  fireEvent.change(screen.getByTestId('knowledge-hub-search-query'), { target: { value: 'proxy' } })
  const run = () => fireEvent.click(screen.getByTestId('knowledge-hub-search-run'))
  run()
  await screen.findByTestId('knowledge-hub-search-results')
  expect(api.searchTest.mock.calls[0][1]).not.toHaveProperty('queryRewrite')

  fireEvent.click(rewrite)
  run()
  expect(within(await screen.findByTestId('knowledge-hub-search-rewrites')).getAllByRole('listitem').map(item => item.textContent))
    .toEqual(['Proxy setup', 'Configure proxy'])
  expect(api.searchTest.mock.calls[1][1]).toHaveProperty('queryRewrite', true)
  run()
  expect(await screen.findByTestId('knowledge-hub-search-rewrite-outcome')).toHaveTextContent('服务器没有可用的改写模型，已使用原查询检索')
  expect(screen.queryByTestId('knowledge-hub-search-rewrites')).toBeNull()
})

test('connection details can explicitly refresh server capability for the open knowledge base', async () => {
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.listKbs.mockResolvedValue({ ...scope, items: [
    { ...kb, retrieval: { mode: 'hybrid', topK: 10, rerankEnabled: true, queryRewrite: true } },
  ], nextCursor: null })
  api.features.mockResolvedValue({ supported: true, chat: true, write: false, queryRewrite: true })
  let supportsRewrite = false
  api.capabilities.mockImplementation(async () => ({
    ...scope,
    capabilities: capabilities(supportsRewrite ? { 'search.queryRewrite': true } : {}),
  }))
  api.refreshConnection.mockImplementation(async () => {
    supportsRewrite = true
    return { connection: connection(), changed: false }
  })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  fireEvent.click(screen.getByTestId('knowledge-hub-source'))
  fireEvent.click(await screen.findByText('连接详情'))
  const refresh = await screen.findByTestId('knowledge-hub-connection-refresh')
  expect(api.refreshConnection).not.toHaveBeenCalled()
  fireEvent.click(refresh)
  expect(await screen.findByText('已刷新服务器能力。')).toBeInTheDocument()
  expect(api.refreshConnection).toHaveBeenCalledExactlyOnceWith('ssh-1', 'c1', 1)
  const details = screen.getByTestId('knowledge-hub-connection-details')
  fireEvent.click(within(details).getByRole('button', { name: '关闭' }))
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-search'))
  await waitFor(() => expect(screen.getByTestId('knowledge-hub-search-query-rewrite')).toBeEnabled())
  expect(api.refreshConnection).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-details'))
  const setting = screen.getByText('问答查询改写')
  expect(setting.nextElementSibling).toHaveTextContent('开启')
})

test('opening retrieval testing refreshes a pre-upgrade connection and keeps an in-flight plain search usable', async () => {
  let revision = 1
  let finishCheck!: () => void
  let finishSearch!: () => void
  const check = new Promise<void>(resolve => { finishCheck = resolve })
  const search = new Promise<void>(resolve => { finishSearch = resolve })
  const scoped = () => ({ ...scope, connectionRevision: revision })
  api.features.mockResolvedValue({ supported: true, chat: true, write: false, queryRewrite: true })
  api.listConnections.mockImplementation(async () => ({ connections: [connection({ revision })] }))
  api.capabilities.mockImplementation(async () => ({
    ...scoped(), capabilities: capabilities({ 'search.queryRewrite': revision === 1 ? 'serverFeatureDisabled' : true }),
  }))
  api.listKbs.mockImplementation(async () => ({ ...scoped(), items: [kb] }))
  api.refreshConnection.mockImplementation(async () => {
    await check
    revision = 2
    return { connection: connection({ revision }), changed: true }
  })
  api.searchTest.mockImplementationOnce(async () => { await search; return { ...scope, hits: [] } })
    .mockImplementationOnce(async () => ({ ...scoped(), hits: [] }))
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  await screen.findByTestId('knowledge-hub-doc-d1')
  expect(api.refreshConnection).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-search'))
  await waitFor(() => expect(api.refreshConnection).toHaveBeenCalledExactlyOnceWith('ssh-1', 'c1', 1))
  const rewrite = screen.getByTestId('knowledge-hub-search-query-rewrite')
  expect(rewrite).toBeDisabled()
  const query = screen.getByTestId('knowledge-hub-search-query')
  fireEvent.change(query, { target: { value: 'keep this query' } })
  const run = screen.getByTestId('knowledge-hub-search-run')
  fireEvent.click(run)
  expect(api.searchTest.mock.calls[0][1]).not.toHaveProperty('queryRewrite')
  await act(async () => finishCheck())
  await waitFor(() => expect(rewrite).toBeEnabled())
  expect(query).toHaveValue('keep this query')
  await act(async () => finishSearch())
  expect(run).toBeEnabled()
  fireEvent.click(rewrite)
  fireEvent.click(run)
  await screen.findByTestId('knowledge-hub-search-results')
  expect(api.searchTest.mock.calls[1][1]).toMatchObject({ query: 'keep this query', queryRewrite: true })
  expect(api.refreshConnection).toHaveBeenCalledTimes(1)
})

test('an unsuccessful deployment check can be retried inline and is not repeated on navigation', async () => {
  api.features.mockResolvedValue({ supported: true, chat: true, write: false, queryRewrite: true })
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.listKbs.mockResolvedValue({ ...scope, items: [kb, { ...kb, id: 'kb2', name: 'Second library' }] })
  api.refreshConnection.mockRejectedValueOnce(new Error('temporarily offline'))
    .mockResolvedValueOnce({ connection: connection(), changed: false })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-search'))
  await screen.findByText('未能确认查询改写能力，可以重试。')
  expect(api.refreshConnection).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-kb2'))
  await screen.findByText('未能确认查询改写能力，可以重试。')
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-details'))
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-search'))
  expect(api.refreshConnection).toHaveBeenCalledTimes(1)
  fireEvent.click(await screen.findByTestId('knowledge-hub-search-refresh'))
  await screen.findByText('此服务器未开启该功能。')
  expect(screen.getByTestId('knowledge-hub-search-query-rewrite')).toBeDisabled()
  expect(api.refreshConnection).toHaveBeenCalledTimes(2)
})

test('retrying an unknown runtime feature reads the negotiation before probing the deployment', async () => {
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.features.mockRejectedValueOnce(new Error('disconnected'))
    .mockResolvedValue({ supported: true, chat: true, write: false, queryRewrite: true })
  api.capabilities.mockResolvedValue({ ...scope, capabilities: capabilities({ 'search.queryRewrite': true }) })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-search'))
  await screen.findByText('未能确认查询改写能力，可以重试。')
  const rewrite = screen.getByTestId('knowledge-hub-search-query-rewrite')
  expect(rewrite).toBeDisabled()
  fireEvent.click(screen.getByTestId('knowledge-hub-search-refresh'))
  await waitFor(() => expect(rewrite).toBeEnabled())
  expect(api.refreshConnection).not.toHaveBeenCalled()
})

test('a denied library capability stays disabled even when the connection supports rewriting', async () => {
  api.features.mockResolvedValue({ supported: true, chat: true, write: false, queryRewrite: true })
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  api.capabilities.mockImplementation(async (_server, _connection, kbId) => ({
    ...scope, capabilities: capabilities({ 'search.queryRewrite': kbId ? 'roleRequired' : true }),
  }))
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-tab-search'))
  await screen.findByText('需要该知识库的读取权限。')
  expect(screen.getByTestId('knowledge-hub-search-query-rewrite')).toBeDisabled()
  expect(api.refreshConnection).not.toHaveBeenCalled()
})

const chunk = (id: string, index: number) => ({
  id,
  docId: 'd1',
  kbId: 'kb1',
  docTitle: 'Expense policy',
  kbName: 'Backend KB',
  index,
  chunkType: 'text',
  content: `content ${index}`,
  classification: 1,
  enabled: true,
  updatedAt: '2026-11-02T00:00:00Z',
  citationHandle: `kh1:c1:w2:kb1:d1:${id}`,
})

test('a citation switches to its workspace and opens the document at the cited chunk', async () => {
  const twoWorkspaces = connection({
    workspaces: [
      { id: 'w1', name: 'Research', role: 'owner' },
      { id: 'w2', name: 'Ops', role: 'viewer' },
    ],
  })
  api.listConnections.mockResolvedValue({ connections: [twoWorkspaces] })
  api.selectWorkspace.mockResolvedValue({
    connection: { ...twoWorkspaces, activeWorkspaceId: 'w2', revision: 2 },
  })
  const w2 = { connectionId: 'c1', workspaceId: 'w2', connectionRevision: 2 }
  api.capabilities.mockResolvedValue({ ...w2, capabilities: capabilities() })
  api.listKbs.mockResolvedValue({ ...w2, items: [kb], nextCursor: null })
  api.listDocs.mockResolvedValue({ ...w2, items: [], nextCursor: null })
  api.readKbDocument.mockResolvedValue({ ...w2, document: document('ready') })
  // The cited chunk is on the second page; the dialog pages until it is loaded.
  api.listChunks
    .mockResolvedValueOnce({ ...w2, items: [chunk('ch0', 0)], nextCursor: 'p2' })
    .mockResolvedValueOnce({ ...w2, items: [chunk('ch7', 7)], nextCursor: null })
  openKnowledgeHubCitation({
    serverId: 'ssh-1',
    connectionId: 'c1',
    workspaceId: 'w2',
    kbId: 'kb1',
    docId: 'd1',
    chunkId: 'ch7',
    chunkIndex: 7,
  })
  render(<KnowledgeHubWorkspace />)
  await waitFor(() => expect(api.selectWorkspace).toHaveBeenCalledWith('ssh-1', 'c1', 'w2', 1))
  const dialog = await screen.findByTestId('knowledge-hub-document-dialog')
  const focused = await within(dialog).findByTestId('knowledge-hub-chunk-focused')
  expect(focused).toHaveTextContent('content 7')
  expect(api.readKbDocument).toHaveBeenCalledWith('ssh-1', 'c1', 'd1')
  expect(api.listChunks).toHaveBeenLastCalledWith(
    'ssh-1',
    expect.objectContaining({ connectionId: 'c1', docId: 'd1', cursor: 'p2' })
  )
  expect(peekKnowledgeHubOpenRequest()).toBeNull()
})

test('a citation for a removed connection is dropped with the reason', async () => {
  api.listConnections.mockResolvedValue({ connections: [connection()] })
  openKnowledgeHubCitation({
    serverId: 'ssh-1',
    connectionId: 'gone',
    workspaceId: 'w1',
    kbId: 'kb1',
    docId: 'd1',
    chunkId: 'ch1',
    chunkIndex: 1,
  })
  render(<KnowledgeHubWorkspace />)
  expect(await screen.findByTestId('knowledge-hub-notice')).toHaveTextContent('已被移除')
  expect(api.readKbDocument).not.toHaveBeenCalled()
  expect(peekKnowledgeHubOpenRequest()).toBeNull()
})
