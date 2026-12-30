import { useCallback, useEffect, useState } from 'react'
import { fetchGatewayServers } from '@/kcoder/gatewayRpc'
import { GroupWorkspaceConnections } from '@/kcoder/groupWorkspaceConnections'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { hookTargetScope } from '@/kcoder/gatewayHookConfiguration'
import { usePluginTargetScope } from '@/kcoder/usePluginTargetScope'
import { getRuntimeConfig } from '@/config/runtime'
import { requestLocalExecutor } from '@/host/localExecutor'
import { workspacePathKey } from '@/lib/workspace-path-identity'
import type { WorkbenchState } from '@/types/workbench'
import type { GroupCreateAttempt } from './GroupChatCreateDialog'
import { groupWorkspaceTarget } from './groupWorkspaceTarget'

/** Longest wait for the first runtime work listing before creating is allowed anyway. */
export const TARGET_SETTLE_FALLBACK_MS = 15_000

export function useGroupWorkspaceConnection(state: WorkbenchState, active: boolean) {
  const { deviceId, workspacePath: selectedWorkspacePath, token } = groupWorkspaceTarget(state)
  const gateway = Boolean(token)
  const localGateway = state.devices.some(device => device.device_id === deviceId &&
    device.capabilities?.includes('kcoder-gateway-local'))
  const {
    key: scopeKey,
    persistenceKey: storageScopeKey,
    configurationScope,
    isCurrent,
    configurationReady,
    configurationFailed,
    refreshConfiguration,
    workspaceOverride: workspacePath,
    resolvedWorkspacePath,
  } = usePluginTargetScope(deviceId, selectedWorkspacePath, gateway, {
    resolveDefaultWorkspace: true,
  })
  const [, updateConnections] = useState(0)
  const [connections] = useState(() => new GroupWorkspaceConnections(() => updateConnections(revision => revision + 1)))
  const connectionKey = JSON.stringify([getRuntimeConfig().appBasePath, storageScopeKey ?? scopeKey])
  const [creations, setCreations] = useState<GroupCreateAttempt[]>([])
  const reconnect = useCallback(() => {
    if (configurationFailed || !connections.reconnect(connectionKey)) refreshConfiguration()
  }, [connections, connectionKey, configurationFailed, refreshConfiguration])
  const saveCreation = useCallback(
    (key: string, value: GroupCreateAttempt | null, resolvedRequestId?: string) => {
      if (key !== scopeKey || !isCurrent()) return
      const requestId = value?.clientRequestId ?? resolvedRequestId
      if (!requestId) return
      setCreations(current => {
        const remainder = current.filter(attempt =>
          attempt.scopeKey !== key || attempt.clientRequestId !== requestId
        )
        return value ? [value, ...remainder] : remainder
      })
    },
    [scopeKey, isCurrent]
  )

  useEffect(() => {
    connections.select(
      token && deviceId && configurationReady && !configurationFailed && isCurrent()
        ? { key: connectionKey, deviceId, workspacePath, configurationScope, token }
        : undefined,
      active,
      localGateway && configurationScope ? async signal => {
        if (!isCurrent()) return false
        try {
          const ready = await requestLocalExecutor<boolean>('runtime.groupChat.reviewCapability',
            { deviceId, workspacePath, configurationScope }, { signal })
          return isCurrent() && ready === true
        } catch (error) {
          if (!isCurrent() || signal.aborted) return false
          throw error
        }
      } : undefined
    )
  }, [connections, token, deviceId, workspacePath, configurationScope, configurationReady, configurationFailed, connectionKey, isCurrent, active, localGateway])

  useEffect(() => {
    let pending: AbortController | undefined
    let queued = false
    const stopAccount = listenAccountContextChanges(targetId => {
      pending?.abort()
      queued = false
      connections.retireTarget(targetId)
    })
    const configurationChanged = () => {
      if (queued || !connections.hasWorkspaces) return
      pending?.abort()
      const request = new AbortController()
      pending = request
      queued = true
      // Read once after all listeners have invalidated the previous directory snapshot.
      queueMicrotask(() => {
        if (request.signal.aborted) return
        queued = false
        if (!connections.hasWorkspaces) return
        void fetchGatewayServers(fetch, { signal: request.signal }).then(targets => {
          if (request.signal.aborted) return
          connections.reconcileConfigurations(new Map(targets.map(target => [target.id, hookTargetScope({
            ...target, workspacePath: workspacePathKey(target.workspacePath) || undefined,
          })])))
        }).catch(() => {})
      })
    }
    window.addEventListener('kcoder:servers-changed', configurationChanged)
    return () => {
      stopAccount()
      pending?.abort()
      window.removeEventListener('kcoder:servers-changed', configurationChanged)
      connections.dispose()
    }
  }, [connections])

  // Counts which part of the target changed each time the scope (and so the group page)
  // was replaced. Counts only, for diagnosing a page that resets while in use.
  const [scopeHistory, setScopeHistory] = useState({
    key: scopeKey,
    deviceId,
    workspacePath,
    device: 0,
    workspace: 0,
    other: 0,
  })
  if (scopeHistory.key !== scopeKey) {
    const device = scopeHistory.deviceId !== deviceId
    const workspace = scopeHistory.workspacePath !== workspacePath
    setScopeHistory({
      key: scopeKey,
      deviceId,
      workspacePath,
      device: scopeHistory.device + (device ? 1 : 0),
      workspace: scopeHistory.workspace + (workspace ? 1 : 0),
      other: scopeHistory.other + (device || workspace ? 0 : 1),
    })
  }
  const scopeChanges = `device:${scopeHistory.device} workspace:${scopeHistory.workspace} other:${scopeHistory.other}`
  // At startup the workbench settles its target (device and workspace) after bootstrap
  // and the first runtime work listing, which replaces this scope. Creating waits for
  // that so an open draft is not discarded; a listing that never arrives stops the wait.
  const bootstrapped = !state.isBootstrapping
  const workListed = state.runtimeWork !== null
  const [settledScope, setSettledScope] = useState<string | null>(null)
  if (bootstrapped && configurationReady && workListed && settledScope !== scopeKey) {
    setSettledScope(scopeKey)
  }
  useEffect(() => {
    if (!bootstrapped || !configurationReady || workListed || settledScope === scopeKey) return
    const timer = setTimeout(() => setSettledScope(scopeKey), TARGET_SETTLE_FALLBACK_MS)
    return () => clearTimeout(timer)
  }, [bootstrapped, configurationReady, workListed, scopeKey, settledScope])
  const settling = !configurationReady || !bootstrapped || (!workListed && settledScope !== scopeKey)
  const current = gateway && configurationReady && !configurationFailed && isCurrent() ? connections.snapshot(connectionKey, active) : null
  return {
    target: { deviceId, workspacePath },
    resolvedWorkspacePath,
    scopeKey,
    storageScopeKey,
    scopeChanges,
    settling,
    isCurrent,
    canOpen: gateway,
    canCheckWorkspaceTrust: active && gateway && localGateway && !!configurationScope,
    available: current?.status === 'ready',
    client: current?.client ?? null,
    status: gateway ? (configurationFailed ? 'error' : current?.status ?? 'loading') : 'unavailable',
    reconnect,
    pendingCreations: creations.filter(attempt => attempt.scopeKey === scopeKey),
    saveCreation,
  } as const
}
