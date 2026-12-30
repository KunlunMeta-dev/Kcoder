import { layout, prepare } from '@chenglou/pretext'
import type { Attachment } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'
import { isImageAttachment } from '@/lib/attachments'
import { isActiveToolCallStatus } from '@wegent/chat-core'

const DEFAULT_LAYOUT_WIDTH = 720
const MIN_TEXT_WIDTH = 160
const ASSISTANT_FONT =
  '13px Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
const USER_FONT = '13px Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
const ASSISTANT_LINE_HEIGHT = 24
const USER_LINE_HEIGHT = 20
const USER_CONTENT_HORIZONTAL_PADDING = 32
const USER_MAX_WIDTH_RATIO = 0.8
const HOVER_ACTION_HEIGHT = 20
const MIN_ASSISTANT_ROW_HEIGHT = 44
const MIN_USER_ROW_HEIGHT = 48
const COLLAPSED_USER_TEXT_HEIGHT = 176
const USER_COLLAPSE_BUTTON_HEIGHT = 36
const IMAGE_ATTACHMENT_HEIGHT = 80
const DOCUMENT_ATTACHMENT_HEIGHT = 34
const FAILED_ASSISTANT_CARD_HEIGHT = 128
const FINAL_ARTIFACT_CARD_HEIGHT = 76
const PROCESSING_BLOCK_HEIGHT = 48
const MESSAGE_VERTICAL_BUFFER = 12
const WIDTH_BUCKET_SIZE = 32
const MAX_LAYOUT_CACHE_SIZE = 1200
const STREAMING_MESSAGE_INTRINSIC_HEIGHT = 220

let pretextMeasurementAvailable = true
const messageLayoutHeightCache = new Map<string, number>()
let messageObjectLayoutHeightCache = new WeakMap<WorkbenchMessage, Map<string, number>>()

function virtualLayout(keys: string[], heights: number[]) {
  return {
    keys,
    getItemKey: (index: number) => keys[index] ?? index,
    estimateSize: (index: number) => heights[index] ?? STREAMING_MESSAGE_INTRINSIC_HEIGHT,
  }
}

// TanStack uses getItemKey identity to invalidate all offsets, including unmeasured
// estimates. Keep one immutable geometry snapshot per list and no transcript bodies.
export function createMessageLayoutSelector() {
  let previous = virtualLayout([], [])
  return (messages: readonly WorkbenchMessage[], width: number, processingWindow: boolean) => {
    const keys: string[] = []
    const heights: number[] = []
    let same = previous.keys.length === messages.length
    for (const message of messages) {
      const index = keys.length
      const height = Math.ceil(getMessagePretextIntrinsicHeight(message, width, processingWindow))
      if (same && (message.id !== previous.keys[index] || height !== previous.estimateSize(index))) {
        same = false
      }
      keys.push(message.id)
      heights.push(height)
    }
    if (!same) previous = virtualLayout(keys, heights)
    return previous
  }
}

export function getMessagePretextIntrinsicHeight(
  message: WorkbenchMessage,
  containerWidth: number,
  processingWindow = false
): number {
  if (message.status === 'streaming') return STREAMING_MESSAGE_INTRINSIC_HEIGHT

  const width = normalizeLayoutWidth(containerWidth)
  const modeWidth = `${width}:${processingWindow}`
  const objectCachedHeight = messageObjectLayoutHeightCache.get(message)?.get(modeWidth)
  if (objectCachedHeight !== undefined) return objectCachedHeight

  if (
    processingWindow &&
    message.role === 'assistant' &&
    message.status !== 'failed' &&
    message.status !== 'unknown' &&
    message.runtimeStatus !== 'cancelled' &&
    message.blocks?.some(block => isActiveToolCallStatus(block.status))
  ) {
    return STREAMING_MESSAGE_INTRINSIC_HEIGHT
  }

  const cacheKey = `${processingWindow}:${getMessageLayoutCacheKey(message, width)}`
  const cachedHeight = messageLayoutHeightCache.get(cacheKey)
  if (cachedHeight !== undefined) {
    setObjectCachedLayoutHeight(message, modeWidth, cachedHeight)
    return cachedHeight
  }

  const height =
    message.role === 'user'
      ? estimateUserMessageHeight(message, width)
      : estimateAssistantMessageHeight(message, width, processingWindow)

  setCachedLayoutHeight(cacheKey, height)
  setObjectCachedLayoutHeight(message, modeWidth, height)
  return height
}

