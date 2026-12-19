import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  readProviderSettings,
  readProviderTemplates,
  saveProviderSettings,
  deleteProviderSettings,
} from '@/kcoder/providerSettings'
import type { LocalModelDownloadPreview } from '@/kcoder/localModels'
import { useLocalModels } from './useLocalModels'
import {
  ENDPOINT,
  installLocalModelsBridge,
  localModel,
  localProfile,
  localSnapshot,
  mockBridge,
  providerSettings,
} from './localModelsFixtures.test-support'

vi.mock('@/kcoder/providerSettings', () => ({
  readProviderSettings: vi.fn(),
  readProviderTemplates: vi.fn(),
  saveProviderSettings: vi.fn(),
  deleteProviderSettings: vi.fn(),
}))

let cleanup: (() => void) | null = null

beforeEach(() => {
  vi.mocked(readProviderSettings).mockReset().mockResolvedValue(providerSettings())
  vi.mocked(readProviderTemplates)
    .mockReset()
    .mockResolvedValue({ templates: [], supportsAuthenticationPolicy: true })
  vi.mocked(saveProviderSettings).mockReset()
  vi.mocked(deleteProviderSettings).mockReset()
})

afterEach(() => {
  cleanup?.()
  cleanup = null
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(next => {
    resolve = next
  })
  return { promise, resolve }
}

test('a sequence gap re-reads the snapshot while keeping the previous data visible', async () => {
  const initial = localSnapshot({ seq: 1 })
  const { bridge, emit } = mockBridge(initial)
  cleanup = installLocalModelsBridge(bridge)
  const { result } = renderHook(() => useLocalModels({ serverId: 'local', enabled: true }))
  await waitFor(() => expect(result.current.snapshot?.seq).toBe(1))
  expect(bridge.snapshot).toHaveBeenCalledTimes(1)

  // The next sequence number is applied in place.
  act(() => emit({ seq: 2, kind: 'model', model: localModel({ status: 'downloading' }) }))
  expect(result.current.snapshot?.seq).toBe(2)
  expect(result.current.snapshot?.models[0].status).toBe('downloading')
  expect(bridge.snapshot).toHaveBeenCalledTimes(1)

  // A duplicate is ignored; a gap triggers exactly one re-read.
  const reread = deferred<ReturnType<typeof localSnapshot>>()
  bridge.snapshot.mockReturnValueOnce(reread.promise)
  act(() => emit({ seq: 2, kind: 'invalidate' }))
  expect(bridge.snapshot).toHaveBeenCalledTimes(1)
  act(() => emit({ seq: 5, kind: 'model', model: localModel({ status: 'paused' }) }))
  expect(bridge.snapshot).toHaveBeenCalledTimes(2)
  // No flicker: the previous snapshot stays while the read is in flight.
  expect(result.current.snapshot?.seq).toBe(2)
  expect(result.current.refreshing).toBe(true)

  // Events received during the read are applied after it when contiguous.
  act(() => emit({ seq: 7, kind: 'model', model: localModel({ status: 'downloaded' }) }))
  await act(async () => {
    reread.resolve(localSnapshot({ seq: 6, models: [localModel({ status: 'verifying' })] }))
  })
  await waitFor(() => expect(result.current.snapshot?.seq).toBe(7))
  expect(result.current.snapshot?.models[0].status).toBe('downloaded')
  expect(result.current.refreshing).toBe(false)
})

test('a result that arrives after the target changed is dropped', async () => {
  const { bridge } = mockBridge(localSnapshot())
  cleanup = installLocalModelsBridge(bridge)
  const pending = deferred<LocalModelDownloadPreview>()
  bridge.previewDownload.mockReturnValueOnce(pending.promise)
  const { result, rerender } = renderHook(({ serverId }) => useLocalModels({ serverId, enabled: true }), {
    initialProps: { serverId: 'local' },
  })
  await waitFor(() => expect(result.current.snapshot).not.toBeNull())
  let preview: Promise<LocalModelDownloadPreview | undefined> | undefined
  act(() => {
    preview = result.current.actions.previewDownload('Qwen3.5-4B-Q4_K_M')
  })
  expect(bridge.previewDownload).toHaveBeenCalledWith({ serverId: 'local', modelId: 'Qwen3.5-4B-Q4_K_M' })
  expect(result.current.isPending('download', 'Qwen3.5-4B-Q4_K_M')).toBe(true)
  rerender({ serverId: 'other-local' })
  await act(async () => {
    pending.resolve({
      token: 'token-1',
      modelId: 'Qwen3.5-4B-Q4_K_M',
      directory: '/models',
      freeBytes: 1,
      requiredBytes: 1,
      firstDownload: true,
      fit: localModel().fit,
      requirementsMet: true,
      pathTooLong: false,
      runtimeNeeded: null,
    })
  })
  await expect(preview).resolves.toBeUndefined()
})

test('the first downloaded model is registered and made default exactly once', async () => {
  const downloaded = localModel({ status: 'downloaded' })
  const { bridge, emit } = mockBridge(localSnapshot({ models: [downloaded] }))
  cleanup = installLocalModelsBridge(bridge)
  vi.mocked(readProviderSettings).mockResolvedValue(providerSettings([], { revision: 'rev-1' }))
  vi.mocked(saveProviderSettings).mockResolvedValue(providerSettings([localProfile(downloaded.id, { isDefault: true })]))
  const changed = vi.fn()
  const { result } = renderHook(() =>
    useLocalModels({ serverId: 'local', enabled: true, onProviderSettingsChanged: changed })
  )
  await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledTimes(1))
  expect(vi.mocked(saveProviderSettings).mock.calls[0][1]).toMatchObject({
    id: 'kcoder-local',
    model: downloaded.id,
    endpoint: ENDPOINT,
    authentication: { mode: 'none' },
    noProxy: true,
    makeDefault: true,
  })
  await waitFor(() => expect(bridge.recordRegistration).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
  // Later events for the same still-unrecorded model never register it again.
  vi.mocked(readProviderSettings).mockResolvedValue(providerSettings([], { revision: 'rev-2' }))
  act(() => emit({ seq: 2, kind: 'model', model: { ...downloaded, status: 'running' } }))
  act(() => result.current.actions.reloadProvider())
  await waitFor(() => expect(result.current.registration[downloaded.id]).toBe('unregistered'))
  expect(saveProviderSettings).toHaveBeenCalledTimes(1)
})

test('registration does not infer a default from several downloaded models', async () => {
  const first = localModel({ status: 'downloaded' })
  const second = localModel({ id: 'second-local-model', status: 'downloaded' })
  const { bridge } = mockBridge(localSnapshot({ models: [first, second] }))
  cleanup = installLocalModelsBridge(bridge)
  vi.mocked(readProviderSettings).mockResolvedValue(providerSettings([], { revision: 'rev-1' }))
  vi.mocked(saveProviderSettings).mockResolvedValue(providerSettings([localProfile(first.id), localProfile(second.id)]))
  renderHook(() => useLocalModels({ serverId: 'local', enabled: true }))
  await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledTimes(2))
  expect(vi.mocked(saveProviderSettings).mock.calls.map(([, draft]) => draft.makeDefault)).toEqual([false, false])
})

test('a recorded declaration the user removed is reported but never restored automatically', async () => {
  const recorded = localModel({
    status: 'downloaded',
    registration: { recorded: true, endpoint: ENDPOINT, recordedAt: '2026-11-27T00:00:00.000Z' },
  })
  const { bridge } = mockBridge(localSnapshot({ models: [recorded] }))
  cleanup = installLocalModelsBridge(bridge)
  const { result } = renderHook(() => useLocalModels({ serverId: 'local', enabled: true }))
  await waitFor(() => expect(result.current.providerSettings).not.toBeNull())
  await waitFor(() => expect(result.current.registration[recorded.id]).toBe('unregistered'))
  // Give any queued auto-registration a chance to run.
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(saveProviderSettings).not.toHaveBeenCalled()
  expect(bridge.recordRegistration).not.toHaveBeenCalled()
})

test('no host traffic without the bridge', async () => {
  cleanup = installLocalModelsBridge(null)
  const { result } = renderHook(() => useLocalModels({ serverId: 'local', enabled: true }))
  await act(async () => {
    await Promise.resolve()
  })
  expect(result.current.bridge).toBeUndefined()
  expect(result.current.snapshot).toBeNull()
  expect(readProviderSettings).not.toHaveBeenCalled()
})
