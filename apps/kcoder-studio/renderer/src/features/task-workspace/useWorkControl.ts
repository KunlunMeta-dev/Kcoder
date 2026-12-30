import { workspacePathKey } from '@/lib/workspace-path-identity'
import {
  captureAccountContextRevision,
  listenAccountContextChanges,
} from '@/kcoder/accountContextEvents'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { requestLocalExecutor } from '@/host/localExecutor'
import type {
  ContinuousWorkControlState,
  ContinuousWorkObservationOutcome,
} from '@/kcoder/gateway/runtime/continuousWorks'

export type WorkControlAction = 'pause' | 'resume' | 'stop'
export type WorkControlReceiptState = ContinuousWorkControlState | 'reconciled'

export interface WorkControlReceipt {
  action: WorkControlAction
  state: WorkControlReceiptState
  requestId: string
}

export interface WorkControlRequest {
  workId: string
  threadId: string
  workspacePath: string
  revision: number
  action: WorkControlAction
}

export interface WorkControlApi {
  /** True only when the target negotiated the mutation capability. */
  enabled: boolean
  receipt: (workId: string, workspacePath?: string) => WorkControlReceipt | undefined
  submit: (request: WorkControlRequest) => Promise<void>
  recheck: (input: {
    workId: string
    workspacePath: string
  }) => Promise<ContinuousWorkObservationOutcome>
}

interface CapabilitySnapshot {
  owner: string
  control: boolean
}

interface ReceiptSnapshot {
  owner: string
  values: Record<string, WorkControlReceipt>
}

const receiptKey = (workId: string, path: string) =>
  JSON.stringify([workId, workspacePathKey(path)])
const noReceipts: Record<string, WorkControlReceipt> = {}
const requestIdFor = () => {
  const random = globalThis.crypto?.randomUUID?.()
  return random ?? `control-${Date.now()}-${Math.round(Math.random() * 1e9)}`
}

/**
 * Control receipts are per work and never inferred from a work observation.
 * An unknown outcome disables repeat submission until the user re-reads it.
 * Both snapshots carry their server owner, so switching targets cannot show a
 * receipt or capability from the previous one.
 */
export function useWorkControl(serverId: string): WorkControlApi {
  const [capability, setCapability] = useState<CapabilitySnapshot>()
  const [receipts, setReceipts] = useState<ReceiptSnapshot>()

  const [generation, setGeneration] = useState(0)
  useEffect(
    () =>
      listenAccountContextChanges(id => {
        if (id === serverId) {
          setGeneration(previous => previous + 1)
          setCapability(undefined)
          setReceipts(undefined)
        }
      }),
    [serverId]
  )
  useEffect(() => {
    if (!serverId) return
    let active = true
    void requestLocalExecutor<{ control?: boolean }>('runtime.continuousWork.capabilities', {
      deviceId: serverId,
    })
      .then(value => {
        if (!active) return
        setCapability({ owner: serverId, control: value?.control === true })
      })
      .catch(() => {
        if (!active) return
        setCapability({ owner: serverId, control: false })
      })
    return () => {
      active = false
    }
  }, [serverId, generation])

  const enabled = capability?.owner === serverId && capability.control === true
  const values = receipts?.owner === serverId ? receipts.values : noReceipts
  const valuesOwner = useRef(serverId)
  const valuesRef = useRef(values)
  useEffect(() => {
    valuesOwner.current = serverId
    valuesRef.current = values
  }, [serverId, values])

  const publish = useCallback(
    (workId: string, receipt: WorkControlReceipt) => {
      if (valuesOwner.current !== serverId) return
      valuesRef.current = { ...valuesRef.current, [workId]: receipt }
      setReceipts(previous => {
        const base = previous?.owner === serverId ? previous.values : {}
        return { owner: serverId, values: { ...base, [workId]: receipt } }
      })
    },
    [serverId]
  )

  const submit = useCallback(
    async ({ workId, threadId, workspacePath, revision, action }: WorkControlRequest) => {
      if (!enabled) return
      // A lost reply is not proof that nothing happened; require a re-read.
      const key = receiptKey(workId, workspacePath)
      const currentAccount = captureAccountContextRevision()
      if (
        valuesOwner.current !== serverId ||
        ['accepted', 'settling', 'unknown'].includes(valuesRef.current[key]?.state)
      )
        return
      const requestId = requestIdFor()
      publish(key, { action, state: 'accepted', requestId })
      try {
        const outcome = await requestLocalExecutor<{
          state?: unknown
          workId?: unknown
          requestId?: unknown
        }>('runtime.continuousWork.control', {
          deviceId: serverId,
          workspacePath,
          threadId,
          workId,
          requestId,
          expectedRevision: revision,
          action,
          target: { kind: 'work' },
        })
        const state =
          outcome?.workId === workId && outcome?.requestId === requestId
            ? (outcome.state as WorkControlReceiptState)
            : 'unknown'
        if (currentAccount(serverId)) publish(key, { action, state, requestId })
      } catch {
        if (currentAccount(serverId)) publish(key, { action, state: 'unknown', requestId })
      }
    },
    [enabled, publish, serverId]
  )

  const recheck = useCallback(
    async ({ workId, workspacePath }: { workId: string; workspacePath: string }) => {
      const key = receiptKey(workId, workspacePath)
      const currentAccount = captureAccountContextRevision()
      const receipt = valuesRef.current[key]
      const outcome = await requestLocalExecutor<ContinuousWorkObservationOutcome>(
        'runtime.continuousWork.read',
        { deviceId: serverId, workspacePath, workId }
      ).catch(() => ({ status: 'unavailable' as const }))
      if (
        currentAccount(serverId) &&
        receipt &&
        valuesRef.current[key] === receipt &&
        outcome?.status === 'ready' &&
        outcome.work?.workId === workId
      )
        publish(key, { ...receipt, state: 'reconciled' })
      return outcome
    },
    [publish, serverId]
  )

  return useMemo(
    () => ({
      enabled,
      receipt: (workId: string, workspacePath?: string) => {
        if (workspacePath !== undefined) return values[receiptKey(workId, workspacePath)]
        const matches = Object.entries(values).filter(([key]) => JSON.parse(key)[0] === workId)
        return matches.length === 1 ? matches[0][1] : undefined
      },
      submit,
      recheck,
    }),
    [enabled, recheck, submit, values]
  )
}
