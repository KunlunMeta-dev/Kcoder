import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import type { KnowledgeHubKnowledgeBase } from '../../../../shared/generated/contracts'
import { KnowledgeHubPolicyAdmin } from './KnowledgeHubPolicyAdmin'

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const workspace = { id: 'workspace', name: 'Owned workspace', description: 'Existing description', role: 'owner' }
const kb: KnowledgeHubKnowledgeBase = {
  id: 'kb', workspaceId: workspace.id, name: 'Policies', status: 'active', classification: 1,
  access: { role: 'manager', canRead: true, canUpload: true, canEdit: true, canManage: true },
  stats: { documentCount: 1, chunkCount: 1, failedCount: 0, processingCount: 0, storageBytes: 0 },
  createdAt: '', updatedAt: '',
}
const details = {
  departmentId: 'department', memberAccess: 'viewer', headAccess: 'editor', embeddingLocked: true,
  embeddingModelId: 'embedding-old', chatModelId: null, rerankModelId: 'rerank-old',
  workspaceReadable: true, vlm: { enabled: false, modelId: null },
}
const models = [
  { id: 'vision-1', name: 'Vision model', type: 'vlm' },
  { id: 'embedding-old', name: 'Initial embedding', type: 'embedding' },
  { id: 'embedding-new', name: 'Other embedding', type: 'embedding' },
  { id: 'chat', name: 'Chat', type: 'chat' },
  { id: 'rerank-old', name: 'Initial rerank', type: 'rerank' },
]

function fixture(role: 'admin' | 'user', workspaceRole: 'owner' | 'viewer') {
  const read = vi.fn(async (...args: Parameters<KnowledgeConsoleApi['read']>) => {
    const [action] = args
    if (action === 'workspaces') return { items: [workspace] }
    if (action === 'kbPolicy') return details
    if (action === 'models') return { items: models }
    if (action === 'departments') return { items: [{ id: 'department', name: 'Owned department' }] }
    throw Error(action)
  })
  const write = vi.fn(async (...args: Parameters<KnowledgeConsoleApi['write']>) => ({ receipt: args[0] }))
  const refresh = vi.fn()
  const api: KnowledgeConsoleApi & { refresh: () => void } = {
    connection: {
      connectionId: 'connection', revision: 1, activeWorkspaceId: workspace.id,
      principal: { role, userId: 'actor', displayName: 'Actor', login: 'actor' },
      adapter: 'kunlun-kb', baseUrl: 'http://127.0.0.1', createdAtMs: 0, displayName: 'Owned test',
      insecureTransport: false, serverIdentity: { apiVersion: 'v1', product: 'kunlun-kb', version: 'test' },
      state: 'active', tokenStorage: 'keyring', workspaces: [{ ...workspace, role: workspaceRole }],
    },
    supports: () => true,
    read: <T,>(...args: Parameters<KnowledgeConsoleApi['read']>) => read(...args) as Promise<T>,
    write: <T,>(...args: Parameters<KnowledgeConsoleApi['write']>) => write(...args) as Promise<unknown> as Promise<T>,
    refresh,
  }
  return { api, read, write, refresh }
}

const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(`policyAdmin.${name}`), { target: { value } })
const button = (name: string) => screen.getByRole('button', { name: `policyAdmin.${name}` })

describe('Knowledge Hub workspace and KB policies', () => {
  it('saves only changed workspace fields and confirms deletion of the active workspace', async () => {
    const { api, write, refresh } = fixture('admin', 'owner')
    render(<KnowledgeHubPolicyAdmin api={api} section="workspace" />)
    await screen.findByLabelText('policyAdmin.workspaceName')
    expect(button('save')).toBeDisabled()
    change('workspaceName', 'Renamed workspace')
    fireEvent.click(button('save'))
    await waitFor(() => expect(write).toHaveBeenCalledWith('updateWorkspace', { body: { name: 'Renamed workspace' } }))
    expect(refresh).toHaveBeenCalledTimes(1)
    await screen.findByLabelText('policyAdmin.workspaceName')
    fireEvent.click(button('deleteWorkspace'))
    expect(write).not.toHaveBeenCalledWith('deleteWorkspace', expect.anything())
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'policyAdmin.deleteWorkspace' }))
    await waitFor(() => expect(write).toHaveBeenCalledWith('deleteWorkspace', {}))
  })

  it('creates workspaces for an administrator and hides creation and deletion for workspace owners', async () => {
    const admin = fixture('admin', 'owner')
    const view = render(<KnowledgeHubPolicyAdmin api={admin.api} section="workspace" />)
    await screen.findByLabelText('policyAdmin.workspaceName')
    fireEvent.click(button('createWorkspace'))
    const modal = within(screen.getByRole('dialog'))
    fireEvent.change(modal.getByLabelText('policyAdmin.workspaceName'), { target: { value: 'New workspace' } })
    fireEvent.click(modal.getByRole('button', { name: 'policyAdmin.createWorkspace' }))
    await waitFor(() => expect(admin.write).toHaveBeenCalledWith('createWorkspace', { body: { name: 'New workspace' } }))
    view.unmount()

    const owner = fixture('user', 'owner')
    render(<KnowledgeHubPolicyAdmin api={owner.api} section="workspace" />)
    expect(await screen.findByLabelText('policyAdmin.workspaceName')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'policyAdmin.createWorkspace' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'policyAdmin.deleteWorkspace' })).toBeNull()
  })

  it('requires a vision model when enabling image processing', async () => {
    const { api, write } = fixture('user', 'viewer')
    render(<KnowledgeHubPolicyAdmin api={api} section="policy" kb={kb} />)
    fireEvent.click(await screen.findByLabelText('policyAdmin.vision'))
    expect(button('save')).toBeDisabled()
    change('visionModel', 'vision-1')
    fireEvent.click(button('save'))
    await waitFor(() => expect(write).toHaveBeenCalledWith('updateKbPolicy', {
      kbId: kb.id, body: { vlm: { enabled: true, modelId: 'vision-1' } },
    }))
  })

  it('sends only changed KB policy fields and never sends a locked embedding or unrelated settings', async () => {
    const { api, read, write, refresh } = fixture('user', 'viewer')
    render(<KnowledgeHubPolicyAdmin api={api} section="policy" kb={kb} />)
    expect(await screen.findByLabelText('policyAdmin.embedding')).toBeDisabled()
    expect(read).toHaveBeenCalledWith('kbPolicy', { kbId: kb.id })
    expect(button('save')).toBeDisabled()
    change('department', '')
    change('headAccess', 'viewer')
    change('chat', 'chat')
    change('rerank', '')
    // An artificial change event must not make the disabled model part of the patch.
    change('embedding', 'embedding-new')
    fireEvent.click(button('save'))
    await waitFor(() => expect(write).toHaveBeenCalledWith('updateKbPolicy', {
      kbId: kb.id, body: { departmentId: null, headAccess: 'viewer', chatModelId: 'chat', rerankModelId: null },
    }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('does not fetch policy controls for a caller without management access', () => {
    const { api, read, write } = fixture('user', 'viewer')
    render(<KnowledgeHubPolicyAdmin api={api} section="policy" kb={{ ...kb, access: { ...kb.access, canManage: false } }} />)
    expect(screen.queryByTestId('knowledge-hub-kb-policy')).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })
})
