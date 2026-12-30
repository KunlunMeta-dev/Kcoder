import { updateKnowledgeSession } from './knowledgeHubConsole'
import { requestLocalExecutor } from '@/host/localExecutor'
import type {
  KnowledgeHubFeatures,
  KnowledgeHubSelectionState,
  KnowledgeHubSessionScope,
} from './gatewayKnowledgeHub'
import { KNOWLEDGE_HUB_STAGE_CHUNK_BYTES } from './gatewayKnowledgeHub'
import type {
  KnowledgeHubCapabilitiesResult,
  KnowledgeHubChatDetachResult,
  KnowledgeHubChatMessagesParams,
  KnowledgeHubChatMessagesResult,
  KnowledgeHubChatSessionCreateParams,
  KnowledgeHubChatSessionDeleteResult,
  KnowledgeHubChatSessionListParams,
  KnowledgeHubChatSessionListResult,
  KnowledgeHubChatSessionResult,
  KnowledgeHubChatStartParams,
  KnowledgeHubChatAttachParams,
  KnowledgeHubChatStopResult,
  KnowledgeHubChatStreamResult,
  KnowledgeHubCitationResolveResult,
  KnowledgeHubChunkListResult,
  KnowledgeHubConnectionListResult,
  KnowledgeHubConnectionRefreshResult,
  KnowledgeHubConnectionRemoveResult,
  KnowledgeHubConnectionResult,
  KnowledgeHubDocListParams,
  KnowledgeHubDocListResult,
  KnowledgeHubDocPreviewResult,
  KnowledgeHubDocReadResult,
  KnowledgeHubDocStatusBatchResult,
  KnowledgeHubKbListParams,
  KnowledgeHubKbListResult,
  KnowledgeHubKbReadResult,
  KnowledgeHubLoginParams,
  KnowledgeHubLoginResult,
  KnowledgeHubLogoutResult,
  KnowledgeHubSearchTestParams,
  KnowledgeHubSearchTestResult,
  KnowledgeHubChunkUpdateParams,
  KnowledgeHubChunkUpdateResult,
  KnowledgeHubDocUpdateParams,
  KnowledgeHubDocUploadParams,
  KnowledgeHubDocUploadResult,
  KnowledgeHubDocWriteResult,
  KnowledgeHubKbCreateParams,
  KnowledgeHubKbUpdateParams,
  KnowledgeHubKbWriteResult,
  KnowledgeHubOperationListResult,
  KnowledgeHubOperationReadResult,
  KnowledgeHubOperationReconcileResult,
} from '../../../shared/generated/contracts'

export type {
  KnowledgeHubFeatures,
  KnowledgeHubSelectionState,
  KnowledgeHubSessionScope,
} from './gatewayKnowledgeHub'
export type {
  KnowledgeHubChatEvent,
  KnowledgeHubChatFailure,
  KnowledgeHubChatFinishReason,
  KnowledgeHubChatMessage,
  KnowledgeHubChatReference,
  KnowledgeHubChatSession,
  KnowledgeHubChatStage,
  KnowledgeHubCitation,
  KnowledgeHubCitationResolveResult,
  KnowledgeHubCapabilities,
  KnowledgeHubChunk,
  KnowledgeHubClassificationLevel,
  KnowledgeHubConnection,
  KnowledgeHubDocument,
  KnowledgeHubDocumentStatus,
  KnowledgeHubDocumentStatusKind,
  KnowledgeHubError,
  KnowledgeHubKbAccess,
  KnowledgeHubKnowledgeBase,
  KnowledgeHubKbUpdateParams,
  KnowledgeHubSearchHit,
  KnowledgeHubSearchTestResult,
  KnowledgeHubSearchMode,
  KnowledgeHubServerLimits,
  KnowledgeHubOperation,
  KnowledgeHubOperationKind,
  KnowledgeHubOperationState,
  KnowledgeHubReconcileOutcome,
  KnowledgeHubUploadSource,
} from '../../../shared/generated/contracts'

type Options = { signal?: AbortSignal }

