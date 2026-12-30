import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { KnowledgeHubAccessAdmin } from './KnowledgeHubAccessAdmin'

const departments = [
  { id: 'd1', name: 'Operations', depth: 0, path: ['d1'] },
  { id: 'd2', name: 'Subteam', depth: 1, path: ['d1', 'd2'], parentId: 'd1' },
]
const people = { items: [{ userId: 'u1', displayName: 'Test User', username: 'test.user' }] }
const grant = { id: 'g1', subjectId: 'u1', subjectName: 'Test User', subjectType: 'user', role: 'viewer', includeSubtree: false }

function fixture(role: 'owner' | 'viewer' = 'owner') {
  const read = vi.fn(async (method: string) => {
    switch (method) {
      case 'departments': return { items: departments }
      case 'departmentMembers': return { items: [] }
      case 'workspaceMembers': return people
      case 'grants': return { items: [grant] }
      case 'effectiveAccess': return {
        userId: 'u1', role: 'viewer', canRead: true, canUpload: false, canEdit: false,
        canManage: false, clearanceOk: true, via: ['workspace_member'],
      }
      default: throw Error('Unknown fixture action: ' + method)
    }
  })
  const write = vi.fn(async () => ({ id: 'd1' }))
  return { read, write, api: {
    connection: { connectionId: 'conn', revision: 1, activeWorkspaceId: 'workspace',
      principal: { role: 'user' }, workspaces: [{ id: 'workspace', role }] },
    read, write,
  } as unknown as KnowledgeConsoleApi }
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

test('workspace owners update a department or member without offering a cyclic parent', async () => {
  const { api, write } = fixture()
  render(<KnowledgeHubAccessAdmin api={api} section="departments" />)
  fireEvent.click(await screen.findByRole('button', { name: '编辑部门' }))
  const editor = screen.getByTestId('knowledge-hub-department-edit')
  const parent = within(editor).getByLabelText('上级部门') as HTMLSelectElement
  expect(Array.from(parent.options, option => option.value)).toEqual([''])
  fireEvent.change(within(editor).getByLabelText('部门名称'), { target: { value: 'Operations East' } })
  fireEvent.click(within(editor).getByRole('button', { name: '保存' }))
  await waitFor(() => expect(write).toHaveBeenCalledWith('updateDepartment', {
    departmentId: 'd1', body: { name: 'Operations East', parentId: null },
  }))

  await waitFor(() => expect(screen.queryByTestId('knowledge-hub-department-edit')).not.toBeInTheDocument())
  const member = await screen.findByLabelText('成员')
  await waitFor(() => expect(within(member).getByRole('option', { name: 'Test User' })).toBeInTheDocument())
  fireEvent.change(member, { target: { value: 'u1' } })
  fireEvent.change(screen.getByLabelText('部门职务'), { target: { value: 'head' } })
  fireEvent.click(screen.getByRole('checkbox', { name: '主部门' }))
  fireEvent.click(screen.getByRole('button', { name: '保存成员' }))
  await waitFor(() => expect(write).toHaveBeenCalledWith('setDepartmentMember', {
    departmentId: 'd1', userId: 'u1', body: { position: 'head', primary: true },
  }))
})

test('workspace readers see departments without management actions', async () => {
  const { api, read, write } = fixture('viewer')
  render(<KnowledgeHubAccessAdmin api={api} section="departments" />)
  expect(await screen.findByRole('option', { name: 'Operations' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '新建部门' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '保存成员' })).not.toBeInTheDocument()
  expect(read).not.toHaveBeenCalledWith('workspaceMembers', expect.anything())
  expect(write).not.toHaveBeenCalled()
})

test('creating a child and deleting a department pass the actual parent and confirmed scoped ID', async () => {
  const { api, write } = fixture()
  render(<KnowledgeHubAccessAdmin api={api} section="departments" />)
  await screen.findByRole('option', { name: 'Operations' })
  fireEvent.click(screen.getByRole('button', { name: '新建部门' }))
  const editor = screen.getByTestId('knowledge-hub-department-edit')
  fireEvent.change(within(editor).getByLabelText('部门名称'), { target: { value: 'New team' } })
  fireEvent.change(within(editor).getByLabelText('上级部门'), { target: { value: 'd1' } })
  fireEvent.click(within(editor).getByRole('button', { name: '保存' }))
  await waitFor(() => expect(write).toHaveBeenCalledWith('createDepartment', {
    body: { name: 'New team', parentId: 'd1' },
  }))
  await waitFor(() => expect(screen.queryByTestId('knowledge-hub-department-edit')).not.toBeInTheDocument())
  fireEvent.click(await screen.findByRole('button', { name: '删除部门' }))
  expect(write).not.toHaveBeenCalledWith('deleteDepartment', expect.anything())
  const confirm = await screen.findByTestId('knowledge-hub-access-confirm')
  fireEvent.click(within(confirm).getByRole('button', { name: '移除' }))
  await waitFor(() => expect(write).toHaveBeenCalledWith('deleteDepartment', { departmentId: 'd1' }))
})

test('grants save a scoped department role, show effective permissions, and revoke only after confirmation', async () => {
  const { api, read, write } = fixture()
  render(<KnowledgeHubAccessAdmin api={api} section="grants" kbId="kb1" />)
  fireEvent.change(await screen.findByLabelText('授权对象类型'), { target: { value: 'department' } })
  const department = await screen.findByLabelText('授权部门')
  await waitFor(() => expect(within(department).getByRole('option', { name: 'Operations' })).toBeInTheDocument())
  fireEvent.change(department, { target: { value: 'd1' } })
  fireEvent.change(screen.getByLabelText('授权角色'), { target: { value: 'editor' } })
  fireEvent.click(screen.getByRole('button', { name: '保存授权' }))
  await waitFor(() => expect(write).toHaveBeenCalledWith('setGrant', {
    kbId: 'kb1', body: { subjectType: 'department', subjectId: 'd1', role: 'editor', includeSubtree: true },
  }))

  const accessMember = await screen.findByLabelText('要核对的用户')
  await waitFor(() => expect(within(accessMember).getByRole('option', { name: 'Test User' })).toBeInTheDocument())
  fireEvent.change(accessMember, { target: { value: 'u1' } })
  fireEvent.click(screen.getByRole('button', { name: '查询权限' }))
  expect(await screen.findByTestId('knowledge-hub-effective-access')).toHaveTextContent('工作区成员')
  expect(read).toHaveBeenCalledWith('effectiveAccess', { kbId: 'kb1', userId: 'u1' })
  fireEvent.click(screen.getByRole('button', { name: '移除' }))
  expect(write).not.toHaveBeenCalledWith('removeGrant', expect.anything())
  const confirm = await screen.findByTestId('knowledge-hub-access-confirm')
  fireEvent.click(within(confirm).getByRole('button', { name: '移除' }))
  await waitFor(() => expect(write).toHaveBeenCalledWith('removeGrant', { kbId: 'kb1', grantId: 'g1' }))
})
