// Typed IPC contract between the Electron main-process LocalModelManager and the
// renderer. The main process is authoritative for host facts, runtimes, downloads,
// files and processes; the target Provider declaration (`kcoder-local`) remains
// owned by the target settings and is written by the renderer through the normal
// `runtime.providers.*` RPCs.
//
// Channels: `kcoder:local-models:<method>` (suffixed with `:<windowScope>` for
// additional windows). Every method takes at most one plain-object argument with
// exactly the documented keys. Failures reject with an Error whose message starts
// with a `LocalModelErrorCode`; renderers extract it with /LOCAL_MODEL_[A-Z0-9_]+/.

export type LocalModelErrorCode =
  | 'LOCAL_MODEL_INVALID_REQUEST'
  | 'LOCAL_MODEL_LOCAL_TARGET_REQUIRED'
  | 'LOCAL_MODEL_UNSUPPORTED_PLATFORM'
  | 'LOCAL_MODEL_BUSY'
  | 'LOCAL_MODEL_NOT_FOUND'
  | 'LOCAL_MODEL_TOKEN_EXPIRED'
  | 'LOCAL_MODEL_REVISION_CONFLICT'
  | 'LOCAL_MODEL_DISK_SPACE'
  | 'LOCAL_MODEL_CHECKSUM_MISMATCH'
  | 'LOCAL_MODEL_SOURCE_UNAVAILABLE'
  | 'LOCAL_MODEL_SOURCE_CHANGED'
  | 'LOCAL_MODEL_SOURCE_UNAUTHORIZED'
  | 'LOCAL_MODEL_MARKET_FILE_CONFLICT'
  | 'LOCAL_MODEL_URL_UNSUPPORTED'
  | 'LOCAL_MODEL_NOT_GGUF'
  | 'LOCAL_MODEL_PATH_TOO_LONG'
  | 'LOCAL_MODEL_PATH_UNSAFE'
  | 'LOCAL_MODEL_FOLDER_NOT_FOUND'
  | 'LOCAL_MODEL_FOLDER_OPEN_FAILED'
  | 'LOCAL_MODEL_DIRECTORY_OVERLAP'
  | 'LOCAL_MODEL_DIRECTORY_LOCKED'
  | 'LOCAL_MODEL_DIRECTORY_UNWRITABLE'
  | 'LOCAL_MODEL_RUNTIME_MISSING'
  | 'LOCAL_MODEL_RUNTIME_CORRUPT'
  | 'LOCAL_MODEL_RUNTIME_IN_USE'
  | 'LOCAL_MODEL_RUNTIME_INSTALL_FAILED'
  | 'LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE'
  | 'LOCAL_MODEL_RUNTIME_BACKEND_MISMATCH'
  | 'LOCAL_MODEL_RUNTIME_NO_DEVICES'
  | 'LOCAL_MODEL_FILE_CHANGED'
  | 'LOCAL_MODEL_FILE_MISSING'
  | 'LOCAL_MODEL_GPU_OOM'
  | 'LOCAL_MODEL_RAM_OOM'
  | 'LOCAL_MODEL_MISSING_LIBRARY'
  | 'LOCAL_MODEL_DRIVER_TOO_OLD'
  | 'LOCAL_MODEL_UNSUPPORTED_ARCHITECTURE'
  | 'LOCAL_MODEL_MTP_UNAVAILABLE'
  | 'LOCAL_MODEL_SPECULATIVE_UNAVAILABLE'
  | 'LOCAL_MODEL_LOAD_TIMEOUT'
  | 'LOCAL_MODEL_CRASHED'
  | 'LOCAL_MODEL_CRASH_LOOP'
  | 'LOCAL_MODEL_CONTEXT_MISMATCH'
  | 'LOCAL_MODEL_START_FAILED'
  | 'LOCAL_MODEL_ENDPOINT_UNAVAILABLE'
  | 'LOCAL_MODEL_REGISTRATION_CONFLICT'
  | 'LOCAL_MODEL_SUPERVISOR_UNAVAILABLE'
  | 'LOCAL_MODEL_STOP_UNCONFIRMED'
  | 'LOCAL_MODEL_MEDIA_URL_REJECTED'

