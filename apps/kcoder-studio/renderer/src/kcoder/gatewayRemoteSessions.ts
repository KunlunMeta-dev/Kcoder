import type {
  RemoteTerminalClient,
  RemoteTerminalExitPayload,
  RemoteTerminalOutputPayload,
} from '@/lib/remote-terminal-socket'
import type { DeviceSessionResponse } from '@/types/devices'
import type { GatewayServer } from './gatewayRpc'
import { RuntimeInputRejectedError } from './rpcOutcome'
import type { GatewayClient } from './gatewayRuntimeTypes'
import type { KcoderTuiStartOptions } from './gatewayServiceBridge'
import { prepareKcoderTuiHandoff, TERMINAL_KCODER_TUI_CAPABILITY } from './prepareKcoderTuiHandoff'
import {
  ATTACHMENT_CHUNK_BYTES,
  attachmentBase64Size,
  downloadGatewayAttachment,
  MAX_GATEWAY_ATTACHMENT_BYTES,
  readGatewayAttachmentPrefix,
  stageNewTaskAttachments,
  uploadGatewayAttachment,
  verifyGatewayAttachment,
} from './gatewayAttachmentTransfer'
import { createRandomUuid } from '@/lib/random-id'
import { abortable } from '@/lib/abortable'
import i18next from 'i18next'
import type { AttachmentDraftRetainResult, OfficeMaterialReceipt } from '../../../shared/generated/contracts'
import { isIntegrationRequest } from '../../../shared/generated/contractGuards.mjs'

const DURABLE_DRAFT_PATH = /(?:^|[\\/])draft-attachments[\\/]d-[a-f0-9]{64}[\\/]content[\\/]/i
export class AttachmentTaskOwnerPending extends Error {}

const MAX_BUFFERED_TERMINAL_OUTPUT_BYTES = 256 * 1024
const TEXT_ATTACHMENT_PREVIEW_BYTES = 128 * 1024
const MAX_TERMINAL_TOMBSTONES = 256

interface StagedGatewayAttachment {
  client: GatewayClient
  connectionId?: string
  serverId: string
  filename: string
  mimeType: string
  fileSize: number
  contentBase64: string
}

interface GatewayAttachmentUpload {
  controller: AbortController
  unlinkAbort: () => void
  serverId: string
  filename: string
  mimeType: string
  fileSize: number
  client: GatewayClient
  remoteUploadId: string
  nextIndex: number
  receivedBytes: number
  contentBase64: string
  purpose?: 'office_input'
  threadId?: string
}

interface GatewayTerminalState {
  serverId: string
  wireSessionId: string
  publicSessionId: string | null
  client: GatewayClient | null
  bufferedOutput: RemoteTerminalOutputPayload[]
  bufferedOutputBytes: number
  bufferedExit: RemoteTerminalExitPayload | null
  exited: boolean
  cleanupUnconfirmed: boolean
  outputHandlers: Set<(payload: RemoteTerminalOutputPayload) => void>
  exitHandlers: Set<(payload: RemoteTerminalExitPayload) => void>
}

export interface GatewayRemoteSessionSettings {
  instructions: string
  personality: 'friendly' | 'pragmatic'
}

export interface GatewayRemoteSessionsOptions {
  resolveServer: (params: Record<string, unknown>) => Promise<GatewayServer>
  commandClient: (server: GatewayServer, workspacePath?: string) => Promise<GatewayClient>
  taskClient?: (
    server: GatewayServer,
    workspacePath: string | undefined,
    threadId: string
  ) => Promise<GatewayClient>
  attachedTaskReader?: (
    server: GatewayServer,
    workspacePath: string | undefined,
    threadId: string
  ) => { client: GatewayClient; request: GatewayClient['request'] } | undefined
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function utf8CharacterByteLength(value: string): number {
  const codePoint = value.codePointAt(0)
  if (codePoint === undefined) return 0
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 3
  if (codePoint <= 0xffff) return 3
  return 4
}

function utf8SuffixWithin(value: string, maxBytes: number): { data: string; bytes: number } {
  let bytes = 0
  let start = value.length
  while (start > 0) {
    let characterStart = start - 1
    const tail = value.charCodeAt(characterStart)
    if (tail >= 0xdc00 && tail <= 0xdfff && characterStart > 0) {
      const head = value.charCodeAt(characterStart - 1)
      if (head >= 0xd800 && head <= 0xdbff) characterStart -= 1
    }
    const character = value.slice(characterStart, start)
    const characterBytes = utf8CharacterByteLength(character)
    if (bytes + characterBytes > maxBytes) break
    bytes += characterBytes
    start = characterStart
  }
  return { data: value.slice(start), bytes }
}

export class GatewayRemoteSessions {
  private disposed = false
  private readonly attachmentByPath = new Map<string, StagedGatewayAttachment>()
  private readonly attachmentUploads = new Map<string, GatewayAttachmentUpload>()
  private readonly terminalByPublicId = new Map<string, GatewayTerminalState>()
  private readonly terminalByWireKey = new Map<string, GatewayTerminalState>()
  private readonly terminalTombstones = new Set<string>()
  private readonly resolveServer: GatewayRemoteSessionsOptions['resolveServer']
  private readonly getCommandClient: GatewayRemoteSessionsOptions['commandClient']
  private readonly getTaskClient: GatewayRemoteSessionsOptions['taskClient']
  private readonly getAttachedTaskReader: GatewayRemoteSessionsOptions['attachedTaskReader']

