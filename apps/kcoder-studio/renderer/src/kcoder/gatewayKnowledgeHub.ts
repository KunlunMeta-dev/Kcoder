import i18n from '@/i18n'
import { hookTargetScope } from './gatewayHookConfiguration'
import { record, text } from './gateway/runtime/contracts'
import type { GatewayRuntimeCore } from './gateway/runtime/core'
import type { GatewayClient } from './gatewayRuntimeTypes'
import {
  KNOWLEDGE_HUB_AGENT_TOOL_CAPABILITY,
  KNOWLEDGE_HUB_CAPABILITY,
  KNOWLEDGE_HUB_CHAT_CAPABILITY,
  KNOWLEDGE_HUB_CONSOLE_CAPABILITY,
  KNOWLEDGE_HUB_KB_SETTINGS_CAPABILITY,
  KNOWLEDGE_HUB_METHODS,
  KNOWLEDGE_HUB_QUERY_REWRITE_CAPABILITY,
  KNOWLEDGE_HUB_WRITE_CAPABILITY,
  isKnowledgeHubChatMethod,
  isKnowledgeHubMethod,
  isKnowledgeHubWriteMethod,
} from '../../../shared/knowledgeHubMethods.mjs'
import type { KnowledgeHubOperationPhase } from '../../../shared/generated/contracts'
import type { KnowledgeHubConnectionChangedEvent } from '../../../shared/knowledgeHubLogic'
import type { KnowledgeHubChatEventMessage } from '../../../shared/knowledgeHubChatStore'

export {
  parseKnowledgeHubConnectionChanged,
  type KnowledgeHubConnectionChangedEvent,
} from '../../../shared/knowledgeHubLogic'
export {
  parseKnowledgeHubChatEvent,
  type KnowledgeHubChatEventMessage,
} from '../../../shared/knowledgeHubChatStore'

/** Every `knowledgeHub/*` request this client may forward; anything else is refused locally. */
export const KNOWLEDGE_HUB_OPERATIONS: readonly string[] = KNOWLEDGE_HUB_METHODS.map(
  ([method]) => method
)

/** The selected target does not negotiate `knowledgeHubV1`; the page asks for an upgrade. */
export class KnowledgeHubUnsupportedError extends Error {
  readonly kind = 'knowledgeHubUnsupported' as const
  constructor() {
    super(i18n.t('knowledgeHub:errors.upgradeRequired'))
    this.name = 'KnowledgeHubUnsupportedError'
  }
}

/** The target supports Knowledge Hub but not workspace Q&A (`knowledgeHubChatV1`). */
export class KnowledgeHubChatUnsupportedError extends Error {
  readonly kind = 'knowledgeHubChatUnsupported' as const
  constructor() {
    super(i18n.t('knowledgeHub:chat.upgradeRequired'))
    this.name = 'KnowledgeHubChatUnsupportedError'
  }
}

/** The target supports Knowledge Hub but not writes (`knowledgeHubWriteV1`). */
export class KnowledgeHubWriteUnsupportedError extends Error {
  readonly kind = 'knowledgeHubWriteUnsupported' as const
  constructor() {
    super(i18n.t('knowledgeHub:write.upgradeRequired'))
    this.name = 'KnowledgeHubWriteUnsupportedError'
  }
}

/** The target or account changed while a request was in flight; its result is discarded. */
export class KnowledgeHubScopeChangedError extends Error {
  readonly kind = 'knowledgeHubScopeChanged' as const
  constructor() {
    super(i18n.t('knowledgeHub:errors.scopeChanged'))
    this.name = 'KnowledgeHubScopeChangedError'
  }
}

