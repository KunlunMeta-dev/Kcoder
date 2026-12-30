import type { ExecutorCommandClient } from '@/api/executorAccess'
import type { DesktopFileOpenBinding, DesktopFileOpenRequest } from '@/kcoder/desktopHost'
import { MAX_HTML_PREVIEW_BYTES, WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES, workspaceExternalFileExtension, workspaceExternalFileFormat } from '../../../shared/workspaceFileFormats.mjs'

const BINARY_CHUNK_BYTES = 256 * 1024
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024

type Execute = ExecutorCommandClient['executeCommand']
type Format = NonNullable<ReturnType<typeof workspaceExternalFileFormat>>

export type ExternalFilePreview =
  | { name: string; path: string; kind: 'markdown' | 'source'; content: string }
  | { name: string; path: string; kind: 'document'; file: File; size: number }

type LocatedFile = DesktopFileOpenBinding & { relative: string }

function previewLimit(format: Format) {
  if (format.extension === 'html' || format.extension === 'htm') return MAX_HTML_PREVIEW_BYTES
  return format.kind === 'text' ? WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES : MAX_DOCUMENT_BYTES
}

function previewBytes(
  path: string,
  name: string,
  format: Format,
  chunks: Uint8Array<ArrayBuffer>[]
): ExternalFilePreview {
  if (format.preview === 'document') {
    const file = new File(chunks, name, { type: format.mimeType })
    return { kind: 'document', name, path, file, size: file.size }
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const content = chunks.map((chunk, index) =>
      decoder.decode(chunk, { stream: index < chunks.length - 1 })).join('')
    return { kind: format.preview, name, path, content }
  } catch {
    throw new Error('external_file_invalid_utf8')
  }
}

export function localExternalFilePreview(path: string, bytes: Uint8Array<ArrayBuffer>) {
  const format = workspaceExternalFileFormat(path)
  if (!format) throw new Error('external_file_unsupported_type')
  if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]') {
    throw new Error('external_file_unavailable')
  }
  if (bytes.byteLength > previewLimit(format)) {
    throw new Error('external_file_too_large')
  }
  const name = path.split(/[\\/]/).at(-1) ?? path
  return previewBytes(path, name, format, [bytes])
}

function record(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') return value as Record<string, unknown>
  throw new Error('external_file_unavailable')
}

async function run(execute: Execute, target: string, params: Parameters<Execute>[1]) {
  const result = await execute(target, params)
  if (!result.success) throw new Error(result.stderr || 'external_file_unavailable')
  return record(result.stdout)
}

export async function locateExternalFile(execute: Execute, request: DesktopFileOpenRequest) {
  const format = workspaceExternalFileFormat(request.path)
  if (!format) throw new Error('external_file_unsupported_type')
  if (request.localTargetIds.length === 0) throw new Error('external_file_not_local')
  const locations = await Promise.allSettled([...new Set(request.localTargetIds)].map(async serverId => {
    const data = await run(execute, serverId, {
      command_key: 'workspace_external_file_locate',
      path: request.path,
    })
    if (typeof data.root !== 'string' || !data.root ||
        typeof data.rootIdentity !== 'string' || !data.rootIdentity ||
        typeof data.relative !== 'string' || !data.relative) {
      throw new Error('external_file_unavailable')
    }
    return { serverId, workspaceRoot: data.root, rootIdentity: data.rootIdentity, relative: data.relative }
  }))
  const found = locations.flatMap(location => location.status === 'fulfilled' ? [location.value] : [])
  if (found.length > 1) throw new Error('external_file_ambiguous')
  const [location] = found
  if (!location) {
    const failure = locations.find(result => result.status === 'rejected' &&
      !String(result.reason).includes('external_file_outside_workspace'))
    throw failure?.status === 'rejected' ? failure.reason : new Error('external_file_outside_workspace')
  }
  return { location, format }
}

export async function readExternalFile(
  execute: Execute,
  request: DesktopFileOpenRequest,
  { location, format }: { location: LocatedFile; format: Format },
  isCurrent: () => boolean
): Promise<ExternalFilePreview> {
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let revision: string | undefined
  let offset = 0
  let size: number | undefined
  const limit = previewLimit(format)
  const readKind = format.extension === 'html' || format.extension === 'htm' ? 'binary' : format.kind
  const chunkBytes = readKind === 'text' ? WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES : BINARY_CHUNK_BYTES

  while (true) {
    if (!isCurrent()) throw new Error('external_file_cancelled')
    const data = await run(execute, location.serverId, {
      command_key: 'workspace_external_file_read',
      path: location.workspaceRoot,
      args: [location.rootIdentity, location.relative, readKind, String(offset)],
      expected_revision: revision,
    })
    if (!isCurrent()) throw new Error('external_file_cancelled')
    if (data.root !== location.workspaceRoot || data.rootIdentity !== location.rootIdentity ||
        typeof data.revision !== 'string' || (revision && revision !== data.revision) ||
        typeof data.size !== 'number' || !Number.isSafeInteger(data.size) ||
        data.size < offset || data.size > limit || (size !== undefined && size !== data.size) ||
        data.offset !== offset || typeof data.contentBase64 !== 'string' ||
        data.contentBase64.length > Math.ceil(chunkBytes / 3) * 4) {
      throw new Error('external_file_changed')
    }
    size = data.size
    revision = data.revision
    const decoded = atob(data.contentBase64)
    if (decoded.length !== Math.min(chunkBytes, size - offset)) throw new Error('external_file_changed')
    const bytes = new Uint8Array(decoded.length)
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
    chunks.push(bytes)
    offset += decoded.length
    if (data.eof !== (offset === size)) throw new Error('external_file_changed')
    if (data.eof) break
  }

  const name = location.relative.split(/[\\/]/).at(-1) ?? location.relative
  return previewBytes(request.path, name, format, chunks)
}

export function hasRenderedExternalTextPreview(name: string): boolean {
  const extension = workspaceExternalFileExtension(name)
  return extension === 'svg' || extension === 'm3u8' || extension === 'ipynb'
}
