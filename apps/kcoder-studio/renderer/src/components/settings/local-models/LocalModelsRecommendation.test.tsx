import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { GatewayServer } from '@/kcoder/gatewayRpc'
import type { LocalModelMemoryTopology, LocalModelPlan, LocalModelRecommendation, LocalModelView } from '@/kcoder/localModels'
import { readProviderSettings, readProviderTemplates } from '@/kcoder/providerSettings'
import { LocalModelsSection } from '../LocalModelsSection'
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
let cleanup: (() => void) | null = null

beforeEach(() => {
  vi.mocked(readProviderSettings).mockReset().mockResolvedValue(providerSettings())
  vi.mocked(readProviderTemplates).mockReset().mockResolvedValue({ templates: [], supportsAuthenticationPolicy: true })
})

afterEach(() => {
  cleanup?.()
  cleanup = null
})

function plan(overrides: Partial<LocalModelPlan>): LocalModelPlan {
  return { ...localModel().plan, ...overrides }
}

function topology(overrides: Partial<LocalModelMemoryTopology>): LocalModelMemoryTopology {
  return {
    kind: 'discrete',
    backend: 'cuda-12.4',
    gpuTotalBytes: 8 * GIB,
    gpuUsableBytes: 6 * GIB,
    ramTotalBytes: 32 * GIB,
    ramUsableBytes: 24 * GIB,
    memoryTotalBytes: null,
    confidence: 'known',
    notes: [],
    ...overrides,
  }
}

const moe: LocalModelView = localModel({
  id: 'qwen3.6-35b-a3b-q4_k_m',
  displayName: 'Qwen3.6 35B-A3B',
  architecture: 'moe',
  plan: plan({ badge: 'insufficient', placement: 'none', speed: null, gpuBytes: 0, ramBytes: 0, shortfallBytes: 14 * GIB }),
})
const small: LocalModelView = localModel({ plan: plan({ badge: 'recommended' }) })
const dense: LocalModelView = localModel({
  id: 'qwen3.8-27b-q4_k_m',
  displayName: 'Qwen3.8 27B',
  plan: plan({ badge: 'insufficient', placement: 'none', speed: null, gpuBytes: 0, ramBytes: 0, shortfallBytes: 15 * GIB }),
})

async function renderSection(models: LocalModelView[], recommendation: LocalModelRecommendation) {
  cleanup?.()
  const { bridge } = mockBridge(localSnapshot({ models, recommendation }))
  cleanup = installLocalModelsBridge(bridge)
  const view = render(<LocalModelsSection serverId="local" target={localTarget} />)
  await screen.findByTestId('local-models-table')
  return view
}

test('the discrete recommendation and capacity gaps use VRAM', async () => {
  await renderSection([small, moe, dense], { topology: topology({}), modelId: small.id, smallest: null })
  expect(screen.getByTestId('local-models-recommendation')).toHaveTextContent(
    '按 显存 8 GB 推荐：Qwen3.5 4B（全部放入显存，约 32K 上下文）'
  )
  const rows = within(screen.getByTestId('local-models-table')).getAllByTestId(/^local-models-row-/)
  expect(rows.map(row => row.getAttribute('data-testid'))).toEqual([
    `local-models-row-${small.id}`,
    `local-models-row-${moe.id}`,
    `local-models-row-${dense.id}`,
  ])
  expect(screen.getAllByText('推荐', { selector: '[data-badge]' })).toHaveLength(1)
  expect(screen.getByTestId(`local-models-badge-${small.id}`)).toHaveAttribute('data-badge', 'recommended')
  expect(screen.getByTestId(`local-models-badge-${moe.id}`)).toHaveAttribute('data-badge', 'insufficient')
  expect(screen.getByTestId(`local-models-badge-${dense.id}`)).toHaveAttribute('data-badge', 'insufficient')
  expect(screen.getByTestId(`local-models-fit-${moe.id}`)).toHaveTextContent('显存不足，还差约 14 GB')
  expect(screen.getByTestId(`local-models-fit-${dense.id}`)).toHaveTextContent('显存不足，还差约 15 GB')
})

