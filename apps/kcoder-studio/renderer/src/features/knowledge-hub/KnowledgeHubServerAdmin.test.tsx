import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { KNOWLEDGE_HUB_ERROR_CODE } from '../../../../shared/knowledgeHubMethods.mjs'
import { KnowledgeHubServerAdmin } from './KnowledgeHubServerAdmin'

const entry = {
  id: 1234, at: '2026-12-12T06:00:00Z', actorId: 'actor-123', actorName: 'Log operator',
  action: 'kb.updated', targetType: 'kb', targetId: 'kb-42', workspaceId: 'ws-1', outcome: 'success',
  ip: 'private-ip', userAgent: 'private-user-agent', requestId: 'private-request-id',
  details: { apiKey: 'private-key', secret: 'private-details' },
}

function makeApi(read: ReturnType<typeof vi.fn>, connectionId = 'server-one') {
  const write = vi.fn()
  const api = { connection: { connectionId }, read, write, supports: () => false } as unknown as KnowledgeConsoleApi
  return { api, write }
}

beforeEach(async () => { await i18n.changeLanguage('zh-CN') })

test('shows camelCase dependency health and counts without disclosing service addresses', async () => {
  const read = vi.fn().mockResolvedValue({
    version: '2.4.0', database: { ok: true, error: 'private-database' },
    queue: { mode: 'redis', ok: true, pending: 5, active: 2, failed: 1, deadLetters: 3 },
    docreader: { ok: false, configured: false, address: 'https://private-docreader' },
    storage: { kind: 's3', ok: false, endpoint: 'https://private-storage' },
    limits: { maxUploadBytes: 1048576 }, supportedFileTypes: ['docx', 'pdf', 'https://private-file-type'],
  })
  const { api, write } = makeApi(read)
  render(<KnowledgeHubServerAdmin api={api} section="system" />)
  const status = screen.getByTestId('knowledge-hub-server-system')
  await screen.findByText('2.4.0')
  expect(status).toHaveTextContent('待处理 5 · 执行中 2 · 失败 1 · 死信 3')
  expect(status).toHaveTextContent('未配置')
  expect(status).toHaveTextContent('S3 兼容存储 · 不可用')
  expect(status).toHaveTextContent('1 MB')
  expect(status).toHaveTextContent('docx, pdf')
  expect(status).not.toHaveTextContent(/private-/)
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  await waitFor(() => expect(read.mock.calls).toEqual([['system'], ['system']]))
  expect(write).not.toHaveBeenCalled()
})

test('filters all supported audit fields and pages without rendering private metadata', async () => {
  const read = vi.fn().mockResolvedValueOnce({ items: [], nextCursor: null })
    .mockResolvedValueOnce({ items: [entry], nextCursor: 'p1' })
    .mockResolvedValueOnce({ items: [{ ...entry, id: '1234' }, { ...entry, id: '9007199254740993', actorName: 'Second operator', outcome: 'denied' }], nextCursor: 'p1' })
  const { api, write } = makeApi(read)
  render(<KnowledgeHubServerAdmin api={api} section="audit" />)
  await screen.findByText('没有符合条件的审计日志。')

  const from = '2026-12-12T01:00', to = '2026-12-12T08:00'
  for (const [name, value] of [
    ['操作', '  KB.  '], ['操作者 ID', 'actor-123'], ['工作空间 ID', 'ws-1'], ['起始时间', from], ['截止时间', to],
  ]) fireEvent.change(screen.getByLabelText(name), { target: { value } })
  fireEvent.click(screen.getByRole('button', { name: '筛选' }))
  await screen.findByText('Log operator')
  const filters = {
    action: 'KB.', actorId: 'actor-123', workspaceId: 'ws-1', since: new Date(from).toISOString(), until: new Date(to).toISOString(),
  }
  expect(read.mock.calls).toEqual([['audit', { limit: 50 }], ['audit', { ...filters, limit: 50 }]])
  expect(screen.getByText('成功')).toBeInTheDocument()
  const audit = screen.getByTestId('knowledge-hub-server-audit')
  expect(audit.innerHTML).not.toMatch(/private-(ip|user-agent|request-id|key|details)/)

  fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
  await screen.findByText('Second operator')
  expect(read).toHaveBeenLastCalledWith('audit', { ...filters, limit: 50, cursor: 'p1' })
  expect(screen.getByText('被拒绝')).toBeInTheDocument()
  expect(screen.getAllByText('Log operator')).toHaveLength(1)
  expect(screen.queryByRole('button', { name: '加载更多' })).not.toBeInTheDocument()
  expect(write).not.toHaveBeenCalled()
})

test('rejects an inverted time range without reading or changing anything', async () => {
  const read = vi.fn().mockResolvedValue({ items: [], nextCursor: null })
  const { api, write } = makeApi(read)
  render(<KnowledgeHubServerAdmin api={api} section="audit" />)
  await screen.findByText('没有符合条件的审计日志。')
  fireEvent.change(screen.getByLabelText('起始时间'), { target: { value: '2026-12-12T10:00' } })
  fireEvent.change(screen.getByLabelText('截止时间'), { target: { value: '2026-12-12T09:00' } })
  fireEvent.click(screen.getByRole('button', { name: '筛选' }))
  expect(screen.getByRole('alert')).toHaveTextContent('起始时间应早于或等于截止时间。')
  expect(read).toHaveBeenCalledOnce()
  expect(write).not.toHaveBeenCalled()
})

test('drops a stale page after switching the connection', async () => {
  const stale = Promise.withResolvers<{ items: unknown[]; nextCursor: null }>()
  const original = makeApi(vi.fn().mockReturnValue(stale.promise))
  const replacement = makeApi(vi.fn().mockResolvedValue({ items: [{ ...entry, actorName: 'Current operator' }], nextCursor: null }), 'server-two')
  const view = render(<KnowledgeHubServerAdmin api={original.api} section="audit" />)
  view.rerender(<KnowledgeHubServerAdmin api={replacement.api} section="audit" />)
  await screen.findByText('Current operator')
  await act(async () => stale.resolve({ items: [{ ...entry, actorName: 'Old account data' }], nextCursor: null }))
  expect(screen.queryByText('Old account data')).not.toBeInTheDocument()
  expect(screen.getByText('Current operator')).toBeInTheDocument()
})

test('hides loaded rows when a later page is denied and omits upstream failure details', async () => {
  const read = vi.fn().mockResolvedValueOnce({ items: [entry], nextCursor: 'p1' })
    .mockRejectedValueOnce(new GatewayRpcError('private-info', KNOWLEDGE_HUB_ERROR_CODE, {
      knowledgeHubError: { code: 'forbidden', message: 'private-credentials', requestId: 'private-request', retryable: false },
    }))
  const { api } = makeApi(read)
  render(<KnowledgeHubServerAdmin api={api} section="audit" />)
  await screen.findByText('Log operator')
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
  const alert = await screen.findByRole('alert')
  expect(alert).not.toHaveTextContent(/private-/)
  expect(screen.queryByText('Log operator')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '加载更多' })).not.toBeInTheDocument()
})
