import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { KnowledgeHubModelAdmin } from './KnowledgeHubModelAdmin'

const model = {
  id: 'm1', name: 'Saved model', model: 'example-chat', type: 'chat', provider: 'generic',
  baseUrl: 'https://example.invalid/v1', hasApiKey: true, isDefault: false, contextWindow: 0,
}
const providers = [{ id: 'generic', name: 'Generic', types: ['chat', 'embedding', 'rerank', 'vlm'] }]

function fixture(draft = true) {
  const read = vi.fn(async (action: string) => ({ items: action === 'models' ? [model] : providers }))
  const write = vi.fn().mockResolvedValue({ ok: true, latencyMs: 25 })
  const api = { connection: {}, read, write, supports: () => draft } as unknown as KnowledgeConsoleApi
  render(<KnowledgeHubModelAdmin api={api} />)
  return { read, write }
}

async function edit() {
  fireEvent.click(await screen.findByRole('button', { name: '编辑模型' }))
  return within(screen.getByTestId('knowledge-hub-model-editor'))
}

beforeEach(async () => { await i18n.changeLanguage('zh-CN') })

test.each([false, true])('keeps or explicitly clears a stored key (%s) without exposing it', async clear => {
  const { write } = fixture()
  const dialog = await edit()
  expect(dialog.getByLabelText(/API 密钥/)).toHaveValue('')
  fireEvent.change(dialog.getByLabelText('显示名称'), { target: { value: 'Renamed model' } })
  if (clear) fireEvent.click(dialog.getByRole('checkbox', { name: '清除已保存的密钥' }))
  fireEvent.click(dialog.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(write).toHaveBeenCalledOnce())
  const [action, args] = write.mock.calls[0]
  expect(action).toBe('updateModel')
  expect(args.modelId).toBe('m1')
  expect(args.body.name).toBe('Renamed model')
  expect(args.body).not.toHaveProperty('contextWindow')
  if (clear) expect(args.body.apiKey).toBe('')
  else expect(args.body).not.toHaveProperty('apiKey')
})

test('shows a localized probe failure without printing the provider response', async () => {
  const { write } = fixture()
  write.mockResolvedValueOnce({ ok: false, failure: 'accessDenied', message: 'private upstream text' })
  const dialog = await edit()
  fireEvent.click(dialog.getByRole('button', { name: '测试连通性' }))
  expect(await dialog.findByText(/请检查密钥和账号权限/)).toBeInTheDocument()
  expect(dialog.queryByText(/private upstream/)).toBeNull()
})

test('tests an unchanged model with no draft body and cannot reuse its key across endpoints', async () => {
  const { write } = fixture()
  const dialog = await edit()
  const testButton = dialog.getByRole('button', { name: '测试连通性' })
  fireEvent.click(testButton)
  await dialog.findByText(/连通性测试通过.*25/)
  expect(write).toHaveBeenCalledExactlyOnceWith('testModel', { modelId: 'm1' })
  fireEvent.change(dialog.getByLabelText('API 地址'), { target: { value: 'https://other.invalid/v1' } })
  expect(testButton).toBeDisabled()
  fireEvent.click(dialog.getByRole('checkbox', { name: '清除已保存的密钥' }))
  fireEvent.click(testButton)
  await waitFor(() => expect(write).toHaveBeenCalledTimes(2))
  expect(write).toHaveBeenLastCalledWith('testModelDraft', {
    body: expect.objectContaining({ baseUrl: 'https://other.invalid/v1', apiKey: '' }),
  })
})

test.each([false, true])('validates draft dimensions and only offers a supported draft test (%s)', async supported => {
  const { write } = fixture(supported)
  fireEvent.click(await screen.findByRole('button', { name: '添加模型' }))
  const dialog = within(screen.getByTestId('knowledge-hub-model-editor'))
  fireEvent.change(dialog.getByLabelText('模型类型'), { target: { value: 'embedding' } })
  fireEvent.change(dialog.getByLabelText('显示名称'), { target: { value: 'Embedding test' } })
  fireEvent.change(dialog.getByLabelText('模型 ID'), { target: { value: 'fixture-embedding' } })
  expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled()
  fireEvent.change(dialog.getByLabelText('向量维度'), { target: { value: '1024' } })
  expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled()
  const action = dialog.queryByRole('button', { name: '测试连通性' })
  if (!supported) {
    expect(action).not.toBeInTheDocument()
    return
  }
  fireEvent.click(action!)
  await waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith('testModelDraft', {
    body: expect.objectContaining({ type: 'embedding', dimension: 1024 }),
  }))
})

test('sets the selected model as default and deletes only after explicit confirmation', async () => {
  const { write } = fixture()
  fireEvent.click(await screen.findByRole('button', { name: '设为默认' }))
  await waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith('updateModel', { modelId: 'm1', body: { isDefault: true } }))
  await waitFor(() => expect(screen.getByRole('button', { name: '删除' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '删除' }))
  const confirm = within(screen.getByTestId('knowledge-hub-model-delete-dialog'))
  expect(write).toHaveBeenCalledTimes(1)
  fireEvent.click(confirm.getByRole('button', { name: '删除' }))
  await waitFor(() => expect(write).toHaveBeenLastCalledWith('deleteModel', { modelId: 'm1' }))
})
