import { createRoot } from 'react-dom/client'
import { KnowledgeHubConsole } from '../../src/features/knowledge-hub/KnowledgeHubConsole'
import { registerGatewayCommandTransport } from '../../src/kcoder/gatewayServiceBridge'
import type { KnowledgeHubConnection } from '../../src/kcoder/knowledgeHubApi'
import i18n from '../../src/i18n'
import '../../src/styles/globals.css'

// UI-only fixture. Hold the list reply so both the placeholder and long page
// are measured through the real console, without a live Knowledge Hub.
const locale = new URLSearchParams(location.search).get('locale') || 'zh-CN'
await i18n.changeLanguage(locale)
document.documentElement.lang = locale
const connection: KnowledgeHubConnection = {
  connectionId: 'fixture', revision: 1, state: 'active', adapter: 'kunlun-kb',
  baseUrl: 'https://example.invalid', createdAtMs: 1, displayName: 'Test server',
  insecureTransport: false, activeWorkspaceId: 'team',
  principal: { displayName: 'Admin', login: 'admin', role: 'admin', userId: 'admin' },
  serverIdentity: { apiVersion: 'v1', product: 'Kunlun KB', version: '1.0.0' },
  tokenStorage: 'file', workspaces: [{ id: 'team', name: 'Team', role: 'owner' }],
}
registerGatewayCommandTransport(async (command, args) => {
  const request = args as { method: string; params: { method: string; params: { action: string } } }
  if (command !== 'local_executor_request' || request.method !== 'runtime.knowledgeHub.request' ||
      request.params.method !== 'knowledgeHub/console/read') throw new Error('Unexpected console request')
  const action = request.params.params.action
  if (action !== 'users' && action !== 'account') throw new Error('Unexpected console section')
  if (action === 'users') await new Promise(resolve => window.addEventListener('fixture-users', resolve, { once: true }))
  return {
    connectionId: connection.connectionId, connectionRevision: connection.revision, workspaceId: connection.activeWorkspaceId,
    data: action === 'account'
      ? { user: { username: 'admin', displayName: 'Admin', mustChangePassword: false }, workspaces: connection.workspaces }
      : { items: Array.from({ length: 24 }, (_, i) => ({ id: 'u' + i, username: 'user' + i, role: 'user', clearance: 1 })) },
  }
})

createRoot(document.getElementById('root')!).render(
  <KnowledgeHubConsole serverId="owned" connection={connection} kb={null} onRefresh={() => {}} capabilities={{
    operations: { workspaces: { supported: true }, departments: { supported: true }, models: { supported: true } },
    limits: { maxBatchIds: 50, maxPageSize: 100, maxSearchTopK: 30, maxUploadBytes: 1 },
    classificationLevels: [],
  }} />
)
