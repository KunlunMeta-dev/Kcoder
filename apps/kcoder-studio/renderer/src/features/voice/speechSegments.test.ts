import { describe, expect, it } from 'vitest'
import { matchesSpeechSource, splitSpeech, streamingSpeechLead } from './speechSegments'

describe('speech segmentation near the 64 and 100 character limits', () => {
  it('matches rendered words to formatted Markdown without skipping preceding words', () => {
    expect(matchesSpeechSource('开头🙂。', '# **开头**🙂。下一段。')).toBe(true)
    expect(matchesSpeechSource('开头。', '另一个开头。')).toBe(false)
    expect(matchesSpeechSource('上一帧。', '当前正文。')).toBe(false)
    expect(matchesSpeechSource('旧内容。', '旧内')).toBe(false)
  })
  it('waits for enough visible text instead of sending each short sentence', () => {
    expect(streamingSpeechLead('现在是 12:30，水温为 3.14')).toBe('')
    expect(streamingSpeechLead('“这是第一句话。”下一个')).toBe('')
    expect(streamingSpeechLead('Hello. Next')).toBe('')
    expect(streamingSpeechLead('🐈'.repeat(63))).toBe('')
    expect(streamingSpeechLead('🐈'.repeat(64))).toBe('🐈'.repeat(64))
    expect(streamingSpeechLead('🐈'.repeat(99), true)).toBe('')
    expect(streamingSpeechLead('🐈'.repeat(100), true)).toBe('🐈'.repeat(100))
    expect(streamingSpeechLead('短句。'.repeat(21))).toBe('')
    expect(streamingSpeechLead('短句。'.repeat(22))).toBe('短句。'.repeat(21))
    expect(streamingSpeechLead('短句。'.repeat(34), true)).toBe('短句。'.repeat(33))
  })
  it.each(['中', 'a', '🐈'])('keeps exact boundaries and content for %s', char => {
    for (const length of [
      0, 1, 32, 50, 63, 64, 65, 99, 100, 101, 163, 164, 165, 263, 264, 265, 4097, 20000,
    ]) {
      const source = char.repeat(length)
      const parts = splitSpeech(source)
      expect(parts.join('')).toBe(source)
      expect(parts.length).toBe(length ? 1 + Math.ceil(Math.max(0, length - 64) / 100) : 0)
      expect(
        parts.every(
          (part, i) =>
            Array.from(part).length ===
            Math.min(i ? 100 : 64, length - (i ? 64 + (i - 1) * 100 : 0))
        )
      ).toBe(true)
    }
  })
  it('chooses the latest pause across sentence, clause and word boundaries in every window', () => {
    const first = '甲'.repeat(57) + '。补充，”'
    const second = '乙'.repeat(90) + '！还要说明，'
    const rest = '丙'.repeat(41)
    expect(splitSpeech(first + second + rest)).toEqual([first, second, rest])
    expect(splitSpeech('甲'.repeat(57) + '3.14' + '乙'.repeat(35))[0]).toHaveLength(64)
    expect(splitSpeech('a'.repeat(61) + ' ' + 'b'.repeat(80))).toEqual([
      'a'.repeat(61),
      'b'.repeat(80),
    ])
    expect(splitSpeech(' \n\r  ')).toEqual([])
  })
  it.each([
    '，',
    '、',
    '：',
    '；',
    '——',
    '–',
    '…',
    '｜',
    '·',
    '】',
    '”',
    '！',
    '。',
    '？',
    ',',
    ':',
    ';',
    '~',
  ])('uses %s near either limit and ignores it early', mark => {
    const first = '首'.repeat(60) + mark
    const second = '续'.repeat(95) + mark
    expect(splitSpeech(first + second + '最终内容。')).toEqual([first, second, '最终内容。'])
    const early = '短' + mark + '字'.repeat(200)
    expect(splitSpeech(early)[0]).toHaveLength(64)
    expect(splitSpeech(early, true)[0]).toHaveLength(100)
  })
  it('does not use separators inside times and numbers as pauses', () => {
    expect(splitSpeech('甲'.repeat(57) + '，12:30还有下文')[0]).toBe('甲'.repeat(57) + '，')
    expect(splitSpeech('乙'.repeat(91) + '。1,234.56元和其他内容', true)[0]).toBe(
      '乙'.repeat(91) + '。'
    )
  })
  it('keeps exact fits intact and never divides a short finished answer', () => {
    const exact = '短句。'.repeat(21) + '尾'
    expect(splitSpeech(exact)).toEqual([exact])
    expect(streamingSpeechLead(exact)).toBe('')
    expect(streamingSpeechLead(exact + '巴')).toBe('短句。'.repeat(21))
    expect(splitSpeech('很好。收到。')).toEqual(['很好。收到。'])
  })
  it('keeps a combined emoji together at the limit and does not lose characters', () => {
    const first = '甲'.repeat(63)
    for (const cluster of ['🧑‍💻', 'a\u0301', '👋🏼']) {
      expect(splitSpeech(first + cluster + '乙')).toEqual([first, cluster + '乙'])
    }
  })
})
