import { describe, expect, test } from 'vitest'
import i18n from '@/i18n'
import { applyLanguagePreference, resolvePreferredLanguage } from './languagePreference'

describe('languagePreference', () => {
  test('resolves explicit language preferences', () => {
    expect(resolvePreferredLanguage('zh-CN', 'en-US')).toBe('zh-CN')
    expect(resolvePreferredLanguage('en', 'zh-CN')).toBe('en')
  })

  test('resolves system preference from the system language', () => {
    expect(resolvePreferredLanguage('system', 'en-US')).toBe('en')
    expect(resolvePreferredLanguage('system', 'zh-CN')).toBe('zh-CN')
    expect(resolvePreferredLanguage('system', 'ja-JP')).toBe('zh-CN')
  })

  test('keeps the page language in sync when restoring and switching preferences', async () => {
    const html = document.documentElement
    const initial = html.getAttribute('lang')
    const previous = i18n.language
    try {
      await applyLanguagePreference('en')
      expect(html.lang).toBe('en')
      html.lang = 'zh-CN'
      await applyLanguagePreference('en')
      expect(html.lang).toBe('en')
      await applyLanguagePreference('zh-CN')
      expect(html.lang).toBe('zh-CN')
      await applyLanguagePreference('system')
      expect(html.lang).toBe(resolvePreferredLanguage('system'))
    } finally {
      await i18n.changeLanguage(previous)
      if (initial === null) html.removeAttribute('lang')
      else html.lang = initial
    }
  })
})
