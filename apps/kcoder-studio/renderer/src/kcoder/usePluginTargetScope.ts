import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getRuntimeConfig } from '@/config/runtime'
import { sameWorkspacePath, workspacePathKey } from '@/lib/workspace-path-identity'
import { listenAccountContextChanges } from './accountContextEvents'
import { fetchGatewayServers, type GatewayServer } from './gatewayRpc'
import { hookTargetScope } from './gatewayHookConfiguration'

class PluginScopeLifetime {
  private active = true
  readonly key: string
  constructor(key: string) {
    this.key = key
  }
  isCurrent = () => this.active
  activate() {
    this.active = true
  }
  invalidate() {
    this.active = false
  }
}

export const TARGET_CONFIGURATION_READ_TIMEOUT_MS = 15_000

type TargetConfiguration = { workspacePath?: string; targetScope?: string; failed?: true }

function createTargetObservation(deviceId: string | undefined, basePath: string, initialFingerprint?: string) {
  const listeners = new Set<() => void>()
  const updates = new Set<() => void>()
  let snapshot: TargetConfiguration | undefined
  let fingerprint = initialFingerprint
  let readController: AbortController | undefined
  let queuedChange: boolean | undefined
  const notify = () => { for (const listener of [...listeners]) listener() }
  const read = async (changed: boolean) => {
    if (!deviceId || listeners.size === 0) return
    const controller = new AbortController()
    const deadline = new AbortController()
    const timeout = setTimeout(() => deadline.abort(), TARGET_CONFIGURATION_READ_TIMEOUT_MS)
    const signal = AbortSignal.any([controller.signal, deadline.signal])
    readController = controller
    try {
      const servers = await fetchGatewayServers(fetch, { signal })
      if (listeners.size === 0 || signal.aborted || getRuntimeConfig().appBasePath !== basePath) return
      const target = servers.find(item => item.id === deviceId)
      const next = target ? hookTargetScope(target) : ''
      const different = fingerprint === undefined || next !== fingerprint
      snapshot = target ? { workspacePath: target.workspacePath, targetScope: hookTargetScope({
        ...target, workspacePath: workspacePathKey(target.workspacePath) || undefined,
      }) } : {}
      fingerprint = next
      for (const update of updates) update()
      if (changed && different) notify()
    } catch {
      if (!snapshot && !controller.signal.aborted && getRuntimeConfig().appBasePath === basePath) {
        snapshot = { failed: true }
        for (const update of updates) update()
      }
      /* RPC scope checks still reject an unavailable or changed target. */
    } finally {
      clearTimeout(timeout)
      if (readController === controller) readController = undefined
    }
  }
  const schedule = (changed: boolean) => {
    readController?.abort()
    if (queuedChange !== undefined) { queuedChange ||= changed; return }
    queuedChange = changed
    // Wait for every account/configuration listener to retire the old HTTP read.
    queueMicrotask(() => {
      const changed = queuedChange === true
      queuedChange = undefined
      if (listeners.size > 0) void read(changed)
    })
  }
  const changed = (event: Event) => {
    const targetId = (event as CustomEvent<{ targetId?: string }>).detail?.targetId
    if (deviceId && (!targetId || targetId === deviceId)) schedule(true)
  }
  const stopAccount = listenAccountContextChanges(targetId => {
    if (deviceId && deviceId !== targetId) return
    snapshot = undefined
    fingerprint = undefined
    schedule(false)
    notify()
  })
  window.addEventListener('kcoder:servers-changed', changed)
  return { listeners, updates, snapshot: () => snapshot, ensureBaseline: (requiresConfiguration: boolean) => {
    // A sibling can seed the fingerprint without reading the default workspace.
    if ((fingerprint === undefined || requiresConfiguration && !snapshot) &&
        !readController && queuedChange === undefined) void read(fingerprint !== undefined)
  }, refresh: () => {
    snapshot = undefined
    for (const update of updates) update()
    schedule(true)
  }, stop: () => {
    readController?.abort()
    stopAccount()
    window.removeEventListener('kcoder:servers-changed', changed)
  } }
}

