import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import type {
  KnowledgeHubCapabilities,
  KnowledgeHubChunk,
  KnowledgeHubConnection,
  KnowledgeHubDocument,
  KnowledgeHubKnowledgeBase,
  KnowledgeHubOperation,
} from '@/kcoder/knowledgeHubApi'
import { KnowledgeHubWorkspace } from './KnowledgeHubWorkspace'
import { classifyKnowledgeHubFailure } from './knowledgeHubErrors'
import { stageKnowledgeHubFile } from '@/kcoder/knowledgeHubApi'
import {
  droppedCandidates,
  fileTypeAccepted,
  isUnknownOutcome,
  planUploads,
  supportedTypesSummary,
  writeAccess,
} from './knowledgeHubWrite'

test('a dropped folder keeps readable siblings and other dropped files when one entry is unreadable', async () => {
  const good = new File(['hello'], 'inside.md')
  const loose = new File(['world'], 'outside.md')
  const entries = [
    { name: 'missing.md', isFile: true, file: (_ok: unknown, fail: () => void) => fail() },
    { name: good.name, isFile: true, file: (ok: (file: File) => void) => ok(good) },
  ]
  const folder = {
    name: 'handbook', isDirectory: true,
    createReader: () => {
      const pages = [entries.slice(0, 1), entries.slice(1), []]
      return { readEntries: (ok: (page: unknown[]) => void) => ok(pages.shift() ?? []) }
    },
  }
  const items = [
    { kind: 'file', webkitGetAsEntry: () => folder },
    { kind: 'file', getAsFile: () => loose },
  ] as unknown as DataTransferItemList
  const found = await droppedCandidates(items, null)
  expect(found.candidates).toEqual([{ file: good, relativePath: 'handbook/inside.md' }, { file: loose, relativePath: null }])
  expect(found.skipped).toEqual([{ name: 'handbook/missing.md', reason: 'unreadable' }])
})

test('a full drop stops reading directory pages after the first overflow', async () => {
  const sample = new File(['x'], 'sample.md')
  const entries = Array.from({ length: 501 }, (_, i) => ({
    name: `${i}.md`, isFile: true, file: (ok: (file: File) => void) => ok(sample),
  }))
  const readEntries = vi.fn((ok: (page: unknown[]) => void) => ok(entries))
  const folder = { name: 'many', isDirectory: true, createReader: () => ({ readEntries }) }
  const items = [{ kind: 'file', webkitGetAsEntry: () => folder }] as unknown as DataTransferItemList
  const found = await droppedCandidates(items, null)
  expect(found.candidates).toHaveLength(500)
  expect(found.skipped).toEqual([{ name: 'many/500.md', reason: 'batchLimit' }])
  expect(readEntries).toHaveBeenCalledTimes(1)
})