export interface LocalModelError {
  code: LocalModelErrorCode
  /** Bounded, redacted, non-localized detail (e.g. a classified library name or log line). */
  detail?: string | null
  /** Recovery hint the UI maps to an action. */
  action?: 'retry' | 'redownload' | 'reinstall-runtime' | 'relocate' | 'verify' | 'choose-directory' | 'free-space' | 'view-log' | null
}

export type LocalModelBackend =
  | 'cpu'
  | 'vulkan'
  | 'cuda-12.4'
  | 'cuda-13.5'
  | 'cuda-12.8'
  | 'rocm-10.0'
  | 'metal'

/** known: measured authority; estimated: heuristic or shared memory; unknown: not detected. */
export type LocalModelConfidence = 'known' | 'estimated' | 'unknown'

export interface LocalModelGpu {
  name: string
  vendor: 'nvidia' | 'amd' | 'intel' | 'apple' | 'other'
  integrated: boolean | null
  /** Dedicated memory in bytes; null means unknown (never zero for unknown). */
  vramBytes: number | null
  freeBytes: number | null
  confidence: LocalModelConfidence
  source: 'nvidia-smi' | 'registry' | 'sysfs' | 'list-devices' | 'unified-memory' | 'gpu-info'
  /** AMD on Linux: GTT size (`mem_info_gtt_total`), the system RAM an APU/iGPU may map; absent when not read. */
  sharedBytes?: number | null
}

/** Support of one gfx target by the pinned ROCm build (manifest `gpuTargets`). */
export type LocalModelGfxSupport = 'supported' | 'unsupported' | 'unconfirmed'

/**
 * ROCm/HIP availability hints (design §8.1). Hints only: they label the runtime
 * picker and never authorize or block a launch; after install `--list-devices` wins.
 */
export interface LocalModelRocmFacts {
  /** detected: a ROCm/HIP runtime was found; missing: none; not-applicable: macOS. */
  status: 'detected' | 'missing' | 'not-applicable'
  /** Linux `.info/version` or `amd-smi version` (e.g. "6.4.1"); Windows HIP SDK directory version. */
  version: string | null
  source: 'version-file' | 'library' | 'rocminfo' | 'driver-dll' | 'hip-sdk' | null
  /** HIP runtime major from `libamdhip64.so.N` (Linux) or the driver's `amdhip64_N.dll` (Windows). */
  hipMajor: number | null
  /** ROCm root (Linux) or validated HIP_PATH (Windows); diagnostics only. */
  root: string | null
  /** Linux `/dev/kfd` read/write access; null on Windows and macOS. */
  kfd: 'ok' | 'missing' | 'no-permission' | null
  gfx: Array<{ name: string; marketingName: string | null; support: LocalModelGfxSupport }>
  gfxSource: 'kfd-topology' | 'rocminfo' | 'hipinfo' | null
  /** partial: some detected targets are supported, others are not. */
  support: 'supported' | 'partial' | 'unsupported' | 'unconfirmed'
  /** First blocking reason; null when the hints look ready. */
  reason:
    | null
    | 'not-applicable'
    | 'no-amd-gpu'
    | 'runtime-missing'
    | 'kfd-missing'
    | 'no-permission'
    | 'gfx-unsupported'
    | 'gfx-unconfirmed'
}

/** Vulkan loader hints; macOS reports not-applicable (Metal). */
export interface LocalModelVulkanFacts {
  status: 'detected' | 'missing' | 'not-applicable'
  /** Absolute path of the loader that was found (`libvulkan.so.1` / `vulkan-1.dll`). */
  loader: string | null
  /** Linux ICD manifest file names under /usr/share/vulkan/icd.d and /etc/vulkan/icd.d. */
  icds: string[]
  /** `vulkaninfo --summary` devices; null when vulkaninfo is unavailable. */
  devices: Array<{
    name: string
    type: 'discrete' | 'integrated' | 'virtual' | 'cpu' | 'other'
    driver: string | null
    apiVersion: string | null
  }> | null
  reason: null | 'not-applicable' | 'loader-missing' | 'no-gpu-device'
}

