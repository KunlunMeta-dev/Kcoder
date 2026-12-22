export const firstSpeechSegmentLimit = 64
export const speechSegmentLimit = 100

const pause = /[。！？!?；;…，、,：:—–―～~·•|｜﹔﹕｡､」』）》】〕〉”’»"'\])]/u
const digit = /\d/u

// A streaming Markdown block can still show the preceding render. Only skip
// whitespace and Markdown formatting, never words from a different revision.
export function matchesSpeechSource(part: string, source: string): boolean {
  let cursor = 0
  for (const ch of part) {
    if (/\s/u.test(ch)) continue
    while (cursor < source.length && !source.startsWith(ch, cursor)) {
      if (!/[\s*_~#>`[\]\\]/u.test(source[cursor])) return false
      cursor++
    }
    if (cursor >= source.length) return false
    cursor += ch.length
  }
  return true
}

// Search backwards only in the last tenth of the budget. A comma near
// the limit is preferable to an earlier sentence end or a tiny first clip.
function speechEnd(chars: string[], start: number, size: number): number {
  const limit = start + size
  const earliest = limit - Math.floor(size / 10)
  for (let end = limit; end >= earliest; end--) {
    const ch = chars[end - 1]
    if (/\s/u.test(chars[end])) return end
    if (!pause.test(ch) || (digit.test(chars[end - 2]) && digit.test(chars[end]))) continue
    return end
  }
  // A hard break can land inside a combining sequence or joined emoji.
  if (/[\p{Mark}\p{Emoji_Modifier}\u200d]/u.test(chars[limit] + chars[limit - 1])) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    const prefix = chars.slice(start, limit).join('')
    const boundary = segmenter.segment(prefix + chars[limit]).containing(prefix.length)?.index
    if (boundary) return start + Array.from(prefix.slice(0, boundary)).length
  }
  return limit
}

// Wait for a full window before committing a streaming clip. Short tails
// are flushed by the caller when the answer finishes.
export function streamingSpeechLead(text: string, continuation = false): string {
  const size = continuation ? speechSegmentLimit : firstSpeechSegmentLimit
  const chars = Array.from(text.trimStart().slice(0, size * 2 + 4))
  if (chars.length < size) return ''
  const end = speechEnd(chars, 0, size)
  // An exact fit may still be the whole answer. Wait for lookahead if
  // splitting at an earlier pause would leave a few characters behind.
  if (chars.length === size && end < size) return ''
  return chars.slice(0, end).join('').trim()
}

// Keep punctuation with the sentence it belongs to. Count Unicode code points,
// including punctuation and whitespace, rather than JavaScript UTF-16 units.
export function splitSpeech(text: string, continuation = false): string[] {
  const chars = Array.from(text.trim())
  const result: string[] = []
  let start = 0
  while (start < chars.length) {
    const size = continuation || result.length ? speechSegmentLimit : firstSpeechSegmentLimit
    const end = start + size < chars.length ? speechEnd(chars, start, size) : chars.length
    const part = chars.slice(start, end).join('').trim()
    if (part) result.push(part)
    start = end
    while (start < chars.length && /\s/u.test(chars[start])) start++
  }
  return result
}
