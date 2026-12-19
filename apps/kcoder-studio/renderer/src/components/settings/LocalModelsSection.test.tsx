import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { GatewayServer } from '@/kcoder/gatewayRpc'
import type { LocalModelRocmFacts, LocalModelRuntimeReadiness, LocalModelVulkanFacts } from '@/kcoder/localModels'
import { readProviderSettings, readProviderTemplates } from '@/kcoder/providerSettings'
import { LocalModelsSection } from './LocalModelsSection'
import {
  GIB,
  installLocalModelsBridge,
  localModel,
  localSnapshot,
  mockBridge,
  providerSettings,
} from '@/features/local-models/localModelsFixtures.test-support'
import '@/i18n'

vi.mock('@/kcoder/providerSettings', () => ({
  readProviderSettings: vi.fn(),
  readProviderTemplates: vi.fn(),
  saveProviderSettings: vi.fn(),
  deleteProviderSettings: vi.fn(),
}))

const localTarget = { id: 'local', label: 'This computer', description: '', runtime: 'kcoder', transport: 'local' } as GatewayServer
const sshTarget = { id: 'ssh-1', label: 'Server', description: '', runtime: 'kcoder', transport: 'ssh', host: 'example.invalid' } as GatewayServer

let cleanup: (() => void) | null = null

beforeEach(() => {
  vi.mocked(readProviderSettings).mockReset().mockResolvedValue(providerSettings())
  vi.mocked(readProviderTemplates).mockReset().mockResolvedValue({ templates: [], supportsAuthenticationPolicy: true })
})

afterEach(() => {
  cleanup?.()
  cleanup = null
})

test('renders nothing without the desktop bridge', () => {
  const { container } = render(<LocalModelsSection serverId="local" target={localTarget} />)
  expect(container).toBeEmptyDOMElement()
  expect(readProviderSettings).not.toHaveBeenCalled()
})

test('checks an official update and switches only when the user selects a verified build', async () => {
  const initial = localSnapshot()
  const runtime = { ...initial.runtime, selectedBackend: 'cuda-12.4' as const, update: null }
  const { bridge, emit } = mockBridge({ ...initial, runtime })
  const update = { backend: 'cuda-12.4' as const, build: 'b12800', semver: 'v1.2.0', available: true, totalBytes: 500 * 1024 ** 2 }
  bridge.checkRuntimeUpdate.mockImplementation(async () => {
    emit({ kind: 'runtime', seq: 2, runtime: { ...runtime, update } })
    return update
  })
  bridge.installRuntime.mockImplementation(async () => {
    emit({ kind: 'runtime', seq: 3, runtime: {
      ...runtime, build: update.build, semver: update.semver, update: { ...update, available: false },
      installs: [{ backend: update.backend, build: 'b12774', selectable: true, directory: '/runtime/b12774', bytes: 15,
        installedAt: '2026-11-27T00:00:00.000Z', state: 'ready', devices: null }],
    } })
  })
  cleanup = installLocalModelsBridge(bridge)
  const user = userEvent.setup()
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  expect(bridge.checkRuntimeUpdate).not.toHaveBeenCalled()
  await user.click(await screen.findByTestId('local-models-engine-actions'))
  await user.click(await screen.findByTestId('local-models-engine-check-update'))
  expect(bridge.checkRuntimeUpdate).toHaveBeenCalledWith({ serverId: 'local', backend: update.backend })
  expect(bridge.installRuntime).not.toHaveBeenCalled()
  await user.click(await screen.findByTestId('local-models-engine-install-update'))
  expect(bridge.installRuntime).toHaveBeenCalledWith({ serverId: 'local', backend: update.backend, build: update.build })
  await screen.findByTestId('local-models-engine-up-to-date')
  await user.click(screen.getByTestId('local-models-engine-actions'))
  await user.click(await screen.findByTestId('local-models-engine-use-version-b12774'))
  expect(bridge.selectRuntimeVersion).toHaveBeenCalledWith({ serverId: 'local', backend: update.backend, build: 'b12774' })
})

