import { describe, expect, it, vi } from 'vitest'
import type { WorkspaceUploadOptions, WorkspaceUploadResult } from '@/types/workspace-files'
import {
  createGroupAttachmentUploader,
  GROUP_ATTACHMENT_MAX_BYTES,
  GroupAttachmentError,
  groupAttachmentFileName,
  type GroupAttachmentFiles,
} from './groupAttachments'

function service(options: { present?: boolean; conflictSha?: string } = {}) {
  let present = options.present ?? false
  const listWorkspaceEntries = vi.fn(async () => ({
    path: '/work',
    entries: present
      ? [{ name: 'group-attachments', path: '/work/group-attachments', isDirectory: true, size: 0 }]
      : [],
  }))
  const createWorkspaceDirectory = vi.fn(async () => {
    present = true
    return {
      name: 'group-attachments',
      path: '/work/group-attachments',
      isDirectory: true,
      size: 0,
    }
  })
  const uploadWorkspaceFile = vi.fn(
    async (
      _device: string,
      _workspace: string,
      parent: string,
      file: File,
      upload?: WorkspaceUploadOptions
    ): Promise<WorkspaceUploadResult> => {
      const path = `${parent}/${file.name}`
      if (options.conflictSha !== undefined) {
        const result = {
          status: 'conflict' as const,
          path,
          name: file.name,
          size: file.size,
          sha256: options.conflictSha,
          revision: 'r1',
        }
        if (!(await upload?.onConflict?.(result)))
          throw new DOMException('Upload cancelled', 'AbortError')
      }
      return {
        status: 'uploaded',
        path,
        name: file.name,
        size: file.size,
        sha256: 'a'.repeat(64),
        revision: null,
      }
    }
  )
  const files = { listWorkspaceEntries, createWorkspaceDirectory, uploadWorkspaceFile }
  return files as typeof files & GroupAttachmentFiles
}

const text = (content: string, name = 'notes.md') =>
  new File([content], name, { type: 'text/markdown' })

async function hex(content: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

describe('group attachments', () => {
  it('names files per room and keeps them portable', () => {
    const name = groupAttachmentFileName('room-1', 'a/b\\c:d?.md')
    expect(name).toMatch(/^[0-9a-f]{8}-a_b_c_d_\.md$/)
    expect(groupAttachmentFileName('room-2', 'x.md')).not.toBe(
      groupAttachmentFileName('room-1', 'x.md')
    )
    expect(groupAttachmentFileName('room-1', '...')).toMatch(/-attachment$/)
  })

  it('creates the attachment folder once and returns the workspace-relative path', async () => {
    const files = service()
    const upload = createGroupAttachmentUploader(files, 'local', '/work/')!
    const first = await upload(text('one'), 'room-1')
    const second = await upload(text('two', 'other.md'), 'room-1')
    expect(first).toBe(`group-attachments/${groupAttachmentFileName('room-1', 'notes.md')}`)
    expect(second).toMatch(/^group-attachments\/[0-9a-f]{8}-other\.md$/)
    expect(files.createWorkspaceDirectory).toHaveBeenCalledTimes(1)
    expect(files.createWorkspaceDirectory).toHaveBeenCalledWith(
      'local',
      '/work',
      'group-attachments'
    )
    expect(files.uploadWorkspaceFile.mock.calls[0][2]).toBe('/work/group-attachments')
  })

  it('uses an existing folder without creating it', async () => {
    const files = service({ present: true })
    await createGroupAttachmentUploader(files, 'local', '/work')!(text('one'), 'room-1')
    expect(files.createWorkspaceDirectory).not.toHaveBeenCalled()
  })

  it('never replaces a file: identical bytes are reused, a different file is refused', async () => {
    const same = service({ present: true, conflictSha: await hex('same') })
    await expect(
      createGroupAttachmentUploader(same, 'local', '/work')!(text('same'), 'room-1')
    ).resolves.toMatch(/^group-attachments\//)
    const different = service({ present: true, conflictSha: await hex('older') })
    await expect(
      createGroupAttachmentUploader(different, 'local', '/work')!(text('newer'), 'room-1')
    ).rejects.toEqual(new GroupAttachmentError('nameTaken'))
  })

  it('compares the existing file at the conflict revision when Native omits its digest', async () => {
    const files = service({present:true, conflictSha:''})
    const readWorkspaceFileChunk = vi.fn(async (_device: string, path: string, offset: number) => ({
      path, name:'notes.md', offset, revision:'r1', size:4, eof:true, contentBase64:btoa('same')
    }))
    const upload = createGroupAttachmentUploader({ ...files, readWorkspaceFileChunk }, 'local', '/work')!
    await expect(upload(text('same'), 'r')).resolves.toMatch(/^group-attachments\//)
    await expect(upload(text('diff'), 'r')).rejects.toEqual(new GroupAttachmentError('nameTaken'))
    expect(readWorkspaceFileChunk).toHaveBeenCalledWith('local', expect.any(String), 0, 'r1')
  })

  it('refuses files Native would not read before uploading', async () => {
    const files = service({ present: true })
    const big = new File([new Uint8Array(GROUP_ATTACHMENT_MAX_BYTES + 1)], 'big.bin')
    await expect(
      createGroupAttachmentUploader(files, 'local', '/work')!(big, 'room-1')
    ).rejects.toEqual(new GroupAttachmentError('tooLarge'))
    expect(files.uploadWorkspaceFile).not.toHaveBeenCalled()
  })

  it('is unavailable without an upload service or workspace', () => {
    const withoutUpload = { ...service(), uploadWorkspaceFile: undefined }
    expect(createGroupAttachmentUploader(withoutUpload, 'local', '/work')).toBeNull()
    expect(createGroupAttachmentUploader(service(), 'local', '')).toBeNull()
    expect(createGroupAttachmentUploader(undefined, 'local', '/work')).toBeNull()
  })
})
