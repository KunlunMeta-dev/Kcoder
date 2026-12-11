import { afterEach, expect, test, vi } from 'vitest'
import { installBrowserExperience } from './browserExperience'
import { createExperienceIdentity } from './experienceIdentity'
import { ExperienceMetricsCollector } from './ExperienceMetricsCollector'
import { EXPERIENCE_SIGNAL_EVENT } from './experienceSignals'

afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers() })

test('real copy controls emit bounded facts, omit DOM contents and detach on opt-out', async () => {
  vi.useFakeTimers()
  const batches: unknown[] = []
  const metrics = new ExperienceMetricsCollector(createExperienceIdentity(), {
    appVersion: '2.10.0', platform: 'web', send: async batch => { batches.push(batch) },
  })
  metrics.setEnabled(true)
  const stop = installBrowserExperience(metrics)
  try {
    document.body.innerHTML = '<button data-testid="copy-message-button">fixture-private-message</button>'
    document.querySelector<HTMLButtonElement>('button')!.click()
    window.dispatchEvent(new CustomEvent(EXPERIENCE_SIGNAL_EVENT, { detail: { name: 'model.selected',
      properties: { model: 'MiniMax-M3.1-Flash', selectionSource: 'explicit', password: 'fixture-private-password' } } }))
    await metrics.flush()
    const payload = JSON.stringify(batches)
    expect(payload).toContain('copy_requested')
    expect(payload).toContain('MiniMax-M3.1-Flash')
    expect(payload).not.toContain('fixture-private-message')
    expect(payload).not.toContain('fixture-private-password')
    stop(); metrics.setEnabled(false)
    const count = batches.length
    document.querySelector<HTMLButtonElement>('button')!.click()
    await vi.advanceTimersByTimeAsync(61000)
    expect(batches.length).toBe(count)
  } finally { stop(); metrics.setEnabled(false) }
})
