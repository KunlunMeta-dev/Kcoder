import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  localModelErrorCode,
  localModelsBridge,
  registerLocalModel,
  registrationState,
  unregisterLocalModel,
} from './localModels'
import { deleteProviderSettings, readProviderSettings, saveProviderSettings } from './providerSettings'
import {
  ENDPOINT,
  installLocalModelsBridge,
  localModel,
  localProfile,
  localSnapshot,
  mockBridge,
  providerSettings,
} from '@/features/local-models/localModelsFixtures.test-support'

vi.mock('./providerSettings', () => ({
  readProviderSettings: vi.fn(),
  saveProviderSettings: vi.fn(),
  deleteProviderSettings: vi.fn(),
}))

const model = localModel({ status: 'downloaded' })
const snapshot = localSnapshot({ models: [model] })
const OLD_ENDPOINT = 'http://127.0.0.1:40000/v1'

beforeEach(() => {
  vi.mocked(readProviderSettings).mockReset()
  vi.mocked(saveProviderSettings).mockReset()
  vi.mocked(deleteProviderSettings).mockReset()
})

describe('localModelErrorCode', () => {
  test.each([
    [new Error('LOCAL_MODEL_DISK_SPACE: 12 GB needed'), 'LOCAL_MODEL_DISK_SPACE'],
    [new Error("Error invoking remote method 'kcoder:local-models:start': Error: LOCAL_MODEL_GPU_OOM"), 'LOCAL_MODEL_GPU_OOM'],
    ['LOCAL_MODEL_TOKEN_EXPIRED', 'LOCAL_MODEL_TOKEN_EXPIRED'],
    [{ message: 'LOCAL_MODEL_BUSY' }, 'LOCAL_MODEL_BUSY'],
    [new Error('network down'), null],
    [null, null],
  ])('extracts %s', (error, code) => {
    expect(localModelErrorCode(error)).toBe(code)
  })
})

describe('localModelsBridge', () => {
  let cleanup: (() => void) | null = null
  afterEach(() => {
    cleanup?.()
    cleanup = null
    document.querySelector('meta[name="kcoder-desktop-host"]')?.remove()
    delete (window as Window & { kcoderDesktopHost?: unknown }).kcoderDesktopHost
  })

  test('requires both the desktop page marker and the bridge', () => {
    expect(localModelsBridge()).toBeUndefined()
    const { bridge } = mockBridge(snapshot)
    Object.assign(window, { kcoderDesktopHost: { localModels: bridge } })
    // A browser page without the desktop marker never exposes the bridge.
    expect(localModelsBridge()).toBeUndefined()
    delete (window as Window & { kcoderDesktopHost?: unknown }).kcoderDesktopHost
    cleanup = installLocalModelsBridge(bridge)
    expect(localModelsBridge()).toBe(bridge)
  })
})

describe('registrationState', () => {
  test('unsupported without capabilities, multiple models, revisions or authentication policy', () => {
    expect(registrationState(null, snapshot, model)).toBe('unsupported')
    expect(registrationState(providerSettings([], { supportsModelCapabilities: false }), snapshot, model)).toBe('unsupported')
    expect(registrationState(providerSettings([], { supportsMultipleModels: false }), snapshot, model)).toBe('unsupported')
    expect(registrationState(providerSettings([], { revision: undefined }), snapshot, model)).toBe('unsupported')
    expect(registrationState(providerSettings(), snapshot, model, { authenticationPolicy: false })).toBe('unsupported')
  })

  test('registered, unregistered, conflict and stale endpoint', () => {
    expect(registrationState(providerSettings(), snapshot, model)).toBe('unregistered')
    expect(registrationState(providerSettings([localProfile(model.id)]), snapshot, model)).toBe('registered')
    // Our own declaration without this model.
    expect(registrationState(providerSettings([localProfile('other')]), snapshot, model)).toBe('unregistered')
    // A user-created kcoder-local with an endpoint this feature never recorded.
    expect(
      registrationState(
        providerSettings([localProfile(model.id, { endpoint: 'http://192.168.1.20:8080/v1' })]),
        snapshot,
        model
      )
    ).toBe('conflict')
    // Same endpoint but a different API format is also not ours.
    expect(
      registrationState(providerSettings([localProfile(model.id, { apiFormat: 'anthropic_messages' })]), snapshot, model)
    ).toBe('conflict')
    // The recorded endpoint matches, but the proxy port has changed since.
    const recorded = localSnapshot({
      models: [{ ...model, registration: { recorded: true, endpoint: OLD_ENDPOINT, recordedAt: 'now' } }],
    })
    expect(
      registrationState(providerSettings([localProfile(model.id, { endpoint: OLD_ENDPOINT })]), recorded, model)
    ).toBe('stale-endpoint')
    // Without the record, the old endpoint is foreign.
    expect(
      registrationState(providerSettings([localProfile(model.id, { endpoint: OLD_ENDPOINT })]), snapshot, model)
    ).toBe('conflict')
  })
})

