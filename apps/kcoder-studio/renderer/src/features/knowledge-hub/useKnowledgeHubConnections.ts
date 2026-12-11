import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { knowledgeHubApi, type KnowledgeHubConnection } from '@/kcoder/knowledgeHubApi'
import { subscribeKnowledgeHubConnectionChanged } from '@/kcoder/gatewayKnowledgeHub'
import {
  applyKnowledgeHubConnectionChange,
  upsertKnowledgeHubConnection,
} from '../../../../shared/knowledgeHubLogic'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { deferEffect } from './knowledgeHubFormat'

export {
  applyKnowledgeHubConnectionChange,
  isOpenKnowledgeHubConnection,
  pickKnowledgeHubConnection,
  upsertKnowledgeHubConnection,
} from '../../../../shared/knowledgeHubLogic'

export type KnowledgeHubConnectionsPhase = 'loading' | 'unsupported' | 'ready' | 'failed'

export interface KnowledgeHubConnectionsState {
  serverId: string
  phase: KnowledgeHubConnectionsPhase
  connections: KnowledgeHubConnection[]
  failure: KnowledgeHubFailure | null
  failedAt: number | null
}

const initial = (serverId: string): KnowledgeHubConnectionsState => ({
  serverId,
  phase: 'loading',
  connections: [],
  failure: null,
  failedAt: null,
})

/**
 * Target-side connection records for one runtime target. Notifications and
 * successful mutations update the projection; a failed reload keeps it.
 */
export function useKnowledgeHubConnections(serverId: string, isTargetCurrent: () => boolean) {
  const [state, setState] = useState<KnowledgeHubConnectionsState>(() => initial(serverId))
  const generation = useRef(0)
  const current = useRef(serverId)
  useLayoutEffect(() => {
    current.current = serverId
  })
  const view = state.serverId === serverId ? state : initial(serverId)

  const reload = useCallback(async () => {
    const ticket = ++generation.current
    const owner = serverId
    const live = () =>
      ticket === generation.current && current.current === owner && isTargetCurrent()
    try {
      const result = await knowledgeHubApi.listConnections(owner)
      if (!live()) return
      setState({
        serverId: owner,
        phase: 'ready',
        connections: result.connections,
        failure: null,
        failedAt: null,
      })
    } catch (cause) {
      if (!live()) return
      const failure = classifyKnowledgeHubFailure(cause)
      if (failure.kind === 'scopeChanged') return
      setState(previous => {
        const base = previous.serverId === owner ? previous : initial(owner)
        if (failure.kind === 'unsupported')
          return { ...initial(owner), phase: 'unsupported', failure }
        return {
          ...base,
          phase: base.phase === 'ready' ? 'ready' : 'failed',
          failure,
          failedAt: Date.now(),
        }
      })
    }
  }, [serverId, isTargetCurrent])

  useEffect(() => deferEffect(() => void reload()), [reload])

  useEffect(
    () =>
      subscribeKnowledgeHubConnectionChanged(event => {
        if (event.serverId !== current.current) return
        setState(previous =>
          previous.serverId !== event.serverId || previous.phase !== 'ready'
            ? previous
            : { ...previous, connections: applyKnowledgeHubConnectionChange(previous.connections, event) }
        )
      }),
    []
  )

  /** Apply an authoritative mutation receipt from this client. */
  const applyConnection = useCallback(
    (connection: KnowledgeHubConnection) =>
      setState(previous =>
        previous.serverId !== serverId
          ? previous
          : {
              ...previous,
              phase: 'ready',
              connections: upsertKnowledgeHubConnection(previous.connections, connection),
            }
      ),
    [serverId]
  )
  const forgetConnection = useCallback(
    (connectionId: string) =>
      setState(previous =>
        previous.serverId !== serverId
          ? previous
          : {
              ...previous,
              connections: previous.connections.filter(item => item.connectionId !== connectionId),
            }
      ),
    [serverId]
  )
  return { ...view, reload, applyConnection, forgetConnection }
}