  constructor(options: GatewayRemoteSessionsOptions) {
    this.resolveServer = options.resolveServer
    this.getCommandClient = options.commandClient
    this.getTaskClient = options.taskClient
    this.getAttachedTaskReader = options.attachedTaskReader
  }

  async saveAttachment(rawParams: unknown): Promise<string> {
    const params = record(rawParams)
    const filename = text(params.filename)
    if (!filename || !Array.isArray(params.bytes)) throw new Error('附件名称或内容无效')
    const requestedMimeType = text(params.mimeType)
    const mimeType =
      requestedMimeType && /^[\w.+-]+\/[\w.+-]+$/.test(requestedMimeType)
        ? requestedMimeType
        : 'application/octet-stream'
    const fileSize = params.bytes.length
    const server = await this.resolveServer(params)
    const client = await this.getCommandClient(server)
    if (client.supportsExperimental?.('browserAttachments') === false) {
      throw new Error('KCoder app-server 不支持浏览器附件')
    }
    const uploaded = await uploadGatewayAttachment(client, filename, params.bytes)
    const { path, contentBase64 } = uploaded
    this.attachmentByPath.set(this.attachmentKey(server.id, path), {
      client,
      connectionId: client.diagnosticConnection?.connectionId,
      serverId: server.id,
      filename,
      mimeType,
      fileSize,
      contentBase64,
    })
    return path
  }

  async startAttachmentUpload(rawParams: unknown): Promise<{ uploadId: string; deviceId: string }> {
    const params = record(rawParams)
    const signal = params.signal instanceof AbortSignal ? params.signal : undefined
    if (this.disposed) throw new DOMException('Upload cancelled', 'AbortError')
    signal?.throwIfAborted()
    if (params.purpose !== undefined && params.purpose !== 'office_input')
      throw new Error('OFFICE_INVALID_INPUT_METADATA')
    const purpose = params.purpose === 'office_input' ? 'office_input' : undefined
    const filename = text(params.filename)
    const fileSize =
      typeof params.fileSize === 'number'
        ? params.fileSize
        : typeof params.size === 'number'
          ? params.size
          : null
    if (
      !filename ||
      fileSize === null ||
      !Number.isSafeInteger(fileSize) ||
      fileSize < 0 ||
      fileSize > MAX_GATEWAY_ATTACHMENT_BYTES
    ) {
      throw new Error('附件名称或大小无效')
    }
    const requestedMimeType = text(params.mimeType)
    const mimeType =
      requestedMimeType && /^[\w.+-]+\/[\w.+-]+$/.test(requestedMimeType)
        ? requestedMimeType
        : 'application/octet-stream'
    const server = await this.resolveServer(params)
    if (!server) throw new Error('未知的 KCoder 服务器')
    const workspacePath = text(params.workspacePath) ?? server.workspacePath
    const threadId = text(params.threadId) ?? undefined
    const client =
      threadId && this.getTaskClient
        ? await this.getTaskClient(server, workspacePath, threadId)
        : await this.getCommandClient(server, workspacePath)
    signal?.throwIfAborted()
    if (client.supportsExperimental?.('browserAttachments') === false) {
      throw new Error('KCoder app-server 不支持浏览器附件')
    }
    const started = await client.request<{ upload_id?: unknown }>('attachment/upload/start', {
      filename,
      size: fileSize,
    })
    const remoteUploadId = text(started.upload_id)
    if (!remoteUploadId) throw new Error('KCoder app-server 未返回附件上传 ID')
    if (signal?.aborted || this.disposed) {
      void client.request('attachment/upload/cancel', { upload_id: remoteUploadId }).catch(() => {})
      throw new DOMException('Upload cancelled', 'AbortError')
    }
    const uploadId = createRandomUuid()
    const cancel = () => {
      void this.cancelAttachmentUpload({ uploadId }).catch(() => {})
    }
    this.attachmentUploads.set(uploadId, {
      controller: new AbortController(),
      unlinkAbort: () => signal?.removeEventListener('abort', cancel),
      serverId: server.id,
      filename,
      mimeType,
      fileSize,
      client,
      remoteUploadId,
      nextIndex: 0,
      receivedBytes: 0,
      contentBase64: '',
      purpose,
      threadId,
    })
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    return { uploadId, deviceId: server.id }
  }