describe('registerLocalModel', () => {
  test('creates the declaration with no authentication, proxy bypass, explicit capabilities and no default change', async () => {
    const { bridge } = mockBridge(snapshot)
    const saved = providerSettings([localProfile(model.id)], { revision: 'rev-2' })
    vi.mocked(readProviderSettings).mockResolvedValue(providerSettings([], { revision: 'rev-1' }))
    vi.mocked(saveProviderSettings).mockResolvedValue(saved)
    const result = await registerLocalModel({ serverId: 'local', snapshot, model, bridge })
    expect(result).toEqual({ ok: true, settings: saved, recorded: true })
    expect(readProviderSettings).toHaveBeenCalledWith('local')
    expect(saveProviderSettings).toHaveBeenCalledTimes(1)
    const draft = vi.mocked(saveProviderSettings).mock.calls[0][1]
    expect(vi.mocked(saveProviderSettings).mock.calls[0][0]).toBe('local')
    expect(draft).toMatchObject({
      id: 'kcoder-local',
      apiFormat: 'openai_chat_completions',
      endpoint: ENDPOINT,
      model: 'Qwen3.5-4B-Q4_K_M',
      contextWindowTokens: 32768,
      maxOutputTokens: 8192,
      authentication: { mode: 'none' },
      noProxy: true,
      apiKey: '',
      validateConnection: false,
      expectedRevision: 'rev-1',
      makeDefault: false,
      capabilities: { text: true, tools: false, vision: false, reasoning: true, structured_output: false },
    })
    expect(draft).not.toHaveProperty('originalModel')
    expect(bridge.recordRegistration).toHaveBeenCalledWith({
      serverId: 'local',
      modelId: model.id,
      state: 'registered',
      endpoint: ENDPOINT,
    })
  })

  test('set as default is explicit', async () => {
    vi.mocked(readProviderSettings).mockResolvedValue(providerSettings([localProfile(model.id)]))
    vi.mocked(saveProviderSettings).mockResolvedValue(providerSettings([localProfile(model.id, { isDefault: true })]))
    await registerLocalModel({ serverId: 'local', snapshot, model, makeDefault: true, bridge: mockBridge(snapshot).bridge })
    expect(vi.mocked(saveProviderSettings).mock.calls[0][1]).toMatchObject({ makeDefault: true, originalModel: model.id })
  })

  test('first-model setup preserves an existing default', async () => {
    const baseline = providerSettings([localProfile('earlier-model', { isDefault: true })])
    vi.mocked(readProviderSettings).mockResolvedValue(baseline)
    vi.mocked(saveProviderSettings).mockResolvedValue(baseline)
    await registerLocalModel({
      serverId: 'local', snapshot, model, selectInitialDefault: true, bridge: mockBridge(snapshot).bridge,
    })
    expect(vi.mocked(saveProviderSettings).mock.calls[0][1]).toMatchObject({ makeDefault: false })
  })

  test('never overwrites a foreign declaration', async () => {
    vi.mocked(readProviderSettings).mockResolvedValue(
      providerSettings([localProfile('mine', { endpoint: 'https://example.invalid/v1' })])
    )
    const { bridge } = mockBridge(snapshot)
    await expect(registerLocalModel({ serverId: 'local', snapshot, model, bridge })).resolves.toEqual({
      ok: false,
      reason: 'conflict',
    })
    expect(saveProviderSettings).not.toHaveBeenCalled()
    expect(bridge.recordRegistration).not.toHaveBeenCalled()
  })

  test('refuses unsupported targets and an unavailable endpoint without writing', async () => {
    vi.mocked(readProviderSettings).mockResolvedValue(providerSettings([], { supportsModelCapabilities: false }))
    await expect(registerLocalModel({ serverId: 'local', snapshot, model })).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
    })
    const offline = localSnapshot({ endpoint: { ...snapshot.endpoint, url: null, state: 'starting' } })
    await expect(registerLocalModel({ serverId: 'local', snapshot: offline, model })).resolves.toEqual({
      ok: false,
      reason: 'endpoint-unavailable',
    })
    expect(saveProviderSettings).not.toHaveBeenCalled()
  })

  test('a stale endpoint is moved by editing the existing model with originalModel', async () => {
    const recorded = localSnapshot({
      models: [{ ...model, registration: { recorded: true, endpoint: OLD_ENDPOINT, recordedAt: 'now' } }],
    })
    vi.mocked(readProviderSettings).mockResolvedValue(
      providerSettings([localProfile(model.id, { endpoint: OLD_ENDPOINT })], { revision: 'rev-7' })
    )
    vi.mocked(saveProviderSettings).mockResolvedValue(providerSettings([localProfile(model.id)]))
    await registerLocalModel({ serverId: 'local', snapshot: recorded, model, bridge: mockBridge(recorded).bridge })
    expect(saveProviderSettings).toHaveBeenCalledTimes(1)
    expect(vi.mocked(saveProviderSettings).mock.calls[0][1]).toMatchObject({
      endpoint: ENDPOINT,
      model: model.id,
      originalModel: model.id,
      expectedRevision: 'rev-7',
      makeDefault: false,
    })
  })
})