// Only live UI observations share a fingerprint; no directory DTO or authorization is cached.
const targetObservations = new Map<string, ReturnType<typeof createTargetObservation>>()

/** A UI lifetime, not an authorization token. Gateway still enforces account ownership. */
export function usePluginTargetScope(
  deviceId?: string,
  workspacePath?: string,
  targetOrEnabled: GatewayServer | null | boolean = true,
  { resolveDefaultWorkspace = false } = {}
) {
  const enabled = targetOrEnabled !== false
  const initialTarget = typeof targetOrEnabled === 'object' ? targetOrEnabled : undefined
  const [revision, setRevision] = useState(0)
  const epoch = useRef(0)
  const basePath = getRuntimeConfig().appBasePath
  const initialFingerprint = initialTarget && initialTarget.id === deviceId ? hookTargetScope(initialTarget) : undefined
  const observationKey = JSON.stringify([basePath, deviceId ?? null])
  const [configuration, setConfiguration] = useState<(TargetConfiguration & {
    deviceId: string
    basePath: string
    revision: number
  }) | null>(null)
  const configured =
    configuration && configuration.basePath === basePath && configuration.deviceId === deviceId && configuration.revision === revision
      ? configuration
      : null
  const defaultWorkspace = resolveDefaultWorkspace ? configured?.workspacePath : undefined
  // An explicit spelling of the configured default still uses the default transport.
  const workspaceOverride =
    defaultWorkspace && sameWorkspacePath(workspacePath, defaultWorkspace)
      ? undefined
      : workspacePath
  const scopedWorkspace = resolveDefaultWorkspace
    ? workspacePathKey(workspaceOverride ?? defaultWorkspace) || null
    : (workspacePath ?? null)
  const configurationReady =
    !resolveDefaultWorkspace || !enabled || !deviceId || configured !== null
  const identity = initialFingerprint === undefined ? revision : [revision, initialFingerprint]
  const key = JSON.stringify([basePath, deviceId ?? null, scopedWorkspace, identity])
  const lifetime = useMemo(() => new PluginScopeLifetime(key), [key])
  const owner = useRef(lifetime)
  useLayoutEffect(() => {
    owner.current = lifetime
    lifetime.activate()
    return () => lifetime.invalidate()
  }, [lifetime])
  useLayoutEffect(() => {
    if (!enabled) return
    const observation = targetObservations.get(observationKey) ?? createTargetObservation(deviceId, basePath, initialFingerprint)
    targetObservations.set(observationKey, observation)
    const invalidate = () => {
      owner.current.invalidate()
      setRevision(++epoch.current)
      updateConfiguration()
    }
    const updateConfiguration = () => {
      if (!resolveDefaultWorkspace || !deviceId) return
      const snapshot = observation.snapshot()
      setConfiguration(snapshot ? { ...snapshot, deviceId, basePath, revision: epoch.current } : null)
    }
    observation.listeners.add(invalidate)
    observation.updates.add(updateConfiguration)
    updateConfiguration()
    observation.ensureBaseline(resolveDefaultWorkspace)
    return () => {
      observation.updates.delete(updateConfiguration)
      observation.listeners.delete(invalidate)
      if (observation.listeners.size === 0) {
        targetObservations.delete(observationKey)
        observation.stop()
      }
    }
  }, [observationKey, deviceId, basePath, enabled, resolveDefaultWorkspace, initialFingerprint])
  // Durable client metadata uses the resolved target description, not this UI's epoch.
  // This key grants no authority; Native still validates every request.
  const persistenceKey = configured?.targetScope
    ? JSON.stringify(['target', configured.targetScope, scopedWorkspace])
    : undefined
  const refreshConfiguration = useCallback(() => {
    if (enabled && resolveDefaultWorkspace && deviceId)
      targetObservations.get(observationKey)?.refresh()
  }, [enabled, resolveDefaultWorkspace, deviceId, observationKey])
  return { key, persistenceKey, configurationScope: configured?.targetScope,
    isCurrent: lifetime.isCurrent, configurationReady, configurationFailed: configured?.failed === true,
    refreshConfiguration, workspaceOverride,
    resolvedWorkspacePath: workspaceOverride ?? defaultWorkspace }
}
