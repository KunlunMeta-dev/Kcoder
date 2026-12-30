import { listenAccountContextChanges } from './accountContextEvents'
import { useSyncExternalStore } from 'react'
import type { GatewayClient } from './gatewayRuntimeTypes'

// This projection keeps the accepted grant's original connection available.
// Native still checks authorization and its live policy on every desktop turn.
type ConsentClient = Pick<GatewayClient, 'diagnosticConnection'>
type Consent = {
  serverId: string
  runtime: object
  client: ConsentClient
  connectionId?: string
}
const grants = new Map<string, Consent>()
const listeners = new Set<() => void>()
const key = (serverId: string, taskId: string) => JSON.stringify([serverId, taskId])
function changed() {
  for (const listener of listeners) listener()
}
function active(serverId: string, taskId: string) {
  const grant = grants.get(key(serverId, taskId))
  if (grant && grant.connectionId === grant.client.diagnosticConnection?.connectionId) return grant
}
export const computerUseConsent = {
  has: (serverId: string, taskId: string) => Boolean(active(serverId, taskId)),
  owns(serverId: string, taskId: string, runtime: object, client: ConsentClient) {
    const grant = active(serverId, taskId)
    return grant?.runtime === runtime && grant.client === client
  },
  grant(serverId: string, taskId: string, runtime: object, client: ConsentClient) {
    grants.set(key(serverId, taskId), {
      serverId,
      runtime,
      client,
      connectionId: client.diagnosticConnection?.connectionId,
    })
    changed()
  },
  revoke(serverId: string, taskId: string) {
    if (grants.delete(key(serverId, taskId))) changed()
  },
  retire(runtime: object, client?: ConsentClient) {
    let removed = false
    for (const [id, grant] of grants) {
      if (grant.runtime === runtime && (!client || grant.client === client)) {
        grants.delete(id)
        removed = true
      }
    }
    if (removed) changed()
  },
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
}
export function useComputerUseConsent(serverId: string, taskId?: string) {
  return useSyncExternalStore(
    computerUseConsent.subscribe,
    () => Boolean(taskId && computerUseConsent.has(serverId, taskId)),
    () => false
  )
}

listenAccountContextChanges(serverId => {
  let removed = false
  for (const [id, grant] of grants) {
    if (grant.serverId === serverId) {
      grants.delete(id)
      removed = true
    }
  }
  if (removed) changed()
})
