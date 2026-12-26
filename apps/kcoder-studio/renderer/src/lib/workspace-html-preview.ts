import type { WorkspaceFileApi, WorkspaceTextFileResponse } from '@/types/workspace-files'
import { MAX_HTML_PREVIEW_BYTES } from '../../../shared/workspaceFileFormats.mjs'
import { workspaceFileChangedError } from './workspace-file-chunk-revision'
import i18n from '@/i18n'

// The ordinary text RPC is a preview prefix. For larger HTML, start again at
// byte zero so a split UTF-8 character or a text-prefix hash cannot enter the document.
export async function readWorkspaceHtmlPreview(
  api: Pick<WorkspaceFileApi, 'readWorkspaceTextFile' | 'readWorkspaceFileChunk'>,
  deviceId: string,
  path: string,
  workspace: [] | [string],
  current: () => boolean,
): Promise<WorkspaceTextFileResponse> {
  const file = await api.readWorkspaceTextFile(deviceId, path, ...workspace)
  if (!file.truncated || !current() || !api.readWorkspaceFileChunk || file.size > MAX_HTML_PREVIEW_BYTES)
    return file
  const bytes = await readCompletePreviewBytes(file, api.readWorkspaceFileChunk, deviceId, path, workspace, current)
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return { ...file, content, editable: false, revision: '', truncated: false }
  } catch {
    throw new Error(i18n.t('common:workbench.external_file_invalid_utf8'))
  }
}

export function canReadCompletePreview(file: WorkspaceTextFileResponse) {
  return Number.isSafeInteger(file.size) && file.size > 0 && file.size <= MAX_HTML_PREVIEW_BYTES
}

export async function readCompletePreviewBytes(
  file: WorkspaceTextFileResponse,
  readChunk: NonNullable<WorkspaceFileApi['readWorkspaceFileChunk']>,
  deviceId: string,
  path: string,
  workspace: [] | [string],
  current: () => boolean,
) {
  if (!canReadCompletePreview(file)) throw workspaceFileChangedError()

  const bytes = new Uint8Array(file.size)
  let offset = 0
  let revision: string | undefined
  while (offset < file.size) {
    const chunk = await readChunk(deviceId, path, offset, revision, ...workspace)
    if (!current()) throw new DOMException('File preview closed', 'AbortError')
    if (chunk.path !== file.path || chunk.name !== file.name || chunk.size !== file.size ||
        (chunk.modifiedAt ?? null) !== (file.modifiedAt ?? null) || chunk.offset !== offset ||
        (offset > 0 && chunk.revision !== revision) ||
        chunk.contentBase64.length > Math.ceil((file.size - offset) / 3) * 4)
      throw workspaceFileChangedError()
    revision = chunk.revision
    const decoded = atob(chunk.contentBase64)
    const end = offset + decoded.length
    if (!decoded.length || end > file.size || chunk.eof !== (end === file.size))
      throw workspaceFileChangedError()
    for (let i = 0; i < decoded.length; i++) bytes[offset + i] = decoded.charCodeAt(i)
    offset = end
  }
  // The text revision hashes the original byte sequence (only the prefix
  // for truncated previews). Chunk revisions describe a different identity.
  if (!file.truncated && /^sha256:[a-f0-9]{64}$/.test(file.revision) && globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest('SHA-256',bytes)
    const hex = Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')
    if (file.revision !== 'sha256:' + hex) throw workspaceFileChangedError()
  }
  return bytes
}
