import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import { SettingsDirectory } from './SettingsDirectory'
import { useSettingsFieldFocus } from './useSettingsFieldFocus'
import { availableSettings, settingsFromPath, settingsPath } from './settingsNavigation'

vi.mock('@/config/runtime', () => ({ stripAppBasePath: (path: string) => path }))

test('displayed process label and fragments both locate the individual control', async () => {
  await i18n.changeLanguage('zh-CN')
  const onChoose = vi.fn()
  render(<SettingsDirectory entries={availableSettings('desktop', true, false)} onChoose={onChoose} />)
  for (const value of ['执行过程展示', '执行过程']) {
    const input = screen.getByTestId('settings-search')
    fireEvent.change(input, { target: { value } })
    expect(screen.getByTestId('settings-nav-general')).toHaveTextContent('执行过程展示')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChoose).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'general' }), '执行过程展示')
  }
})

test('finds settings rows by their displayed labels across pages and locales', async () => {
  const onChoose = vi.fn()
  for (const language of ['zh-CN', 'en']) {
    await i18n.changeLanguage(language)
    const { unmount } = render(
      <SettingsDirectory entries={availableSettings('desktop', true, true)} onChoose={onChoose} />
    )
    for (const [key, field] of [
      ['browser', 'common:workbench.browser_settings_external_links'],
      ['worktrees', 'common:workbench.worktrees_auto_cleanup'],
      ['general', 'chat:voice.tts'],
      ['general', 'migration:row_title'],
      ['appearance', 'common:workbench.appearance_background_separate'],
      ['context', 'common:workbench.context_settings_terminal_injection'],
      ['self-evolution', 'evolution:usage.frequency'],
      ['storage', 'common:storageSettings.locations.cacheRoot'],
      ['appshots', 'common:workbench.appshots_play_sound'],
    ]) {
      const label = i18n.t(field)
      expect(label).not.toContain(field.split(':')[1])
      fireEvent.change(screen.getByTestId('settings-search'), { target: { value: label } })
      const row = screen.getByTestId('settings-nav-' + key)
      expect(row).toHaveTextContent(label)
      fireEvent.click(row)
      expect(onChoose).toHaveBeenLastCalledWith(expect.objectContaining({ key }), label)
    }
    unmount()
  }
})

test('focus waits for a delayed setting and yields when the user moves on', async () => {
  const { container } = render(<main><input aria-label="Another input" /></main>)
  const surface = { current: container }
  const { result } = renderHook(() => useSettingsFieldFocus('worktrees', surface))
  const field = document.createElement('div')
  field.dataset.settingsLabel = 'Keep count'
  field.tabIndex = -1
  act(() => result.current('worktrees', 'Keep count'))
  await new Promise(requestAnimationFrame)
  container.append(field)
  await waitFor(() => expect(field).toHaveFocus())

  const other = screen.getByLabelText('Another input')
  act(() => result.current('worktrees', 'Cleanup'))
  await new Promise(requestAnimationFrame)
  fireEvent.pointerDown(other)
  other.focus()
  const delayed = document.createElement('button')
  delayed.setAttribute('role', 'switch')
  delayed.setAttribute('aria-label', 'Cleanup')
  container.append(delayed)
  await new Promise(requestAnimationFrame)
  expect(other).toHaveFocus()
})

test('different settings destinations use distinct recognition icons across layouts', () => {
  const entries = (['desktop', 'mobile'] as const).flatMap(layout => [
    ...availableSettings(layout, true, true),
    ...availableSettings(layout, false, true),
  ])
  const byKey = new Map(entries.map(entry => [entry.key, entry.icon]))
  expect(new Set(byKey.values()).size).toBe(byKey.size)
})

describe('self-evolution settings entry', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  test('sits right after Context in the conversation group with the same availability', () => {
    for (const [layout, gateway, titlebar] of [
      ['desktop', true, true],
      ['desktop', false, false],
      ['mobile', true, false],
    ] as const) {
      const entries = availableSettings(layout, gateway, titlebar)
      const keys = entries.filter(item => item.group === 'conversation').map(item => item.key)
      expect(keys.indexOf('self-evolution')).toBe(keys.indexOf('context') + 1)
    }
    const entry = availableSettings('desktop', true, false).find(item => item.key === 'self-evolution')!
    expect(settingsPath(entry)).toBe('/settings/personal/self-evolution')
    expect(settingsFromPath('/settings/personal/self-evolution/', [entry])?.key).toBe('self-evolution')
  })

  test.each(['自进化', '学习', '技能', '偏好', '反馈', '评分'])('search finds it by “%s”', async word => {
    const onChoose = vi.fn()
    render(<SettingsDirectory entries={availableSettings('desktop', true, false)} onChoose={onChoose} />)
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: word } })
    const button = screen.getByText('自进化').closest('button')!
    expect(button).toBeVisible()
    fireEvent.click(button)
    expect(onChoose).toHaveBeenCalledWith(expect.objectContaining({ key: 'self-evolution' }))
  })

  test('has English labels and search terms', async () => {
    await i18n.changeLanguage('en')
    render(<SettingsDirectory entries={availableSettings('desktop', true, false)} onChoose={vi.fn()} />)
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'rating' } })
    expect(screen.getByText('Self-evolution')).toBeVisible()
  })
})
