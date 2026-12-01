import { attachmentImageFile, isImageAttachment } from '@/lib/attachments'
import type { Attachment } from '@/types/api'

const MAX_PREVIEW_BYTES = 32 * 1024 * 1024
const MAX_PREVIEW_MESSAGES = 32

interface PreviewEntry {
  conversationKey: string
  imageFacts: string
  files: (File | undefined)[]
  bytes: number
}

const entries = new Map<string, PreviewEntry>()
let retainedBytes = 0

function imageFacts(images: readonly Attachment[]) {
  return JSON.stringify(images.map(image => [image.filename, image.file_size, image.mime_type]))
}

function dropEntry(key: string) {
  const entry = entries.get(key)
  if (!entry) return
  retainedBytes -= entry.bytes
  entries.delete(key)
}

/** Hold the user's already validated bytes for this submitted message only. */
export function rememberConversationImagePreviews(
  conversationKey: string,
  clientMessageId: string,
  attachments: readonly Attachment[]
): void {
  const images = attachments.filter(isImageAttachment)
  let bytes = 0
  const files = images.map(image => {
    const file = attachmentImageFile(image)
    if (!file || bytes + file.size > MAX_PREVIEW_BYTES) return undefined
    bytes += file.size
    return file
  })
  if (!bytes) return

  const key = JSON.stringify([conversationKey, clientMessageId])
  dropEntry(key)
  while (retainedBytes + bytes > MAX_PREVIEW_BYTES || entries.size >= MAX_PREVIEW_MESSAGES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    dropEntry(oldest)
  }
  entries.set(key, { conversationKey, imageFacts: imageFacts(images), files, bytes })
  retainedBytes += bytes
}

export function conversationImagePreviews(
  conversationKey: string | number | null | undefined,
  clientMessageId: string,
  images: readonly Attachment[]
): readonly (File | undefined)[] | undefined {
  if (typeof conversationKey !== 'string' || !images.length) return undefined
  const entry = entries.get(JSON.stringify([conversationKey, clientMessageId]))
  return entry?.imageFacts === imageFacts(images) ? entry.files : undefined
}

export function forgetConversationImagePreviews(matches: (key: string) => boolean): void {
  for (const [key, entry] of entries) {
    if (matches(entry.conversationKey)) dropEntry(key)
  }
}
