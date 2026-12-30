import { downloadLink } from './downloadLink'
import type { KnowledgeHubRequestFence } from '../../../shared/knowledgeHubLogic'
import { requestLocalExecutor } from '@/host/localExecutor'
import type {
  KnowledgeHubConnection, KnowledgeHubConnectionListResult, KnowledgeHubConsoleParams,
  KnowledgeHubConsoleResult, KnowledgeHubConsoleAction, KnowledgeHubChatSession,
} from '../../../shared/generated/contracts'

export interface KnowledgeConsoleApi {
  connection: KnowledgeHubConnection
  refresh?(): void
  supports(name: string): boolean
  read<T>(action: string, input?: Record<string, unknown>): Promise<T>
  write<T>(action: string, input?: Record<string, unknown>): Promise<T>
}

export function knowledgeConsoleApi(
  serverId: string, connection: KnowledgeHubConnection, supports: (name: string) => boolean = () => false,
): KnowledgeConsoleApi {
  async function call<T>(write: boolean, action: string, input: Record<string, unknown> = {}): Promise<T> {
    const params: KnowledgeHubConsoleParams = {
      connectionId: connection.connectionId, expectedRevision: connection.revision,
      workspaceId: connection.activeWorkspaceId, action: action as KnowledgeHubConsoleAction, input,
      ...(write ? { operationId: crypto.randomUUID() } : {}),
    }
    const result = await requestLocalExecutor<KnowledgeHubConsoleResult>('runtime.knowledgeHub.request', {
      serverId, method: write ? 'knowledgeHub/console/write' : 'knowledgeHub/console/read', params,
    })
    if (result.connectionId !== connection.connectionId ||
      result.connectionRevision !== connection.revision ||
      (result.workspaceId ?? null) !== (connection.activeWorkspaceId ?? null))
      throw new Error('Knowledge Hub connection changed')
    return result.data as T
  }
  return { connection, supports, read: (action, input) => call(false, action, input), write: (action, input) => call(true, action, input) }
}

async function connectionApi(serverId: string, connectionId: string) {
  const list = await requestLocalExecutor<KnowledgeHubConnectionListResult>('runtime.knowledgeHub.request', {
    serverId, method: 'knowledgeHub/connection/list', params: {},
  })
  const connection = list.connections.find(row => row.connectionId === connectionId)
  if (!connection || connection.state !== 'active') throw new Error('Knowledge Hub connection unavailable')
  return knowledgeConsoleApi(serverId, connection)
}

export async function updateKnowledgeSession(serverId: string, params: {
  connectionId: string; sessionId: string; title?: string; kbIds?: string[]; chatModelId?: string
}): Promise<KnowledgeHubChatSession> {
  const { connectionId, sessionId, kbIds, ...changes } = params
  const api = await connectionApi(serverId, connectionId)
  return api.write('updateSession', { sessionId, body: { ...changes, ...(kbIds ? { knowledgeBaseIds: kbIds } : {}) } })
}

interface DownloadPart {
  downloadId: string
  offset: number
  total: number
  filename?: string
  base64: string
}

export async function downloadKnowledgeDocument(
  serverId: string, connectionId: string, docId: string, fallbackName: string, scope: KnowledgeHubRequestFence,
): Promise<void> {
  const api = await connectionApi(serverId, connectionId)
  const { activeWorkspaceId: workspaceId, revision: connectionRevision } = api.connection
  if (!scope.accept({ connectionId, workspaceId, connectionRevision })) return
  const parts: ArrayBuffer[] = []
  let downloadId: string | undefined
  let total: number | undefined
  let offset = 0
  let filename = fallbackName
  do {
    const part: DownloadPart = await api.read('download', { docId, ...(downloadId && { downloadId }), offset })
    if (!scope.current()) return
    if (!part.downloadId || (downloadId && part.downloadId !== downloadId) ||
        !Number.isSafeInteger(part.total) || part.total < 0 || part.total > 512 * 1024 * 1024 ||
        (total !== undefined && total !== part.total) || part.offset !== offset)
      throw new Error('Invalid download receipt')
    if (typeof part.base64 !== 'string' || part.base64.length > 699052)
      throw new Error('Invalid document part')
    const raw = atob(part.base64)
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    if ((!bytes.length && part.total !== 0) || bytes.length > 512 * 1024 || offset + bytes.length > part.total)
      throw new Error('Incomplete document download')
    if (!downloadId && part.filename) filename = part.filename
    downloadId = part.downloadId
    total = part.total
    parts.push(bytes.buffer)
    offset += bytes.length
  } while (offset < total)
  const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim() || 'document'
  try {
    await downloadLink(link)
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }
}
