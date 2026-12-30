import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import type { KnowledgeHubConnection } from '../../../../shared/generated/contracts'
import { KnowledgeHubUserAdmin } from './KnowledgeHubUserAdmin'

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const workspace = { id: 'workspace-1', name: 'Team', role: 'owner' }
const connection: KnowledgeHubConnection = {
  activeWorkspaceId: workspace.id,
  adapter: 'kunlun-kb',
  baseUrl: 'http://127.0.0.1',
  connectionId: 'connection-1',
  createdAtMs: 0,
  displayName: 'Owned test',
  insecureTransport: false,
  principal: { userId: 'admin-self', login: 'self', displayName: 'Admin', role: 'admin' },
  revision: 1,
  serverIdentity: { apiVersion: 'v1', product: 'kunlun-kb', version: 'test' },
  state: 'active',
  tokenStorage: 'keyring',
  workspaces: [workspace],
}
const alice = { id: 'alice', username: 'alice', displayName: 'Alice', role: 'user', clearance: 1,
  lockedUntil: '2999-01-01T00:00:00Z' }
const bob = { id: 'bob', username: 'bob', displayName: 'Bob', role: 'user', clearance: 0, disabled: true }
const member = { userId: alice.id, username: alice.username, displayName: alice.displayName, role: 'viewer', clearance: 1 }
const labels = (key: string) => `userAdmin.${key}`
const button = (key: string) => screen.getByRole('button', { name: labels(key) })
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(labels(label)), { target: { value } })

function fixture() {
  const read = vi.fn(async (action: string) => {
    if (action === 'users') return { items: [alice, bob], nextCursor: null }
    if (action === 'user') return { ...alice, workspaces: [{ ...workspace, role: 'viewer' }] }
    if (action === 'workspaceMembers') return { items: [member], nextCursor: null }
    throw new Error('Unexpected test read')
  })
  const write = vi.fn(async (action: string, params?: Record<string, unknown>) => {
    if (action === 'resetPassword' && (params?.body as { generate?: boolean })?.generate) {
      return { temporaryPassword: 'one-time-fixture-secret', mustChangePassword: true }
    }
    return {}
  })
  const api: KnowledgeConsoleApi = {
    connection,
    supports: () => true,
    read: <T,>(...args: Parameters<KnowledgeConsoleApi['read']>) =>
      (read as (...args: Parameters<KnowledgeConsoleApi['read']>) => Promise<unknown>)(...args) as Promise<T>,
    write: <T,>(action: string, params?: Record<string, unknown>) => write(action, params) as Promise<T>,
  }
  render(<KnowledgeHubUserAdmin api={api} />)
  return { read, write }
}

describe('Knowledge Hub user administration', () => {
  it('creates a user and reads authoritative details before assigning a workspace role', async () => {
    const { read, write } = fixture()
    await screen.findByText('Alice')
    change('searchLabel', ' Alic ')
    fireEvent.click(button('search'))
    await waitFor(() => expect(read).toHaveBeenCalledWith('users', { q: 'Alic', limit: 50 }))
    fireEvent.click(button('create'))
    change('username', 'created')
    change('displayName', 'Created User')
    change('email', 'created@example.invalid')
    change('password', 'long-owned-fixture-password')
    change('role', 'admin')
    change('clearance', '2')
    change('memberRole', 'editor')
    fireEvent.click(button('save'))
    await waitFor(() => expect(write).toHaveBeenCalledWith('createUser', { body: {
      username: 'created', displayName: 'Created User', email: 'created@example.invalid',
      password: 'long-owned-fixture-password', role: 'admin', clearance: 2,
      workspaces: [{ workspaceId: workspace.id, role: 'editor' }],
    } }))
    await screen.findByText('Alice')
    const row = within(screen.getByText('Alice').closest('li')!)
    fireEvent.click(row.getByRole('button', { name: labels('membership') }))
    await screen.findByRole('dialog')
    expect(read).toHaveBeenCalledWith('user', { userId: alice.id })
    expect((screen.getByLabelText(labels('memberRole')) as HTMLSelectElement).value).toBe('viewer')
    change('memberRole', 'editor')
    fireEvent.click(button('save'))
    await waitFor(() => expect(write).toHaveBeenCalledWith('setWorkspaceMember', { userId: alice.id, body: { role: 'editor' } }))
  })

  it('shows a generated password once and uses the server reset fields for a manual password', async () => {
    const { write } = fixture()
    await screen.findByText('Alice')
    const reset = () => fireEvent.click(within(screen.getByText('Alice').closest('li')!).getByRole('button', { name: labels('reset') }))
    reset()
    fireEvent.click(button('generate'))
    expect(await screen.findByText('one-time-fixture-secret')).toBeDefined()
    expect(write).toHaveBeenCalledWith('resetPassword', { userId: alice.id, body: { generate: true } })
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'actions.close' }).at(-1)!)
    expect(screen.queryByText('one-time-fixture-secret')).toBeNull()
    reset()
    expect(screen.queryByText('one-time-fixture-secret')).toBeNull()
    change('resetMode', 'manual')
    change('password', 'a-manual-owned-password')
    fireEvent.click(screen.getByLabelText(labels('temporary')))
    fireEvent.click(button('save'))
    await waitFor(() => expect(write).toHaveBeenCalledWith('resetPassword', {
      userId: alice.id, body: { newPassword: 'a-manual-owned-password', temporary: false },
    }))
  })

  it('confirms unlock, disable and workspace removal before issuing separate writes', async () => {
    const { write } = fixture()
    await screen.findByText('Alice')
    const openAction = (name: string, key: string) => fireEvent.click(within(screen.getByText(name).closest('li')!).getByRole('button', { name: labels(key) }))
    openAction('Alice', 'unlock')
    expect(write).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: labels('unlock') }))
    await waitFor(() => expect(write).toHaveBeenCalledWith('unlockUser', { userId: alice.id }))
    await screen.findByText('Alice')
    openAction('Alice', 'disable')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: labels('disable') }))
    await waitFor(() => expect(write).toHaveBeenCalledWith('updateUser', { userId: alice.id, body: { disabled: true } }))
    fireEvent.click(button('members'))
    await screen.findByText('Alice')
    openAction('Alice', 'removeMember')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: labels('removeMember') }))
    await waitFor(() => expect(write).toHaveBeenCalledWith('removeWorkspaceMember', { userId: alice.id }))
  })
})