const request = <T>(serverId: string, method: string, params: object, options?: Options) =>
  options === undefined
    ? requestLocalExecutor<T>('runtime.knowledgeHub.request', { serverId, method, params })
    : requestLocalExecutor<T>('runtime.knowledgeHub.request', { serverId, method, params }, options)

/** Typed `knowledgeHub/*` calls; forwarding and capability checks live in gatewayKnowledgeHub. */
export const knowledgeHubApi = {
  listConnections: (serverId: string, options?: Options) =>
    request<KnowledgeHubConnectionListResult>(serverId, 'knowledgeHub/connection/list', {}, options),
  refreshConnection: (serverId: string, connectionId: string, expectedRevision: number) =>
    request<KnowledgeHubConnectionRefreshResult>(serverId, 'knowledgeHub/connection/refresh', {
      connectionId, expectedRevision,
    }),
  login: (serverId: string, params: KnowledgeHubLoginParams) =>
    request<KnowledgeHubLoginResult>(serverId, 'knowledgeHub/account/login', params),
  logout: (serverId: string, connectionId: string, expectedRevision: number) =>
    request<KnowledgeHubLogoutResult>(serverId, 'knowledgeHub/account/logout', {
      connectionId,
      expectedRevision,
    }),
  remove: (serverId: string, connectionId: string, expectedRevision: number) =>
    request<KnowledgeHubConnectionRemoveResult>(serverId, 'knowledgeHub/connection/remove', {
      connectionId,
      expectedRevision,
    }),
  selectWorkspace: (
    serverId: string,
    connectionId: string,
    workspaceId: string,
    expectedRevision: number
  ) =>
    request<KnowledgeHubConnectionResult>(serverId, 'knowledgeHub/workspace/select', {
      connectionId,
      workspaceId,
      expectedRevision,
    }),
  capabilities: (serverId: string, connectionId: string, kbId?: string, options?: Options) =>
    request<KnowledgeHubCapabilitiesResult>(
      serverId,
      'knowledgeHub/capabilities/read',
      kbId ? { connectionId, kbId } : { connectionId },
      options
    ),
  listKbs: (serverId: string, params: KnowledgeHubKbListParams, options?: Options) =>
    request<KnowledgeHubKbListResult>(serverId, 'knowledgeHub/kb/list', params, options),
  readKb: (serverId: string, connectionId: string, kbId: string, options?: Options) =>
    request<KnowledgeHubKbReadResult>(serverId, 'knowledgeHub/kb/read', { connectionId, kbId }, options),
  listDocs: (serverId: string, params: KnowledgeHubDocListParams, options?: Options) =>
    request<KnowledgeHubDocListResult>(serverId, 'knowledgeHub/doc/list', params, options),
  statusBatch: (serverId: string, connectionId: string, docIds: string[], options?: Options) =>
    request<KnowledgeHubDocStatusBatchResult>(
      serverId,
      'knowledgeHub/doc/statusBatch',
      { connectionId, docIds },
      options
    ),
  preview: (serverId: string, connectionId: string, docId: string, options?: Options) =>
    request<KnowledgeHubDocPreviewResult>(
      serverId,
      'knowledgeHub/doc/preview',
      { connectionId, docId },
      options
    ),
  listChunks: (
    serverId: string,
    params: { connectionId: string; docId: string; cursor?: string | null; pageSize?: number },
    options?: Options
  ) => request<KnowledgeHubChunkListResult>(serverId, 'knowledgeHub/chunk/list', params, options),
  searchTest: (serverId: string, params: KnowledgeHubSearchTestParams, options?: Options) =>
    request<KnowledgeHubSearchTestResult>(serverId, 'knowledgeHub/search/test', params, options),
  readKbDocument: (serverId: string, connectionId: string, docId: string, options?: Options) =>
    request<KnowledgeHubDocReadResult>(serverId, 'knowledgeHub/doc/read', { connectionId, docId }, options),
  resolveCitation: (serverId: string, handle: string, options?: Options) =>
    request<KnowledgeHubCitationResolveResult>(
      serverId,
      'knowledgeHub/citation/resolve',
      { handle },
      options
    ),
}