test('the market loads popular models, searches and downloads an exact GGUF through the normal confirmation', async () => {
  const { bridge } = mockBridge(localSnapshot())
  cleanup = installLocalModelsBridge(bridge)
  const repo = 'library/Vision-GGUF'
  const file = 'Vision-Q4_K_M.gguf'
  const model = localModel({ id: 'market-vision', displayName: 'Vision Q4_K_M', source: 'custom', catalogId: null })
  bridge.searchMarket
    .mockResolvedValueOnce({
      source: 'huggingface', nextToken: 'page-0001',
      entries: [{ repo: 'library/Popular-GGUF', downloads: 2000 }, { repo: 'library/Other-GGUF', downloads: 150 }],
    })
    .mockResolvedValueOnce({ source: 'huggingface', nextToken: null, entries: [{ repo: 'library/Next-GGUF', downloads: 12 }] })
    .mockResolvedValueOnce({ source: 'huggingface', nextToken: null, entries: [{ repo, downloads: 321 }] })
  bridge.resolveCustom.mockResolvedValue({
    token: 'repo-0001', repo, source: 'huggingface', revision: 'a'.repeat(40), license: 'apache-2.0', selected: null,
    candidates: [
      { name: file, role: 'model', size: 3 * GIB, sha256: 'b'.repeat(64), shards: 1 },
      { name: 'mmproj.gguf', role: 'mmproj', size: 8192, sha256: 'c'.repeat(64), shards: 1 },
    ],
  })
  bridge.prepareMarketDownload.mockResolvedValue({
    kind: 'preview', model,
    preview: {
      modelId: model.id, token: 'download-0001', directory: '/models', freeBytes: 10 * GIB, requiredBytes: 4 * GIB,
      firstDownload: false, fit: model.fit!, requirementsMet: true, pathTooLong: false, runtimeNeeded: null,
    },
  })
  const user = userEvent.setup()
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  await user.click(await screen.findByTestId('local-models-market-open'))
  const market = await screen.findByTestId('local-models-market-dialog')
  const scoped = within(market)
  expect(await scoped.findByText('library/Popular-GGUF')).toBeVisible()
  expect(bridge.searchMarket).toHaveBeenNthCalledWith(1, { serverId: 'local', query: '' })
  expect(scoped.getAllByTestId('local-models-market-repo')[0]).toHaveTextContent('library/Popular-GGUF')
  await user.click(scoped.getByTestId('local-models-market-more'))
  expect(await scoped.findByText('library/Next-GGUF')).toBeVisible()
  expect(bridge.searchMarket).toHaveBeenNthCalledWith(2, { serverId: 'local', query: '', pageToken: 'page-0001' })

  await user.type(scoped.getByTestId('local-models-market-query'), 'Vision')
  await user.click(scoped.getByTestId('local-models-market-search'))
  await user.click(await scoped.findByText(repo))
  expect(bridge.searchMarket).toHaveBeenNthCalledWith(3, { serverId: 'local', query: 'Vision' })
  expect(bridge.resolveCustom).toHaveBeenCalledWith({ serverId: 'local', url: `https://huggingface.co/${repo}` })
  expect(scoped.queryByText('library/Popular-GGUF')).toBeNull()
  const fileRow = await scoped.findByTestId('local-models-market-file')
  expect(fileRow).toHaveTextContent(file)
  await user.click(within(fileRow).getByTestId('local-models-market-download'))
  expect(bridge.prepareMarketDownload).toHaveBeenCalledWith({ serverId: 'local', token: 'repo-0001', file, mmproj: null })
  await user.click(await screen.findByTestId('local-models-download-confirm'))
  expect(bridge.download).toHaveBeenCalledWith({ serverId: 'local', token: 'download-0001', acknowledgeRequirements: false })
})

test('an SSH target shows a one-line notice without any management buttons', () => {
  const { bridge } = mockBridge(localSnapshot())
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="ssh-1" target={sshTarget} />)
  expect(screen.getByTestId('local-models-remote-notice')).toHaveTextContent(
    '本地模型只在本机目标上可用。切换到“当前电脑”以管理本地模型。'
  )
  expect(screen.queryAllByRole('button')).toHaveLength(0)
  expect(screen.queryByTestId('provider-local-models')).not.toBeInTheDocument()
  expect(bridge.snapshot).not.toHaveBeenCalled()
  expect(bridge.subscribe).not.toHaveBeenCalled()
})