  async appendAttachmentUpload(rawParams: unknown): Promise<{ receivedBytes: number }> {
    const params = record(rawParams)
    const uploadId = text(params.uploadId)
    const contentBase64 = text(params.contentBase64)
    const index = typeof params.index === 'number' ? params.index : null
    if (!uploadId || !contentBase64 || index === null || !Number.isSafeInteger(index)) {
      throw new Error('附件分块参数无效')
    }
    const upload = this.attachmentUploads.get(uploadId)
    if (!upload) throw new Error('附件上传会话不存在')
    if (index !== upload.nextIndex) throw new Error('附件分块顺序无效')
    const chunkBytes = attachmentBase64Size(contentBase64)
    if (chunkBytes > ATTACHMENT_CHUNK_BYTES) throw new Error('附件分块过大')
    if (upload.receivedBytes + chunkBytes > upload.fileSize) {
      throw new Error('附件分块超出声明大小')
    }
    await upload.client.request(
      'attachment/upload/chunk',
      {
        upload_id: upload.remoteUploadId,
        index,
        content_base64: contentBase64,
      },
      { signal: upload.controller.signal }
    )
    if (upload.controller.signal.aborted || this.attachmentUploads.get(uploadId) !== upload)
      throw new DOMException('Upload cancelled', 'AbortError')
    upload.nextIndex += 1
    upload.receivedBytes += chunkBytes
    if (upload.purpose !== 'office_input') upload.contentBase64 += contentBase64
    return { receivedBytes: upload.receivedBytes }
  }

  async finishAttachmentUpload(
    rawParams: unknown
  ): Promise<{ path: string; deviceId: string; threadId?: string } | OfficeMaterialReceipt> {
    const params = record(rawParams)
    const uploadId = text(params.uploadId)
    if (!uploadId) throw new Error('附件上传 ID 无效')
    const upload = this.attachmentUploads.get(uploadId)
    if (!upload) throw new Error('附件上传会话不存在')
    if (
      upload.purpose === 'office_input'
        ? !isIntegrationRequest(params.office_input)
        : params.office_input !== undefined
    )
      throw new Error('OFFICE_INVALID_INPUT_METADATA')
    try {
      if (upload.receivedBytes !== upload.fileSize) {
        throw new Error('附件内容不完整')
      }
      if (upload.purpose === 'office_input') {
        const result = await upload.client.request<OfficeMaterialReceipt>(
          'attachment/upload/finish',
          {
            upload_id: upload.remoteUploadId,
            office_input: params.office_input,
          },
          { signal: upload.controller.signal }
        )
        if (upload.controller.signal.aborted || this.attachmentUploads.get(uploadId) !== upload)
          throw new DOMException('Upload cancelled', 'AbortError')
        if (
          !result ||
          result.kind !== 'office_input' ||
          result.status !== 'accepted' ||
          typeof result.inputId !== 'string' ||
          !result.inputId ||
          'path' in result ||
          'native' in result ||
          'stageRef' in result
        )
          throw new Error('OFFICE_INPUT_UNCONFIRMED')
        return result
      }
      const result = await upload.client.request<{ path?: unknown }>('attachment/upload/finish', {
        upload_id: upload.remoteUploadId,
      })
      let path = typeof result.path === 'string' && result.path.trim() ? result.path : null
      if (!path) throw new Error('KCoder app-server 未返回附件路径')
      if (upload.controller.signal.aborted || this.attachmentUploads.get(uploadId) !== upload) {
        // Finish may have committed before cancellation. Only this owner's positive path is cleaned.
        void upload.client.request('attachment/delete', { path }).catch(() => {})
        throw new DOMException('Upload cancelled', 'AbortError')
      }
      const durable =
        upload.threadId &&
        upload.client.supportsExperimental?.('durableAttachmentDraftsV1') === true
      if (durable) path = await this.retainDraft(upload.client, upload.threadId!, path)
      if (upload.controller.signal.aborted || this.attachmentUploads.get(uploadId) !== upload) {
        void upload.client.request('attachment/delete', { path }).catch(() => {})
        throw new DOMException('Upload cancelled', 'AbortError')
      }
      this.attachmentByPath.set(this.attachmentKey(upload.serverId, path), {
        client: upload.client,
        connectionId: upload.client.diagnosticConnection?.connectionId,
        serverId: upload.serverId,
        filename: upload.filename,
        mimeType: upload.mimeType,
        fileSize: upload.fileSize,
        contentBase64: upload.contentBase64,
      })
      return { path, deviceId: upload.serverId, ...(durable ? { threadId: upload.threadId } : {}) }
    } catch (error) {
      void upload.client
        .request('attachment/upload/cancel', { upload_id: upload.remoteUploadId })
        .catch(() => undefined)
      throw error
    } finally {
      upload.unlinkAbort()
      this.attachmentUploads.delete(uploadId)
    }
  }

  async cancelAttachmentUpload(rawParams: unknown): Promise<void> {
    const uploadId = text(record(rawParams).uploadId)
    if (!uploadId) return
    const upload = this.attachmentUploads.get(uploadId)
    if (!upload) return
    this.attachmentUploads.delete(uploadId)
    upload.unlinkAbort()
    upload.controller.abort()
    upload.contentBase64 = ''
    await upload.client
      .request('attachment/upload/cancel', { upload_id: upload.remoteUploadId })
      .catch(() => undefined)
  }

