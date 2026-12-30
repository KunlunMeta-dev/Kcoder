import type { GatewayClient } from './gatewayRuntimeTypes'

export const MAX_GATEWAY_ATTACHMENT_BYTES = 100 * 1024 * 1024

const MAX_DIRECT_ATTACHMENT_BYTES = 256 * 1024
export const ATTACHMENT_CHUNK_BYTES = 192 * 1024
// Full chunks end on a Base64 quartet boundary. Only the last chunk may be padded.
const CHUNK_CHARACTERS = (ATTACHMENT_CHUNK_BYTES / 3) * 4

interface GatewayAttachmentSaveResult {
  path?: unknown
}

interface GatewayAttachmentReadResult {
  contentBase64?: unknown
  size?: unknown
}

interface GatewayAttachmentReadChunkResult {
  contentBase64?: unknown
  offset?: unknown
  size?: unknown
  totalSize?: unknown
  eof?: unknown
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeBytes(values: unknown[]): Uint8Array {
  if (values.length > MAX_GATEWAY_ATTACHMENT_BYTES) {
    throw new Error('附件不能超过 100 MB')
  }
  const bytes = new Uint8Array(values.length)
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]
    if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 255) {
      throw new Error('附件内容必须是 0 到 255 的整数')
    }
    bytes[index] = Number(value)
  }
  return bytes
}

export function encodeAttachmentBytes(bytes: Uint8Array): string {
  if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') return bytes.toBase64()
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

export function attachmentBase64Size(contentBase64: string): number {
  if (contentBase64.length > Math.ceil(MAX_GATEWAY_ATTACHMENT_BYTES / 3) * 4) {
    throw new Error('附件不能超过 100 MB')
  }
  let size = 0
  try {
    for (let offset = 0; offset < contentBase64.length; offset += CHUNK_CHARACTERS) {
      const end = offset + CHUNK_CHARACTERS
      const length = atob(contentBase64.slice(offset, end)).length
      if (end < contentBase64.length && length !== ATTACHMENT_CHUNK_BYTES) throw new Error()
      size += length
    }
  } catch {
    throw new Error('附件内容不是有效的 base64')
  }
  if (size > MAX_GATEWAY_ATTACHMENT_BYTES) throw new Error('附件不能超过 100 MB')
  return size
}

function isDirectReadLimitError(error: unknown): boolean {
  const message = errorMessage(error)
  return message.includes('256 KiB') || message.includes('response limit')
}

type EncodedAttachment = { contentBase64: string; fileSize: number }

export async function uploadGatewayAttachment(
  client: Pick<GatewayClient, 'request'>,
  filename: string,
  values: unknown[] | EncodedAttachment
): Promise<{ path: string; contentBase64: string }> {
  // The task connection needs its own staged path. Reuse the encoded payload
  // from the command connection, never its path or upload identity.
  const data = Array.isArray(values) ? normalizeBytes(values) : values
  const size = data instanceof Uint8Array ? data.length : data.fileSize
  if (!(data instanceof Uint8Array) && attachmentBase64Size(data.contentBase64) !== size) {
    throw new Error('附件内容不完整')
  }
  if (size <= MAX_DIRECT_ATTACHMENT_BYTES) {
    const contentBase64 = data instanceof Uint8Array ? encodeAttachmentBytes(data) : data.contentBase64
    const result = await client.request<GatewayAttachmentSaveResult>('attachment/save', {
      filename,
      content_base64: contentBase64,
    })
    const path = typeof result.path === 'string' && result.path.trim() ? result.path : null
    if (!path) throw new Error('KCoder app-server 未返回附件路径')
    return { path, contentBase64 }
  }

  const started = await client.request<{ upload_id?: unknown }>('attachment/upload/start', {
    filename,
    size,
  })
  const uploadId =
    typeof started.upload_id === 'string' && started.upload_id.trim() ? started.upload_id : null
  if (!uploadId) throw new Error('KCoder app-server 未返回附件上传 ID')

  let contentBase64 = ''
  try {
    let index = 0
    for (let offset = 0; offset < size; offset += ATTACHMENT_CHUNK_BYTES) {
      const encoded = data instanceof Uint8Array
        ? encodeAttachmentBytes(data.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES))
        : data.contentBase64.slice(index * CHUNK_CHARACTERS, (index + 1) * CHUNK_CHARACTERS)
      await client.request('attachment/upload/chunk', {
        upload_id: uploadId,
        index,
        content_base64: encoded,
      })
      if (data instanceof Uint8Array) contentBase64 += encoded
      index += 1
    }
    const result = await client.request<GatewayAttachmentSaveResult>('attachment/upload/finish', {
      upload_id: uploadId,
    })
    const path = typeof result.path === 'string' && result.path.trim() ? result.path : null
    if (!path) throw new Error('KCoder app-server 未返回附件路径')
    return { path, contentBase64: data instanceof Uint8Array ? contentBase64 : data.contentBase64 }
  } catch (error) {
    try {
      await client.request('attachment/upload/cancel', { upload_id: uploadId })
    } catch {
      // Cleanup failure after an upload failure must not replace the original upload error.
    }
    throw error
  }
}