test('shows CPU facts, groups matching GPUs and gives the engine and folder separate controls', async () => {
  const baseline = localSnapshot()
  const gpu = baseline.host!.gpus[0]
  const modelsDirectory = {
    ...baseline.settings.modelsDirectory,
    path: 'Z:\\Models_Weight',
    outsideDefault: true,
    usedBytes: Math.round(3.2 * GIB),
    freeBytes: 2002 * GIB,
  }
  const { bridge } = mockBridge(localSnapshot({
    host: { ...baseline.host!, cpu: { model: 'Fixture CPU', logicalProcessors: 16 }, gpus: [gpu, gpu] },
    settings: { ...baseline.settings, modelsDirectory, runtimeCacheBytes: Math.round(1.3 * GIB) },
  }))
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  const cpu = await screen.findByTestId('local-models-cpu')
  expect(cpu).toHaveTextContent('Fixture CPU')
  expect(cpu).toHaveTextContent('16 个逻辑处理器')
  const vram = within(screen.getByTestId('local-models-vram'))
  expect(vram.getAllByRole('listitem')).toHaveLength(1)
  expect(vram.getByRole('listitem')).toHaveTextContent('×2')
  const engine = within(screen.getByTestId('local-models-engine'))
  expect(engine.getByRole('heading', { name: '推理引擎' })).toBeVisible()
  expect(engine.getByTestId('local-models-engine-actions')).toBeVisible()
  const directory = within(screen.getByTestId('local-models-directory'))
  expect(directory.getByRole('heading', { name: '模型目录' })).toBeVisible()
  expect(directory.getByTestId('local-models-directory-path')).toHaveTextContent(modelsDirectory.path)
  expect(directory.getByText('已用 3.2 GB · 可用 2002 GB · 推理引擎 1.3 GB')).toBeVisible()
  expect(directory.getByTestId('local-models-directory-outside')).toHaveTextContent('迁移存储位置时不会一起移动')
  expect(directory.getByRole('button', { name: '打开文件夹' })).toBeVisible()
  expect(directory.getByTestId('local-models-directory-change')).toBeVisible()
})

test('shows a folder opening failure in the models directory card and clears it on retry', async () => {
  const { bridge } = mockBridge(localSnapshot())
  bridge.openFolder.mockRejectedValueOnce(new Error('LOCAL_MODEL_FOLDER_OPEN_FAILED'))
  cleanup = installLocalModelsBridge(bridge)
  const user = userEvent.setup()
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  const card = within(await screen.findByTestId('local-models-directory'))
  const open = card.getByRole('button', { name: '打开文件夹' })

  await user.click(open)

  expect(bridge.openFolder).toHaveBeenCalledWith({ serverId: 'local', kind: 'models' })
  expect(await card.findByTestId('local-models-directory-error')).toHaveTextContent('无法打开文件夹')
  await user.click(open)
  expect(bridge.openFolder).toHaveBeenCalledTimes(2)
  expect(card.queryByTestId('local-models-directory-error')).not.toBeInTheDocument()
})

test('guides the user to a sibling folder after a nested move destination is rejected', async () => {
  const snapshot = localSnapshot()
  const from = 'Z:\\Models_Weight'
  const to = 'Z:\\Models_New'
  snapshot.settings.modelsDirectory = { ...snapshot.settings.modelsDirectory, path: from, outsideDefault: true }
  const { bridge } = mockBridge(snapshot)
  bridge.previewModelsDirectory
    .mockRejectedValueOnce(new Error('LOCAL_MODEL_DIRECTORY_OVERLAP'))
    .mockResolvedValueOnce({ token: 'directory-0001', mode: 'move', from, to, freeBytes: 64 * GIB,
      requiredBytes: 4 * GIB, pathTooLong: false, matched: [], missing: [], conflicts: [] })
  cleanup = installLocalModelsBridge(bridge)
  const user = userEvent.setup()
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  await user.click(await screen.findByTestId('local-models-directory-change'))
  const dialog = within(await screen.findByTestId('local-models-directory-dialog'))
  await user.click(dialog.getByTestId('local-models-directory-move'))
  expect(await dialog.findByText('新目录与当前模型目录重叠。请在同级位置新建文件夹，或选择另一个磁盘。')).toBeVisible()
  expect(dialog.queryByTestId('local-models-directory-apply')).not.toBeInTheDocument()
  await user.click(dialog.getByTestId('local-models-directory-move'))
  expect(await dialog.findByTestId('local-models-directory-preview')).toHaveTextContent(to)
  await user.click(dialog.getByTestId('local-models-directory-apply'))
  expect(bridge.applyModelsDirectory).toHaveBeenCalledWith({ serverId: 'local', token: 'directory-0001' })
})