  async readAttachment(rawParams: unknown): Promise<{
    contentBase64: string
    mimeType: string
    size: number
    expired?: boolean
    truncated?: boolean
  }> {
    const params = record(rawParams)
    const signal = params.signal instanceof AbortSignal ? params.signal : undefined
    signal?.throwIfAborted()
    const path = text(params.path)
    if (!path) throw new Error('附件路径无效')
    const requestedServerId = text(params.deviceId) ?? text(params.device_id)
    const threadId = text(params.threadId) ?? text(params.thread_id)
    const requestedWorkspacePath = text(params.workspacePath)
    const verifyOnly = params.verifyOnly === true
    const previewOnly = params.previewOnly === true
    if (previewOnly && (!requestedServerId || !threadId || !requestedWorkspacePath)) {
      throw new Error('Attachment preview requires the original target, workspace and thread')
    }
    if (!threadId) {
      if (!requestedServerId) throw new Error('草稿附件缺少 device 身份')
      const cached = this.attachmentByPath.get(this.attachmentKey(requestedServerId, path))
      if (!cached && verifyOnly) return { contentBase64: '', mimeType: 'application/octet-stream', size: 0, expired: true }
      if (!cached) throw new Error('草稿附件不属于指定 KCoder 服务器')
      return {
        contentBase64: verifyOnly ? '' : cached.contentBase64,
        mimeType: cached.mimeType,
        size: cached.fileSize,
      }
    }
    const server = await this.resolveServer(params)
    const workspacePath = requestedWorkspacePath ?? server.workspacePath
    const draft = DURABLE_DRAFT_PATH.test(path)
    const attached = this.getAttachedTaskReader?.(server, workspacePath, threadId)
    const client = draft && this.getTaskClient
      ? await this.getAttachmentReadClient(this.getTaskClient, server, workspacePath, threadId, verifyOnly, signal)
      : attached?.client ?? await this.getCommandClient(server, workspacePath)
    const reader = draft ? this.getAttachedTaskReader?.(server, workspacePath, threadId) : attached
    // Live uploads already belong to this task connection. Re-retaining a
    // consumed draft would reject the alias that now points at its history copy.
    // A new page or connection still recovers the draft. Every read is checked
    // by app-server; this client identity never caches an authorization verdict.
    const cached = this.attachmentByPath.get(this.attachmentKey(server.id, path))
    const connectionId = client.diagnosticConnection?.connectionId
    if (draft && (cached?.client !== client || cached?.connectionId !== connectionId)) {
      await this.retainDraft(client, threadId, path)
      if (cached) {
        cached.client = client
        cached.connectionId = connectionId
      }
    }
    signal?.throwIfAborted()
    const attachmentReader = reader?.client === client ? reader : client
    if (verifyOnly) {
      const size = await verifyGatewayAttachment(attachmentReader, threadId, path, signal ? { signal } : undefined)
      return { contentBase64: '', mimeType: text(params.mimeType) ?? 'application/octet-stream', size }
    }
    if (previewOnly) {
      const result = await readGatewayAttachmentPrefix(attachmentReader, threadId, path, TEXT_ATTACHMENT_PREVIEW_BYTES, signal ? { signal } : undefined)
      signal?.throwIfAborted()
      return { ...result, mimeType: text(params.mimeType) ?? 'application/octet-stream' }
    }
    const result = await downloadGatewayAttachment(
      attachmentReader,
      threadId,
      path,
      signal ? { signal } : undefined
    )
    signal?.throwIfAborted()
    return {
      contentBase64: result.contentBase64,
      mimeType: text(params.mimeType) ?? 'application/octet-stream',
      size: result.size,
    }
  }

  private async getAttachmentReadClient(
    select: NonNullable<GatewayRemoteSessionsOptions['taskClient']>,
    server: GatewayServer, workspacePath: string | undefined, threadId: string,
    verifyOnly: boolean, signal?: AbortSignal
  ): Promise<GatewayClient> {
    const deadline = performance.now() + 5000
    for (;;) {
      signal?.throwIfAborted()
      try {
        return await select(server, workspacePath, threadId)
      } catch (error) {
        // The composer can restore before the pane registers its task. Wait for
        // that exact owner, never a command client or another task.
        if (!verifyOnly || !(error instanceof AttachmentTaskOwnerPending) || performance.now() >= deadline) throw error
        await abortable(new Promise(resolve => setTimeout(resolve, 100)), signal)
      }
    }
  }

