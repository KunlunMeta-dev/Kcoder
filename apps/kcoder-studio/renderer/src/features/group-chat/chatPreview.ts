import type { GroupMeetingItem } from './groupRoomPresentation'

/** Start from the actual submission, including for rooms with older narrator-style summaries. */
export function memberPreview(item: GroupMeetingItem, auditVerdict: (faithful: boolean) => string, names?: ReadonlyMap<string, string>) {
  const sub = item.submission
  let text: string | undefined
  switch (sub.type) {
    case 'member_message':
      text = legacyProgressReply(sub.content)?.answer ?? sub.content
      break
    case 'proposal':
      text = sub.summary || sub.markdown || sub.title
      break
    case 'review':
      text = sub.reviews.flatMap(review => [...review.problems, ...review.strengths, ...review.questions]).find(Boolean)
      break
    case 'decisions_proposed':
      text = sub.decisions[0]?.question || sub.agreed[0]
      break
    case 'decisions_arbitrated':
      text = sub.resolutions[0]?.rationale
      break
    case 'plan_audited':
      text = sub.issues[0]?.problem || auditVerdict(sub.faithful)
      break
  }
  // Prefer a complete short utterance. For long or structured work a first-person
  // condensation can read better, but only quote research claims from the member.
  const brief = item.summary?.trim()
  const direct = brief && [...brief].length <= 50 && chatPreview(brief) === brief &&
      /^(?:我|咱们|I\b|I'd\b|We\b)/iu.test(brief) &&
      !(text && [...text.trim()].length <= 50) &&
      !/(?:查|核实|核验|验证|官方|搜索|浏览|checked|verified|searched|looked up|official)/iu.test(brief)
  const utterance = (direct ? brief : text || brief) ?? ''
  return chatPreview(utterance.replace(/\bMember \d+\b/giu, alias => names?.get(alias.toLowerCase()) || alias))
}

const sentenceBreaks = new Intl.Segmenter(undefined, { granularity: 'sentence' })

/** Some older replies put the quoted user question in a Markdown heading. */
export function legacyProgressReply(raw: string) {
  const match = /^(?:#{1,6}\s*|\*\*)?进度\s*[（(]回应\s*「([^」\n]+)」[）)](?:\*\*)?\s*\r?\n+([\s\S]+)$/u.exec(raw.trim())
  return match && { quote: match[1], answer: match[2].trim() }
}

/** Keep the original summary available in the detail reader. */
export function chatPreview(raw: string): string {
  const plain = raw
    .replace(/^[#>*\s]+/u, '')
    .replace(/^(?:摘要|结论|审阅结论|核心观点)[：:]\s*/u, '')
    .replace(/[*\x60#]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  const sentences = Array.from(sentenceBreaks.segment(plain), part => part.segment)
  const chars = Array.from(sentences.slice(0, 3).join('').trim())
  if (chars.length <= 50) return chars.join('')
  const first = chars.slice(0, 49).join('')
  const end = Math.max(...['。', '！', '？', '!', '?'].map(p => first.lastIndexOf(p)))
  return end >= 0 ? first.slice(0, end + 1) : first + '…'
}