test('leaves a custom download context automatic until the user enters a value', async () => {
  const { bridge } = mockBridge(localSnapshot())
  const file = 'Custom-Q4_K_M.gguf'
  const url = 'https://huggingface.co/fixture/Custom-GGUF'
  bridge.resolveCustom.mockResolvedValue({
    token: 'owned-resolution', source: 'huggingface', repo: 'fixture/Custom-GGUF', revision: 'a'.repeat(40),
    license: null, selected: file, candidates: [{ name: file, role: 'model', size: GIB, sha256: 'b'.repeat(64), shards: 1 }],
  })
  cleanup = installLocalModelsBridge(bridge)
  const user = userEvent.setup()
  render(<LocalModelsSection serverId="local" target={localTarget} />)

  await user.click(await screen.findByTestId('local-models-add-custom'))
  await user.type(screen.getByTestId('local-models-custom-url'), url)
  await user.click(screen.getByTestId('local-models-custom-resolve'))
  const context = await screen.findByTestId('local-models-custom-spec-contextTokens')
  expect(context).toHaveValue(null)
  expect(context).toHaveAttribute('placeholder', '下载后自动估算')
  await user.click(screen.getByTestId('local-models-custom-add'))
  await waitFor(() => expect(bridge.addCustom).toHaveBeenCalledTimes(1))
  expect(bridge.addCustom.mock.calls[0][0]).not.toHaveProperty('contextTokens')
})

test('shows a completed CPU-only probe without an unknown GPU memory value', async () => {
  const snapshot = localSnapshot()
  const { bridge } = mockBridge(localSnapshot({ host: { ...snapshot.host!, gpus: [] } }))
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  expect(await screen.findByTestId('local-models-vram')).toHaveTextContent('显存未检测到受支持的 GPU')
})

test('shows the detected CUDA version and offers the compatible CUDA download with Vulkan installed', async () => {
  const snapshot = localSnapshot()
  const runtime = snapshot.runtime
  const { bridge } = mockBridge(localSnapshot({
    host: {
      ...snapshot.host!,
      gpus: [{ name: 'NVIDIA RTX 4090', vendor: 'nvidia', integrated: false, vramBytes: 24 * GIB,
        freeBytes: null, confidence: 'known', source: 'nvidia-smi' }],
      nvidia: { driverVersion: '595.91.07', maxCudaVersion: '13.2' },
    },
    runtime: {
      ...runtime,
      selectedBackend: 'vulkan',
      recommendedBackend: 'cuda-12.4',
      options: [...runtime.options.map(option => ({ ...option, recommended: false })), {
        ...runtime.options[0], backend: 'cuda-12.4', label: 'CUDA 12.4', recommended: true, requirement: null,
        readiness: { state: 'ready', reason: null, verified: false },
      }],
      installs: [{ backend: 'vulkan', build: runtime.build, state: 'ready', directory: 'C:\\Models\\engine',
        bytes: 1024, installedAt: '2026-11-27T00:00:00.000Z', devices: null }],
    },
  }))
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)

  expect(await screen.findByTestId('local-models-backend-cuda')).toHaveTextContent('驱动支持 CUDA 13.2')
  const install = screen.getByTestId('local-models-engine-install')
  expect(install).toHaveTextContent('CUDA 12.4')
  await userEvent.click(install)
  expect(bridge.installRuntime).toHaveBeenCalledWith({ serverId: 'local', backend: 'cuda-12.4' })
})

test('shows catalog tool support independently of an installed model’s toggle and acceptance', async () => {
  const model = localModel({ catalogSupportsTools: true, toolsVerified: false })
  const { bridge } = mockBridge(localSnapshot({ models: [model] }))
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  const capabilityList = await screen.findByTestId(`local-models-capabilities-${model.id}`)
  expect(within(capabilityList).getByText('工具调用', { exact: true })).toBeVisible()
})