  async startTerminal(deviceId: string, cwd?: string, tui?: KcoderTuiStartOptions): Promise<DeviceSessionResponse> {
    const server = await this.resolveServer({ deviceId, ...(cwd ? { cwd } : {}) })
    const client = await this.getCommandClient(server, cwd)
    if (client.supportsExperimental?.('terminalSessions') === false) {
      throw new Error('KCoder app-server 不支持终端会话')
    }
    const commandConnection = client.diagnosticConnection?.connectionId
    if (tui) {
      if (!client.supportsExperimental?.(TERMINAL_KCODER_TUI_CAPABILITY) ||
          !commandConnection || !client.requestOnConnection) {
        throw new Error('TERMINAL_KCODER_TUI_UNSUPPORTED')
      }
      const controlCharacter = Array.from(tui.request.command).some(character => {
        const code = character.charCodeAt(0)
        return (code < 32 && code !== 9 && code !== 10 && code !== 13) ||
          (code >= 127 && code <= 159)
      })
      if (utf8ByteLength(tui.request.command) > 8192 || controlCharacter) {
        throw new Error('TERMINAL_KCODER_TUI_INVALID_COMMAND')
      }
      if (!tui.isCurrent()) throw new Error('TERMINAL_KCODER_TUI_OWNER_CHANGED')
      if (tui.request.thread_id) {
        const owner = await this.getTaskClient?.(server, cwd, tui.request.thread_id)
        if (!owner || !tui.isCurrent()) throw new Error('TERMINAL_KCODER_TUI_OWNER_CHANGED')
        await prepareKcoderTuiHandoff(owner, tui.request.thread_id, tui.isCurrent)
      }
      if (!tui.isCurrent() || client.diagnosticConnection?.connectionId !== commandConnection) {
        throw new Error('TERMINAL_KCODER_TUI_OWNER_CHANGED')
      }
    }
    const params = {
      cwd: cwd ?? server.workspacePath ?? '/',
      rows: 24,
      cols: 80,
      ...(tui ? { kcoder_tui: tui.request } : {}),
    }
    const result = tui && commandConnection && client.requestOnConnection
      ? await client.requestOnConnection<{ session_id?: string; cwd?: string }>(commandConnection, 'terminal/start', params)
      : await client.request<{ session_id?: string; cwd?: string }>('terminal/start', params)
    return this.registerStartedTerminal(server, client, result, cwd)
  }

  registerStartedTerminal(
    server: GatewayServer,
    client: GatewayClient,
    result: { session_id?: string; cwd?: string },
    cwd?: string
  ): DeviceSessionResponse {
    const sessionId = text(result.session_id)
    if (!sessionId) throw new Error('KCoder app-server 未返回终端 session id')
    const wireKey = this.terminalWireKey(server.id, sessionId)
    if (this.terminalByWireKey.has(wireKey)) {
      throw new Error('KCoder app-server 复用了仍在运行的终端 session id')
    }
    // A successful terminal/start response is the authoritative boundary for a reassigned wire ID; the earlier tombstone only blocks late notifications from the old session.
    this.terminalTombstones.delete(wireKey)
    const state = this.terminalState(sessionId, server.id)
    if (!state) throw new Error('KCoder app-server 返回了已关闭的终端 session id')
    state.client = client
    state.publicSessionId ??= `gateway-terminal:${encodeURIComponent(server.id)}:${sessionId}`
    this.terminalByPublicId.set(state.publicSessionId, state)
    return {
      session_id: state.publicSessionId,
      device_id: server.id,
      type: 'terminal',
      path: text(result.cwd) ?? cwd ?? server.workspacePath ?? '/',
      url: '',
      transport: 'socketio',
      expires_at: null,
    }
  }

  async restoreTerminal(
    deviceId: string,
    cwd: string | undefined,
    publicSessionId: string
  ): Promise<DeviceSessionResponse> {
    const server = await this.resolveServer({ deviceId, ...(cwd ? { cwd } : {}) })
    const prefix = `gateway-terminal:${encodeURIComponent(server.id)}:`
    if (!publicSessionId.startsWith(prefix)) {
      throw new Error('KCoder 终端会话与当前服务器不匹配')
    }
    const wireSessionId = publicSessionId.slice(prefix.length)
    if (!wireSessionId) throw new Error('KCoder 终端 session id 无效')
    const client = await this.getCommandClient(server, cwd)
    if (client.supportsExperimental?.('terminalSessions') === false) {
      throw new Error('KCoder app-server 不支持终端会话')
    }
    const attached = await client.request<{
      session_id?: string
      cwd?: string
      transcript?: string
    }>('terminal/attach', {
      session_id: wireSessionId,
      rows: 24,
      cols: 80,
    })
    if (text(attached.session_id) !== wireSessionId) {
      throw new Error('KCoder app-server 未恢复指定的终端会话')
    }

    const wireKey = this.terminalWireKey(server.id, wireSessionId)
    this.terminalTombstones.delete(wireKey)
    const state = this.terminalState(wireSessionId, server.id)
    if (!state) throw new Error('KCoder 终端会话已经关闭')
    state.client = client
    state.publicSessionId = publicSessionId
    state.exited = false
    state.cleanupUnconfirmed = false
    state.bufferedExit = null
    state.bufferedOutput = []
    state.bufferedOutputBytes = 0
    const transcript = typeof attached.transcript === 'string' ? attached.transcript : ''
    if (transcript) {
      this.bufferTerminalOutput(state, { session_id: publicSessionId, data: transcript })
    }
    this.terminalByPublicId.set(publicSessionId, state)

    return {
      session_id: publicSessionId,
      device_id: server.id,
      type: 'terminal',
      path: text(attached.cwd) ?? cwd ?? server.workspacePath ?? '/',
      url: '',
      transport: 'socketio',
      expires_at: null,
    }
  }

