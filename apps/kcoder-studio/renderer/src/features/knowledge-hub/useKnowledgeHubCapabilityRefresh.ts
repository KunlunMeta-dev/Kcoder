import { useCallback, useRef, useState } from 'react'
import { knowledgeHubApi, type KnowledgeHubConnection } from '@/kcoder/knowledgeHubApi'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'

type RefreshResult = KnowledgeHubFailure | null | undefined
export interface KnowledgeHubRefreshState {
  generation: number
  pending: boolean
  failure?: KnowledgeHubFailure
}
const initial: KnowledgeHubRefreshState = { generation: 0, pending: false }
export type RefreshKnowledgeHubCapabilities = (automatic?: boolean) => Promise<RefreshResult>

/** One deployment check per connection while visiting this target. Manual checks may retry. */
export function useKnowledgeHubCapabilityRefresh(
  serverId: string,
  isCurrent: () => boolean,
  reload: () => Promise<void>
) {
  const checked = useRef(new Set<string>())
  const requests = useRef(new Map<string, Promise<RefreshResult>>())
  const [states, setStates] = useState<Record<string, KnowledgeHubRefreshState>>({})
  const refresh = useCallback((connection: KnowledgeHubConnection, automatic = false) => {
    const id = connection.connectionId
    if (!isCurrent() || connection.state !== 'active') return Promise.resolve(undefined)
    const ongoing = requests.current.get(id)
    if (ongoing) return ongoing
    if (automatic && checked.current.has(id)) return Promise.resolve(undefined)
    checked.current.add(id)
    setStates(previous => ({
      ...previous, [id]: { generation: previous[id]?.generation ?? 0, pending: true },
    }))
    const request = (async (): Promise<RefreshResult> => {
      let failure: KnowledgeHubFailure | undefined
      let confirmed = false
      try {
        const result = await knowledgeHubApi.refreshConnection(serverId, id, connection.revision)
        if (!isCurrent() || result.connection.connectionId !== id) return undefined
        await reload()
        if (!isCurrent()) return undefined
        confirmed = true
        return null
      } catch (cause) {
        if (!isCurrent()) return undefined
        failure = classifyKnowledgeHubFailure(cause)
        if (failure.kind === 'revisionMismatch' || failure.kind === 'sessionExpired' || failure.kind === 'connectionMissing') {
          void reload()
        }
        return failure
      } finally {
        requests.current.delete(id)
        if (isCurrent()) {
          setStates(previous => {
            const generation = previous[id]?.generation ?? 0
            return {
              ...previous, [id]: { generation: confirmed ? generation + 1 : generation, pending: false, failure },
            }
          })
        }
      }
    })()
    requests.current.set(id, request)
    return request
  }, [isCurrent, reload, serverId])
  return { refresh, stateFor: (id: string | undefined) => (id && states[id]) || initial }
}