export interface LocalModelHostFacts {
  platform: 'win32' | 'linux' | 'darwin'
  arch: string
  /** e.g. "Windows 11", "Ubuntu 24.04", "macOS 15.7". */
  osLabel: string
  /** Operating system CPU inventory. Older snapshots may omit it. */
  cpu?: { model: string | null; logicalProcessors: number } | null
  memory: { totalBytes: number | null; availableBytes: number | null; confidence: LocalModelConfidence }
  /** Physical memory architecture, independent of the selected inference engine. */
  memoryArchitecture?: LocalModelTopologyKind
  /** Physical shared pool including any memory reserved for the integrated GPU. */
  unifiedMemoryTotalBytes?: number | null
  gpus: LocalModelGpu[]
  nvidia: { driverVersion: string | null; maxCudaVersion: string | null } | null
  rocm: LocalModelRocmFacts
  vulkan: LocalModelVulkanFacts
  probedAt: string
}

export type LocalModelReadinessReason =
  | 'host-unknown'
  | 'no-devices'
  | 'cuda-no-nvidia-gpu'
  | 'cuda-version-unconfirmed'
  | 'cuda-driver-too-old'
  | 'rocm-no-amd-gpu'
  | 'rocm-runtime-missing'
  | 'rocm-kfd-missing'
  | 'rocm-no-permission'
  | 'rocm-gfx-unsupported'
  | 'rocm-gfx-unconfirmed'
  | 'rocm-gfx-partial'
  | 'vulkan-loader-missing'
  | 'vulkan-no-gpu-device'

/**
 * Readiness hint of a CUDA, ROCm or Vulkan option. `verified` is true when it comes from
 * the installed runtime's `--list-devices` result instead of host probing. A
 * not-ready option stays installable and selectable.
 */
export interface LocalModelRuntimeReadiness {
  state: 'ready' | 'not-ready' | 'unconfirmed'
  /** Set for not-ready/unconfirmed, and for ready with a caveat (rocm-gfx-partial). */
  reason: LocalModelReadinessReason | null
  verified: boolean
}

export interface LocalModelRuntimeOption {
  backend: LocalModelBackend
  build?: string
  /** e.g. "CUDA 12.4". */
  label: string
  assets: Array<{ name: string; size: number }>
  totalBytes: number
  recommended: boolean
  experimental: boolean
  /** Short non-localized requirement key the UI localizes, e.g. "system-rocm", "system-cuda-12.8". */
  requirement: string | null
  /** ROCm only: gfx targets the pinned build was compiled for; null otherwise. */
  gpuTargets: string[] | null
  /** CUDA, ROCm and Vulkan only; null for other backends. */
  readiness: LocalModelRuntimeReadiness | null
}

export interface LocalModelRuntimeInstall {
  backend: LocalModelBackend
  build: string
  selectable?: boolean
  /** Absolute directory chosen by the main process. */
  directory: string
  bytes: number
  installedAt: string
  /** `corrupt` is reported by the last launch/install verification; reads never re-hash. */
  state: 'ready' | 'corrupt' | 'missing'
  devices: Array<{ name: string; description: string; totalBytes: number | null; freeBytes: number | null }> | null
}

export interface LocalModelRuntimeUpdate {
  backend: LocalModelBackend
  build: string
  semver: string
  available: boolean
  totalBytes: number
}

export interface LocalModelRuntimeState {
  build: string
  semver: string
  update?: LocalModelRuntimeUpdate | null
  options: LocalModelRuntimeOption[]
  selectedBackend: LocalModelBackend | null
  recommendedBackend: LocalModelBackend | null
  installs: LocalModelRuntimeInstall[]
  activity: null | {
    backend: LocalModelBackend
    phase: 'downloading' | 'verifying' | 'extracting' | 'probing'
    receivedBytes: number
    totalBytes: number
    bytesPerSecond: number | null
    /** Download host actually used, e.g. "github.com" or a configured mirror host. */
    source: string | null
  }
  warning: null | {
    code:
      | 'gpu-unused'
      | 'vendor-mismatch'
      | 'no-devices'
      | 'rocm-runtime-missing'
      | 'rocm-kfd-missing'
      | 'rocm-no-permission'
      | 'rocm-gfx-unsupported'
      | 'vulkan-loader-missing'
    backend: LocalModelBackend
  }
  error: LocalModelError | null
}