test('manual launch settings and speculative decoding save before restarting the model', async () => {
  const fixture = localModel({ status: 'downloaded', automaticContext: true,
    registration: { recorded: true, endpoint: null, recordedAt: null } })
  const launchOptions = { threads: 8, gpuLayers: null, nCpuMoe: null, fit: 'off' as const, flashAttn: null, speculativeDecoding: 'ngram-simple' as const }
  const { bridge } = mockBridge(localSnapshot({ models: [fixture] }))
  bridge.updateModel.mockResolvedValue({ ...fixture, contextTokens: 65_536, automaticContext: false, launchOptions })
  cleanup = installLocalModelsBridge(bridge)
  const user = userEvent.setup()
  render(<LocalModelsSection serverId="local" target={localTarget} />)

  await user.click(await screen.findByTestId(`local-models-actions-${fixture.id}`))
  await user.click(await screen.findByTestId(`local-models-menu-details-${fixture.id}`))
  await user.click(await screen.findByTestId(`local-models-context-auto-${fixture.id}`))
  const context = screen.getByTestId(`local-models-spec-contextTokens-${fixture.id}`)
  await user.clear(context)
  await user.type(context, '65536')
  await user.click(screen.getByText('启动参数', { exact: true }))
  await user.type(screen.getByTestId(`local-models-launch-threads-${fixture.id}`), '8')
  await user.selectOptions(screen.getByTestId(`local-models-launch-fit-${fixture.id}`), 'off')
  const speculative = screen.getByTestId(`local-models-launch-speculativeDecoding-${fixture.id}`)
  expect(speculative).toHaveValue('none')
  await user.selectOptions(speculative, 'ngram-simple')
  await user.click(screen.getByTestId(`local-models-spec-save-restart-${fixture.id}`))

  await waitFor(() => expect(bridge.start).toHaveBeenCalledWith({ serverId: 'local', modelId: fixture.id }))
  expect(bridge.updateModel).toHaveBeenCalledWith(expect.objectContaining({
    modelId: fixture.id, contextTokens: 65_536, automaticContext: false, launchOptions,
  }))
  expect(bridge.stop).toHaveBeenCalledWith({ serverId: 'local', modelId: fixture.id })
  expect(bridge.updateModel.mock.invocationCallOrder[0]).toBeLessThan(bridge.stop.mock.invocationCallOrder[0])
  expect(bridge.stop.mock.invocationCallOrder[0]).toBeLessThan(bridge.start.mock.invocationCallOrder[0])
})

test('an unmet requirement is stated in words, not only by colour', async () => {
  const model = localModel({
    fit: {
      level: 'unlikely',
      confidence: 'low',
      memoryKind: 'discrete',
      ram: { requiredBytes: 0, actualBytes: null, met: null },
      vram: { requiredBytes: 14 * GIB, actualBytes: 8 * GIB, met: false },
      disk: { requiredBytes: 21 * GIB, actualBytes: 200 * GIB, met: true },
    },
    plan: {
      ...localModel().plan,
      badge: 'insufficient',
      placement: 'none',
      speed: null,
      gpuBytes: 0,
      shortfallBytes: 6 * GIB,
      confidence: 'estimated',
    },
  })
  const { bridge } = mockBridge(localSnapshot({ models: [model] }))
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  const line = await screen.findByTestId(`local-models-requirements-${model.id}`)
  expect(line).toHaveTextContent('显存需要 14 GB（本机 8 GB，不满足）')
  const unmet = line.querySelector('[data-met="false"]')
  expect(unmet).toHaveClass('text-destructive')
  expect(unmet).toHaveTextContent('不满足')
  expect(screen.getByTestId(`local-models-fit-${model.id}`)).toHaveTextContent('显存不足，还差约 6 GB · 估算')
  expect(screen.getByTestId(`local-models-badge-${model.id}`)).toHaveTextContent('内存预算不足')
})

