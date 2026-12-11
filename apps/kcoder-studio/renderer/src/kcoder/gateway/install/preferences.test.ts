import { beforeEach, describe, expect, it } from 'vitest'
import { PREFERENCES_KEY, readPreferences, writePreferences } from './preferences'
import {
  readPreferences as readWebPreferences,
  writePreferences as writeWebPreferences,
} from '../../gatewayRuntimeSettings'

describe('Electron Gateway local app preferences', () => {
  beforeEach(() => {
    localStorage.removeItem(PREFERENCES_KEY)
  })

  it.each([
    { client: 'Electron', read: readPreferences, write: writePreferences },
    { client: 'Web', read: readWebPreferences, write: writeWebPreferences },
  ])('defaults to participation and retains an opt-out in $client', ({ read, write }) => {
    expect(read().experienceImprovementEnabled).toBe(true)
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ language: 'en' }))
    expect(read().experienceImprovementEnabled).toBe(true)

    write({ experienceImprovementEnabled: false })
    write({ language: 'zh-CN' })
    expect(read().experienceImprovementEnabled).toBe(false)
    expect(JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? '{}')).toMatchObject({
      experienceImprovementEnabled: false,
      language: 'zh-CN',
    })

    write({ experienceImprovementEnabled: true })
    expect(read().experienceImprovementEnabled).toBe(true)
  })

  it.each([
    { client: 'Electron', read: readPreferences, write: writePreferences },
    { client: 'Web', read: readWebPreferences, write: writeWebPreferences },
  ])('persists display modes without replacing other client preferences ($client)', ({ read, write }) => {
    expect(read().conversationProcessDisplay).toBe('three-level-v1')
    write({ language: 'en', conversationProcessDisplay: 'two-level-v1' })
    write({ thinkingCollapsedByDefault: false })
    expect(read()).toMatchObject({ language: 'en', conversationProcessDisplay: 'two-level-v1', thinkingCollapsedByDefault: false })
    write({ conversationProcessDisplay: 'three-level-v1' })
    expect(read()).toMatchObject({ language: 'en', conversationProcessDisplay: 'three-level-v1', thinkingCollapsedByDefault: false })
  })

  it('restores conversation defaults and quick phrases across full-snapshot writes', () => {
    const quickPhrases = [
      { id: 'review', title: 'Review', content: 'Review the current change', mode: 'normal' },
    ]
    writePreferences({
      language: 'en',
      quickPhrases,
      conversationFontScale: 'large',
      conversationLineSpacing: 'airy',
      conversationBlockSpacing: 'relaxed',
      conversationLetterSpacing: 'compact',
      conversationFontFamily: 'system',
      thinkingCollapsedByDefault: false,
      toolsCollapsedByDefault: false,
    })

    expect(JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? '{}')).toMatchObject({
      conversationFontScale: 'large',
      conversationLineSpacing: 'airy',
      conversationBlockSpacing: 'relaxed',
      conversationLetterSpacing: 'compact',
      conversationFontFamily: 'system',
      thinkingCollapsedByDefault: false,
      toolsCollapsedByDefault: false,
      quickPhrases,
    })
    expect(readPreferences()).toMatchObject({
      conversationFontScale: 'large',
      conversationLineSpacing: 'airy',
      conversationBlockSpacing: 'relaxed',
      conversationLetterSpacing: 'compact',
      conversationFontFamily: 'system',
      thinkingCollapsedByDefault: false,
      toolsCollapsedByDefault: false,
      quickPhrases,
    })

    writePreferences({ language: 'zh-CN' })
    expect(readPreferences()).toMatchObject({
      language: 'zh-CN',
      conversationFontScale: 'large',
      conversationLineSpacing: 'airy',
      conversationBlockSpacing: 'relaxed',
      conversationLetterSpacing: 'compact',
      conversationFontFamily: 'system',
      thinkingCollapsedByDefault: false,
      toolsCollapsedByDefault: false,
      quickPhrases,
    })
  })
})