export interface LocalModelSettingsView {
  revision: number
  modelsDirectory: {
    path: string
    origin: 'default' | 'default-pinned' | 'user'
    /** True when a pinned/user directory no longer lies under the current cache root default. */
    outsideDefault: boolean
    writable: boolean | null
    freeBytes: number | null
    /** Sum of registered owned file sizes; never a directory walk. */
    usedBytes: number
    pathTooLong: boolean
    /** Another KCoder instance holds `.kcoder-models.lock`; the card is read-only. */
    locked: boolean
    /** Old-location residue left by a previous move, pending explicit deletion. */
    residue: null | { path: string; bytes: number }
  }
  runtimeCacheBytes: number
  downloadSource: 'auto' | 'huggingface' | 'modelscope'
  /** 0 disables idle unloading. */
  idleUnloadMinutes: 0 | 5 | 15 | 30 | 60
  maxLoadedModels: 1
  /**
   * Optional runtime mirror base URLs tried before the GitHub release base. Each is an
   * https URL without credentials/query/fragment; the asset URL is `${base}/${build}/${asset}`.
   * Archives are sha256-pinned, so any mirror is integrity-safe.
   */
  runtimeMirrors: string[]
}

export interface LocalModelCapabilities {
  text: boolean
  tools: boolean
  vision: boolean
  reasoning: boolean
  structured_output: boolean
}

export type LocalModelStatus =
  | 'not-downloaded'
  | 'waiting-runtime'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'downloaded'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'failed'
  | 'file-changed'
  | 'missing'

export type LocalModelFitLevel = 'full' | 'partial' | 'cpu' | 'unlikely' | 'unknown'

export interface LocalModelFit {
  level: LocalModelFitLevel
  memoryKind?: LocalModelTopologyKind | null
  /** low when any input is estimated or unknown. */
  confidence: 'high' | 'low'
  ram: { requiredBytes: number; actualBytes: number | null; met: boolean | null }
  vram: { requiredBytes: number; actualBytes: number | null; met: boolean | null }
  disk: { requiredBytes: number; actualBytes: number | null; met: boolean | null }
}

/** Host memory topology used for placement plans (design §8.4). */
export type LocalModelTopologyKind = 'discrete' | 'unified' | 'cpu'

/**
 * full-gpu: weights + KV in GPU memory; moe-offload: non-expert weights + KV on the GPU,
 * experts of the first `nCpuMoe` blocks in RAM; layer-offload: `gpuLayers` layers on the
 * GPU; cpu: system RAM only; none: neither memory can hold it.
 */
export type LocalModelPlacement = 'full-gpu' | 'moe-offload' | 'layer-offload' | 'cpu' | 'none'

/** Coarse, uncalibrated speed label of a placement; never a tokens/s figure. */
export type LocalModelSpeedClass = 'fast' | 'good' | 'slow' | 'very-slow'

/** At most one catalog row fitting entirely in GPU-accessible memory is recommended. */
export type LocalModelPlanBadge = 'recommended' | 'runnable' | 'slow' | 'insufficient' | 'unknown'

/** Estimated fit in the selected device's memory and its corresponding launch defaults. */
export interface LocalModelPlan {
  badge: LocalModelPlanBadge
  placement: LocalModelPlacement
  speed: LocalModelSpeedClass | null
  /** Planned context: the registered value for downloaded models, else the largest that fits (≤ catalog default). */
  contextTokens: number | null
  /** Estimated GPU memory (weights + mmproj + KV on the GPU), excluding the reserve. */
  gpuBytes: number
  /** Estimated system RAM for CPU-resident weights and KV. */
  ramBytes: number
  gpuLayers: 'auto' | 'all' | number
  nCpuMoe: number | null
  /** none: additional memory needed for the smallest planned context; null when unknown. */
  shortfallBytes: number | null
  confidence: LocalModelConfidence
  /** measured: GGUF header/tensor table (catalog or import); estimated: size heuristics. */
  layoutSource: 'measured' | 'estimated'
}

export interface LocalModelMemoryTopology {
  kind: LocalModelTopologyKind
  /** Backend the plans are made for (selected, else recommended). */
  backend: LocalModelBackend | null
  /** Discrete: summed VRAM; unified: GPU-usable limit (Metal working set, carve-out + GTT/shared). */
  gpuTotalBytes: number | null
  gpuUsableBytes: number | null
  ramTotalBytes: number | null
  /** Planning budget: total − max(4 GiB, 25%). */
  ramUsableBytes: number | null
  /** Unified only: shared pool size shown to the user (RAM total + carve-out). */
  memoryTotalBytes: number | null
  confidence: LocalModelConfidence
  notes: Array<'cpu-backend' | 'vram-unknown' | 'vram-free' | 'metal-working-set' | 'gtt' | 'shared-estimate'>
}

