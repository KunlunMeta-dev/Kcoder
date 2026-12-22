import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { KnowledgeHubAccountAdmin } from './KnowledgeHubAccountAdmin'

function fixture(forced = false) {
  const read = vi.fn(async () => ({
    user: { username: 'alice', displayName: 'Alice', defaultWorkspaceId: 'w1', mustChangePassword: forced },
    workspaces: [{ id: 'w1', name: 'Workspace one' }, { id: 'w2', name: 'Workspace two' }],
  }))
  const write = vi.fn(async (action: string) => { if (action === 'changePassword') forced = false })
  const onRefresh = vi.fn()
  const api = { read, write, connection: { connectionId: 'c1', revision: 1, activeWorkspaceId: 'w1' } } as unknown as KnowledgeConsoleApi
  return { read, write, onRefresh, api }
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

test('saves the display name and default workspace using the account endpoint', async () => {
  const { api, write, read, onRefresh } = fixture()
  render(<KnowledgeHubAccountAdmin api={api} onRefresh={onRefresh} />)
  fireEvent.change(await screen.findByLabelText('显示名称'), { target: { value: 'Alice Chen' } })
  fireEvent.change(screen.getByLabelText('默认工作区'), { target: { value: 'w2' } })
  fireEvent.click(screen.getByRole('button', { name: '保存资料' }))
  await waitFor(() => expect(write).toHaveBeenCalledWith('updateAccount', {
    body: { displayName: 'Alice Chen', defaultWorkspaceId: 'w2' },
  }))
  expect(read).toHaveBeenCalledWith('account')
  expect(onRefresh).toHaveBeenCalledTimes(1)
  expect(await screen.findByText('资料已保存。')).toBeInTheDocument()
})

test('forced password change hides profile fields and clears credentials before sending', async () => {
  const { api, write, onRefresh } = fixture(true)
  render(<KnowledgeHubAccountAdmin api={api} onRefresh={onRefresh} />)
  const old = await screen.findByLabelText('当前密码')
  expect(screen.queryByLabelText('显示名称')).not.toBeInTheDocument()
  expect(old).toHaveAttribute('type', 'password')
  const next = screen.getByLabelText('新密码', { exact: true })
  const confirmation = screen.getByLabelText('确认新密码')
  fireEvent.change(old, { target: { value: 'fixture-old-password' } })
  fireEvent.change(next, { target: { value: 'fixture-new-password' } })
  fireEvent.change(confirmation, { target: { value: 'fixture-different-password' } })
  const submit = screen.getByRole('button', { name: '修改密码' })
  fireEvent.click(submit)
  expect(screen.getByRole('alert')).toHaveTextContent('两次输入的新密码不同')
  expect(write).not.toHaveBeenCalled()
  fireEvent.change(confirmation, { target: { value: 'fixture-new-password' } })
  fireEvent.click(submit)
  expect(old).toHaveValue('')
  expect(next).toHaveValue('')
  expect(confirmation).toHaveValue('')
  await waitFor(() => expect(write).toHaveBeenCalledWith('changePassword', {
    body: { currentPassword: 'fixture-old-password', newPassword: 'fixture-new-password' },
  }))
  expect(await screen.findByLabelText('显示名称')).toBeInTheDocument()
  expect(onRefresh).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('status')).toHaveTextContent('密码已修改')
})