  createTerminalClient(sessionId: string): RemoteTerminalClient {
    const state = this.terminalByPublicId.get(sessionId)
    if (!state) throw new Error(`KCoder 终端会话不存在：${sessionId}`)
    const forgetTerminal = () => this.forgetTerminal(state)
    const client = () => {
      if (!state.client) throw new Error('KCoder 终端连接尚未就绪')
      return state.client
    }
    return {
      async attach() {
        const buffered = state.bufferedOutput.splice(0)
        state.bufferedOutputBytes = 0
        for (const payload of buffered) {
          for (const handler of state.outputHandlers) {
            handler({ ...payload, session_id: sessionId })
          }
        }
        if (state.bufferedExit) {
          const payload = { ...state.bufferedExit, session_id: sessionId }
          state.bufferedExit = null
          for (const handler of state.exitHandlers) handler(payload)
        }
      },
      async write(data: string) {
        if (state.exited) return
        await client().request('terminal/write', { session_id: state.wireSessionId, data })
      },
      async resize(rows: number, cols: number) {
        if (state.exited) return
        await client().request('terminal/resize', {
          session_id: state.wireSessionId,
          rows,
          cols,
        })
      },
      async close() {
        try {
          if (!state.exited || state.cleanupUnconfirmed) {
            const result = await client().request<{ closed?: unknown }>('terminal/close', { session_id: state.wireSessionId })
            if (result?.closed !== true)
              throw new Error(i18next.t('workbench.terminal_exit_unconfirmed', { ns: 'common', defaultValue: 'Terminal cleanup is unconfirmed.' }))
          }
        } catch (error) {
          state.exited = true
          state.cleanupUnconfirmed = true
          throw error
        }
        // A failed or lost close reply retains this exact owner for explicit retry.
        forgetTerminal()
      },
      onOutput(handler) {
        state.outputHandlers.add(handler)
        return () => state.outputHandlers.delete(handler)
      },
      onExit(handler) {
        state.exitHandlers.add(handler)
        return () => state.exitHandlers.delete(handler)
      },
      dispose: () => undefined,
    }
  }

  private terminalState(sessionId: string, serverId: string): GatewayTerminalState | null {
    const key = this.terminalWireKey(serverId, sessionId)
    if (this.terminalTombstones.has(key)) return null
    const existing = this.terminalByWireKey.get(key)
    if (existing) return existing
    const created: GatewayTerminalState = {
      serverId,
      wireSessionId: sessionId,
      publicSessionId: null,
      client: null,
      bufferedOutput: [],
      bufferedOutputBytes: 0,
      bufferedExit: null,
      exited: false,
      cleanupUnconfirmed: false,
      outputHandlers: new Set(),
      exitHandlers: new Set(),
    }
    this.terminalByWireKey.set(key, created)
    return created
  }

  private terminalWireKey(serverId: string, sessionId: string): string {
    return `${serverId}\0${sessionId}`
  }

  private attachmentKey(serverId: string, path: string): string {
    return `${serverId}\0${path}`
  }

  private forgetTerminal(state: GatewayTerminalState) {
    if (state.publicSessionId) this.terminalByPublicId.delete(state.publicSessionId)
    const key = this.terminalWireKey(state.serverId, state.wireSessionId)
    this.terminalByWireKey.delete(key)
    state.client = null
    state.bufferedOutput.splice(0)
    state.bufferedOutputBytes = 0
    state.bufferedExit = null
    state.outputHandlers.clear()
    state.exitHandlers.clear()
    this.terminalTombstones.add(key)
    while (this.terminalTombstones.size > MAX_TERMINAL_TOMBSTONES) {
      const oldest = this.terminalTombstones.values().next().value
      if (typeof oldest !== 'string') break
      this.terminalTombstones.delete(oldest)
    }
  }

  private bufferTerminalOutput(state: GatewayTerminalState, payload: RemoteTerminalOutputPayload) {
    // The buffer retains the newest complete UTF-8 suffix and evicts from the oldest output prefix when over limit.
    const suffix = utf8SuffixWithin(payload.data, MAX_BUFFERED_TERMINAL_OUTPUT_BYTES)
    if (suffix.bytes === 0) return
    state.bufferedOutput.push({ ...payload, data: suffix.data })
    state.bufferedOutputBytes += suffix.bytes
    while (
      state.bufferedOutput.length > 0 &&
      state.bufferedOutputBytes > MAX_BUFFERED_TERMINAL_OUTPUT_BYTES
    ) {
      const oldest = state.bufferedOutput[0]
      const oldestBytes = utf8ByteLength(oldest.data)
      const excess = state.bufferedOutputBytes - MAX_BUFFERED_TERMINAL_OUTPUT_BYTES
      if (oldestBytes <= excess) {
        state.bufferedOutput.shift()
        state.bufferedOutputBytes -= oldestBytes
        continue
      }
      const retained = utf8SuffixWithin(oldest.data, oldestBytes - excess)
      oldest.data = retained.data
      state.bufferedOutputBytes += retained.bytes - oldestBytes
    }
  }