describe('unregisterLocalModel', () => {
  test('refuses the target default model without any mutation', async () => {
    vi.mocked(readProviderSettings).mockResolvedValue(
      providerSettings([localProfile(model.id, { isDefault: true }), localProfile('other')])
    )
    const { bridge } = mockBridge(snapshot)
    await expect(unregisterLocalModel({ serverId: 'local', snapshot, model, bridge })).resolves.toEqual({
      ok: false,
      reason: 'default',
    })
    expect(deleteProviderSettings).not.toHaveBeenCalled()
    expect(bridge.recordRegistration).not.toHaveBeenCalled()
  })

  test('removes one model with deleteModel mode and keeps credentials', async () => {
    vi.mocked(readProviderSettings).mockResolvedValue(providerSettings([localProfile(model.id), localProfile('other')]))
    vi.mocked(deleteProviderSettings).mockResolvedValue(providerSettings([localProfile('other')]))
    const { bridge } = mockBridge(snapshot)
    const result = await unregisterLocalModel({ serverId: 'local', snapshot, model, bridge })
    expect(result).toMatchObject({ ok: true, removed: true, recorded: true })
    expect(deleteProviderSettings).toHaveBeenCalledWith('local', 'kcoder-local', {
      model: model.id,
      removeCredentials: false,
    })
    expect(bridge.recordRegistration).toHaveBeenCalledWith({
      serverId: 'local',
      modelId: model.id,
      state: 'removed',
      endpoint: ENDPOINT,
    })
  })

  test('deletes the whole Provider for its last model', async () => {
    vi.mocked(readProviderSettings).mockResolvedValue(providerSettings([localProfile(model.id)]))
    vi.mocked(deleteProviderSettings).mockResolvedValue(providerSettings([]))
    await unregisterLocalModel({ serverId: 'local', snapshot, model, bridge: mockBridge(snapshot).bridge })
    expect(deleteProviderSettings).toHaveBeenCalledWith('local', 'kcoder-local', { removeCredentials: false })
  })

  test('the Provider default model needs an explicit replacement', async () => {
    vi.mocked(readProviderSettings).mockResolvedValue(
      providerSettings([localProfile(model.id, { isProviderDefault: true }), localProfile('other')])
    )
    await expect(unregisterLocalModel({ serverId: 'local', snapshot, model })).resolves.toEqual({
      ok: false,
      reason: 'replacement-required',
      candidates: ['other'],
    })
    expect(deleteProviderSettings).not.toHaveBeenCalled()
    vi.mocked(deleteProviderSettings).mockResolvedValue(providerSettings([localProfile('other')]))
    await unregisterLocalModel({ serverId: 'local', snapshot, model, replacementModel: 'other' })
    expect(deleteProviderSettings).toHaveBeenCalledWith('local', 'kcoder-local', {
      model: model.id,
      replacementModel: 'other',
      removeCredentials: false,
    })
  })

  test('never deletes a foreign declaration', async () => {
    vi.mocked(readProviderSettings).mockResolvedValue(
      providerSettings([localProfile(model.id, { endpoint: 'https://example.invalid/v1' })])
    )
    await expect(unregisterLocalModel({ serverId: 'local', snapshot, model })).resolves.toEqual({
      ok: false,
      reason: 'conflict',
    })
    expect(deleteProviderSettings).not.toHaveBeenCalled()
  })
})