export async function requestKnowledgeHub(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>,
  accountValid: (serverId: string) => boolean,
  options?: { signal?: AbortSignal }
): Promise<unknown> {
  const operation = text(params.method)
  if (!operation || !isKnowledgeHubMethod(operation))
    throw new Error(i18n.t('knowledgeHub:errors.unsupportedOperation'))
  const targetId = text(params.serverId)
  if (!targetId) throw new Error(i18n.t('knowledgeHub:errors.targetRequired'))
  const assertAccount = () => {
    options?.signal?.throwIfAborted()
    if (this.disposed || !accountValid(targetId)) throw new KnowledgeHubScopeChangedError()
  }
  assertAccount()
  const target = await this.serverForParams({ deviceId: targetId })
  const scope = hookTargetScope(target)
  assertAccount()
  const client = await this.commandClient(target)
  assertAccount()
  if (hookTargetScope(await this.serverForParams({ deviceId: targetId })) !== scope)
    throw new KnowledgeHubScopeChangedError()
  if (client.supportsExperimental?.(KNOWLEDGE_HUB_CAPABILITY) !== true)
    throw new KnowledgeHubUnsupportedError()
  if (operation.startsWith('knowledgeHub/console/') && client.supportsExperimental?.(KNOWLEDGE_HUB_CONSOLE_CAPABILITY) !== true)
    throw new KnowledgeHubUnsupportedError()
  if (
    isKnowledgeHubChatMethod(operation) &&
    client.supportsExperimental?.(KNOWLEDGE_HUB_CHAT_CAPABILITY) !== true
  )
    throw new KnowledgeHubChatUnsupportedError()
  if (
    isKnowledgeHubWriteMethod(operation) &&
    client.supportsExperimental?.(KNOWLEDGE_HUB_WRITE_CAPABILITY) !== true
  )
    throw new KnowledgeHubWriteUnsupportedError()
  assertAccount()
  const result =
    options === undefined
      ? await client.request(operation, record(params.params))
      : await client.request(operation, record(params.params), options)
  assertAccount()
  if (hookTargetScope(await this.serverForParams({ deviceId: targetId })) !== scope)
    throw new KnowledgeHubScopeChangedError()
  return result
}

/** One saved knowledge base scope of a session (`Thread.knowledgeHubSelection`). */
export interface KnowledgeHubSessionScope {
  connectionId: string
  workspaceId: string
  kbIds: string[]
}

/** Session selection state; `supported=false` when the target lacks `knowledgeHubAgentToolV1`. */
export interface KnowledgeHubSelectionState {
  supported: boolean
  threadId: string | null
  selection: KnowledgeHubSessionScope[]
}

const SESSION_ID = /^(?!\.)[A-Za-z0-9._-]{1,128}$/
/** Most knowledge bases one session may select; the target enforces the same bound. */
export const KNOWLEDGE_HUB_MAX_SESSION_KBS = 8

/** Canonical, bounded selection; malformed entries from a snapshot select nothing. */
export function normalizeKnowledgeHubSelection(value: unknown): KnowledgeHubSessionScope[] {
  if (!Array.isArray(value)) return []
  const scopes: KnowledgeHubSessionScope[] = []
  let total = 0
  for (const entry of value.slice(0, KNOWLEDGE_HUB_MAX_SESSION_KBS)) {
    const item = record(entry)
    const connectionId = text(item.connectionId)
    const workspaceId = text(item.workspaceId)
    if (!connectionId || !workspaceId || !SESSION_ID.test(connectionId) || !SESSION_ID.test(workspaceId))
      continue
    if (scopes.some(scope => scope.connectionId === connectionId && scope.workspaceId === workspaceId))
      continue
    const kbIds = [...new Set(Array.isArray(item.kbIds) ? item.kbIds : [])]
      .filter((id): id is string => typeof id === 'string' && SESSION_ID.test(id))
      .slice(0, KNOWLEDGE_HUB_MAX_SESSION_KBS - total)
      .sort()
    if (kbIds.length === 0) continue
    total += kbIds.length
    scopes.push({ connectionId, workspaceId, kbIds })
  }
  return scopes
}

export function writeKnowledgeHubSelection(
  client: GatewayClient,
  threadId: string,
  selection: unknown[]
): Promise<unknown> {
  return client.request('thread/metadata/update', {
    threadId,
    knowledgeHubSelection: selection.length > 0 ? selection : null,
  })
}

/**
 * Read or save a session's knowledge base selection, or report whether the target
 * negotiated the agent tool. Writes go through the task's own connection, like other
 * thread metadata, so the shared-thread ownership rules of the Gateway still apply.
 */