export function clearMessagePretextLayoutCache() {
  messageLayoutHeightCache.clear()
  messageObjectLayoutHeightCache = new WeakMap()
  pretextMeasurementAvailable = true
}

function setObjectCachedLayoutHeight(message: WorkbenchMessage, modeWidth: string, height: number) {
  const cachedByWidth = messageObjectLayoutHeightCache.get(message)
  if (cachedByWidth) {
    cachedByWidth.set(modeWidth, height)
    return
  }
  messageObjectLayoutHeightCache.set(message, new Map([[modeWidth, height]]))
}

function estimateUserMessageHeight(message: WorkbenchMessage, containerWidth: number): number {
  const contentWidth = Math.max(
    MIN_TEXT_WIDTH,
    Math.floor(containerWidth * USER_MAX_WIDTH_RATIO) - USER_CONTENT_HORIZONTAL_PADDING
  )
  const textHeight = message.content
    ? measurePretextHeight(message.content, USER_FONT, contentWidth, USER_LINE_HEIGHT)
    : 0
  const collapsedTextHeight = shouldCollapseUserMessage(message.content)
    ? Math.min(textHeight, COLLAPSED_USER_TEXT_HEIGHT) + USER_COLLAPSE_BUTTON_HEIGHT
    : textHeight
  const attachmentHeight = estimateAttachmentStackHeight(message.attachments)
  const contentHeight =
    (collapsedTextHeight > 0 ? collapsedTextHeight + MESSAGE_VERTICAL_BUFFER : 0) + attachmentHeight

  return Math.max(MIN_USER_ROW_HEIGHT, contentHeight + HOVER_ACTION_HEIGHT)
}

function estimateAssistantMessageHeight(
  message: WorkbenchMessage,
  containerWidth: number,
  processingWindow: boolean
): number {
  if (message.status === 'failed' && !message.content.trim()) {
    return FAILED_ASSISTANT_CARD_HEIGHT + HOVER_ACTION_HEIGHT
  }

  const windowedPartialContent =
    processingWindow &&
    (message.status === 'failed' ||
      message.status === 'unknown' ||
      message.runtimeStatus === 'cancelled')
  const textHeight =
    message.content.trim() && !windowedPartialContent
      ? measurePretextHeight(message.content, ASSISTANT_FONT, containerWidth, ASSISTANT_LINE_HEIGHT)
      : 0
  const blockCount = message.blocks?.length ?? 0
  let blockHeight = blockCount * PROCESSING_BLOCK_HEIGHT
  if (processingWindow) {
    // Settled intermediate text shares the same collapsed activity region.
    blockHeight =
      blockCount > 0 || (windowedPartialContent && message.content.trim())
        ? PROCESSING_BLOCK_HEIGHT
        : 0
  }
  const finalArtifactsHeight =
    (message.references?.length || message.memoryCitations?.length || message.fileChanges
      ? FINAL_ARTIFACT_CARD_HEIGHT
      : 0) + (message.status === 'failed' ? FAILED_ASSISTANT_CARD_HEIGHT : 0)

  return Math.max(
    MIN_ASSISTANT_ROW_HEIGHT,
    textHeight + blockHeight + finalArtifactsHeight + HOVER_ACTION_HEIGHT + MESSAGE_VERTICAL_BUFFER
  )
}

