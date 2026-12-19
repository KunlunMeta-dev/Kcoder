import { vi } from 'vitest'
import type {
  LocalModelsBridge,
  LocalModelsEvent,
  LocalModelsSnapshot,
  LocalModelView,
} from '@/kcoder/localModels'
import type { ProviderProfile, ProviderSettings } from '@/kcoder/providerSettings'

export const ENDPOINT = 'http://127.0.0.1:41000/v1'
export const GIB = 1024 ** 3

export function localModel(overrides: Partial<LocalModelView> = {}): LocalModelView {
  return {
    id: 'Qwen3.5-4B-Q4_K_M',
    source: 'catalog',
    catalogId: 'qwen3.5-4b',
    displayName: 'Qwen3.5 4B',
    description: { 'zh-CN': '入门模型', en: 'Starter model' },
    license: 'Apache-2.0',
    architecture: 'dense',
    quantization: 'Q4_K_M',
    origin: 'ggml-org/Qwen3.5-4B-GGUF',
    ownership: 'owned',
    files: [{ role: 'model', name: 'Qwen3.5-4B-Q4_K_M.gguf', size: 3 * GIB, path: null, present: false }],
    totalBytes: 3 * GIB,
    requirements: { minRamGiB: 8, recommendedVramGiB: 4, minDiskGiB: 4 },
    fit: {
      level: 'full',
      confidence: 'high',
      ram: { requiredBytes: 8 * GIB, actualBytes: 32 * GIB, met: true },
      vram: { requiredBytes: 4 * GIB, actualBytes: 24 * GIB, met: true },
      disk: { requiredBytes: 4 * GIB, actualBytes: 200 * GIB, met: true },
    },
    plan: {
      badge: 'recommended',
      placement: 'full-gpu',
      speed: 'fast',
      contextTokens: 32768,
      gpuBytes: 4 * GIB,
      ramBytes: 0,
      gpuLayers: 'auto',
      nCpuMoe: null,
      shortfallBytes: null,
      confidence: 'known',
      layoutSource: 'measured',
    },
    capabilities: { text: true, tools: false, vision: false, reasoning: true, structured_output: false },
    toolsVerified: false,
    agentSuitable: true,
    contextTokens: 32768,
    maxOutputTokens: 8192,
    status: 'not-downloaded',
    download: null,
    run: null,
    error: null,
    registration: { recorded: false, endpoint: null, recordedAt: null },
    ...overrides,
  }
}

export function localSnapshot(overrides: Partial<LocalModelsSnapshot> = {}): LocalModelsSnapshot {
  return {
    version: 1,
    seq: 1,
    catalogVersion: '1',
    supported: true,
    unsupportedReason: null,
    host: {
      platform: 'linux',
      arch: 'x64',
      osLabel: 'Ubuntu 24.04',
      memory: { totalBytes: 32 * GIB, availableBytes: 20 * GIB, confidence: 'known' },
      gpus: [
        {
          name: 'RTX 4090',
          vendor: 'nvidia',
          integrated: false,
          vramBytes: 24 * GIB,
          freeBytes: 22 * GIB,
          confidence: 'known',
          source: 'nvidia-smi',
        },
      ],
      nvidia: { driverVersion: '580.1', maxCudaVersion: '13.0' },
      rocm: {
        status: 'missing',
        version: null,
        source: null,
        hipMajor: null,
        root: null,
        kfd: 'missing',
        gfx: [],
        gfxSource: null,
        support: 'unconfirmed',
        reason: 'no-amd-gpu',
      },
      vulkan: {
        status: 'detected',
        loader: '/usr/lib/x86_64-linux-gnu/libvulkan.so.1',
        icds: ['nvidia_icd.json'],
        devices: null,
        reason: null,
      },
      probedAt: '2026-11-27T00:00:00.000Z',
    },
    recommendation: {
      topology: {
        kind: 'discrete',
        backend: 'cuda-12.4',
        gpuTotalBytes: 24 * GIB,
        gpuUsableBytes: 22 * GIB,
        ramTotalBytes: 32 * GIB,
        ramUsableBytes: 24 * GIB,
        memoryTotalBytes: null,
        confidence: 'known',
        notes: [],
      },
      modelId: 'Qwen3.5-4B-Q4_K_M',
      smallest: null,
    },
    runtime: {
      build: 'b12774',
      semver: '0.0.12774',
      options: [
        {
          backend: 'cuda-12.4',
          label: 'CUDA 12.4',
          assets: [],
          totalBytes: 400 * 1024 ** 2,
          recommended: true,
          experimental: false,
          requirement: null,
          gpuTargets: null,
          readiness: null,
        },
      ],
      selectedBackend: 'cuda-12.4',
      recommendedBackend: 'cuda-12.4',
      installs: [],
      activity: null,
      warning: null,
      error: null,
    },
    settings: {
      revision: 3,
      modelsDirectory: {
        path: '/home/user/.cache/kcoder/local-models/models',
        origin: 'default',
        outsideDefault: false,
        writable: true,
        freeBytes: 200 * GIB,
        usedBytes: 0,
        pathTooLong: false,
        locked: false,
        residue: null,
      },
      runtimeCacheBytes: 0,
      downloadSource: 'auto',
      idleUnloadMinutes: 30,
      maxLoadedModels: 1,
      runtimeMirrors: [],
    },
    endpoint: { providerId: 'kcoder-local', url: ENDPOINT, port: 41000, state: 'listening', error: null },
    models: [localModel()],
    ...overrides,
  }
}

