import { Info } from 'lucide-react'
import { DisclosureSection } from '@/components/ui/disclosure-section'
import type {
  LocalModelHostFacts,
  LocalModelRocmFacts,
  LocalModelRuntimeOption,
  LocalModelRuntimeState,
} from '@/kcoder/localModels'
import type { LocalModelsText } from './localModelsFormat'

// CUDA, ROCm/HIP and Vulkan availability hints from the desktop hardware probe. They label
// the inference engine row; they never block installing or selecting a runtime, and
// after install the runtime's `--list-devices` result is authoritative.

const ROCM_SOURCE: Record<NonNullable<LocalModelRocmFacts['source']>, string> = {
  'version-file': '.info/version',
  library: 'libamdhip64.so',
  rocminfo: 'rocminfo',
  'driver-dll': 'amdhip64*.dll',
  'hip-sdk': 'HIP_PATH',
}
const GFX_SOURCE: Record<NonNullable<LocalModelRocmFacts['gfxSource']>, string> = {
  'kfd-topology': 'KFD topology',
  rocminfo: 'rocminfo',
  hipinfo: 'hipInfo',
}

function rocmOption(runtime: LocalModelRuntimeState): LocalModelRuntimeOption | null {
  return runtime.options.find(option => option.backend.startsWith('rocm-')) ?? null
}

function hasAmdGpu(host: LocalModelHostFacts): boolean {
  return host.gpus.some(gpu => gpu.vendor === 'amd') || (host.rocm?.gfx.length ?? 0) > 0
}

function cudaSummary(host: LocalModelHostFacts, runtime: LocalModelRuntimeState, text: LocalModelsText): string | null {
  if (!host.gpus.some(gpu => gpu.vendor === 'nvidia') || !runtime.options.some(option => option.backend.startsWith('cuda-')))
    return null
  const version = host.nvidia?.maxCudaVersion
  return version ? text.l('backend.cuda.detected', { version }) : text.l('backend.cuda.unconfirmed')
}

function rocmLabel(rocm: LocalModelRocmFacts, text: LocalModelsText): string {
  if (rocm.version) return text.l('backend.rocmLabel', { version: rocm.version })
  if (rocm.hipMajor !== null && rocm.source === 'driver-dll')
    return text.l('backend.hipDriverLabel', { major: rocm.hipMajor })
  return 'ROCm'
}

/** One-line ROCm summary, e.g. "ROCm 6.4.1 · gfx1100 · supported"; null when ROCm does not apply. */
function rocmSummary(
  host: LocalModelHostFacts,
  runtime: LocalModelRuntimeState,
  text: LocalModelsText
): string | null {
  const rocm = host.rocm
  if (!rocm || !rocmOption(runtime) || rocm.status === 'not-applicable' || !hasAmdGpu(host))
    return null
  const label = rocmLabel(rocm, text)
  const gfxNames = (filter: (support: string) => boolean) =>
    rocm.gfx
      .filter(item => filter(item.support))
      .map(item => item.name)
      .join(', ')
  if (rocm.reason === null || rocm.reason === 'no-amd-gpu' || rocm.reason === 'not-applicable') {
    if (rocm.gfx.length === 0) return null
    const key = rocm.support === 'partial' ? 'partial' : 'supported'
    return text.l(`backend.rocm.${key}`, { label, gfx: gfxNames(() => true) })
  }
  if (rocm.reason === 'gfx-unsupported')
    return text.l('backend.rocm.gfx-unsupported', {
      label,
      gfx: gfxNames(support => support === 'unsupported'),
    })
  return text.l(`backend.rocm.${rocm.reason}`, { label })
}

/** One-line Vulkan summary; null on macOS (Metal) or without a Vulkan option. */
function vulkanSummary(
  host: LocalModelHostFacts,
  runtime: LocalModelRuntimeState,
  text: LocalModelsText
): string | null {
  const vulkan = host.vulkan
  if (
    !vulkan ||
    vulkan.status === 'not-applicable' ||
    !runtime.options.some(option => option.backend === 'vulkan')
  )
    return null
  if (vulkan.status === 'missing')
    return text.l('backend.vulkan.loader-missing', {
      file: host.platform === 'win32' ? 'vulkan-1.dll' : 'libvulkan.so.1',
    })
  if (vulkan.reason === 'no-gpu-device') return text.l('backend.vulkan.no-gpu-device')
  const devices = (vulkan.devices ?? [])
    .filter(device => device.type !== 'cpu')
    .map(device => device.name)
  return devices.length > 0
    ? text.l('backend.vulkan.devices', { devices: devices.join(', ') })
    : text.l('backend.vulkan.detected')
}