export interface LocalModelRecommendation {
  topology: LocalModelMemoryTopology
  /** The fully fitting catalog row badged `recommended`, if any. */
  modelId: string | null
  /** When nothing fits: the smallest catalog entry and its memory shortfall. */
  smallest: null | { modelId: string; shortfallBytes: number | null }
}

export interface LocalModelFileView {
  role: 'model' | 'mmproj'
  name: string
  size: number
  /** Absolute path for downloaded/imported files; absent when not on disk. */
  path: string | null
  present: boolean
}

export type LocalModelSpeculativeDecoding = 'none' | 'ngram-simple' | 'draft-mtp'

export interface LocalModelLaunchOptions {
  threads: number | null
  gpuLayers: 'auto' | 'all' | number | null
  fit: 'on' | 'off' | null
  nCpuMoe: number | null
  flashAttn: 'auto' | 'on' | 'off' | null
  /** When missing, use ordinary decoding. */
  speculativeDecoding?: LocalModelSpeculativeDecoding
}

export interface LocalModelView {
  /** Provider model id, case-preserving, `[A-Za-z0-9._-]{1,96}`; also the llama-server alias. */
  id: string
  source: 'catalog' | 'custom' | 'imported'
  catalogId: string | null
  displayName: string
  description: { 'zh-CN': string; en: string } | null
  license: string | null
  architecture: 'dense' | 'moe' | null
  quantization: string | null
  /** Repository or origin label for display, e.g. "ggml-org/Qwen3.6-35B-A3B-GGUF". */
  origin: string | null
  ownership: 'owned' | 'referenced' | null
  files: LocalModelFileView[]
  totalBytes: number
  requirements: { minRamGiB: number; recommendedVramGiB: number; minDiskGiB: number } | null
  fit: LocalModelFit
  plan: LocalModelPlan
  capabilities: LocalModelCapabilities
  /** Tool support declared by the catalog, independent of the installed model's toggle. */
  catalogSupportsTools?: boolean
  /** False until a real-model acceptance record exists for tool calling. */
  toolsVerified: boolean
  /** Agent use is discouraged below 16384 context tokens. */
  agentSuitable: boolean
  contextTokens: number
  automaticContext?: boolean
  launchOptions?: LocalModelLaunchOptions
  /** Conservative full-accelerator fit computed without changing a saved context. */
  suggestedContextTokens?: number | null
  maxOutputTokens: number
  status: LocalModelStatus
  download: null | {
    downloadId: string
    receivedBytes: number
    totalBytes: number
    bytesPerSecond: number | null
    source: 'huggingface' | 'modelscope' | null
    phase: 'probing' | 'downloading' | 'paused' | 'verifying' | 'waiting-runtime'
  }
  run: null | {
    backend: LocalModelBackend
    contextTokens: number
    startedAt: string | null
    /** Set by the process owner after checking the live server during startup. */
    speculativeDecoding?: LocalModelSpeculativeDecoding
    /** Milliseconds since load began while starting. */
    loadingSinceMs: number | null
    inFlight: number
  }
  error: LocalModelError | null
  /** Main-process record of what this feature registered; the renderer reconciles with target settings. */
  registration: { recorded: boolean; endpoint: string | null; recordedAt: string | null }
}

export interface LocalModelEndpointView {
  providerId: 'kcoder-local'
  /** `http://127.0.0.1:<port>/v1`; null while not listening. */
  url: string | null
  port: number | null
  state: 'starting' | 'listening' | 'failed'
  error: LocalModelError | null
}

export interface LocalModelsSnapshot {
  version: 1
  seq: number
  catalogVersion: string
  supported: boolean
  unsupportedReason: null | 'platform' | 'arch'
  host: LocalModelHostFacts | null
  /** Hardware-based recommendation over the catalog; null while host facts are unknown or unsupported. */
  recommendation: LocalModelRecommendation | null
  runtime: LocalModelRuntimeState
  settings: LocalModelSettingsView
  endpoint: LocalModelEndpointView
  models: LocalModelView[]
}

