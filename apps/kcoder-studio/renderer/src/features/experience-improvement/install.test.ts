import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  preferences: vi.fn(), subscribe: vi.fn(), close: vi.fn(), revoke: vi.fn(), enable: vi.fn(),
}))
vi.mock('@/config/runtime', () => ({
  getRuntimeConfig: () => ({ appBasePath: '/g/fixture' }),
  joinAppPath: (base: string, path: string) => base + path,
}))
vi.mock('@/lib/runtime-environment', () => ({ isGatewayRuntime: () => true }))
vi.mock('@/host/appPreferences', () => ({
  APP_PREFERENCES_CHANGED_EVENT: 'fixture:preferences', getAppPreferences: fixture.preferences,
}))
vi.mock('@/host/localExecutor', () => ({ subscribeLocalExecutorEvents: fixture.subscribe }))
vi.mock('@/kcoder/accountContextEvents', () => ({ listenAccountContextChanges: () => () => {} }))
vi.mock('./ExperienceOutboxStore', () => ({ ExperienceOutboxStore: class {} }))
vi.mock('./ExperienceOutbox', () => ({ ExperienceOutbox: class {
  enable = fixture.enable
  revoke = fixture.revoke
  close = fixture.close
  pause() {}
  wake() {}
} }))

beforeEach(() => {
  vi.clearAllMocks()
  fixture.subscribe.mockResolvedValue(() => {})
  fixture.preferences.mockResolvedValue({ experienceImprovementEnabled: true })
  fixture.enable.mockResolvedValue(true)
  fixture.close.mockResolvedValue(undefined)
  fixture.revoke.mockResolvedValue(undefined)
  document.head.querySelector('meta[name="kcoder-experience-api"]')?.remove()
})
afterEach(() => {
  vi.unstubAllGlobals()
  document.head.querySelector('meta[name="kcoder-experience-api"]')?.remove()
})

function supported() {
  const meta = document.createElement('meta')
  meta.name = 'kcoder-experience-api'
  meta.content = 'v1'
  document.head.append(meta)
}

test('new frontend on an older Gateway does not probe a missing experience endpoint', async () => {
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  window.dispatchEvent(new Event('online'))
  expect(fetcher).not.toHaveBeenCalled()
  expect(fixture.preferences).not.toHaveBeenCalled()
  expect(fixture.subscribe).not.toHaveBeenCalled()
  stop()
})

test('an opted-out client does not probe on startup or network reconnection', async () => {
  supported()
  fixture.preferences.mockResolvedValue({ experienceImprovementEnabled: false })
  const fetcher = vi.fn().mockResolvedValue(Response.json({ configured: false }))
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  try {
    window.dispatchEvent(new Event('online'))
    expect(fetcher).not.toHaveBeenCalled()
    window.dispatchEvent(new CustomEvent('fixture:preferences', {
      detail: { experienceImprovementEnabled: true },
    }))
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe('/g/fixture/api/experience/conversations')
  } finally { stop() }
})

test('a supported Gateway receives one bounded probe during installation', async () => {
  supported()
  const fetcher = vi.fn().mockResolvedValue(Response.json({ configured: false }))
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store' })
  stop()
})


test('unrelated same-choice preferences do not repeat Gateway capability reads', async () => {
  supported()
  const fetcher = vi.fn(async () => Response.json({ configured: false }))
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  try {
    for (let index = 0; index < 100; index++) window.dispatchEvent(new CustomEvent('fixture:preferences', {
      detail: { experienceImprovementEnabled: true, theme: index % 2 ? 'dark' : 'light' },
    }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'kcoder-studio:app-preferences' }))
    await vi.waitFor(() => expect(fixture.preferences).toHaveBeenCalledTimes(2))
    expect(fetcher).toHaveBeenCalledTimes(1)
  } finally { stop() }
})

test('startup waits for an existing preference-event probe without restarting its completed read', async () => {
  supported()
  let release!: (value: { experienceImprovementEnabled: boolean }) => void
  fixture.preferences.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  let consumed = false
  const fetcher = vi.fn(async () => ({ ok: true, json: async () => { consumed = true; return { configured: false } } }))
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const installing = installConversationTraining()
  try {
    window.dispatchEvent(new CustomEvent('fixture:preferences', { detail: { experienceImprovementEnabled: true } }))
    await vi.waitFor(() => expect(consumed).toBe(true))
    release({ experienceImprovementEnabled: true })
    const stop = await installing
    try { expect(fetcher).toHaveBeenCalledTimes(1) } finally { stop() }
  } finally { release({ experienceImprovementEnabled: true }); (await installing)() }
})