/**
 * Workspace Q&A (`knowledgeHubChatV1`). Answers stream as `knowledgeHub/chat/event`
 * notifications to this client only; see knowledgeHubChatStore.
 */
export const knowledgeHubChatApi = {
  updateSession: updateKnowledgeSession,
  listSessions: (serverId: string, params: KnowledgeHubChatSessionListParams, options?: Options) =>
    request<KnowledgeHubChatSessionListResult>(serverId, 'knowledgeHub/session/list', params, options),
  createSession: (serverId: string, params: KnowledgeHubChatSessionCreateParams) =>
    request<KnowledgeHubChatSessionResult>(serverId, 'knowledgeHub/session/create', params),
  deleteSession: (serverId: string, connectionId: string, sessionId: string) =>
    request<KnowledgeHubChatSessionDeleteResult>(serverId, 'knowledgeHub/session/delete', {
      connectionId,
      sessionId,
    }),
  messages: (serverId: string, params: KnowledgeHubChatMessagesParams, options?: Options) =>
    request<KnowledgeHubChatMessagesResult>(serverId, 'knowledgeHub/session/messages', params, options),
  /** Not read-only: after a lost response the run may exist; reconcile by reading messages. */
  start: (serverId: string, params: KnowledgeHubChatStartParams) =>
    request<KnowledgeHubChatStreamResult>(serverId, 'knowledgeHub/chat/start', params),
  attach: (serverId: string, params: KnowledgeHubChatAttachParams) =>
    request<KnowledgeHubChatStreamResult>(serverId, 'knowledgeHub/chat/attach', params),
  /** Stops the run on the server; only for an explicit user action. */
  stop: (serverId: string, streamId: string) =>
    request<KnowledgeHubChatStopResult>(serverId, 'knowledgeHub/chat/stop', { streamId }),
  /** Closes the stream without stopping the run. */
  detach: (serverId: string, streamId: string) =>
    request<KnowledgeHubChatDetachResult>(serverId, 'knowledgeHub/chat/detach', { streamId }),
}

/** Session knowledge base selection (`knowledgeHubAgentToolV1`); see gatewayKnowledgeHub. */
export const knowledgeServerSessionApi = {
  /** Whether the target negotiated the agent tool; no session is needed. */
  status: (serverId: string) =>
    requestLocalExecutor<KnowledgeHubSelectionState>('runtime.knowledgeHub.selection', {
      serverId,
      op: 'status',
    }),
  read: (serverId: string, taskId: string, threadId: string) =>
    requestLocalExecutor<KnowledgeHubSelectionState>('runtime.knowledgeHub.selection', {
      serverId,
      taskId,
      threadId,
      op: 'read',
    }),
  /** Saves the selection; it takes effect on the next turn. An empty list clears it. */
  write: (serverId: string, taskId: string, threadId: string, selection: KnowledgeHubSessionScope[]) =>
    requestLocalExecutor<KnowledgeHubSelectionState>('runtime.knowledgeHub.selection', {
      serverId,
      taskId,
      threadId,
      op: 'write',
      selection,
    }),
}

/** Negotiated Knowledge Hub features of a target; actions of missing features stay hidden. */
export const knowledgeHubFeaturesApi = {
  read: (serverId: string) =>
    requestLocalExecutor<KnowledgeHubFeatures>('runtime.knowledgeHub.features', { serverId }),
}

/** A fresh write identity. The target journals it before sending and uses it as the server
 *  request ID and idempotency key; resubmitting the same ID never repeats a change blindly. */
export function newKnowledgeHubOperationId(): string {
  return crypto.randomUUID()
}

/**
 * Writes (`knowledgeHubWriteV1`). A response lost to a timeout surfaces as an unknown
 * outcome: reconcile with `reconcile(operationId)`, never resend with a new ID.
 */