/** Pushed on `kcoder:local-models:event`. A seq gap means the renderer must re-read the snapshot. */
export type LocalModelsEvent =
  | { seq: number; kind: 'model'; model: LocalModelView }
  | { seq: number; kind: 'model-removed'; modelId: string }
  | { seq: number; kind: 'runtime'; runtime: LocalModelRuntimeState }
  | { seq: number; kind: 'settings'; settings: LocalModelSettingsView }
  | { seq: number; kind: 'host'; host: LocalModelHostFacts }
  | { seq: number; kind: 'endpoint'; endpoint: LocalModelEndpointView }
  | { seq: number; kind: 'invalidate' }

/** All mutating requests name the renderer's selected target; the host re-verifies it is local. */
export interface LocalTargetRequest { serverId: string }

export interface LocalModelDownloadPreview {
  token: string
  modelId: string
  directory: string
  freeBytes: number | null
  requiredBytes: number
  /** True when no model has been downloaded/imported yet (directory is pinned on confirm). */
  firstDownload: boolean
  fit: LocalModelFit
  /** Renderer must show a confirmation (Q3) when false. */
  requirementsMet: boolean
  pathTooLong: boolean
  runtimeNeeded: null | { backend: LocalModelBackend; totalBytes: number }
}

export interface LocalModelCustomCandidate {
  name: string
  size: number
  sha256: string
  /** Suggested role; mmproj files are only attachable, never standalone models. */
  role: 'model' | 'mmproj' | 'auxiliary'
  /** Shards of the same model are grouped under the first shard name. */
  shards: number
}

export interface LocalModelCustomResolution {
  token: string
  source: 'huggingface' | 'modelscope'
  repo: string
  /** Pinned commit for Hugging Face, branch for ModelScope (sha256 still binds bytes). */
  revision: string
  license: string | null
  candidates: LocalModelCustomCandidate[]
  /** Set when the URL named one file. */
  selected: string | null
}

export interface LocalModelMarketEntry {
  repo: string
  downloads: number | null
}

export interface LocalModelMarketPage {
  source: 'huggingface' | 'hf-mirror'
  entries: LocalModelMarketEntry[]
  /** Opaque continuation for the same search, held by the desktop host. */
  nextToken: string | null
}

export type LocalModelMarketPreparation =
  | { kind: 'preview'; model: LocalModelView; preview: LocalModelDownloadPreview }
  | { kind: 'installed' | 'downloading'; model: LocalModelView }

export interface LocalModelImportPreview {
  token: string
  path: string
  size: number
  suggestedId: string
  metadata: {
    architecture: string | null
    contextLength: number | null
    suggestedContextTokens?: number | null
    hasChatTemplate: boolean
    toolsSuggested: boolean
    visionCapable: boolean
  }
  mmproj: null | { path: string; size: number }
}

export interface LocalModelDeletePreview {
  token: string
  modelId: string
  ownership: 'owned' | 'referenced' | null
  /** Files that will be removed from disk (empty for referenced imports). */
  files: Array<{ path: string; size: number }>
  totalBytes: number
  running: boolean
}

export interface LocalModelDirectoryPreview {
  token: string
  mode: 'move' | 'repoint'
  from: string
  to: string
  freeBytes: number | null
  requiredBytes: number
  pathTooLong: boolean
  /** move: files to copy; repoint: files matched by relative path + size. */
  matched: Array<{ modelId: string; name: string; size: number }>
  missing: Array<{ modelId: string; name: string }>
  conflicts: Array<{ name: string }>
}

export interface LocalModelDiagnostics {
  modelId: string
  launchArgs: string[] | null
  logTail: string[]
  draftAcceptance?: { accepted: number; generated: number } | null
  devices: LocalModelRuntimeInstall['devices']
  lastExit: null | { code: number | null; signal: string | null; at: string }
}

export interface LocalModelsBridge {
  snapshot(): Promise<LocalModelsSnapshot>
  /** Starts event delivery to this window; returns an unsubscribe function. */
  subscribe(callback: (event: LocalModelsEvent) => void): () => void

  refreshHardware(request: LocalTargetRequest): Promise<LocalModelHostFacts>
  updateSettings(request: LocalTargetRequest & {
    expectedRevision: number
    downloadSource?: LocalModelSettingsView['downloadSource']
    idleUnloadMinutes?: LocalModelSettingsView['idleUnloadMinutes']
    runtimeMirrors?: string[]
  }): Promise<LocalModelSettingsView>

