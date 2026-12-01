import { createContext, useContext } from 'react'
import type { WorkspaceFileApi } from '@/types/workspace-files'

/** Workspace folder that holds files the user attaches to a room. */
export const GROUP_ATTACHMENT_DIRECTORY = 'group-attachments'
/** Native reads at most this many bytes of one charter attachment. */
export const GROUP_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024
/** Native accepts at most this many charter attachments. */
export const GROUP_ATTACHMENT_MAX_FILES = 16

export type GroupAttachmentFiles = Pick<
  WorkspaceFileApi,
  'listWorkspaceEntries' | 'createWorkspaceDirectory' | 'uploadWorkspaceFile' | 'readWorkspaceFileChunk'
>

export type GroupAttachmentFailure = 'tooLarge' | 'nameTaken' | 'limit' | 'failed'

export class GroupAttachmentError extends Error {
  readonly reason: GroupAttachmentFailure
  constructor(reason: GroupAttachmentFailure) {
    super(reason)
    this.name = 'GroupAttachmentError'
    this.reason = reason
  }
}

export interface GroupAttachmentUploadOptions {
  signal?: AbortSignal
  onProgress?: (sent: number, total: number) => void
}

/** Places one file in the workspace and returns its workspace-relative path. */
export type GroupAttachmentUploader = (
  file: File,
  roomId: string,
  options?: GroupAttachmentUploadOptions
) => Promise<string>

const UploaderContext = createContext<GroupAttachmentUploader | null>(null)
export const GroupAttachmentUploaderProvider = UploaderContext.Provider
export const useGroupAttachmentUploader = () => useContext(UploaderContext)

function roomTag(roomId: string) {
  // FNV-1a keeps names from different rooms apart without exposing the room ID.
  let hash = 0x811c9dc5
  for (let index = 0; index < roomId.length; index++) {
    hash ^= roomId.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** The workspace name of an attachment: a room tag and the original name, made portable. */
export function groupAttachmentFileName(roomId: string, original: string) {
  const safe =
    original
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
      .replace(/^[\s.]+|[\s.]+$/g, '')
      .slice(0, 160) || 'attachment'
  return `${roomTag(roomId)}-${safe}`
}

async function sha256(file: File): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

/**
 * Upload through the workspace file service into {@link GROUP_ATTACHMENT_DIRECTORY}. An
 * existing file is never replaced: Native pins each attachment by content hash, so a file
 * with the same name is reused only when its bytes are identical.
 */
export function createGroupAttachmentUploader(
  files: GroupAttachmentFiles | undefined,
  deviceId: string | null | undefined,
  workspacePath: string | null | undefined
): GroupAttachmentUploader | null {
  const upload = files?.uploadWorkspaceFile
  const create = files?.createWorkspaceDirectory
  if (!files || !upload || !create || !deviceId || !workspacePath) return null
  const root = workspacePath.replace(/[\\/]+$/, '')
  const directory = `${root}/${GROUP_ATTACHMENT_DIRECTORY}`
  const present = async () =>
    (await files.listWorkspaceEntries(deviceId, root)).entries.some(
      entry => entry.isDirectory && entry.name === GROUP_ATTACHMENT_DIRECTORY
    )
  let ready: Promise<void> | null = null
  const ensureDirectory = () =>
    (ready ??= (async () => {
      if (await present()) return
      try {
        await create(deviceId, root, GROUP_ATTACHMENT_DIRECTORY)
      } catch (error) {
        // Another upload may have created it first.
        if (!(await present())) throw error
      }
    })().catch(error => {
      ready = null
      throw error
    }))

  return async (file, roomId, options = {}) => {
    if (file.size > GROUP_ATTACHMENT_MAX_BYTES) throw new GroupAttachmentError('tooLarge')
    await ensureDirectory()
    const name = groupAttachmentFileName(roomId, file.name)
    const named = name === file.name ? file : new File([file], name, { type: file.type })
    const relative = `${GROUP_ATTACHMENT_DIRECTORY}/${name}`
    let conflict: 'same' | 'different' | null = null
    try {
      await upload(deviceId, workspacePath, directory, named, {
        signal: options.signal,
        onProgress: options.onProgress,
        onConflict: async existing => {
          conflict = 'different'
          if (existing.size !== file.size) return false
          if (existing.sha256) {
            if (existing.sha256 === await sha256(file)) conflict = 'same'
            return false
          }
          // Native conflict receipts contain a stat revision. Read the same revision
          // through the file service before allowing the existing path to be reused.
          if (!files.readWorkspaceFileChunk || !existing.revision) return false
          const bytes = new Uint8Array(await file.arrayBuffer())
          let offset = 0
          do {
            if (options.signal?.aborted) return false
            const chunk = await files.readWorkspaceFileChunk(deviceId, existing.path, offset, existing.revision)
            const block = atob(chunk.contentBase64)
            if (chunk.size !== bytes.length || chunk.offset !== offset || offset + block.length > bytes.length ||
                (chunk.revision && chunk.revision !== existing.revision)) return false
            for (let i = 0; i < block.length; i++) {
              if (bytes[offset + i] !== block.charCodeAt(i)) return false
            }
            offset += block.length
            if (chunk.eof) {
              if (offset === bytes.length) conflict = 'same'
              break
            }
            if (!block.length) return false
          } while (offset < bytes.length)
          return false
        },
      })
      return relative
    } catch (error) {
      if (conflict === 'same') return relative
      if (conflict === 'different') throw new GroupAttachmentError('nameTaken')
      throw error
    }
  }
}