function kfdText(rocm: LocalModelRocmFacts, text: LocalModelsText): string | null {
  return rocm.kfd ? text.l(`backend.detail.kfd.${rocm.kfd}`) : null
}

function DetailLine({ children, testId }: { children: string; testId?: string }) {
  return (
    <li className="break-words" data-testid={testId}>
      {children}
    </li>
  )
}

/** Probe diagnostics (sources, paths, compiled gfx targets), revealed on request. */
function BackendDetails({
  host,
  runtime,
  text,
}: {
  host: LocalModelHostFacts
  runtime: LocalModelRuntimeState
  text: LocalModelsText
}) {
  const rocm = host.rocm
  const vulkan = host.vulkan
  const option = rocmOption(runtime)
  const lines: Array<{ key: string; value: string }> = []
  if (host.nvidia?.driverVersion) {
    lines.push({ key: 'cuda-driver', value: text.l('backend.detail.cudaDriver', { version: host.nvidia.driverVersion }) })
  }
  if (rocm && rocm.status !== 'not-applicable' && option) {
    lines.push({
      key: 'rocm-source',
      value: text.l('backend.detail.rocmSource', {
        source: rocm.source ? ROCM_SOURCE[rocm.source] : text.l('host.unknown'),
        root: rocm.root ?? '—',
      }),
    })
    if (rocm.hipMajor !== null)
      lines.push({ key: 'hip', value: text.l('backend.detail.hipMajor', { major: rocm.hipMajor }) })
    const kfd = kfdText(rocm, text)
    if (kfd) lines.push({ key: 'kfd', value: kfd })
    if (rocm.gfx.length > 0)
      lines.push({
        key: 'gfx',
        value: text.l('backend.detail.gfx', {
          gfx: rocm.gfx
            .map(item =>
              [item.name, item.marketingName, text.l(`backend.detail.support.${item.support}`)]
                .filter(Boolean)
                .join(' · ')
            )
            .join('; '),
          source: rocm.gfxSource ? GFX_SOURCE[rocm.gfxSource] : '—',
        }),
      })
    if (option.gpuTargets?.length)
      lines.push({
        key: 'targets',
        value: text.l('backend.detail.targets', {
          backend: option.label,
          targets: option.gpuTargets.join(', '),
        }),
      })
  }
  if (vulkan && vulkan.status !== 'not-applicable') {
    lines.push({
      key: 'vulkan-loader',
      value: text.l('backend.detail.vulkanLoader', { loader: vulkan.loader ?? '—' }),
    })
    if (vulkan.icds.length > 0)
      lines.push({
        key: 'icd',
        value: text.l('backend.detail.vulkanIcds', { icds: vulkan.icds.join(', ') }),
      })
    if (vulkan.devices?.length)
      lines.push({
        key: 'vulkan-devices',
        value: text.l('backend.detail.vulkanDevices', {
          devices: vulkan.devices
            .map(device => [device.name, device.driver].filter(Boolean).join(' · '))
            .join('; '),
        }),
      })
  }
  if (lines.length === 0) return null
  return (
    <DisclosureSection testId="local-models-backend-details" title={text.l('backend.details')} icon={<Info />} tone="neutral">
      <ul className="space-y-1 border-t border-border/60 pt-3 text-xs text-text-secondary">
        {lines.map(line => (
          <DetailLine key={line.key} testId={`local-models-backend-detail-${line.key}`}>
            {line.value}
          </DetailLine>
        ))}
        <DetailLine>{text.l('backend.detail.hintOnly')}</DetailLine>
      </ul>
    </DisclosureSection>
  )
}

/** ROCm and Vulkan lines under the inference engine summary. */
export function BackendFacts({
  host,
  runtime,
  text,
}: {
  host: LocalModelHostFacts | null
  runtime: LocalModelRuntimeState
  text: LocalModelsText
}) {
  if (!host) return null
  const cuda = cudaSummary(host, runtime, text)
  const rocm = rocmSummary(host, runtime, text)
  const vulkan = vulkanSummary(host, runtime, text)
  if (!cuda && !rocm && !vulkan) return null
  return (
    <div
      className="space-y-0.5 text-xs text-text-secondary"
      data-testid="local-models-backend-facts"
    >
      {cuda ? <p className="break-words" data-testid="local-models-backend-cuda">{cuda}</p> : null}
      {rocm ? (
        <p className="break-words" data-testid="local-models-backend-rocm">
          {rocm}
        </p>
      ) : null}
      {vulkan ? (
        <p className="break-words" data-testid="local-models-backend-vulkan">
          {vulkan}
        </p>
      ) : null}
      <BackendDetails host={host} runtime={runtime} text={text} />
    </div>
  )
}