  installRuntime(request: LocalTargetRequest & { backend: LocalModelBackend; build?: string }): Promise<void>
  checkRuntimeUpdate?(request: LocalTargetRequest & { backend: LocalModelBackend }): Promise<LocalModelRuntimeUpdate>
  cancelRuntimeInstall(request: LocalTargetRequest & { backend: LocalModelBackend }): Promise<void>
  removeRuntime(request: LocalTargetRequest & { backend: LocalModelBackend }): Promise<void>
  selectRuntime(request: LocalTargetRequest & { backend: LocalModelBackend }): Promise<void>
  selectRuntimeVersion?(request: LocalTargetRequest & { backend: LocalModelBackend; build: string }): Promise<void>

  previewDownload(request: LocalTargetRequest & { modelId: string }): Promise<LocalModelDownloadPreview>
  /** acknowledgeRequirements must be true when the preview reported requirementsMet=false. */
  download(request: LocalTargetRequest & { token: string; acknowledgeRequirements: boolean }): Promise<{ downloadId: string }>
  pauseDownload(request: LocalTargetRequest & { downloadId: string }): Promise<void>
  resumeDownload(request: LocalTargetRequest & { downloadId: string }): Promise<void>
  cancelDownload(request: LocalTargetRequest & { downloadId: string }): Promise<void>

  /** An empty query lists public GGUF repositories by downloads. */
  searchMarket(request: LocalTargetRequest & { query: string; pageToken?: string }): Promise<LocalModelMarketPage>
  /** Uses an existing resolution token and stages the selection for normal download confirmation. */
  prepareMarketDownload(request: LocalTargetRequest & {
    token: string
    file: string
    mmproj: string | null
  }): Promise<LocalModelMarketPreparation>

  resolveCustom(request: LocalTargetRequest & { url: string }): Promise<LocalModelCustomResolution>
  addCustom(request: LocalTargetRequest & {
    token: string
    file: string
    mmproj: string | null
    modelId: string
    capabilities: LocalModelCapabilities
    /** Omit to estimate the context from measured GGUF metadata after download. */
    contextTokens?: number
    maxOutputTokens: number
  }): Promise<LocalModelView>

  /** The main process opens the file dialog; renderers never supply paths. Null when cancelled. */
  pickImport(request: LocalTargetRequest): Promise<LocalModelImportPreview | null>
  pickImportMmproj(request: LocalTargetRequest & { token: string }): Promise<LocalModelImportPreview | null>
  confirmImport(request: LocalTargetRequest & {
    token: string
    modelId: string
    capabilities: LocalModelCapabilities
    contextTokens: number
    automaticContext?: boolean
    maxOutputTokens: number
  }): Promise<LocalModelView>
  relocate(request: LocalTargetRequest & { modelId: string }): Promise<LocalModelView | null>
  verify(request: LocalTargetRequest & { modelId: string }): Promise<void>

  start(request: LocalTargetRequest & { modelId: string }): Promise<void>
  stop(request: LocalTargetRequest & { modelId: string }): Promise<void>
  updateModel(request: LocalTargetRequest & {
    modelId: string
    contextTokens?: number
    maxOutputTokens?: number
    capabilities?: LocalModelCapabilities
    automaticContext?: boolean
    launchOptions?: LocalModelLaunchOptions
  }): Promise<LocalModelView>
  diagnostics(request: LocalTargetRequest & { modelId: string }): Promise<LocalModelDiagnostics>

  previewDelete(request: LocalTargetRequest & { modelId: string }): Promise<LocalModelDeletePreview>
  delete(request: LocalTargetRequest & { token: string }): Promise<void>

  previewModelsDirectory(request: LocalTargetRequest & { mode: 'move' | 'repoint' }): Promise<LocalModelDirectoryPreview | null>
  applyModelsDirectory(request: LocalTargetRequest & { token: string }): Promise<LocalModelSettingsView>
  deleteModelsDirectoryResidue(request: LocalTargetRequest & { confirmPath: string }): Promise<LocalModelSettingsView>

  openFolder(request: LocalTargetRequest & { kind: 'models' | 'runtimes' | 'model' | 'logs'; modelId?: string }): Promise<void>

  /** Records that the renderer registered/removed this model in the target `kcoder-local` declaration. */
  recordRegistration(request: LocalTargetRequest & { modelId: string; state: 'registered' | 'removed'; endpoint: string }): Promise<void>
}