test('download progress exposes progressbar semantics with a textual value', async () => {
  const model = localModel({
    status: 'downloading',
    download: {
      downloadId: 'download-1',
      receivedBytes: 12.3 * GIB,
      totalBytes: 19.1 * GIB,
      bytesPerSecond: 38 * 1024 ** 2,
      source: 'modelscope',
      phase: 'downloading',
    },
  })
  const { bridge } = mockBridge(localSnapshot({ models: [model] }))
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  const progress = await within(await screen.findByTestId(`local-models-progress-${model.id}`)).findByRole('progressbar')
  expect(progress).toHaveAttribute('aria-valuenow', '64')
  expect(progress).toHaveAttribute('aria-valuemin', '0')
  expect(progress).toHaveAttribute('aria-valuemax', '100')
  expect(progress).toHaveAttribute('aria-valuetext', '12.3 / 19.1 GB · 38 MB/s · 来源 ModelScope')
})

test('the download confirmation shows the target directory with free and needed space', async () => {
  const user = userEvent.setup()
  const model = localModel()
  const { bridge } = mockBridge(localSnapshot({ models: [model] }))
  bridge.previewDownload.mockResolvedValue({
    token: 'token-1',
    modelId: model.id,
    directory: '/home/user/.cache/kcoder/local-models/models',
    freeBytes: 200 * GIB,
    requiredBytes: 4 * GIB,
    firstDownload: true,
    fit: model.fit,
    requirementsMet: true,
    pathTooLong: false,
    runtimeNeeded: null,
  })
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  await user.click(await screen.findByTestId(`local-models-download-${model.id}`))
  expect(bridge.previewDownload).toHaveBeenCalledWith({ serverId: 'local', modelId: model.id })
  const dialog = await screen.findByTestId('local-models-download-dialog')
  expect(within(dialog).getByTestId('local-models-download-target')).toHaveTextContent(
    '将下载到 /home/user/.cache/kcoder/local-models/models（可用 200 GB，需要 4 GB）'
  )
  expect(within(dialog).getByTestId('local-models-download-change-location')).toBeInTheDocument()
  await user.click(within(dialog).getByTestId('local-models-download-confirm'))
  await waitFor(() =>
    expect(bridge.download).toHaveBeenCalledWith({ serverId: 'local', token: 'token-1', acknowledgeRequirements: false })
  )
})

test('unmet requirements need an explicit acknowledgement before downloading', async () => {
  const user = userEvent.setup()
  const model = localModel()
  const fit = { ...model.fit, ram: { requiredBytes: 32 * GIB, actualBytes: 16 * GIB, met: false } }
  const { bridge } = mockBridge(localSnapshot({ models: [model] }))
  bridge.previewDownload.mockResolvedValue({
    token: 'token-2',
    modelId: model.id,
    directory: '/models',
    freeBytes: 200 * GIB,
    requiredBytes: 4 * GIB,
    firstDownload: false,
    fit,
    requirementsMet: false,
    pathTooLong: false,
    runtimeNeeded: null,
  })
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  await user.click(await screen.findByTestId(`local-models-download-${model.id}`))
  const confirm = await screen.findByTestId('local-models-download-confirm')
  expect(confirm).toBeDisabled()
  await user.click(screen.getByTestId('local-models-download-acknowledge'))
  await user.click(confirm)
  await waitFor(() =>
    expect(bridge.download).toHaveBeenCalledWith({ serverId: 'local', token: 'token-2', acknowledgeRequirements: true })
  )
})

const AMD_GPU = {
  name: 'AMD Radeon RX 7900 XTX',
  vendor: 'amd' as const,
  integrated: false,
  vramBytes: 24 * GIB,
  freeBytes: null,
  confidence: 'known' as const,
  source: 'sysfs' as const,
}
const ROCM_TARGETS = ['gfx908', 'gfx90a', 'gfx1030', 'gfx1100', 'gfx1101', 'gfx1201']

