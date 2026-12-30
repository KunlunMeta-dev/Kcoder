/** Upper bound for the raw transcript placed in a review room's background. */
export const CONVERSATION_EXCERPT_LIMIT = 12_000

export interface ExcerptMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  status?: string
  contentTruncated?: boolean
}

export interface ExcerptLabels {
  user: string
  assistant: string
  /** Inserted where messages between the first request and the kept tail were dropped. */
  omitted: (count: number) => string
  /** Appended where one message was cut short. */
  truncated: string
  /** Prepended when the client has not loaded the start of the conversation. */
  earlierNotLoaded: string
}

/**
 * Raw, bounded excerpt of a conversation: user messages and settled assistant
 * texts, verbatim. The oldest user message is always kept; the newest messages
 * fill the rest of the budget and any gap is marked explicitly.
 */
export function conversationExcerpt(
  messages: readonly ExcerptMessage[],
  labels: ExcerptLabels,
  { hasMoreBefore = false, limit = CONVERSATION_EXCERPT_LIMIT } = {}
): string {
  const entries: string[] = []
  for (const message of messages) {
    const text = message.content.trim()
    if (!text) continue
    if (message.role === 'user') {
      entries.push(entry(labels.user, text, message.contentTruncated, labels))
    } else if (message.role === 'assistant' && message.status === 'done' && entries.length) {
      entries.push(entry(labels.assistant, text, message.contentTruncated, labels))
    }
  }
  if (!entries.length) return ''
  const separator = '\n\n'
  const prefix = hasMoreBefore ? labels.earlierNotLoaded + separator : ''
  const first = clip(entries[0], Math.floor(limit / 3), labels)
  let budget = limit - prefix.length - first.length
  const tail: string[] = []
  let index = entries.length - 1
  // Reserve room for the omission marker in case anything has to be dropped.
  const reserve = labels.omitted(entries.length).length + separator.length * 2
  for (; index >= 1; index--) {
    const cost = entries[index].length + separator.length
    const markerCost = index > 1 ? reserve : 0
    if (cost + markerCost <= budget) {
      tail.unshift(entries[index])
      budget -= cost
      continue
    }
    if (!tail.length && budget - markerCost > labels.truncated.length + 64) {
      tail.unshift(clip(entries[index], budget - markerCost - separator.length, labels))
      index--
    }
    break
  }
  const omitted = index >= 1 ? index : 0
  return (
    prefix +
    [first, ...(omitted ? [labels.omitted(omitted)] : []), ...tail].join(separator)
  ).slice(0, limit)
}

function entry(label: string, text: string, truncated: boolean | undefined, labels: ExcerptLabels) {
  return `${label}:\n${text}${truncated ? `\n${labels.truncated}` : ''}`
}

function clip(text: string, limit: number, labels: ExcerptLabels) {
  if (text.length <= limit) return text
  const marker = `\n${labels.truncated}`
  return text.slice(0, Math.max(0, limit - marker.length)) + marker
}