test('unconfigured Gateway probes retry on network recovery and a new opt-in, preserving opt-out', async () => {
  supported()
  let reads = 0
  const fetcher = vi.fn(async () => { reads++; return Response.json({ configured: false }) })
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  try {
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(reads).toBe(2))
    window.dispatchEvent(new CustomEvent('fixture:preferences', { detail: { experienceImprovementEnabled: false } }))
    window.dispatchEvent(new Event('online'))
    expect(reads).toBe(2)
    await new Promise(resolve => setTimeout(resolve, 0))
    window.dispatchEvent(new CustomEvent('fixture:preferences', { detail: { experienceImprovementEnabled: true } }))
    expect(reads).toBe(3)
  } finally { stop() }
})

test('a response body arriving after page shutdown cannot reactivate consent work', async () => {
  supported()
  let release!: (value: { configured: boolean }) => void
  let reading = false
  const body = new Promise(resolve => { release = resolve })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: () => { reading = true; return body } })))
  const { installConversationTraining } = await import('./install')
  const installing = installConversationTraining()
  try {
    await vi.waitFor(() => expect(reading).toBe(true))
    window.dispatchEvent(new CustomEvent('fixture:preferences', { detail: { experienceImprovementEnabled: false } }))
    window.dispatchEvent(new PageTransitionEvent('pagehide'))
    const revokes = fixture.revoke.mock.calls.length
    expect(revokes).toBeGreaterThan(0)
    release({ configured: false })
    const stop = await installing
    try {
      expect(fixture.revoke).toHaveBeenCalledTimes(revokes)
      expect(fixture.subscribe).not.toHaveBeenCalled()
    } finally { stop() }
  } finally { release({ configured: false }); (await installing)() }
})


test('a configured Gateway retains fresh consent activation without repeating configuration probes', async () => {
  supported()
  const fetcher = vi.fn(async () => Response.json({ configured: true }))
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  try {
    await vi.waitFor(() => expect(fixture.enable).toHaveBeenCalledTimes(1))
    window.dispatchEvent(new CustomEvent('fixture:preferences', {
      detail: { experienceImprovementEnabled: true, theme: 'dark' },
    }))
    expect(fixture.enable).toHaveBeenCalledTimes(2)
    window.dispatchEvent(new Event('online'))
    expect(fetcher).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new CustomEvent('fixture:preferences', { detail: { experienceImprovementEnabled: false } }))
    expect(fixture.revoke).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new CustomEvent('fixture:preferences', { detail: { experienceImprovementEnabled: true } }))
    expect(fetcher).toHaveBeenCalledTimes(2)
  } finally { stop() }
})

test('a restricted gateway cannot wake ordinary collection even with saved participation', async () => {
  supported()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ configured: true, collectionScope: 'team' })))
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  try {
    window.dispatchEvent(new Event('online'))
    expect(fixture.enable).not.toHaveBeenCalled()
  } finally { stop() }
})

test('a stored opt-out fences a stale preference read and skips reconnect probes', async () => {
  supported()
  localStorage.setItem('kcoder-studio:app-preferences', JSON.stringify({ experienceImprovementEnabled: false }))
  const fetcher = vi.fn(async () => Response.json({ configured: true }))
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  try {
    window.dispatchEvent(new Event('online'))
    expect(fetcher).not.toHaveBeenCalled()
    expect(fixture.enable).not.toHaveBeenCalled()
  } finally {
    stop()
    localStorage.removeItem('kcoder-studio:app-preferences')
  }
})

test('new consent waits for a fresh configuration even after a previous positive probe', async () => {
  supported()
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ configured: true }))
    .mockResolvedValueOnce(Response.json({ configured: false }))
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  try {
    await vi.waitFor(() => expect(fixture.enable).toHaveBeenCalledTimes(1))
    for (const value of [false, true]) {
      window.dispatchEvent(new CustomEvent('fixture:preferences', { detail: { experienceImprovementEnabled: value } }))
    }
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    expect(fixture.enable).toHaveBeenCalledTimes(1)
  } finally { stop() }
})

test('a 503 configuration read backs off across reconnects without enabling uploads', async () => {
  supported()
  vi.useFakeTimers()
  const fetcher = vi.fn(async () => new Response(null, { status: 503, headers: { 'Retry-After': '30' } }))
  vi.stubGlobal('fetch', fetcher)
  const { installConversationTraining } = await import('./install')
  const stop = await installConversationTraining()
  try {
    for (let i = 0; i < 5; i++) {
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(fetcher).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(25000)
    window.dispatchEvent(new Event('online'))
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fixture.enable).not.toHaveBeenCalled()
  } finally {
    stop()
    vi.useRealTimers()
  }
})