function amdSnapshot(
  rocm: LocalModelRocmFacts,
  vulkan?: Partial<LocalModelVulkanFacts>,
  readiness?: LocalModelRuntimeReadiness
) {
  const base = localSnapshot()
  const host = base.host!
  return localSnapshot({
    host: {
      ...host,
      gpus: [AMD_GPU],
      nvidia: null,
      rocm,
      vulkan: { ...host.vulkan, icds: ['radeon_icd.x86_64.json'], ...vulkan },
    },
    runtime: {
      ...base.runtime,
      options: [
        {
          backend: 'vulkan',
          label: 'Vulkan',
          assets: [],
          totalBytes: 37 * 1024 ** 2,
          recommended: true,
          experimental: false,
          requirement: 'system-vulkan',
          gpuTargets: null,
          readiness: {
            state: vulkan?.status === 'missing' ? 'not-ready' : 'ready',
            reason: vulkan?.status === 'missing' ? 'vulkan-loader-missing' : null,
            verified: false,
          },
        },
        {
          backend: 'rocm-10.0',
          label: 'ROCm 10.0',
          assets: [],
          totalBytes: 275 * 1024 ** 2,
          recommended: false,
          experimental: true,
          requirement: 'system-rocm',
          gpuTargets: ROCM_TARGETS,
          readiness: readiness ?? { state: 'ready', reason: null, verified: false },
        },
      ],
      selectedBackend: null,
      recommendedBackend: 'vulkan',
    },
  })
}

const ROCM_READY = {
  status: 'detected' as const,
  version: '6.4.1',
  source: 'version-file' as const,
  hipMajor: 6,
  root: '/opt/rocm',
  kfd: 'ok' as const,
  gfx: [
    { name: 'gfx1100', marketingName: 'AMD Radeon RX 7900 XTX', support: 'supported' as const },
  ],
  gfxSource: 'kfd-topology' as const,
  support: 'supported' as const,
  reason: null,
}

test('the engine card shows ROCm and Vulkan summaries and opens detection details in a dialog', async () => {
  const user = userEvent.setup()
  const { bridge } = mockBridge(
    amdSnapshot(ROCM_READY, {
      devices: [
        {
          name: 'AMD Radeon RX 7900 XTX (RADV NAVI31)',
          type: 'discrete',
          driver: 'radv',
          apiVersion: '1.3.278',
        },
      ],
    })
  )
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  expect(await screen.findByTestId('local-models-backend-rocm')).toHaveTextContent(
    'ROCm 6.4.1 · gfx1100 · 支持'
  )
  expect(screen.getByTestId('local-models-backend-vulkan')).toHaveTextContent(
    'Vulkan · AMD Radeon RX 7900 XTX (RADV NAVI31)'
  )
  const engine = within(screen.getByTestId('local-models-engine'))
  const detailsTrigger = engine.getByRole('button', { name: '检测详情' })
  expect(detailsTrigger).toHaveAttribute('aria-haspopup', 'dialog')
  expect(screen.queryByRole('dialog', { name: '检测详情' })).not.toBeInTheDocument()

  detailsTrigger.focus()
  await user.keyboard('{Enter}')
  const details = await screen.findByRole('dialog', { name: '检测详情' })
  expect(details).toHaveAttribute('data-testid', 'local-models-backend-details')
  expect(details).toHaveAttribute('aria-modal', 'true')
  expect(details).toBeVisible()
  expect(engine.queryByTestId('local-models-backend-detail-kfd')).not.toBeInTheDocument()
  expect(within(details).getByRole('button', { name: '关闭' })).toHaveFocus()
  expect(within(details).getByTestId('local-models-backend-detail-targets')).toHaveTextContent(
    'ROCm 10.0 构建支持：gfx908, gfx90a, gfx1030, gfx1100, gfx1101, gfx1201'
  )
  expect(within(details).getByTestId('local-models-backend-detail-kfd')).toHaveTextContent(
    '/dev/kfd：可访问'
  )
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog', { name: '检测详情' })).not.toBeInTheDocument()
  expect(detailsTrigger).toHaveFocus()

  await user.click(detailsTrigger)
  const reopenedDetails = await screen.findByRole('dialog', { name: '检测详情' })
  await user.click(within(reopenedDetails).getByRole('button', { name: '关闭' }))
  expect(screen.queryByRole('dialog', { name: '检测详情' })).not.toBeInTheDocument()
  expect(detailsTrigger).toHaveFocus()

  await user.click(screen.getByTestId('local-models-engine-actions'))
  const rocmItem = await screen.findByTestId('local-models-engine-install-rocm-10.0')
  expect(rocmItem).toHaveTextContent('ROCm 10.0（实验性 · 就绪 · 需要系统已安装 ROCm）')
  expect(screen.getByTestId('local-models-engine-install-vulkan')).toHaveTextContent(
    'Vulkan（推荐 · 需要系统 Vulkan 驱动）'
  )
})