/** Stage distinct ready files on a fresh task connection. Each upload keeps its ordered chunks. */
export async function stageNewTaskAttachments(
  client: GatewayClient,
  files: ReadonlyMap<string, EncodedAttachment & { filename: string }>,
  current: () => boolean
): Promise<Map<string, string>> {
  const paths = new Map<string, string>()
  const connection = client.diagnosticConnection?.connectionId
  const stop = new AbortController()
  const assertCurrent = () => {
    stop.signal.throwIfAborted()
    if (!current() || client.diagnosticConnection?.connectionId !== connection) {
      throw new DOMException('Attachment owner changed', 'AbortError')
    }
  }
  const request = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    const cleanup = method === 'attachment/upload/cancel' || method === 'attachment/delete'
    if (!cleanup) assertCurrent()
    // Wait for start and finish receipts even on peer failure. Only a confirmed
    // upload ID or destination path may be reclaimed, on its original socket.
    const options = method === 'attachment/upload/chunk' ? { signal: stop.signal } : undefined
    if (connection && client.requestOnConnection) {
      return client.requestOnConnection<T>(connection, method, params, options)
    }
    if (client.diagnosticConnection?.connectionId !== connection) {
      throw new DOMException('Attachment owner changed', 'AbortError')
    }
    return options ? client.request<T>(method, params, options) : client.request<T>(method, params)
  }
  const entries = [...files]
  try {
    for (let i = 0; i < entries.length; i += 2) {
      await Promise.all(entries.slice(i, i + 2).map(async ([path, file]) => {
        try {
          const staged = await uploadGatewayAttachment({ request }, file.filename, file)
          paths.set(path, staged.path)
        } catch (error) {
          stop.abort(error)
        }
      }))
      assertCurrent()
    }
    return paths
  } catch (error) {
    await Promise.allSettled([...paths.values()].map(path => request('attachment/delete', { path })))
    throw error
  }
}

