import { useEffect, useState } from 'react'
import {
  knowledgeHubFeaturesApi,
  type KnowledgeHubCapabilities,
  type KnowledgeHubConnection,
  type KnowledgeHubFeatures,
  type KnowledgeHubKbAccess,
} from '@/kcoder/knowledgeHubApi'
import type { KnowledgeHubFailure } from './knowledgeHubErrors'
import { deferEffect } from './knowledgeHubFormat'

/** At most this many files are queued from one selection or drop (design §10.2). */
export const MAX_UPLOAD_BATCH = 500
/** Concurrent uploads per connection; the target enforces the same number. */
export const UPLOAD_CONCURRENCY = 2
/** Server limit for Markdown text documents. */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024
export const MAX_IMPORT_URL_BYTES = 2048

export function importUrlIssue(value: string): 'urlInvalid' | 'urlTooLong' | null {
  const url = value.trim()
  if (new TextEncoder().encode(url).length > MAX_IMPORT_URL_BYTES) return 'urlTooLong'
  if (!/^https?:\/\/[^\s]+$/i.test(url) || /^https?:\/\/[^/?#]*@/i.test(url)) return 'urlInvalid'
  try {
    const parsed = new URL(url)
    if (!parsed.hostname || parsed.username || parsed.password) return 'urlInvalid'
    parsed.hash = ''
    return new TextEncoder().encode(parsed.href).length > MAX_IMPORT_URL_BYTES ? 'urlTooLong' : null
  } catch {
    return 'urlInvalid'
  }
}

/**
 * Extensions a Kunlun KB server may accept when it does not publish `supportedFileTypes`.
 * The server then decides (415 with the supported list); this list only skips files that
 * are certainly not documents before staging them.
 */
const DOCUMENT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'json', 'html', 'htm', 'xml', 'pdf', 'doc', 'docx', 'xls',
  'xlsx', 'ppt', 'pptx', 'rtf', 'odt', 'epub', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp',
  'tif', 'tiff', 'mhtml', 'xmind',
])

export type UploadSkipReason = 'tooLarge' | 'unsupportedType' | 'duplicate' | 'empty' | 'batchLimit' | 'unreadable'

export interface UploadCandidate {
  file: File
  /** Path inside a dropped or picked folder; null for single files. */
  relativePath: string | null
}

export interface UploadPlan {
  queued: UploadCandidate[]
  skipped: Array<{ name: string; reason: UploadSkipReason }>
}

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * Whether a file type is accepted. A server-published list (lowercase extensions) is
 * authoritative; files without an extension and archives are then unsupported. Without a
 * list, the built-in document set is used and the server's 415 decides the rest.
 */
export function fileTypeAccepted(name: string, supportedFileTypes?: readonly string[] | null): boolean {
  const extension = fileExtension(name)
  if (!supportedFileTypes) return DOCUMENT_EXTENSIONS.has(extension)
  return extension !== '' && supportedFileTypes.includes(extension)
}

/** Families shown first in the compact accepted-types hint, in display order. */
const TYPE_FAMILIES: Array<[string, string[]]> = [
  ['PDF', ['pdf']],
  ['Word', ['doc', 'docx']],
  ['Markdown', ['md', 'markdown']],
  ['Excel', ['xls', 'xlsx']],
  ['PowerPoint', ['ppt', 'pptx']],
]

/** Up to three recognizable format names for the upload hint, then the full count. */
export function supportedTypesSummary(types: readonly string[]): { examples: string[]; count: number } {
  const examples = TYPE_FAMILIES.filter(([, members]) => members.some(type => types.includes(type)))
    .map(([label]) => label)
    .slice(0, 3)
  if (examples.length === 0) examples.push(...types.slice(0, 3).map(type => type.toUpperCase()))
  return { examples, count: types.length }
}

/** Decide before staging which files are uploaded; every skipped file keeps its reason. */
export function planUploads(
  candidates: UploadCandidate[],
  maxUploadBytes: number,
  supportedFileTypes?: readonly string[] | null
): UploadPlan {
  const plan: UploadPlan = { queued: [], skipped: [] }
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const name = candidate.relativePath ?? candidate.file.name
    const key = `${name}\u0000${candidate.file.size}`
    if (plan.queued.length >= MAX_UPLOAD_BATCH) plan.skipped.push({ name, reason: 'batchLimit' })
    else if (seen.has(key)) plan.skipped.push({ name, reason: 'duplicate' })
    else if (candidate.file.size === 0) plan.skipped.push({ name, reason: 'empty' })
    else if (maxUploadBytes > 0 && candidate.file.size > maxUploadBytes)
      plan.skipped.push({ name, reason: 'tooLarge' })
    else if (!fileTypeAccepted(candidate.file.name, supportedFileTypes))
      plan.skipped.push({ name, reason: 'unsupportedType' })
    else {
      seen.add(key)
      plan.queued.push(candidate)
    }
  }
  return plan
}

