import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const runtime = vi.hoisted(() => ({ appBasePath: '/g/first' }))
vi.mock('@/config/runtime', () => ({
  getRuntimeConfig: () => runtime,
  joinAppPath: (base: string, path: string) => base + path,
}))

const status = { available: true, account: { id: 'account', username: 'fixture' } }
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => { vi.resetModules(); runtime.appBasePath = '/g/first' })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

test('shares concurrent account reads across components and StrictMode cleanup', async () => {
  const response = deferred<Response>()
  const fetcher = vi.fn((url: string, init?: RequestInit) => {
    expect(url).toBe('/g/first/api/kcoder-account')
    expect(init?.credentials).toBe('same-origin')
    return response.promise
  })
  vi.stubGlobal('fetch', fetcher)
  const { fetchKCoderAccount } = await import('./mobilePairing')
  const disposed = new AbortController()
  const oldWaiter = fetchKCoderAccount(disposed.signal)
  const cancelled = expect(oldWaiter).rejects.toHaveProperty('name', 'AbortError')
  disposed.abort()
  const current = fetchKCoderAccount(new AbortController().signal)
  const settings = fetchKCoderAccount()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
  response.resolve(Response.json(status))
  await cancelled
  expect(await current).toEqual(status)
  expect(await settings).toEqual(status)
})

test('does not retain a completed account or a failed read as a cached verdict', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json(status))
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({ available: true, account: null }))
  vi.stubGlobal('fetch', fetcher)
  const { fetchKCoderAccount } = await import('./mobilePairing')
  expect(await fetchKCoderAccount()).toEqual(status)
  await expect(fetchKCoderAccount()).rejects.toThrow('offline')
  expect(await fetchKCoderAccount()).toEqual({ available: true, account: null })
  expect(fetcher).toHaveBeenCalledTimes(3)
})

test('an already cancelled waiter does not start a request', async () => {
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const { fetchKCoderAccount } = await import('./mobilePairing')
  const controller = new AbortController()
  controller.abort()
  await expect(fetchKCoderAccount(controller.signal)).rejects.toHaveProperty('name', 'AbortError')
  expect(fetcher).not.toHaveBeenCalled()
})

test('Gateway changes detach stale reads without sharing another Gateway account', async () => {
  const response = deferred<Response>()
  const fetcher = vi.fn().mockReturnValueOnce(response.promise)
    .mockResolvedValueOnce(Response.json({ available: true, account: null }))
  vi.stubGlobal('fetch', fetcher)
  const { fetchKCoderAccount } = await import('./mobilePairing')
  const stale = fetchKCoderAccount()
  const rejected = expect(stale).rejects.toHaveProperty('name', 'AbortError')
  runtime.appBasePath = '/g/second'
  expect(await fetchKCoderAccount()).toEqual({ available: true, account: null })
  response.resolve(Response.json(status))
  await rejected
  expect(fetcher.mock.calls.map(call => call[0])).toEqual([
    '/g/first/api/kcoder-account', '/g/second/api/kcoder-account',
  ])
})

test('logout prevents a delayed pre-logout read from restoring the old account', async () => {
  const response = deferred<Response>()
  const guest = { available: true, account: null }
  vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(response.promise)
    .mockResolvedValueOnce(Response.json(guest)).mockResolvedValueOnce(Response.json(guest)))
  const { fetchKCoderAccount, signOutKCoderAccount } = await import('./mobilePairing')
  const stale = fetchKCoderAccount()
  const rejected = expect(stale).rejects.toHaveProperty('name', 'AbortError')
  expect(await signOutKCoderAccount()).toEqual(guest)
  response.resolve(Response.json(status))
  await rejected
  expect(await fetchKCoderAccount()).toEqual(guest)
})

test('sign-in prevents a delayed guest read from replacing the newly signed-in account', async () => {
  const response = deferred<Response>()
  vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(response.promise)
    .mockResolvedValueOnce(Response.json({ code: 'a'.repeat(43) }))
    .mockResolvedValueOnce(Response.json(status)))
  const { fetchKCoderAccount, signInKCoderAccount } = await import('./mobilePairing')
  const stale = fetchKCoderAccount()
  const rejected = expect(stale).rejects.toHaveProperty('name', 'AbortError')
  expect(await signInKCoderAccount('https://relay.example/', 'fixture', 'fixture-password')).toEqual(status)
  response.resolve(Response.json({ available: true, account: null }))
  await rejected
})

test('shared account reads have a bounded network lifetime', async () => {
  const timeout = new AbortController()
  const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  vi.stubGlobal('fetch', vi.fn((_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
  })))
  const { fetchKCoderAccount } = await import('./mobilePairing')
  const first = expect(fetchKCoderAccount()).rejects.toHaveProperty('name', 'TimeoutError')
  const second = expect(fetchKCoderAccount()).rejects.toHaveProperty('name', 'TimeoutError')
  timeout.abort(new DOMException('Account read timed out', 'TimeoutError'))
  await Promise.all([first, second])
  expect(clock).toHaveBeenCalledWith(10_000)
})