export const knowledgeHubWriteApi = {
  createKb: (serverId: string, params: KnowledgeHubKbCreateParams) =>
    request<KnowledgeHubKbWriteResult>(serverId, 'knowledgeHub/kb/create', params),
  updateKb: (serverId: string, params: KnowledgeHubKbUpdateParams) =>
    request<KnowledgeHubKbWriteResult>(serverId, 'knowledgeHub/kb/update', params),
  deleteKb: (
    serverId: string,
    params: { connectionId: string; operationId: string; kbId: string; confirmName: string }
  ) => request<KnowledgeHubKbWriteResult>(serverId, 'knowledgeHub/kb/delete', params),
  upload: (serverId: string, params: KnowledgeHubDocUploadParams) =>
    request<KnowledgeHubDocUploadResult>(serverId, 'knowledgeHub/doc/upload', params),
  updateDoc: (serverId: string, params: KnowledgeHubDocUpdateParams) =>
    request<KnowledgeHubDocWriteResult>(serverId, 'knowledgeHub/doc/update', params),
  docAction: (
    serverId: string,
    action: 'delete' | 'reparse' | 'cancel',
    params: { connectionId: string; operationId: string; docId: string; label?: string }
  ) => request<KnowledgeHubDocWriteResult>(serverId, `knowledgeHub/doc/${action}`, params),
  updateChunk: (serverId: string, params: KnowledgeHubChunkUpdateParams) =>
    request<KnowledgeHubChunkUpdateResult>(serverId, 'knowledgeHub/chunk/update', params),
  operations: (
    serverId: string,
    params: { connectionId: string; unresolvedOnly?: boolean; limit?: number },
    options?: Options
  ) => request<KnowledgeHubOperationListResult>(serverId, 'knowledgeHub/operation/list', params, options),
  readOperation: (serverId: string, connectionId: string, operationId: string) =>
    request<KnowledgeHubOperationReadResult>(serverId, 'knowledgeHub/operation/read', {
      connectionId,
      operationId,
    }),
  /** Reads the server state for the operation; never resends it. */
  reconcile: (serverId: string, connectionId: string, operationId: string) =>
    request<KnowledgeHubOperationReconcileResult>(serverId, 'knowledgeHub/operation/reconcile', {
      connectionId,
      operationId,
    }),
}

const stage = <T>(serverId: string, params: Record<string, unknown>, options?: Options) =>
  options === undefined
    ? requestLocalExecutor<T>('runtime.knowledgeHub.stage', { serverId, ...params })
    : requestLocalExecutor<T>('runtime.knowledgeHub.stage', { serverId, ...params }, options)

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  return btoa(binary)
}

/**
 * Copy a local file to the run target in bounded chunks (never the whole file in memory)
 * and return the staged path for a `stagedAttachment` upload source.
 */
export async function stageKnowledgeHubFile(
  serverId: string,
  file: File,
  onProgress?: (sent: number, total: number) => void,
  signal?: AbortSignal
): Promise<string> {
  const options = signal ? { signal } : undefined
  const started = await stage<{ upload_id?: unknown }>(
    serverId,
    { op: 'start', filename: file.name, size: file.size },
    options
  )
  const uploadId = typeof started.upload_id === 'string' ? started.upload_id : ''
  if (!uploadId) throw new Error('missing upload id')
  try {
    let index = 0
    for (let offset = 0; offset < file.size; offset += KNOWLEDGE_HUB_STAGE_CHUNK_BYTES) {
      signal?.throwIfAborted()
      const slice = file.slice(offset, offset + KNOWLEDGE_HUB_STAGE_CHUNK_BYTES)
      const bytes = new Uint8Array(await slice.arrayBuffer())
      await stage(serverId, { op: 'chunk', uploadId, index, contentBase64: base64(bytes) }, options)
      index += 1
      onProgress?.(Math.min(file.size, offset + bytes.length), file.size)
    }
    const finished = await stage<{ path?: unknown }>(serverId, { op: 'finish', uploadId }, options)
    const path = typeof finished.path === 'string' ? finished.path : ''
    if (!path) throw new Error('missing staged path')
    return path
  } catch (error) {
    await stage(serverId, { op: 'cancel', uploadId }).catch(() => {
      /* The original failure matters more than a cleanup failure. */
    })
    throw error
  }
}

/** Release a staged file once its upload settled; the target also cleans up on disconnect. */
export function releaseKnowledgeHubStagedFile(serverId: string, path: string): Promise<unknown> {
  return stage(serverId, { op: 'delete', path })
}