export function localProfile(model: string, overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: 'kcoder-local',
    apiFormat: 'openai_chat_completions',
    endpoint: ENDPOINT,
    model,
    contextWindowTokens: 32768,
    maxOutputTokens: 8192,
    capabilities: { text: true, tools: false, vision: false, reasoning: true, structured_output: false },
    apiKeyConfigured: false,
    authentication: { mode: 'none' },
    isDefault: false,
    isProviderDefault: false,
    canDelete: true,
    ...overrides,
  }
}

export function providerSettings(
  profiles: ProviderProfile[] = [],
  overrides: Partial<ProviderSettings> = {}
): ProviderSettings {
  return {
    supportsModelCapabilities: true,
    supportsMultipleModels: true,
    supportsOptimisticConcurrency: true,
    revision: 'rev-1',
    profiles,
    restartRequired: false,
    ...overrides,
  }
}

export type MockLocalModelsBridge = {
  [K in keyof LocalModelsBridge]-?: ReturnType<typeof vi.fn> & NonNullable<LocalModelsBridge[K]>
}

/** A bridge whose `subscribe` callback can be driven by `emit`. */
export function mockBridge(initial: LocalModelsSnapshot) {
  let listener: ((event: LocalModelsEvent) => void) | null = null
  const resolved = <T,>(value: T) => vi.fn().mockResolvedValue(value)
  const bridge = {
    snapshot: vi.fn().mockResolvedValue(initial),
    subscribe: vi.fn((callback: (event: LocalModelsEvent) => void) => {
      listener = callback
      return () => {
        if (listener === callback) listener = null
      }
    }),
    refreshHardware: resolved(initial.host),
    updateSettings: resolved(initial.settings),
    installRuntime: resolved(undefined),
    checkRuntimeUpdate: vi.fn(),
    cancelRuntimeInstall: resolved(undefined),
    removeRuntime: resolved(undefined),
    selectRuntime: resolved(undefined),
    selectRuntimeVersion: resolved(undefined),
    previewDownload: vi.fn(),
    download: resolved({ downloadId: 'download-1' }),
    pauseDownload: resolved(undefined),
    resumeDownload: resolved(undefined),
    cancelDownload: resolved(undefined),
    searchMarket: vi.fn(),
    prepareMarketDownload: vi.fn(),
    resolveCustom: vi.fn(),
    addCustom: vi.fn(),
    pickImport: resolved(null),
    pickImportMmproj: resolved(null),
    confirmImport: vi.fn(),
    relocate: resolved(null),
    verify: resolved(undefined),
    start: resolved(undefined),
    stop: resolved(undefined),
    updateModel: vi.fn(),
    diagnostics: resolved({ modelId: '', launchArgs: null, logTail: [], devices: null, lastExit: null }),
    previewDelete: vi.fn(),
    delete: resolved(undefined),
    previewModelsDirectory: resolved(null),
    applyModelsDirectory: resolved(initial.settings),
    deleteModelsDirectoryResidue: resolved(initial.settings),
    openFolder: resolved(undefined),
    recordRegistration: resolved(undefined),
  } as unknown as MockLocalModelsBridge
  return {
    bridge,
    emit(event: LocalModelsEvent) {
      listener?.(event)
    },
  }
}

/** Installs the bridge on a full local desktop page; returns the cleanup. */
export function installLocalModelsBridge(bridge: LocalModelsBridge | null) {
  const meta = document.createElement('meta')
  meta.name = 'kcoder-desktop-host'
  meta.content = '1'
  document.head.appendChild(meta)
  Object.assign(window, { kcoderDesktopHost: bridge ? { localModels: bridge } : {} })
  return () => {
    meta.remove()
    delete (window as Window & { kcoderDesktopHost?: unknown }).kcoderDesktopHost
  }
}