test('unified, CPU, unknown VRAM and no-fit summaries say what they are based on', async () => {
  const unified = localModel({ plan: plan({ badge: 'recommended', speed: 'good' }) })
  const first = await renderSection([unified], {
    topology: topology({ kind: 'unified', backend: 'metal', gpuTotalBytes: 48 * GIB, memoryTotalBytes: 64 * GIB, ramTotalBytes: 64 * GIB, confidence: 'estimated', notes: ['metal-working-set'] }),
    modelId: unified.id,
    smallest: null,
  })
  const summary = screen.getByTestId('local-models-recommendation')
  expect(summary).toHaveTextContent('按 统一内存 64 GB 推荐：Qwen3.5 4B（全部放入统一内存，约 32K 上下文）')
  expect(summary).toHaveTextContent('估算 · 根据硬件估算')
  expect(screen.getByTestId('local-models-memory')).toHaveTextContent('统一内存')
  first.unmount()

  const runnableCpu = localModel({ plan: plan({ badge: 'slow', placement: 'cpu', speed: 'slow', gpuBytes: 0 }) })
  const second = await renderSection([runnableCpu], {
    topology: topology({ kind: 'discrete', gpuTotalBytes: null, gpuUsableBytes: null, confidence: 'unknown', notes: ['vram-unknown'] }),
    modelId: null,
    smallest: null,
  })
  expect(screen.getByTestId('local-models-recommendation')).toHaveTextContent('GPU 可用内存未确认，暂无推荐模型。')
  second.unmount()

  const third = await renderSection([runnableCpu], {
    topology: topology({ kind: 'cpu', backend: 'cpu', gpuTotalBytes: null, gpuUsableBytes: null }),
    modelId: null,
    smallest: null,
  })
  expect(screen.getByTestId('local-models-memory')).toHaveTextContent('系统内存')
  expect(screen.getByTestId('local-models-recommendation')).toHaveTextContent('当前使用 CPU 推理')
  expect(screen.queryByText('推荐', { selector: '[data-badge]' })).not.toBeInTheDocument()
  third.unmount()

  await renderSection([localModel({ plan: plan({ badge: 'insufficient', placement: 'none', speed: null, shortfallBytes: 2 * GIB }) })], {
    topology: topology({ kind: 'cpu', backend: 'cpu', gpuTotalBytes: null, gpuUsableBytes: null, ramTotalBytes: 4 * GIB, ramUsableBytes: 0 }),
    modelId: null,
    smallest: { modelId: 'Qwen3.5-4B-Q4_K_M', shortfallBytes: 2 * GIB },
  })
  expect(screen.getByTestId('local-models-recommendation')).toHaveTextContent(
    '按 内存 4 GB，目录中的模型都放不下（最小的 Qwen3.5 4B 还差约 2 GB）。可以导入更小的 GGUF 模型。'
  )
})

test('details label a full fit with unified memory and the estimated MoE speed', async () => {
  const fullMoe = { ...moe, plan: plan({ badge: 'runnable', placement: 'full-gpu', speed: 'fast', gpuBytes: 14 * GIB,
    gpuLayers: 'all', ramBytes: 0, nCpuMoe: null }) }
  await renderSection([fullMoe], {
    topology: topology({ kind: 'unified', memoryTotalBytes: 32 * GIB }), modelId: null, smallest: null,
  })
  expect(screen.getByTestId('local-models-recommendation')).toHaveTextContent('暂无能完整放入的推荐模型')
  fireEvent.click(screen.getByTestId(`local-models-actions-${moe.id}`))
  fireEvent.click(await screen.findByTestId(`local-models-menu-details-${moe.id}`), { detail: 0 })
  const facts = await screen.findByTestId(`local-models-plan-${moe.id}`)
  await waitFor(() => expect(facts).toHaveTextContent('运行方案（估算）'))
  expect(facts).toHaveTextContent('预计统一内存占用14 GB')
  expect(facts).toHaveTextContent('速度快')
  expect(facts).toHaveTextContent('GPU 层数（-ngl）全部')
  expect(facts).toHaveTextContent('可信度较高')
  expect(facts).toHaveTextContent('已从 GGUF 头读取')
})