export async function requestKnowledgeHubSelection(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>,
  accountValid: (serverId: string) => boolean
): Promise<KnowledgeHubSelectionState> {
  const op = text(params.op)
  const targetId = text(params.serverId)
  if (!targetId) throw new Error(i18n.t('knowledgeHub:errors.targetRequired'))
  const assertAccount = () => {
    if (this.disposed || !accountValid(targetId)) throw new KnowledgeHubScopeChangedError()
  }
  assertAccount()
  if (op === 'status') {
    const target = await this.serverForParams({ deviceId: targetId })
    assertAccount()
    const client = await this.commandClient(target)
    assertAccount()
    return {
      supported: client.supportsExperimental?.(KNOWLEDGE_HUB_AGENT_TOOL_CAPABILITY) === true,
      threadId: null,
      selection: [],
    }
  }
  if (op !== 'read' && op !== 'write') throw new Error(i18n.t('knowledgeHub:errors.unsupportedOperation'))
  const { task, server } = await this.taskDescriptor({ taskId: params.taskId })
  assertAccount()
  if (task.serverId !== targetId || (text(params.threadId) && text(params.threadId) !== task.threadId))
    throw new KnowledgeHubScopeChangedError()
  if (task.ephemeral) return { supported: false, threadId: task.threadId, selection: [] }
  const selection = op === 'write' ? normalizeKnowledgeHubSelection(params.selection) : []
  const run = async (client: GatewayClient): Promise<KnowledgeHubSelectionState> => {
    if (client.supportsExperimental?.(KNOWLEDGE_HUB_AGENT_TOOL_CAPABILITY) !== true)
      return { supported: false, threadId: task.threadId, selection: [] }
    assertAccount()
    const result = record(
      op === 'write'
        ? await writeKnowledgeHubSelection(client, task.threadId, selection)
        : await client.request('thread/read', { threadId: task.threadId, limit: 1 })
    )
    const thread = record(result.thread)
    if (text(thread.id) && thread.id !== task.threadId) throw new KnowledgeHubScopeChangedError()
    return {
      supported: true,
      threadId: task.threadId,
      selection: normalizeKnowledgeHubSelection(thread.knowledgeHubSelection),
    }
  }
  const active = this.clientByTask.get(task.taskId)
  const state = active
    ? await run(active)
    : await this.withTransientClient(server, run, task.workspacePath, false)
  assertAccount()
  return state
}

const listeners = new Set<(event: KnowledgeHubConnectionChangedEvent) => void>()

export function publishKnowledgeHubConnectionChanged(event: KnowledgeHubConnectionChangedEvent) {
  for (const listener of [...listeners]) listener(event)
}

