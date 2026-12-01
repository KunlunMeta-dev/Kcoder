// Subscribes to the Electron local model manager, reconciles pushed events by
// sequence number and wraps bridge methods with pending state, localized
// errors and ownership fences. Provider registration is reconciled against the
// selected target's settings; the target remains the declaration authority.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  localModelErrorCode,
  localModelsBridge,
  localProviderProfiles,
  registerLocalModel,
  registrationState,
  unregisterLocalModel,
  type LocalModelBackend,
  type LocalModelErrorCode,
  type LocalModelRegistrationState,
  type LocalModelsBridge,
  type LocalModelsEvent,
  type LocalModelSettingsView,
  type LocalModelsSnapshot,
  type LocalModelView,
  type LocalProviderSupport,
} from '@/kcoder/localModels'
import {
  readProviderSettings,
  readProviderTemplates,
  type ProviderProfile,
  type ProviderSettings,
} from '@/kcoder/providerSettings'
import { providerSaveErrorKey, providerSaveOutcomeUnknown } from '@/kcoder/providerValidationErrors'
import { applyBufferedEvents, applyLocalModelsEvent, isDownloadedStatus } from './localModelsState'

const ERROR_PREFIX = 'providerSettings.localModels.error.'
const MAX_BUFFERED_EVENTS = 512

export interface LocalModelsActionError {
  code: LocalModelErrorCode | null
  /** i18n key in the `common` namespace. */
  key: string
  values?: Record<string, string | number>
}

/** Error scopes: a model id, or one of the card-level areas. */
export type LocalModelsErrorScope = string

export interface UseLocalModelsOptions {
  serverId: string
  /** False unmounts all host traffic (remote target or no bridge). */
  enabled: boolean
  /** The page's provider revision; a change triggers a provider re-read. */
  providerRevision?: string
  onProviderSettingsChanged?: (settings: ProviderSettings) => void
}

type Failure = { kind: 'bridge' | 'provider' }

function describeFailure(failure: unknown, { kind }: Failure): LocalModelsActionError {
  const code = localModelErrorCode(failure)
  if (code) return { code, key: `${ERROR_PREFIX}${code}` }
  if (kind === 'provider') {
    if (providerSaveOutcomeUnknown(failure))
      return { code: null, key: 'providerSettings.localModels.registration.outcomeUnknown' }
    return { code: null, key: providerSaveErrorKey(failure) }
  }
  return { code: null, key: `${ERROR_PREFIX}unknown` }
}

interface Owner {
  serverId: string
  bridge: LocalModelsBridge | undefined
  generation: number
}

interface ProviderState {
  serverId: string
  settings: ProviderSettings | null
  support: LocalProviderSupport
  failed: boolean
}