async function readAttachmentInChunks(
  client: Pick<GatewayClient, 'request'>,
  threadId: string,
  path: string,
  options?: { signal?: AbortSignal }
): Promise<{ contentBase64: string; size: number }> {
  let offset = 0
  let totalSize: number | null = null
  let contentBase64 = ''

  while (true) {
    options?.signal?.throwIfAborted()
    const result = await client.request<GatewayAttachmentReadChunkResult>(
      'attachment/read/chunk',
      {
        threadId,
        path,
        offset,
        length: ATTACHMENT_CHUNK_BYTES,
      },
      options
    )
    options?.signal?.throwIfAborted()
    const chunkBase64 = typeof result.contentBase64 === 'string' ? result.contentBase64 : null
    const chunkOffset = typeof result.offset === 'number' ? result.offset : null
    const chunkSize = typeof result.size === 'number' ? result.size : null
    const reportedTotal = typeof result.totalSize === 'number' ? result.totalSize : null
    if (
      chunkBase64 === null ||
      chunkOffset !== offset ||
      chunkSize === null ||
      chunkSize < 0 ||
      chunkSize > ATTACHMENT_CHUNK_BYTES ||
      reportedTotal === null ||
      reportedTotal < 0 ||
      reportedTotal > MAX_GATEWAY_ATTACHMENT_BYTES
    ) {
      throw new Error('KCoder app-server 返回了无效的附件分块')
    }
    if (totalSize !== null && totalSize !== reportedTotal) {
      throw new Error('KCoder app-server 返回的附件大小不一致')
    }
    totalSize = reportedTotal
    if (attachmentBase64Size(chunkBase64) !== chunkSize) {
      throw new Error('KCoder app-server 返回的附件分块大小不一致')
    }
    contentBase64 += chunkBase64
    offset += chunkSize
    if (result.eof === true) break
    if (chunkSize === 0 || offset >= totalSize) {
      throw new Error('KCoder app-server 未正确结束附件下载')
    }
  }

  if (totalSize === null || offset !== totalSize) {
    throw new Error('KCoder app-server 返回的附件内容不完整')
  }
  return { contentBase64, size: totalSize }
}

export async function downloadGatewayAttachment(
  client: Pick<GatewayClient, 'request'>,
  threadId: string,
  path: string,
  options?: { signal?: AbortSignal }
): Promise<{ contentBase64: string; size: number }> {
  try {
    options?.signal?.throwIfAborted()
    const result = await client.request<GatewayAttachmentReadResult>(
      'attachment/read',
      {
        threadId,
        path,
      },
      options
    )
    options?.signal?.throwIfAborted()
    const contentBase64 = typeof result.contentBase64 === 'string' ? result.contentBase64 : null
    if (contentBase64 === null) throw new Error('KCoder app-server 未返回附件内容')
    const size = typeof result.size === 'number' ? result.size : attachmentBase64Size(contentBase64)
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_GATEWAY_ATTACHMENT_BYTES) {
      throw new Error('KCoder app-server 返回了无效的附件大小')
    }
    return { contentBase64, size }
  } catch (error) {
    options?.signal?.throwIfAborted()
    if (!isDirectReadLimitError(error)) throw error
    return readAttachmentInChunks(client, threadId, path, options)
  }
}

export async function verifyGatewayAttachment(
  client: Pick<GatewayClient, 'request'>,
  threadId: string,
  path: string,
  options?: { signal?: AbortSignal }
): Promise<number> {
  return (await readGatewayAttachmentPrefix(client, threadId, path, 1, options)).size
}

export async function readGatewayAttachmentPrefix(
  client: Pick<GatewayClient, 'request'>,
  threadId: string,
  path: string,
  length: number,
  options?: { signal?: AbortSignal }
): Promise<{ contentBase64: string; size: number; truncated: boolean }> {
  if (!Number.isSafeInteger(length) || length < 1 || length > ATTACHMENT_CHUNK_BYTES) {
    throw new Error('Invalid attachment preview length')
  }
  const result = await client.request<GatewayAttachmentReadChunkResult>(
    'attachment/read/chunk', { threadId, path, offset: 0, length }, options
  )
  const total = result.totalSize
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 ||
      total > MAX_GATEWAY_ATTACHMENT_BYTES || result.offset !== 0 || result.size !== Math.min(length, total) ||
      typeof result.contentBase64 !== 'string' || attachmentBase64Size(result.contentBase64) !== result.size) {
    throw new Error('KCoder app-server returned an invalid attachment verification')
  }
  return { contentBase64: result.contentBase64, size: total, truncated: result.size < total }
}