test('unsupported gfx, missing runtime, kfd permission and a missing Vulkan loader are stated in words', async () => {
  const unsupported = {
    ...ROCM_READY,
    gfx: [{ name: 'gfx90c', marketingName: null, support: 'unsupported' as const }],
    support: 'unsupported' as const,
    reason: 'gfx-unsupported' as const,
  }
  const first = mockBridge(
    amdSnapshot(
      unsupported,
      { status: 'missing', loader: null, reason: 'loader-missing' },
      { state: 'not-ready', reason: 'rocm-gfx-unsupported', verified: false }
    )
  )
  cleanup = installLocalModelsBridge(first.bridge)
  const view = render(<LocalModelsSection serverId="local" target={localTarget} />)
  expect(await screen.findByTestId('local-models-backend-rocm')).toHaveTextContent(
    'ROCm 6.4.1 · gfx90c 不在此版本支持列表'
  )
  expect(screen.getByTestId('local-models-backend-vulkan')).toHaveTextContent(
    'Vulkan · 未检测到加载器（libvulkan.so.1）'
  )
  await userEvent.setup().click(screen.getByTestId('local-models-engine-actions'))
  expect(await screen.findByTestId('local-models-engine-install-rocm-10.0')).toHaveTextContent(
    'GPU 架构不在支持列表'
  )
  expect(screen.getByTestId('local-models-engine-install-vulkan')).toHaveTextContent(
    '未检测到 Vulkan 加载器'
  )
  view.unmount()
  cleanup?.()

  const missing = {
    ...ROCM_READY,
    status: 'missing' as const,
    version: null,
    source: null,
    hipMajor: null,
    root: null,
    gfx: [],
    gfxSource: null,
    support: 'unconfirmed' as const,
    reason: 'runtime-missing' as const,
  }
  const second = mockBridge(amdSnapshot(missing))
  cleanup = installLocalModelsBridge(second.bridge)
  const again = render(<LocalModelsSection serverId="local" target={localTarget} />)
  expect(await screen.findByTestId('local-models-backend-rocm')).toHaveTextContent(
    '未检测到 ROCm 运行时'
  )
  again.unmount()
  cleanup?.()

  const denied = { ...ROCM_READY, kfd: 'no-permission' as const, reason: 'no-permission' as const }
  const snapshot = amdSnapshot(denied)
  const third = mockBridge({
    ...snapshot,
    runtime: {
      ...snapshot.runtime,
      selectedBackend: 'rocm-10.0',
      warning: { code: 'rocm-no-permission', backend: 'rocm-10.0' },
    },
  })
  cleanup = installLocalModelsBridge(third.bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  expect(await screen.findByTestId('local-models-backend-rocm')).toHaveTextContent(
    'ROCm 6.4.1 · 当前用户无权访问 /dev/kfd（需要加入 render 和 video 组）'
  )
  expect(screen.getByTestId('local-models-engine-warning')).toHaveTextContent(
    '请把用户加入 render 和 video 组'
  )
})

test('hosts without an AMD GPU show only the Vulkan line', async () => {
  const { bridge } = mockBridge(
    localSnapshot({
      runtime: {
        ...localSnapshot().runtime,
        options: [
          ...localSnapshot().runtime.options,
          {
            backend: 'vulkan',
            label: 'Vulkan',
            assets: [],
            totalBytes: 1,
            recommended: false,
            experimental: false,
            requirement: null,
            gpuTargets: null,
            readiness: { state: 'ready', reason: null, verified: false },
          },
        ],
      },
    })
  )
  cleanup = installLocalModelsBridge(bridge)
  render(<LocalModelsSection serverId="local" target={localTarget} />)
  expect(await screen.findByTestId('local-models-backend-vulkan')).toHaveTextContent(
    'Vulkan · 已检测到加载器'
  )
  expect(screen.queryByTestId('local-models-backend-rocm')).not.toBeInTheDocument()
})