  promptWithAttachments(
    prompt: string,
    execution: Record<string, unknown>,
    server: GatewayServer,
    settings: GatewayRemoteSessionSettings,
    replacementPaths: ReadonlyMap<string, string> = new Map()
  ): string {
    const attachments = Array.isArray(execution.attachments) ? execution.attachments : []
    const lines = attachments.map(value => {
      const attachment = record(value)
      const path = text(attachment.local_path) ?? text(attachment.localPath)
      if (!path) throw new Error('附件缺少目标机路径')
      const staged = this.attachmentByPath.get(this.attachmentKey(server.id, path))
      if (!staged) {
        throw new Error(`附件不属于当前 KCoder 服务器：${server.id}`)
      }
      // Do not trust attachment metadata repeated by the caller. The filename was validated and
      // bound to this exact staged path by attachment/save; caller-controlled newlines here could
      // otherwise escape the structured prompt block.
      return JSON.stringify({
        filename: staged.filename,
        mimeType: staged.mimeType,
        fileSize: staged.fileSize,
        path: replacementPaths.get(path) ?? path,
      })
    })
    const withAttachments =
      lines.length > 0
        ? `${prompt}\n\n<kcoder_attachments version="1">\n${lines.join('\n')}\n</kcoder_attachments>`
        : prompt
    const { instructions: rawInstructions, personality } = settings
    const instructions = rawInstructions.trim()
    if (!instructions && personality === 'pragmatic') return withAttachments
    return `<kcoder_client_context personality="${personality}">\n${instructions}\n</kcoder_client_context>\n\n${withAttachments}`
  }

  private async retainDraft(client: GatewayClient, threadId: string, path: string): Promise<string> {
    const reply = await client.request<AttachmentDraftRetainResult & { retained?: boolean }>(
      'gateway/attachments/retain',
      { threadId, paths: [path], durable: true }
    )
    const draft = reply?.drafts?.[0]
    if (
      reply?.retained !== true ||
      reply.drafts?.length !== 1 ||
      draft?.sourcePath !== path ||
      !draft.path ||
      !DURABLE_DRAFT_PATH.test(draft.path)
    )
      throw new Error(i18next.t('attachment_recovery_unavailable', { ns: 'common' }))
    return draft.path
  }

  async promptWithAttachmentsForClient(
    prompt: string,
    execution: Record<string, unknown>,
    server: GatewayServer,
    client: GatewayClient,
    settings: GatewayRemoteSessionSettings,
    ownerThreadId?: string
  ): Promise<string> {
    try {
      const attachments = Array.isArray(execution.attachments) ? execution.attachments : []
      const attached = ownerThreadId ? this.getAttachedTaskReader?.(server, undefined, ownerThreadId) : undefined
      const reader = attached?.client === client ? attached : client
      const replacementPaths = new Map<string, string>()
      const ready = new Map<string, StagedGatewayAttachment>()
      for (const value of attachments) {
        const path = text(record(value).local_path) ?? text(record(value).localPath)
        if (!path) throw new Error('附件缺少目标机路径')
        let staged = this.attachmentByPath.get(this.attachmentKey(server.id, path))
        const attachmentThreadId =
          text(record(value).runtime_thread_id) ?? text(record(value).runtimeThreadId)
        if (attachmentThreadId && attachmentThreadId !== ownerThreadId) {
          throw new Error('历史附件所属 thread 与当前任务不一致')
        }
        if (attachmentThreadId && ownerThreadId && DURABLE_DRAFT_PATH.test(path)) {
          if (client.supportsExperimental?.('durableAttachmentDraftsV1') !== true)
            throw new Error(i18next.t('attachment_recovery_unavailable', { ns: 'common' }))
          const retainedPath = await this.retainDraft(client, ownerThreadId, path)
          if (!staged) {
            const recovered = await downloadGatewayAttachment(reader, ownerThreadId, retainedPath)
            const requestedMimeType = text(record(value).mime_type) ?? text(record(value).mimeType)
            staged = {
              client,
              connectionId: client.diagnosticConnection?.connectionId,
              serverId: server.id,
              filename: retainedPath.split(/[\\/]/).at(-1)!,
              mimeType:
                requestedMimeType && /^[\w.+-]+\/[\w.+-]+$/.test(requestedMimeType)
                  ? requestedMimeType : 'application/octet-stream',
              fileSize: recovered.size,
              contentBase64: recovered.contentBase64,
            }
            this.attachmentByPath.set(this.attachmentKey(server.id, path), staged)
          }
          replacementPaths.set(path, retainedPath)
          continue
        }
        if (attachmentThreadId && ownerThreadId) {
          const historical = await downloadGatewayAttachment(reader, ownerThreadId, path)
          const contentBase64 = historical.contentBase64
          const filename = text(record(value).filename)
          if (!contentBase64 || !filename) throw new Error('历史附件内容或名称无效')
          const requestedMimeType = text(record(value).mime_type) ?? text(record(value).mimeType)
          staged = {
            client,
            connectionId: client.diagnosticConnection?.connectionId,
            serverId: server.id,
            filename,
            mimeType:
              requestedMimeType && /^[\w.+-]+\/[\w.+-]+$/.test(requestedMimeType)
                ? requestedMimeType
                : 'application/octet-stream',
            fileSize: historical.size,
            contentBase64,
          }
          this.attachmentByPath.set(this.attachmentKey(server.id, path), staged)
        }
        if (!staged) throw new Error(`附件不属于当前 KCoder 服务器：${server.id}`)
        if (!ownerThreadId) {
          ready.set(path, staged)
          continue
        }
        const uploaded = await uploadGatewayAttachment(client, staged.filename, staged)
        replacementPaths.set(path, uploaded.path)
      }
      if (ready.size) {
        const current = () => {
          if (this.disposed) return false
          for (const [path, file] of ready) {
            if (this.attachmentByPath.get(this.attachmentKey(server.id, path)) !== file ||
                file.client.diagnosticConnection?.connectionId !== file.connectionId) return false
          }
          return true
        }
        const paths = await stageNewTaskAttachments(client, ready, current)
        return this.promptWithAttachments(prompt, execution, server, settings, paths)
      }
      return this.promptWithAttachments(prompt, execution, server, settings, replacementPaths)
    } catch (error) {
      throw new RuntimeInputRejectedError(error)
    }
  }
  handleCommandClientClose(serverId: string, client: GatewayClient) {
    const attachmentPrefix = `${serverId}\0`
    for (const [key, attachment] of this.attachmentByPath) {
      if (key.startsWith(attachmentPrefix) && attachment.client === client)
        this.attachmentByPath.delete(key)
    }
    for (const [uploadId, upload] of this.attachmentUploads) {
      if (upload.serverId === serverId && upload.client === client) {
        upload.unlinkAbort()
        upload.controller.abort()
        upload.contentBase64 = ''
        this.attachmentUploads.delete(uploadId)
      }
    }
    for (const state of this.terminalByWireKey.values()) {
      if (state.serverId !== serverId || state.client !== client || state.exited) continue
      state.exited = true
      state.client = null
      const payload = { session_id: state.publicSessionId ?? state.wireSessionId, exit_code: null }
      if (state.exitHandlers.size === 0) state.bufferedExit = payload
      else for (const handler of state.exitHandlers) handler(payload)
    }
  }