/** Files of a drop, walking dropped folders (bounded by the batch limit). */
export async function droppedCandidates(items: DataTransferItemList | null, files: FileList | null) {
  // DataTransfer only exposes these handles during the synchronous drop callback.
  const fallback = Array.from(files ?? [])
  const entries = Array.from(items ?? []).filter(item => item.kind === 'file').map((item, index) => {
    try {
      return item.webkitGetAsEntry?.() ?? item.getAsFile() ?? fallback[index]
    } catch {
      return fallback[index]
    }
  })
  const candidates: UploadCandidate[] = []
  const skipped: UploadPlan['skipped'] = []
  let truncated = false
  const walk = async (entry: FileSystemEntry | File, prefix: string): Promise<void> => {
    const name = prefix + entry.name
    if (candidates.length + skipped.length >= MAX_UPLOAD_BATCH) {
      skipped.push({ name, reason: 'batchLimit' })
      truncated = true
      return
    }
    try {
      if ('isDirectory' in entry && entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader()
        while (!truncated) {
          const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
          if (batch.length === 0) break
          for (const child of batch) {
            await walk(child, name + '/')
            if (truncated) break
          }
        }
      } else {
        const file = 'isFile' in entry
          ? await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
          : entry
        candidates.push({ file, relativePath: prefix ? name : file.webkitRelativePath || null })
      }
    } catch {
      skipped.push({ name, reason: 'unreadable' })
    }
  }
  for (const entry of entries.length ? entries : fallback) {
    if (entry) await walk(entry, '')
    if (truncated) break
  }
  return { candidates, skipped }
}

/** Files from an `<input type="file">`, keeping folder-relative paths. */
export function pickedCandidates(list: FileList | null): UploadCandidate[] {
  return Array.from(list ?? []).map(file => ({
    file,
    relativePath: file.webkitRelativePath ? file.webkitRelativePath : null,
  }))
}

/** The receipt was lost: the change may exist. Reconcile; never submit again with a new ID. */
export function isUnknownOutcome(failure: KnowledgeHubFailure): boolean {
  return failure.kind === 'timeout' || failure.kind === 'unknownOutcome'
}

/** What the signed-in account may do with one knowledge base, given the target's features. */
export interface KnowledgeHubWriteAccess {
  upload: boolean
  edit: boolean
  manage: boolean
}

export function writeAccess(
  features: KnowledgeHubFeatures | null,
  capabilities: KnowledgeHubCapabilities | null,
  access: KnowledgeHubKbAccess | null | undefined
): KnowledgeHubWriteAccess {
  const none = { upload: false, edit: false, manage: false }
  if (!features?.write || !access) return none
  const operation = (name: string) => capabilities?.operations[name]?.supported !== false
  return {
    upload: access.canUpload && operation('doc.upload'),
    edit: access.canEdit && operation('doc.manage'),
    manage: access.canManage && operation('kb.write'),
  }
}

/** Workspace owners and editors (and system administrators) may create knowledge bases. */
export function canCreateKnowledgeBase(
  features: KnowledgeHubFeatures | null,
  connection: KnowledgeHubConnection,
  capabilities: KnowledgeHubCapabilities | null
): boolean {
  if (!features?.write || connection.state !== 'active') return false
  if (capabilities?.operations['kb.write']?.supported === false) return false
  const role = connection.workspaces.find(item => item.id === connection.activeWorkspaceId)?.role
  return connection.principal.role === 'admin' || role === 'owner' || role === 'editor'
}

/** Levels the account may assign: at most its clearance (the server refuses higher ones). */
export function assignableLevels(
  capabilities: KnowledgeHubCapabilities | null,
  connection: KnowledgeHubConnection,
  minimum = 0
) {
  const clearance = connection.principal.clearance ?? 0
  return (capabilities?.classificationLevels ?? [{ level: 0, key: 'public', label: 'L0' }]).filter(
    level => level.level >= minimum && level.level <= clearance
  )
}

/** Undefined while negotiating; null after a failed read so the user can retry. */
export function useKnowledgeHubFeatures(serverId: string, revision: number | undefined, retry: number): KnowledgeHubFeatures | null | undefined {
  const [state, setState] = useState<{ key: string; features: KnowledgeHubFeatures | null }>({
    key: '',
    features: null,
  })
  const key = `${serverId}:${revision}:${retry}`
  useEffect(() => {
    if (revision === undefined) return
    let active = true
    const cancel = deferEffect(() => {
      knowledgeHubFeaturesApi
        .read(serverId)
        .then(features => {
          if (active) setState({ key, features })
        })
        .catch(() => {
          if (active) setState({ key, features: null })
        })
    })
    return () => {
      active = false
      cancel()
    }
  }, [key, revision, serverId])
  return state.key === key ? state.features : undefined
}