function measurePretextHeight(
  text: string,
  font: string,
  width: number,
  lineHeight: number
): number {
  if (!pretextMeasurementAvailable) {
    return estimateFallbackTextHeight(text, width, lineHeight)
  }

  try {
    const prepared = prepare(text, font, { whiteSpace: 'pre-wrap' })
    return layout(prepared, Math.max(MIN_TEXT_WIDTH, width), lineHeight).height
  } catch {
    pretextMeasurementAvailable = false
    return estimateFallbackTextHeight(text, width, lineHeight)
  }
}

function estimateFallbackTextHeight(text: string, width: number, lineHeight: number): number {
  const averageCharacterWidth = 7
  const charactersPerLine = Math.max(1, Math.floor(width / averageCharacterWidth))
  const lineCount = text.split('\n').reduce((count, line) => {
    return count + Math.max(1, Math.ceil(line.length / charactersPerLine))
  }, 0)

  return lineCount * lineHeight
}

function estimateAttachmentStackHeight(attachments: Attachment[] | undefined): number {
  if (!attachments?.length) return 0

  const hasImages = attachments.some(isImageAttachment)
  const documentCount = attachments.filter(attachment => !isImageAttachment(attachment)).length
  return (
    (hasImages ? IMAGE_ATTACHMENT_HEIGHT + MESSAGE_VERTICAL_BUFFER : 0) +
    documentCount * (DOCUMENT_ATTACHMENT_HEIGHT + MESSAGE_VERTICAL_BUFFER)
  )
}

function shouldCollapseUserMessage(content: string): boolean {
  return content.length > 600 || content.split('\n').length > 10
}

function normalizeLayoutWidth(width: number): number {
  const normalizedWidth = Number.isFinite(width) && width > 0 ? width : DEFAULT_LAYOUT_WIDTH
  return Math.max(
    MIN_TEXT_WIDTH,
    Math.round(normalizedWidth / WIDTH_BUCKET_SIZE) * WIDTH_BUCKET_SIZE
  )
}

function getMessageLayoutCacheKey(message: WorkbenchMessage, width: number): string {
  return [
    width,
    message.id,
    message.role,
    message.status,
    message.runtimeStatus ?? '',
    stableTextHash(message.content),
    message.error ? stableTextHash(message.error) : '',
    getBlockSignature(message),
    getAttachmentSignature(message.attachments),
    message.references?.length ?? 0,
    message.memoryCitations?.length ?? 0,
    message.fileChanges
      ? `${message.fileChanges.status}:${message.fileChanges.file_count}:${message.fileChanges.additions}:${message.fileChanges.deletions}`
      : '',
  ].join('|')
}

function getBlockSignature(message: WorkbenchMessage): string {
  return (message.blocks ?? [])
    .map(block => {
      if (block.type === 'thinking' || block.type === 'text' || block.type === 'plan') {
        return `${block.id}:${block.type}:${block.status}:${block.content.length}`
      }
      if (block.type === 'file_changes') {
        return `${block.id}:${block.type}:${block.status}:${block.fileChanges.file_count}:${block.fileChanges.diff?.length ?? 0}`
      }
      return `${block.id}:${block.type}:${block.status}:${String(block.toolOutput ?? '').length}`
    })
    .join(',')
}

function getAttachmentSignature(attachments: Attachment[] | undefined): string {
  return (attachments ?? [])
    .map(
      attachment =>
        `${attachment.id}:${attachment.status}:${attachment.file_size}:${attachment.mime_type}`
    )
    .join(',')
}

function stableTextHash(text: string): string {
  let hash = 0
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0
  }
  return `${text.length}:${hash}`
}

function setCachedLayoutHeight(cacheKey: string, height: number) {
  if (messageLayoutHeightCache.size >= MAX_LAYOUT_CACHE_SIZE) {
    const oldestKey = messageLayoutHeightCache.keys().next().value
    if (oldestKey) {
      messageLayoutHeightCache.delete(oldestKey)
    }
  }
  messageLayoutHeightCache.set(cacheKey, height)
}