  handleNotification(
    method: string,
    params: Record<string, unknown>,
    sourceServerId?: string
  ): boolean {
    if (method === 'terminal/output') {
      const sessionId = text(params.session_id)
      const data = typeof params.data === 'string' ? params.data : ''
      if (!sessionId || !sourceServerId || !data) return true
      const state = this.terminalState(sessionId, sourceServerId)
      if (!state) return true
      const payload = { session_id: state.publicSessionId ?? sessionId, data }
      if (state.outputHandlers.size === 0) {
        this.bufferTerminalOutput(state, payload)
      } else for (const handler of state.outputHandlers) handler(payload)
      return true
    }
    if (method === 'terminal/exit') {
      const sessionId = text(params.session_id)
      if (!sessionId || !sourceServerId) return true
      const state = this.terminalState(sessionId, sourceServerId)
      if (!state) return true
      if (state.exited && !state.cleanupUnconfirmed) return true
      state.exited = true
      const knownExit = typeof params.exit_code === 'number' && Number.isSafeInteger(params.exit_code) && params.exit_code >= 0
      state.cleanupUnconfirmed = !knownExit
      const payload = {
        session_id: state.publicSessionId ?? sessionId,
        exit_code: knownExit ? params.exit_code as number : null,
      }
      if (state.exitHandlers.size === 0) state.bufferedExit = payload
      else for (const handler of state.exitHandlers) handler(payload)
      return true
    }
    return false
  }

  invalidateTarget(targetId: string): void {
    for (const key of this.attachmentByPath.keys())
      if (key.startsWith(`${targetId}\0`)) this.attachmentByPath.delete(key)
    for (const [key, upload] of this.attachmentUploads)
      if (upload.serverId === targetId) {
        upload.unlinkAbort()
        upload.controller.abort()
        upload.contentBase64 = ''
        this.attachmentUploads.delete(key)
      }
    for (const [key, terminal] of this.terminalByWireKey) {
      if (terminal.serverId !== targetId) continue
      terminal.bufferedOutput = []
      this.terminalByWireKey.delete(key)
      if (terminal.publicSessionId) this.terminalByPublicId.delete(terminal.publicSessionId)
    }
  }

  dispose() {
    this.disposed = true
    this.attachmentByPath.clear()
    for (const upload of this.attachmentUploads.values()) {
      upload.unlinkAbort()
      upload.controller.abort()
      upload.contentBase64 = ''
    }
    this.attachmentUploads.clear()
    this.terminalByPublicId.clear()
    this.terminalByWireKey.clear()
    this.terminalTombstones.clear()
  }
}