export function subscribeKnowledgeHubConnectionChanged(
  listener: (event: KnowledgeHubConnectionChangedEvent) => void
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const chatListeners = new Set<(event: KnowledgeHubChatEventMessage) => void>()

export function publishKnowledgeHubChatEvent(event: KnowledgeHubChatEventMessage) {
  for (const listener of [...chatListeners]) listener(event)
}

export function subscribeKnowledgeHubChatEvent(
  listener: (event: KnowledgeHubChatEventMessage) => void
): () => void {
  chatListeners.add(listener)
  return () => {
    chatListeners.delete(listener)
  }
}

/** Knowledge Hub features the target negotiated; drives which actions are shown at all. */
export interface KnowledgeHubFeatures {
  supported: boolean
  chat: boolean
  write: boolean
  queryRewrite?: boolean
  kbSettings?: boolean
  console?: boolean
}

export async function requestKnowledgeHubFeatures(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>,
  accountValid: (serverId: string) => boolean
): Promise<KnowledgeHubFeatures> {
  const targetId = text(params.serverId)
  if (!targetId) throw new Error(i18n.t('knowledgeHub:errors.targetRequired'))
  const assertAccount = () => {
    if (this.disposed || !accountValid(targetId)) throw new KnowledgeHubScopeChangedError()
  }
  assertAccount()
  const client = await this.commandClient(await this.serverForParams({ deviceId: targetId }))
  assertAccount()
  const has = (flag: string) => client.supportsExperimental?.(flag) === true
  return {
    supported: has(KNOWLEDGE_HUB_CAPABILITY),
    chat: has(KNOWLEDGE_HUB_CHAT_CAPABILITY),
    write: has(KNOWLEDGE_HUB_CAPABILITY) && has(KNOWLEDGE_HUB_WRITE_CAPABILITY),
    ...(has(KNOWLEDGE_HUB_CAPABILITY) && has(KNOWLEDGE_HUB_CONSOLE_CAPABILITY) ? { console: true } : {}),
    ...(has(KNOWLEDGE_HUB_CAPABILITY) && has(KNOWLEDGE_HUB_QUERY_REWRITE_CAPABILITY) ? { queryRewrite: true } : {}),
    ...(has(KNOWLEDGE_HUB_CAPABILITY) && has(KNOWLEDGE_HUB_WRITE_CAPABILITY) && has(KNOWLEDGE_HUB_KB_SETTINGS_CAPABILITY) ? { kbSettings: true } : {}),
  }
}

/** Largest chunk of one staged upload request; the app-server accepts up to 512 KiB. */
export const KNOWLEDGE_HUB_STAGE_CHUNK_BYTES = 192 * 1024
const STAGE_OPS = new Set(['start', 'chunk', 'finish', 'cancel', 'delete'])

/**
 * Stage a file on the target through the attachment channel of the same client connection
 * that later sends `knowledgeHub/doc/upload`, so the Gateway binds the staged file to this
 * client and a disconnect releases it.
 */
export async function requestKnowledgeHubStage(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>,
  accountValid: (serverId: string) => boolean,
  options?: { signal?: AbortSignal }
): Promise<unknown> {
  const op = text(params.op)
  const targetId = text(params.serverId)
  if (!op || !STAGE_OPS.has(op)) throw new Error(i18n.t('knowledgeHub:errors.unsupportedOperation'))
  if (!targetId) throw new Error(i18n.t('knowledgeHub:errors.targetRequired'))
  const assertAccount = () => {
    options?.signal?.throwIfAborted()
    if (this.disposed || !accountValid(targetId)) throw new KnowledgeHubScopeChangedError()
  }
  assertAccount()
  const target = await this.serverForParams({ deviceId: targetId })
  const scope = hookTargetScope(target)
  const client = await this.commandClient(target)
  assertAccount()
  if (client.supportsExperimental?.(KNOWLEDGE_HUB_WRITE_CAPABILITY) !== true)
    throw new KnowledgeHubWriteUnsupportedError()
  const call = (method: string, body: Record<string, unknown>) =>
    options === undefined ? client.request(method, body) : client.request(method, body, options)
  let result: unknown
  if (op === 'start') {
    const filename = text(params.filename)
    const size = params.size
    if (!filename || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
      throw new Error(i18n.t('knowledgeHub:errors.invalidRequest'))
    result = await call('attachment/upload/start', { filename, size })
  } else if (op === 'chunk') {
    const uploadId = text(params.uploadId)
    const content = text(params.contentBase64)
    if (!uploadId || content === null || typeof params.index !== 'number')
      throw new Error(i18n.t('knowledgeHub:errors.invalidRequest'))
    result = await call('attachment/upload/chunk', {
      upload_id: uploadId,
      index: params.index,
      content_base64: content,
    })
  } else if (op === 'finish' || op === 'cancel') {
    const uploadId = text(params.uploadId)
    if (!uploadId) throw new Error(i18n.t('knowledgeHub:errors.invalidRequest'))
    result = await call(`attachment/upload/${op}`, { upload_id: uploadId })
  } else {
    const path = text(params.path)
    if (!path) throw new Error(i18n.t('knowledgeHub:errors.invalidRequest'))
    result = await call('attachment/delete', { path })
  }
  assertAccount()
  if (hookTargetScope(await this.serverForParams({ deviceId: targetId })) !== scope)
    throw new KnowledgeHubScopeChangedError()
  return result
}

/** One `knowledgeHub/operation/progress` frame, tagged with its runtime target. */
export interface KnowledgeHubOperationProgressMessage {
  serverId: string
  connectionId: string
  operationId: string
  phase: KnowledgeHubOperationPhase
  doneBytes: number
  totalBytes: number
}

const OPERATION_ID = /^[A-Za-z0-9-]{8,64}$/
const PHASES = new Set<KnowledgeHubOperationPhase>(['hashing', 'uploading', 'waiting'])
const progressListeners = new Set<(event: KnowledgeHubOperationProgressMessage) => void>()

export function parseKnowledgeHubOperationProgress(
  serverId: string | undefined,
  params: Record<string, unknown>
): KnowledgeHubOperationProgressMessage | null {
  const connectionId = text(params.connectionId)
  const operationId = text(params.operationId)
  const phase = params.phase as KnowledgeHubOperationPhase
  const done = params.doneBytes
  const total = params.totalBytes
  if (!serverId || !connectionId || !operationId || !OPERATION_ID.test(operationId)) return null
  if (!PHASES.has(phase)) return null
  if (typeof done !== 'number' || typeof total !== 'number' || !Number.isSafeInteger(done) ||
      !Number.isSafeInteger(total) || done < 0 || total < 0) return null
  return { serverId, connectionId, operationId, phase, doneBytes: Math.min(done, total), totalBytes: total }
}

export function publishKnowledgeHubOperationProgress(event: KnowledgeHubOperationProgressMessage) {
  for (const listener of [...progressListeners]) listener(event)
}

export function subscribeKnowledgeHubOperationProgress(
  listener: (event: KnowledgeHubOperationProgressMessage) => void
): () => void {
  progressListeners.add(listener)
  return () => {
    progressListeners.delete(listener)
  }
}
