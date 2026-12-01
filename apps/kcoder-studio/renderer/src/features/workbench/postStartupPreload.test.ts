import { afterEach, expect, test, vi } from 'vitest'
import { scheduleWorkbenchPreload } from './postStartupPreload'

afterEach(() => vi.unstubAllGlobals())

test('starts independent preloads in priority order during idle time after the first paint', () => {
  const frames: FrameRequestCallback[] = []
  const idle: IdleRequestCallback[] = []
  const started: string[] = []
  let finishSettings!: () => void
  const pendingSettings = new Promise<void>(resolve => { finishSettings = resolve })
  const loadSettings = () => {
    started.push('settings')
    return pendingSettings
  }
  const loadGroupChat = async () => { started.push('group chat') }
  const loadBrowser = async () => { started.push('browser') }
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => idle.push(callback))
  vi.stubGlobal('cancelIdleCallback', vi.fn())
  const cancel = scheduleWorkbenchPreload([loadSettings, loadGroupChat, loadBrowser])
  expect(started).toHaveLength(0)
  frames.shift()!(0)
  expect(idle).toHaveLength(0)
  frames.shift()!(16)
  expect(started).toHaveLength(0)
  idle.shift()!({ didTimeout: false, timeRemaining: () => 20 })
  expect(started).toEqual(['settings', 'group chat', 'browser'])
  finishSettings()
  cancel()
})