export function useLocalModels({
  serverId,
  enabled,
  providerRevision,
  onProviderSettingsChanged,
}: UseLocalModelsOptions) {
  const bridge = enabled ? localModelsBridge() : undefined
  const [snapshotState, setSnapshotState] = useState<{
    bridge: LocalModelsBridge
    snapshot: LocalModelsSnapshot | null
    failed: boolean
    refreshing: boolean
  } | null>(null)
  const [providerState, setProviderState] = useState<ProviderState | null>(null)
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const [errorState, setErrorState] = useState<{
    serverId: string
    errors: Record<LocalModelsErrorScope, LocalModelsActionError>
  }>({ serverId: '', errors: {} })

  const scope = useRef<Owner>({ serverId: '', bridge: undefined, generation: 0 })
  const snapshotRef = useRef<LocalModelsSnapshot | null>(null)
  const providerRef = useRef<ProviderState | null>(null)
  const inFlight = useRef(new Set<string>())
  const providerReads = useRef(0)
  const autoAttempted = useRef(new Set<string>())
  const recordAttempted = useRef(new Set<string>())
  const supportByServer = useRef(new Map<string, LocalProviderSupport>())
  const changed = useRef(onProviderSettingsChanged)
  const resync = useRef<(() => void) | null>(null)

  // Ownership scope: every awaited result checks this before it is applied.
  useEffect(() => {
    scope.current = { serverId, bridge, generation: scope.current.generation + 1 }
    return () => {
      scope.current = { ...scope.current, generation: scope.current.generation + 1 }
    }
  }, [serverId, bridge])

  useEffect(() => {
    changed.current = onProviderSettingsChanged
  }, [onProviderSettingsChanged])

  const snapshot = snapshotState && snapshotState.bridge === bridge ? snapshotState.snapshot : null
  const loadFailed = Boolean(snapshotState && snapshotState.bridge === bridge && snapshotState.failed)
  const refreshing = Boolean(snapshotState && snapshotState.bridge === bridge && snapshotState.refreshing)
  const provider = providerState && providerState.serverId === serverId ? providerState : null
  const errors = errorState.serverId === serverId ? errorState.errors : {}

  useEffect(() => {
    snapshotRef.current = snapshot
  }, [snapshot])
  useEffect(() => {
    providerRef.current = provider
  }, [provider])

  const owner = useCallback((): Owner => ({ ...scope.current }), [])
  const isCurrent = useCallback(
    (token: Owner) =>
      token.generation === scope.current.generation &&
      token.serverId === scope.current.serverId &&
      token.bridge !== undefined &&
      token.bridge === scope.current.bridge &&
      localModelsBridge() === token.bridge,
    []
  )

  // Snapshot + event subscription. Events are buffered while a read is in
  // flight and applied afterwards; a gap re-reads while keeping old data visible.
  useEffect(() => {
    if (!bridge) return
    let active = true
    let current: LocalModelsSnapshot | null = null
    let reads = 0
    let reading = false
    let buffer: LocalModelsEvent[] = []
    let overflow = false
    const publish = (patch: { snapshot?: LocalModelsSnapshot; failed?: boolean; refreshing?: boolean }) =>
      setSnapshotState(previous => ({
        bridge,
        snapshot: patch.snapshot ?? (previous?.bridge === bridge ? previous.snapshot : null),
        failed: patch.failed ?? (previous?.bridge === bridge ? previous.failed : false),
        refreshing: patch.refreshing ?? (previous?.bridge === bridge ? previous.refreshing : false),
      }))
    const read = async () => {
      const generation = ++reads
      reading = true
      publish({ refreshing: true })
      try {
        const next = await bridge.snapshot()
        if (!active || generation !== reads || localModelsBridge() !== bridge) return
        const queued = buffer
        const lost = overflow
        buffer = []
        overflow = false
        reading = false
        const result = applyBufferedEvents(next, queued)
        current = result.snapshot
        publish({ snapshot: current, failed: false, refreshing: false })
        if (result.resync || lost) void read()
      } catch {
        if (!active || generation !== reads) return
        reading = false
        buffer = []
        overflow = false
        // A failed re-read keeps the last good snapshot visible.
        publish({ failed: current === null, refreshing: false })
      }
    }
    const unsubscribe = bridge.subscribe(event => {
      if (!active) return
      if (reading || !current) {
        if (buffer.length < MAX_BUFFERED_EVENTS) buffer.push(event)
        else overflow = true
        return
      }
      const result = applyLocalModelsEvent(current, event)
      if (result.snapshot !== current) {
        current = result.snapshot
        publish({ snapshot: current })
      }
      if (result.resync) void read()
    })
    resync.current = () => {
      if (active && !reading) void read()
    }
    void Promise.resolve().then(() => {
      if (active) void read()
    })
    return () => {
      active = false
      reads += 1
      resync.current = null
      unsubscribe()
    }
  }, [bridge])

  /** Re-reads through the subscription owner so pushed events and reads stay ordered. */
  const reloadSnapshot = useCallback(() => resync.current?.(), [])

  const reloadProvider = useCallback(async () => {
    const token = owner()
    if (!token.bridge || !token.serverId) return null
    const generation = ++providerReads.current
    try {
      const known = supportByServer.current.get(token.serverId)
      const [settings, support] = await Promise.all([
        readProviderSettings(token.serverId),
        known
          ? Promise.resolve(known)
          : readProviderTemplates(token.serverId)
              .then(
                (result): LocalProviderSupport => ({
                  authenticationPolicy: result.supportsAuthenticationPolicy === true,
                })
              )
              // Unknown support never blocks; the target still validates the write.
              .catch((): LocalProviderSupport => ({})),
      ])
      if (!known && support.authenticationPolicy !== undefined)
        supportByServer.current.set(token.serverId, support)
      if (!isCurrent(token) || generation !== providerReads.current) return null
      const next = { serverId: token.serverId, settings, support, failed: false }
      providerRef.current = next
      setProviderState(next)
      return next
    } catch {
      if (isCurrent(token) && generation === providerReads.current)
        setProviderState(previous =>
          previous && previous.serverId === token.serverId
            ? { ...previous, failed: true }
            : { serverId: token.serverId, settings: null, support: {}, failed: true }
        )
      return null
    }
  }, [isCurrent, owner])

  useEffect(() => {
    if (!bridge || !serverId) return
    let active = true
    void Promise.resolve().then(() => {
      if (active) void reloadProvider()
    })
    return () => {
      active = false
    }
  }, [bridge, serverId, providerRevision, reloadProvider])

  const setScopeError = useCallback(
    (token: Owner, errorScope: LocalModelsErrorScope, error: LocalModelsActionError | null) =>
      setErrorState(previous => {
        const base = previous.serverId === token.serverId ? previous.errors : {}
        const next = { ...base }
        if (error) next[errorScope] = error
        else delete next[errorScope]
        return { serverId: token.serverId, errors: next }
      }),
    []
  )

  const clearError = useCallback(
    (errorScope: LocalModelsErrorScope) => setScopeError(owner(), errorScope, null),
    [owner, setScopeError]
  )

  /**
   * Runs one bridge/provider operation. Duplicate submissions for the same key
   * are ignored; results after a target/bridge change are dropped (undefined).
   */
  const run = useCallback(
    async <T,>(
      action: string,
      errorScope: LocalModelsErrorScope,
      work: (bridge: LocalModelsBridge, serverId: string, token: Owner) => Promise<T>,
      failure: Failure = { kind: 'bridge' }
    ): Promise<T | undefined> => {
      const token = owner()
      if (!token.bridge || !token.serverId) return undefined
      const key = `${token.serverId}\u0000${action}\u0000${errorScope}`
      if (inFlight.current.has(key)) return undefined
      inFlight.current.add(key)
      setPending(previous => new Set(previous).add(key))
      setScopeError(token, errorScope, null)
      try {
        const result = await work(token.bridge, token.serverId, token)
        return isCurrent(token) ? result : undefined
      } catch (error) {
        if (isCurrent(token)) {
          setScopeError(token, errorScope, describeFailure(error, failure))
          // A lost provider receipt is reconciled by reading, never by replaying.
          if (failure.kind === 'provider') void reloadProvider()
        }
        return undefined
      } finally {
        inFlight.current.delete(key)
        setPending(previous => {
          const next = new Set(previous)
          next.delete(key)
          return next
        })
      }
    },
    [isCurrent, owner, reloadProvider, setScopeError]
  )

  const isPending = useCallback(
    (action: string, errorScope: LocalModelsErrorScope = 'card') =>
      pending.has(`${serverId}\u0000${action}\u0000${errorScope}`),
    [pending, serverId]
  )

  const providerChanged = useCallback(
    async (token: Owner, settings: ProviderSettings | null) => {
      if (!isCurrent(token)) return
      if (settings) changed.current?.(settings)
      await reloadProvider()
    },
    [isCurrent, reloadProvider]
  )

  const register = useCallback(
    (modelId: string, options: { makeDefault?: boolean; view?: LocalModelView } = {}) =>
      run(
        options.makeDefault ? 'set-default' : 'register',
        modelId,
        async (activeBridge, activeServer, token) => {
          const current = snapshotRef.current
          // A freshly returned view wins over a snapshot whose event is still in flight.
          const model = options.view ?? current?.models.find(item => item.id === modelId)
          if (!current || !model) return false
          const result = await registerLocalModel({
            serverId: activeServer,
            snapshot: current,
            model,
            makeDefault: options.makeDefault === true,
            selectInitialDefault: isDownloadedStatus(model.status) && current.models.every(
              item => item.id === model.id || !isDownloadedStatus(item.status)
            ),
            bridge: activeBridge,
            support: providerRef.current?.support,
          })
          if (!isCurrent(token)) return false
          if (!result.ok) {
            setScopeError(token, modelId, {
              code: null,
              key: `providerSettings.localModels.registration.refused_${result.reason}`,
            })
            return false
          }
          await providerChanged(token, result.settings)
          if (!result.recorded) reloadSnapshot()
          return true
        },
        { kind: 'provider' }
      ),
    [isCurrent, providerChanged, reloadSnapshot, run, setScopeError]
  )

  const unregister = useCallback(
    (modelId: string, replacementModel?: string) =>
      run(
        'unregister',
        modelId,
        async (activeBridge, activeServer, token) => {
          const current = snapshotRef.current
          const model = current?.models.find(item => item.id === modelId)
          if (!current || !model) return null
          const result = await unregisterLocalModel({
            serverId: activeServer,
            snapshot: current,
            model,
            replacementModel,
            bridge: activeBridge,
            support: providerRef.current?.support,
          })
          if (!isCurrent(token)) return null
          if (result.ok && result.removed) await providerChanged(token, result.settings)
          return result
        },
        { kind: 'provider' }
      ),
    [isCurrent, providerChanged, run]
  )

  const registration = useMemo(() => {
    const states: Record<string, LocalModelRegistrationState> = {}
    if (!snapshot) return states
    for (const model of snapshot.models)
      states[model.id] = registrationState(provider?.settings, snapshot, model, provider?.support)
    return states
  }, [snapshot, provider])

  // Download-completion auto-registration: exactly once per target and model,
  // only for unrecorded models. A declaration the user removed later
  // (recorded but absent) is never restored automatically.
  useEffect(() => {
    if (!snapshot || !provider?.settings || !snapshot.endpoint.url) return
    const queued: Array<() => Promise<unknown>> = []
    const profiles = localProviderProfiles(provider.settings)
    for (const model of snapshot.models) {
      if (!isDownloadedStatus(model.status)) continue
      const key = `${serverId}\u0000${model.id}`
      const state = registration[model.id]
      const profile = profiles.find(row => row.model === model.id)
      if (model.automaticContext && model.registration.recorded && state === 'registered' && profile &&
          (profile.contextWindowTokens !== model.contextTokens || profile.maxOutputTokens !== model.maxOutputTokens)) {
        const limits = `${key}\u0000${model.contextTokens}\u0000${model.maxOutputTokens}`
        if (!autoAttempted.current.has(limits)) {
          autoAttempted.current.add(limits)
          queued.push(() => register(model.id, { view: model }))
        }
      }
      if (model.registration.recorded) continue
      if (state === 'unregistered' && !autoAttempted.current.has(key)) {
        autoAttempted.current.add(key)
        queued.push(() => register(model.id))
      } else if (state === 'registered' && !recordAttempted.current.has(key) && bridge) {
        // Our declaration exists but the host lost its record: record it, no Provider write.
        recordAttempted.current.add(key)
        const endpoint = snapshot.endpoint.url
        queued.push(() =>
          bridge
            .recordRegistration({ serverId, modelId: model.id, state: 'registered', endpoint })
            .catch(() => undefined)
        )
      }
    }
    if (queued.length === 0) return
    const token = owner()
    void Promise.resolve().then(async () => {
      for (const start of queued) {
        if (!isCurrent(token)) return
        await start()
      }
    })
  }, [bridge, isCurrent, owner, provider, register, registration, serverId, snapshot])

  const bridgeAction = useCallback(
    <T,>(action: string, errorScope: string, work: (bridge: LocalModelsBridge, serverId: string) => Promise<T>) =>
      run(action, errorScope, (activeBridge, activeServer) => work(activeBridge, activeServer)),
    [run]
  )

  const actions = useMemo(
    () => ({
      reload: () => reloadSnapshot(),
      reloadProvider: () => void reloadProvider(),
      refreshHardware: () => bridgeAction('hardware', 'host', (b, s) => b.refreshHardware({ serverId: s })),
      updateSettings: (patch: {
        downloadSource?: LocalModelSettingsView['downloadSource']
        idleUnloadMinutes?: LocalModelSettingsView['idleUnloadMinutes']
        runtimeMirrors?: string[]
      }) =>
        bridgeAction('settings', 'settings', async (b, s) => {
          const revision = snapshotRef.current?.settings.revision
          if (revision === undefined) return undefined
          return b.updateSettings({ serverId: s, expectedRevision: revision, ...patch })
        }),
      installRuntime: (backend: LocalModelBackend, build?: string) =>
        bridgeAction('runtime-install', 'runtime', (b, s) => b.installRuntime({ serverId: s, backend, ...(build ? { build } : {}) })),
      checkRuntimeUpdate: (backend: LocalModelBackend) =>
        bridgeAction('runtime-update-check', 'runtime', async (b, s) => b.checkRuntimeUpdate?.({ serverId: s, backend })),
      cancelRuntimeInstall: (backend: LocalModelBackend) =>
        bridgeAction('runtime-cancel', 'runtime', (b, s) => b.cancelRuntimeInstall({ serverId: s, backend })),
      removeRuntime: (backend: LocalModelBackend) =>
        bridgeAction('runtime-remove', 'runtime', (b, s) => b.removeRuntime({ serverId: s, backend })),
      selectRuntime: (backend: LocalModelBackend) =>
        bridgeAction('runtime-select', 'runtime', (b, s) => b.selectRuntime({ serverId: s, backend })),
      selectRuntimeVersion: (backend: LocalModelBackend, build: string) =>
        bridgeAction('runtime-select-version', 'runtime', async (b, s) => b.selectRuntimeVersion?.({ serverId: s, backend, build })),
      previewDownload: (modelId: string) =>
        bridgeAction('download', modelId, (b, s) => b.previewDownload({ serverId: s, modelId })),
      download: (modelId: string, token: string, acknowledgeRequirements: boolean) =>
        bridgeAction('download', modelId, (b, s) =>
          b.download({ serverId: s, token, acknowledgeRequirements })
        ),
      pauseDownload: (modelId: string, downloadId: string) =>
        bridgeAction('pause', modelId, (b, s) => b.pauseDownload({ serverId: s, downloadId })),
      resumeDownload: (modelId: string, downloadId: string) =>
        bridgeAction('resume', modelId, (b, s) => b.resumeDownload({ serverId: s, downloadId })),
      cancelDownload: (modelId: string, downloadId: string) =>
        bridgeAction('cancel', modelId, (b, s) => b.cancelDownload({ serverId: s, downloadId })),
      searchMarket: (query: string, pageToken?: string) =>
        bridgeAction('market-search', 'market-search', (b, s) => b.searchMarket({ serverId: s, query, ...(pageToken ? { pageToken } : {}) })),
      resolveMarketRepo: (repo: string) =>
        bridgeAction('market-resolve', 'market-repo', (b, s) => b.resolveCustom({ serverId: s, url: `https://huggingface.co/${repo}` })),
      prepareMarketDownload: (request: Omit<Parameters<LocalModelsBridge['prepareMarketDownload']>[0], 'serverId'>) =>
        bridgeAction('market-prepare', 'market-download', (b, s) => b.prepareMarketDownload({ serverId: s, ...request })),
      resolveCustom: (url: string) =>
        bridgeAction('custom-resolve', 'custom', (b, s) => b.resolveCustom({ serverId: s, url })),
      addCustom: (request: Omit<Parameters<LocalModelsBridge['addCustom']>[0], 'serverId'>) =>
        bridgeAction('custom-add', 'custom', (b, s) => b.addCustom({ serverId: s, ...request })),
      pickImport: () => bridgeAction('import-pick', 'import', (b, s) => b.pickImport({ serverId: s })),
      pickImportMmproj: (token: string) =>
        bridgeAction('import-mmproj', 'import', (b, s) => b.pickImportMmproj({ serverId: s, token })),
      confirmImport: (request: Omit<Parameters<LocalModelsBridge['confirmImport']>[0], 'serverId'>) =>
        bridgeAction('import-confirm', 'import', (b, s) => b.confirmImport({ serverId: s, ...request })),
      relocate: (modelId: string) =>
        bridgeAction('relocate', modelId, (b, s) => b.relocate({ serverId: s, modelId })),
      verify: (modelId: string) => bridgeAction('verify', modelId, (b, s) => b.verify({ serverId: s, modelId })),
      start: (modelId: string) => bridgeAction('start', modelId, (b, s) => b.start({ serverId: s, modelId })),
      stop: (modelId: string) => bridgeAction('stop', modelId, (b, s) => b.stop({ serverId: s, modelId })),
      /** Saves model limits/capabilities, then refreshes an existing registration. */
      updateModel: async (
        modelId: string,
        patch: Omit<Parameters<LocalModelsBridge['updateModel']>[0], 'serverId' | 'modelId'>,
        restart = false
      ) => {
        const token = owner()
        const view = await bridgeAction('update', modelId, (b, s) => b.updateModel({ serverId: s, modelId, ...patch }))
        const current = snapshotRef.current
        if (!view || !current || !isCurrent(token)) return view
        const state = registrationState(providerRef.current?.settings, current, view, providerRef.current?.support)
        const profile = localProviderProfiles(providerRef.current?.settings).find(row => row.model === view.id)
        const differs = !profile || profile.contextWindowTokens !== view.contextTokens || profile.maxOutputTokens !== view.maxOutputTokens ||
          (Object.keys(view.capabilities) as Array<keyof typeof view.capabilities>).some(key => profile.capabilities?.[key] !== view.capabilities[key])
        if (state === 'stale-endpoint' || (state === 'registered' && differs)) {
          const registered = await register(view.id, { view })
          if (!registered && restart) return null
        }
        if (restart && isCurrent(token)) {
          const started = await run('restart', modelId, async (activeBridge, activeServer, restartOwner) => {
            await activeBridge.stop({ serverId: activeServer, modelId })
            if (!isCurrent(restartOwner)) return false
            await activeBridge.start({ serverId: activeServer, modelId })
            return true
          })
          if (!started) return null
        }
        return view
      },
      diagnostics: (modelId: string) =>
        bridgeAction('diagnostics', `${modelId}:diagnostics`, (b, s) => b.diagnostics({ serverId: s, modelId })),
      previewDelete: (modelId: string) =>
        bridgeAction('delete', modelId, (b, s) => b.previewDelete({ serverId: s, modelId })),
      /**
       * Removes the Provider declaration first (refusing the target default),
       * then deletes with the preview token. Returns the refusal when blocked.
       */
      deleteModel: async (modelId: string, token: string, replacementModel?: string) => {
        const profile = localProviderProfiles(providerRef.current?.settings).find(row => row.model === modelId)
        if (profile) {
          const result = await unregister(modelId, replacementModel)
          if (!result) return { ok: false as const, reason: 'failed' as const }
          // Only the target default and an unchosen Provider-default replacement
          // block deletion; a foreign or unsupported declaration is left untouched.
          if (!result.ok && (result.reason === 'default' || result.reason === 'replacement-required'))
            return result
        }
        const deleted = await bridgeAction('delete', modelId, async (b, s) => {
          await b.delete({ serverId: s, token })
          return true
        })
        return deleted ? { ok: true as const } : { ok: false as const, reason: 'failed' as const }
      },
      previewModelsDirectory: (mode: 'move' | 'repoint') =>
        bridgeAction('directory-preview', 'directory', (b, s) => b.previewModelsDirectory({ serverId: s, mode })),
      applyModelsDirectory: (token: string) =>
        bridgeAction('directory-apply', 'directory', (b, s) => b.applyModelsDirectory({ serverId: s, token })),
      deleteResidue: (confirmPath: string) =>
        bridgeAction('directory-residue', 'directory', (b, s) =>
          b.deleteModelsDirectoryResidue({ serverId: s, confirmPath })
        ),
      openFolder: (kind: 'models' | 'runtimes' | 'model' | 'logs', modelId?: string) =>
        bridgeAction('open-folder', kind === 'models' ? 'directory' : modelId ?? kind, (b, s) =>
          b.openFolder({ serverId: s, kind, ...(modelId ? { modelId } : {}) })
        ),
      register: (modelId: string) => register(modelId),
      setDefault: (modelId: string) => register(modelId, { makeDefault: true }),
      unregister,
    }),
    [bridgeAction, isCurrent, owner, register, reloadProvider, reloadSnapshot, run, unregister]
  )

  const providerProfile = useCallback(
    (modelId: string): ProviderProfile | undefined =>
      localProviderProfiles(provider?.settings).find(row => row.model === modelId),
    [provider]
  )

  return {
    bridge,
    snapshot,
    loadState: snapshot ? ('ready' as const) : loadFailed ? ('error' as const) : ('loading' as const),
    refreshing,
    providerSettings: provider?.settings ?? null,
    providerFailed: provider?.failed === true,
    registration,
    providerProfile,
    isPending,
    errors,
    clearError,
    actions,
  }
}

export type LocalModelsController = ReturnType<typeof useLocalModels>
export type LocalModelsActions = LocalModelsController['actions']
export type { LocalModelView }