const api = vi.hoisted(() => ({
  listConnections: vi.fn(),
  capabilities: vi.fn(),
  listKbs: vi.fn(),
  readKb: vi.fn(),
  listDocs: vi.fn(),
  statusBatch: vi.fn(),
  preview: vi.fn(),
  listChunks: vi.fn(),
}))
const write = vi.hoisted(() => ({
  createKb: vi.fn(),
  updateKb: vi.fn(),
  deleteKb: vi.fn(),
  upload: vi.fn(),
  updateDoc: vi.fn(),
  docAction: vi.fn(),
  updateChunk: vi.fn(),
  operations: vi.fn(),
  readOperation: vi.fn(),
  reconcile: vi.fn(),
}))
const features = vi.hoisted(() => ({ write: true, kbSettings: false, console: false }))
const consoleRead = vi.hoisted(() => vi.fn())
vi.mock('@/kcoder/knowledgeHubConsole', () => ({
  knowledgeConsoleApi: () => ({ read: consoleRead, supports: () => false }),
}))
vi.mock('@/kcoder/knowledgeHubApi', () => ({
  knowledgeHubApi: api,
  knowledgeHubWriteApi: write,
  knowledgeHubFeaturesApi: {
    read: async () => ({ supported: true, chat: true, write: features.write, kbSettings: features.kbSettings, console: features.console }),
  },
  newKnowledgeHubOperationId: () => `op-${Math.random().toString(16).slice(2, 14)}`,
  stageKnowledgeHubFile: vi.fn(),
  releaseKnowledgeHubStagedFile: vi.fn(async () => ({})),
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

const connection: KnowledgeHubConnection = {
  connectionId: 'c1',
  revision: 1,
  state: 'active',
  adapter: 'kunlun-kb',
  baseUrl: 'http://127.0.0.1:18080',
  createdAtMs: 1,
  displayName: 'admin @ 127.0.0.1:18080',
  insecureTransport: false,
  activeWorkspaceId: 'w1',
  principal: { displayName: 'Admin', login: 'admin', role: 'user', userId: 'u1', clearance: 2 },
  serverIdentity: { apiVersion: '1', product: 'kunlun-kb', version: '0.1.0' },
  tokenStorage: 'file',
  workspaces: [{ id: 'w1', name: 'Research', role: 'editor' }],
}

function capabilities(): KnowledgeHubCapabilities {
  const names = ['kb.read', 'doc.read', 'doc.preview', 'chunk.read', 'search', 'kb.write', 'doc.upload', 'doc.manage', 'chunk.write']
  return {
    operations: Object.fromEntries(names.map(name => [name, { supported: true }])),
    limits: { maxBatchIds: 50, maxPageSize: 100, maxSearchTopK: 30, maxUploadBytes: 1024 },
    classificationLevels: [
      { key: 'public', label: '公开', level: 0 },
      { key: 'internal', label: '内部', level: 1 },
      { key: 'confidential', label: '秘密', level: 2 },
      { key: 'secret', label: '机密', level: 3 },
    ],
  }
}

const kb = (access: Partial<KnowledgeHubKnowledgeBase['access']> = {}): KnowledgeHubKnowledgeBase => ({
  id: 'kb1',
  name: 'Backend KB',
  workspaceId: 'w1',
  status: 'active',
  classification: 1,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-02T00:00:00Z',
  access: { role: 'manager', canRead: true, canUpload: true, canEdit: true, canManage: true, ...access },
  stats: { documentCount: 1, chunkCount: 1, failedCount: 0, processingCount: 0, storageBytes: 10 },
})

const doc: KnowledgeHubDocument = {
  id: 'd1',
  kbId: 'kb1',
  workspaceId: 'w1',
  title: 'Expense policy',
  sourceType: 'text',
  status: 'ready',
  classification: 1,
  chunkCount: 1,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-02T00:00:00Z',
}

const chunk: KnowledgeHubChunk = {
  id: 'ch1',
  docId: 'd1',
  kbId: 'kb1',
  docTitle: 'Expense policy',
  kbName: 'Backend KB',
  index: 0,
  chunkType: 'text',
  content: 'Original text.',
  contentHash: 'sha256:old',
  classification: 1,
  enabled: true,
  edited: false,
  updatedAt: '2026-11-02T00:00:00Z',
  citationHandle: 'kh1:c1:w1:kb1:d1:ch1',
}

const operation = (overrides: Partial<KnowledgeHubOperation> = {}): KnowledgeHubOperation => ({
  operationId: 'op-aaaaaaaa',
  connectionId: 'c1',
  workspaceId: 'w1',
  kind: 'kbDelete',
  target: { kbId: 'kb1' },
  label: 'Backend KB',
  state: 'unknown',
  attempts: 1,
  createdAtMs: 1_796_025_600_000,
  updatedAtMs: 1_796_025_600_000,
  ...overrides,
})

const hubError = (code: string, extra: Record<string, unknown> = {}) =>
  new GatewayRpcError('failure', -32040, {
    knowledgeHubError: { code, message: 'adapter message', retryable: false, ...extra },
  })

async function openKb() {
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-kb1'))
  await screen.findByTestId('knowledge-hub-documents')
}

beforeEach(async () => {
  vi.resetAllMocks()
  features.write = true
  features.kbSettings = false
  features.console = false
  window.localStorage.clear()
  await i18n.changeLanguage('zh-CN')
  api.listConnections.mockResolvedValue({ connections: [connection] })
  api.capabilities.mockResolvedValue({ ...scope, capabilities: capabilities() })
  api.listKbs.mockResolvedValue({ ...scope, items: [kb()], nextCursor: null })
  api.listDocs.mockResolvedValue({ ...scope, items: [doc], nextCursor: null })
  api.listChunks.mockResolvedValue({ ...scope, items: [chunk], nextCursor: null })
  api.preview.mockResolvedValue({ ...scope, preview: { format: 'markdown', content: '# x', truncated: false, bytes: 3 } })
})

test('write actions follow the target flag and the knowledge base access', async () => {
  features.write = false
  const { unmount } = render(<KnowledgeHubWorkspace />)
  await openKb()
  expect(screen.queryByTestId('knowledge-hub-upload-actions')).toBeNull()
  expect(screen.queryByTestId('knowledge-hub-kb-create')).toBeNull()
  expect(screen.queryByTestId('knowledge-hub-kb-edit')).toBeNull()
  unmount()

  features.write = true
  api.listKbs.mockResolvedValue({
    ...scope,
    items: [kb({ role: 'viewer', canUpload: false, canEdit: false, canManage: false })],
    nextCursor: null,
  })
  const viewer = render(<KnowledgeHubWorkspace />)
  await openKb()
  expect(await screen.findByTestId('knowledge-hub-kb-create')).toBeInTheDocument()
  expect(screen.queryByTestId('knowledge-hub-upload-actions')).toBeNull()
  expect(screen.queryByTestId('knowledge-hub-kb-edit')).toBeNull()
  viewer.unmount()

  api.listKbs.mockResolvedValue({ ...scope, items: [kb()], nextCursor: null })
  render(<KnowledgeHubWorkspace />)
  await openKb()
  expect(await screen.findByTestId('knowledge-hub-upload-actions')).toBeInTheDocument()
  expect(screen.getByTestId('knowledge-hub-kb-edit')).toBeInTheDocument()
  expect(screen.getByTestId('knowledge-hub-kb-delete-open')).toBeInTheDocument()
})

test('a knowledge base is created with a classification no higher than the clearance', async () => {
  write.createKb.mockResolvedValue({ ...scope, operation: operation({ kind: 'kbCreate', state: 'accepted' }), knowledgeBase: { ...kb(), id: 'kb2', name: 'New KB' } })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-create'))
  expect(screen.queryByRole('switch', { name: '允许工作区成员阅读' })).toBeNull()
  const select = screen.getByTestId('knowledge-hub-kb-classification') as HTMLSelectElement
  expect(Array.from(select.options).map(option => option.value)).toEqual(['0', '1', '2'])
  fireEvent.change(screen.getByTestId('knowledge-hub-kb-name'), { target: { value: ' New KB ' } })
  fireEvent.change(select, { target: { value: '2' } })
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-save'))
  await waitFor(() => expect(screen.queryByTestId('knowledge-hub-kb-form')).toBeNull())
  expect(write.createKb).toHaveBeenCalledWith('ssh-1', expect.objectContaining({
    connectionId: 'c1', name: 'New KB', classification: 2, operationId: expect.stringMatching(/^op-/),
  }))
  expect(write.createKb.mock.calls[0][1]).not.toHaveProperty('workspaceReadable')
})

test('creation without a default embedding requires an explicit model and preserves the selected IDs', async () => {
  features.console = true
  const supported = capabilities()
  supported.operations.models = { supported: true }
  api.capabilities.mockResolvedValue({ ...scope, capabilities: supported })
  consoleRead.mockResolvedValue({ items: [
    { id: 'embedding-1', name: 'Embedding A', type: 'embedding', isDefault: false },
    { id: 'chat-1', name: 'Chat A', type: 'chat' },
  ] })
  write.createKb.mockResolvedValue({ ...scope, operation: operation({ kind: 'kbCreate', state: 'accepted' }), knowledgeBase: kb() })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-create'))
  fireEvent.change(await screen.findByTestId('knowledge-hub-kb-name'), { target: { value: 'KB' } })
  const embedding = await screen.findByTestId('knowledge-hub-create-embedding')
  expect(screen.getByTestId('knowledge-hub-kb-save')).toBeDisabled()
  fireEvent.change(embedding, { target: { value: 'embedding-1' } })
  fireEvent.change(screen.getByTestId('knowledge-hub-create-chat'), { target: { value: 'chat-1' } })
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-save'))
  await waitFor(() => expect(write.createKb).toHaveBeenCalledWith('ssh-1', expect.objectContaining({
    embeddingModelId: 'embedding-1', chatModelId: 'chat-1',
  })))
  expect(write.createKb.mock.calls[0][1]).not.toHaveProperty('rerankModelId')
})

test('workspace reading is editable when advertised and sends an explicit false when revoked', async () => {
  const supported = capabilities()
  supported.operations['kb.workspaceReadable'] = { supported: true }
  api.capabilities.mockResolvedValue({ ...scope, capabilities: supported })
  api.listKbs.mockResolvedValue({ ...scope, items: [{ ...kb(), workspaceReadable: true }], nextCursor: null })
  write.updateKb.mockResolvedValue({ ...scope, operation: operation({ kind: 'kbUpdate', state: 'accepted' }) })
  render(<KnowledgeHubWorkspace />)
  await openKb()

  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-edit'))
  const control = await screen.findByRole('switch', { name: '允许工作区成员阅读' })
  expect(control).toBeChecked()
  fireEvent.click(control)
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-save'))
  await waitFor(() => expect(write.updateKb).toHaveBeenCalledWith('ssh-1', expect.objectContaining({
    kbId: 'kb1', workspaceReadable: false,
  })))
})

test('a manager can patch advanced settings without overwriting untouched defaults', async () => {
  features.kbSettings = true
  api.readKb.mockResolvedValue({
    ...scope, knowledgeBase: {
      ...kb(), settings: {
        chunking: { strategy: 'auto', chunkSize: 512, chunkOverlap: 64, separators: ['\n\n', '\n'] },
        retrieval: { mode: 'hybrid', topK: 10, queryRewrite: false },
        qa: { temperature: 0.3, maxContextChunks: 8 },
      },
    },
  })
  write.updateKb.mockResolvedValue({ ...scope, operation: operation({ kind: 'kbUpdate', state: 'accepted' }) })
  render(<KnowledgeHubWorkspace />)
  await openKb()
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-edit'))
  const dialog = await screen.findByTestId('knowledge-hub-kb-form')
  const save = within(dialog).getByTestId('knowledge-hub-kb-save')
  expect(save).toBeDisabled()
  const chunking = await within(dialog).findByTestId('knowledge-hub-kb-chunking')
  fireEvent.click(within(chunking).getByTestId('knowledge-hub-kb-chunking-toggle'))
  fireEvent.change(within(chunking).getByLabelText('分块大小'), { target: { value: '100' } })
  expect(save).toBeDisabled()
  fireEvent.change(within(chunking).getByLabelText('分块重叠'), { target: { value: '40' } })
  fireEvent.change(within(chunking).getByLabelText('分块方式'), { target: { value: 'recursive' } })
  const retrieval = within(dialog).getByTestId('knowledge-hub-kb-retrieval')
  fireEvent.click(within(retrieval).getByTestId('knowledge-hub-kb-retrieval-toggle'))
  fireEvent.click(within(retrieval).getByRole('switch', { name: '多轮问题改写' }))
  const qa = within(dialog).getByTestId('knowledge-hub-kb-qa')
  fireEvent.click(within(qa).getByTestId('knowledge-hub-kb-qa-toggle'))
  fireEvent.change(within(qa).getByLabelText('生成温度'), { target: { value: '' } })
  fireEvent.click(save)
  await waitFor(() => expect(screen.queryByTestId('knowledge-hub-kb-form')).toBeNull())
  expect(write.updateKb).toHaveBeenCalledWith('ssh-1', expect.objectContaining({
    settings: {
      chunking: { strategy: 'recursive', chunkSize: 100, chunkOverlap: 40 },
      retrieval: { queryRewrite: true },
      qa: { temperature: null },
    },
  }))
})

test('deleting a knowledge base needs its exact name, and a lost answer is reconciled', async () => {
  write.deleteKb.mockRejectedValueOnce(new GatewayRpcError('timeout', -32000, null, 'unknown', 'timeout'))
  render(<KnowledgeHubWorkspace />)
  await openKb()
  fireEvent.click(await screen.findByTestId('knowledge-hub-kb-delete-open'))
  const confirm = screen.getByTestId('knowledge-hub-kb-delete-confirm')
  expect(confirm).toBeDisabled()
  fireEvent.change(screen.getByTestId('knowledge-hub-kb-delete-name'), { target: { value: 'backend kb' } })
  expect(confirm).toBeDisabled()
  fireEvent.change(screen.getByTestId('knowledge-hub-kb-delete-name'), { target: { value: 'Backend KB' } })
  fireEvent.click(confirm)
  const unknown = await screen.findByTestId('knowledge-hub-unknown-outcome')
  expect(unknown).toHaveTextContent('结果')
  // Submitting again reuses the same operation ID, so the target reconciles instead of resending.
  write.deleteKb.mockRejectedValueOnce(hubError('unreachable', { reason: 'unknownOutcome', operationId: 'x' }))
  fireEvent.click(screen.getByTestId('knowledge-hub-kb-delete-confirm'))
  await waitFor(() => expect(write.deleteKb).toHaveBeenCalledTimes(2))
  expect(write.deleteKb.mock.calls[0][1].operationId).toBe(write.deleteKb.mock.calls[1][1].operationId)

  write.operations.mockResolvedValue({ connectionId: 'c1', items: [operation()] })
  write.reconcile.mockResolvedValue({
    ...scope,
    operation: operation({ state: 'reconciled', outcome: 'applied' }),
  })
  fireEvent.click(within(screen.getByTestId('knowledge-hub-kb-delete')).getByRole('button', { name: '查看操作记录' }))
  const dialog = await screen.findByTestId('knowledge-hub-operations')
  expect(screen.queryByTestId('knowledge-hub-kb-delete')).toBeNull()
  expect(within(dialog).getByText(/1 个操作结果未知/)).toBeInTheDocument()
  fireEvent.click(within(dialog).getByTestId('knowledge-hub-operation-reconcile'))
  expect(await within(dialog).findByText('已核对：已生效')).toBeInTheDocument()
  expect(write.reconcile).toHaveBeenCalledWith('ssh-1', 'c1', 'op-aaaaaaaa')
})

test('a stale chunk edit shows both versions and saves only on the current version', async () => {
  render(<KnowledgeHubWorkspace />)
  await openKb()
  fireEvent.click(await screen.findByTestId('knowledge-hub-doc-d1'))
  fireEvent.click(screen.getByRole('tab', { name: '分块' }))
  fireEvent.click(await screen.findByTestId('knowledge-hub-chunk-edit'))
  fireEvent.change(screen.getByTestId('knowledge-hub-chunk-text'), { target: { value: 'My edit.' } })
  const theirs = { ...chunk, content: 'Their edit.', contentHash: 'sha256:theirs', updatedAt: '2026-11-03T00:00:00Z' }
  write.updateChunk.mockResolvedValueOnce({
    ...scope,
    operation: operation({ kind: 'chunkUpdate', state: 'rejected' }),
    status: 'conflict',
    chunk: theirs,
  })
  fireEvent.click(screen.getByTestId('knowledge-hub-chunk-save'))
  const conflict = await screen.findByTestId('knowledge-hub-chunk-conflict')
  expect(within(conflict).getByTestId('knowledge-hub-chunk-theirs')).toHaveTextContent('Their edit.')
  expect(within(conflict).getByTestId('knowledge-hub-chunk-yours')).toHaveTextContent('My edit.')
  expect(write.updateChunk.mock.calls[0][1]).toMatchObject({
    chunkId: 'ch1', content: 'My edit.', expectedContentHash: 'sha256:old', expectedUpdatedAt: '2026-11-02T00:00:00Z',
  })
  fireEvent.click(screen.getByTestId('knowledge-hub-chunk-rebase'))
  write.updateChunk.mockResolvedValueOnce({
    ...scope,
    operation: operation({ kind: 'chunkUpdate', state: 'accepted' }),
    status: 'updated',
    chunk: { ...theirs, content: 'My edit.', contentHash: 'sha256:mine', edited: true },
  })
  fireEvent.click(screen.getByTestId('knowledge-hub-chunk-save'))
  await waitFor(() => expect(screen.queryByTestId('knowledge-hub-chunk-editor')).toBeNull())
  expect(write.updateChunk.mock.calls[1][1]).toMatchObject({ expectedContentHash: 'sha256:theirs' })
  expect(write.updateChunk.mock.calls[1][1].operationId).not.toBe(write.updateChunk.mock.calls[0][1].operationId)
  expect(screen.getByTestId('knowledge-hub-chunks')).toHaveTextContent('My edit.')
})

test('document actions rename and confirm deletion inline', async () => {
  write.updateDoc.mockResolvedValue({ ...scope, operation: operation({ kind: 'docUpdate', state: 'accepted' }), document: { ...doc, title: 'Renamed', updatedAt: '2026-11-04T00:00:00Z' } })
  write.docAction.mockResolvedValue({ ...scope, operation: operation({ kind: 'docDelete', state: 'accepted' }), document: { ...doc, status: 'deleting' } })
  render(<KnowledgeHubWorkspace />)
  await openKb()
  fireEvent.click(await screen.findByTestId('knowledge-hub-doc-d1'))
  fireEvent.click(screen.getByTestId('knowledge-hub-doc-rename'))
  fireEvent.change(screen.getByTestId('knowledge-hub-doc-title'), { target: { value: 'Renamed' } })
  fireEvent.click(screen.getByTestId('knowledge-hub-doc-title-save'))
  await waitFor(() => expect(screen.getByTestId('knowledge-hub-doc-d1')).toHaveTextContent('Renamed'))
  expect(write.updateDoc).toHaveBeenCalledWith('ssh-1', expect.objectContaining({ docId: 'd1', title: 'Renamed', label: 'Expense policy' }))
  fireEvent.click(screen.getByTestId('knowledge-hub-doc-delete'))
  expect(write.docAction).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('knowledge-hub-doc-delete-confirm'))
  await waitFor(() => expect(screen.queryByTestId('knowledge-hub-document-dialog')).toBeNull())
  expect(write.docAction).toHaveBeenCalledWith('ssh-1', 'delete', expect.objectContaining({ docId: 'd1' }))
})

test('uploads skip files with a reason before staging them', () => {
  const file = (name: string, size: number) => new File([new Uint8Array(size)], name)
  const plan = planUploads(
    [
      { file: file('a.md', 10), relativePath: 'notes/a.md' },
      { file: file('a.md', 10), relativePath: 'notes/a.md' },
      { file: file('big.pdf', 2000), relativePath: null },
      { file: file('tool.exe', 10), relativePath: null },
      { file: file('empty.txt', 0), relativePath: null },
      { file: file('b.txt', 5), relativePath: null },
    ],
    1024
  )
  expect(plan.queued.map(item => item.file.name)).toEqual(['a.md', 'b.txt'])
  expect(plan.skipped).toEqual([
    { name: 'notes/a.md', reason: 'duplicate' },
    { name: 'big.pdf', reason: 'tooLarge' },
    { name: 'tool.exe', reason: 'unsupportedType' },
    { name: 'empty.txt', reason: 'empty' },
  ])
  expect(isUnknownOutcome(classifyKnowledgeHubFailure(hubError('unreachable', { reason: 'unknownOutcome' })))).toBe(true)
  expect(isUnknownOutcome(classifyKnowledgeHubFailure(hubError('conflict', { reason: 'staleChunk' })))).toBe(false)
  expect(classifyKnowledgeHubFailure(hubError('payloadTooLarge', { limit: 10 })).kind).toBe('payloadTooLarge')
  expect(writeAccess(null, null, kb().access)).toEqual({ upload: false, edit: false, manage: false })
})

test('a published type list decides which files are queued; without it the built-in set applies', () => {
  const file = (name: string) => ({ file: new File(['x'], name), relativePath: null })
  const names = ['a.md', 'NOTES.MD', 'Guide.PDF', 'notes.rtf', 'README', 'bundle.zip', 'backup.tar']
  const known = planUploads(names.map(file), 1024, ['md', 'pdf'])
  expect(known.queued.map(item => item.file.name)).toEqual(['a.md', 'NOTES.MD', 'Guide.PDF'])
  expect(known.skipped).toEqual(
    ['notes.rtf', 'README', 'bundle.zip', 'backup.tar'].map(name => ({ name, reason: 'unsupportedType' }))
  )
  // Unknown list: the built-in document set applies and the server's 415 decides the rest.
  const unknown = planUploads(names.map(file), 1024, null)
  expect(unknown.queued.map(item => item.file.name)).toEqual(['a.md', 'NOTES.MD', 'Guide.PDF', 'notes.rtf'])
  expect(fileTypeAccepted('archive.zip', ['zip'])).toBe(true)
  expect(fileTypeAccepted('Makefile', ['md'])).toBe(false)
  expect(supportedTypesSummary(['docx', 'md', 'pdf', 'pptx', 'txt'])).toEqual({
    examples: ['PDF', 'Word', 'Markdown'],
    count: 5,
  })
  expect(supportedTypesSummary(['csv', 'txt'])).toEqual({ examples: ['CSV', 'TXT'], count: 2 })
})

const pick = (...names: string[]) =>
  fireEvent.change(screen.getByTestId('knowledge-hub-file-input'), {
    target: { files: names.map(name => new File(['content'], name)) },
  })

test('files of unsupported types are skipped before staging when the server lists its types', async () => {
  const limits = { ...capabilities().limits, supportedFileTypes: ['docx', 'md', 'pdf'] }
  api.capabilities.mockResolvedValue({ ...scope, capabilities: { ...capabilities(), limits } })
  vi.mocked(stageKnowledgeHubFile).mockResolvedValue('staged/b.md')
  write.upload.mockResolvedValue({ ...scope, operation: operation({ kind: 'docUpload', state: 'accepted' }), document: doc, duplicate: false })
  render(<KnowledgeHubWorkspace />)
  await openKb()
  const hint = await screen.findByTestId('knowledge-hub-upload-types')
  expect(hint).toHaveTextContent('支持 PDF、Word、Markdown 等 3 种格式')
  expect(hint).toHaveTextContent('.docx .md .pdf')
  pick('bundle.zip', 'README', 'Slides.PPTX', 'b.MD')
  await waitFor(() => expect(screen.getAllByTestId('knowledge-hub-upload-done')).toHaveLength(1))
  const skipped = screen.getAllByTestId('knowledge-hub-upload-skipped')
  expect(skipped.map(item => item.textContent)).toEqual(
    ['bundle.zip', 'README', 'Slides.PPTX'].map(name => `${name}不支持的文件类型`)
  )
  expect(stageKnowledgeHubFile).toHaveBeenCalledTimes(1)
  expect(write.upload).toHaveBeenCalledTimes(1)
})

test('a 415 answer teaches the accepted types when the server does not publish them', async () => {
  vi.mocked(stageKnowledgeHubFile).mockResolvedValue('staged/x')
  write.upload.mockRejectedValue(
    hubError('unsupported', { reason: 'unsupportedMediaType', supportedFileTypes: ['md', 'txt'] })
  )
  render(<KnowledgeHubWorkspace />)
  await openKb()
  expect(screen.queryByTestId('knowledge-hub-upload-types')).toBeNull()
  // Unknown list: the file is sent and the server decides.
  pick('slides.pptx')
  await waitFor(() => expect(screen.getAllByTestId('knowledge-hub-upload-skipped')).toHaveLength(1))
  expect(write.upload).toHaveBeenCalledTimes(1)
  expect(await screen.findByTestId('knowledge-hub-upload-types')).toHaveTextContent('支持 Markdown 等 2 种格式')
  // Learned list: the next unsupported file is skipped without staging or uploading.
  pick('sheet.xlsx')
  await waitFor(() => expect(screen.getAllByTestId('knowledge-hub-upload-skipped')).toHaveLength(2))
  expect(stageKnowledgeHubFile).toHaveBeenCalledTimes(1)
  expect(write.upload).toHaveBeenCalledTimes(1)
})

test('operations show localized outcomes, labels and keep server wording behind details', async () => {
  write.operations.mockResolvedValue({
    connectionId: 'c1',
    items: [
      operation({ operationId: 'op-bbbbbbbb', kind: 'kbUpdate', label: 'Backend KB', state: 'accepted' }),
      operation({
        operationId: 'op-cccccccc',
        kind: 'chunkUpdate',
        label: 'Expense policy',
        state: 'rejected',
        error: { code: 'conflict', reason: 'staleChunk', message: 'the chunk changed since it was opened', retryable: false },
      }),
    ],
  })
  render(<KnowledgeHubWorkspace />)
  fireEvent.click(await screen.findByTestId('knowledge-hub-operations-open'))
  const dialog = await screen.findByTestId('knowledge-hub-operation-list')
  expect(dialog).toHaveTextContent('修改知识库 · Backend KB')
  const rejected = within(dialog).getByTestId('knowledge-hub-operation-rejected')
  expect(rejected).toHaveTextContent('这个分块已被其他人修改')
  const details = rejected.querySelector('details')
  expect(details).not.toBeNull()
  expect(details).toHaveTextContent('the chunk changed since it was opened')
  expect(details).not.toHaveAttribute('open')
  expect(within(dialog).queryByTestId('knowledge-hub-operation-reconcile')).toBeNull()
})
