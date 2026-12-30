import { normalizeRuntimeSubagentStatus, runtimeSubagentName } from '../pane/subagentState'
import { createElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { createRuntimeWorkApi } from '@/api/runtimeWork'
import type {
  RuntimeSubagentArtifactResponse,
  RuntimeSubagentSteerResponse,
  RuntimeTaskAddress,
} from '@/types/api'
import type { RuntimeSubagentStatus } from '@/types/workbench'
import type {
  RuntimeSubagentListResponse,
  RuntimeSubagentReceipt,
  RuntimeSubagentSummary,
  RuntimeSourceAgent,
} from '@/types/subagents'
import { receiptAsSteer } from '@/types/subagents'
import { SubagentCommandJournal } from '@/features/subagents/subagentCommandJournal'
import type { SubagentWorkspaceProps } from '@/features/subagents/SubagentWorkspace'
import type {
  SubagentArtifactPage,
  SubagentCommand,
} from '@/features/subagents/subagentWorkspaceState'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { useSubagentConversationSource } from '@/features/subagents/useSubagentConversation'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { isRuntimeInputRejected, RuntimeInputRejectedError } from '@/kcoder/rpcOutcome'
import { useRuntimeTaskReadAddress } from '../pane/useRuntimeTaskReadAddress'
import { useSubagentFollowupQueue, type SubagentFollowupReceipt } from './useSubagentFollowupQueue'

type Api = ReturnType<typeof createRuntimeWorkApi>
type ListRefreshCause = 'poll' | 'event' | 'mutation'
type FollowupQueue = ReturnType<typeof useSubagentFollowupQueue>
type FollowupOptions = Parameters<typeof useSubagentFollowupQueue>[0]
type Worker = { summary: RuntimeSubagentSummary; scope: string; queueKey: string }
type CommandHistory = {
  generation: number
  items: (SubagentCommand & SubagentFollowupReceipt)[]
  epoch: number
  count: number
  limit: number
}
type AgentObservation = {
  api: Api
  address: RuntimeTaskAddress
  scope: string
  value: RuntimeSubagentListResponse
  generation: number
  connected: boolean
}
const terminal = new Set(['applied', 'rejected', 'dead_letter', 'cancelled', 'closed'])
const resumable = new Set(['completed', 'failed'])
const steerable = new Set(['pending', 'running', 'paused'])

function workerScope(observation: AgentObservation, summary: RuntimeSubagentSummary): string {
  return `${observation.value.journalScope}:${JSON.stringify([summary.agentId, summary.presentation?.journalScope ?? 'legacy'])}`
}

function openJournal(scope: string): SubagentCommandJournal {
  return new SubagentCommandJournal(window.localStorage, scope)
}

function WorkerFollowupController({ options, onChange }: {
  options: FollowupOptions
  onChange: (key: string, queue: FollowupQueue) => void
}) {
  const queue = useSubagentFollowupQueue(options)
  useLayoutEffect(() => onChange(options.key, queue), [onChange, options.key, queue])
  return null
}

/** Reset one presentation deadline after any read; the original refresh retains request ownership. */
function useSubagentRefresh<Owner>(
  refresh: (cause?: ListRefreshCause, owner?: Owner) => Promise<void>, active: boolean, initialCause: 'poll' | 'event'
) {
  const clock = useRef<{ refresh: typeof refresh; schedule: (delay?: number) => void } | null>(null)
  const read = useCallback((cause?: ListRefreshCause, owner?: Owner) => {
    const lifetime = clock.current?.refresh === refresh ? clock.current : null
    lifetime?.schedule()
    return refresh(cause, owner).finally(() => lifetime?.schedule(15_000))
  }, [refresh])
  useEffect(() => {
    if (!active) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (delay?: number) => {
      clearTimeout(timer)
      if (!stopped && delay !== undefined && document.visibilityState !== 'hidden')
        timer = setTimeout(() => { void read('poll').catch(() => undefined) }, delay)
    }
    const lifetime = { refresh, schedule }
    clock.current = lifetime
    const displayRead = (cause: 'poll' | 'event') => {
      if (document.visibilityState !== 'hidden') void read(cause).catch(() => undefined)
      else schedule()
    }
    const foreground = () => displayRead('poll')
    timer = setTimeout(() => displayRead(initialCause), 0)
    document.addEventListener('visibilitychange', foreground)
    window.addEventListener('focus', foreground)
    return () => {
      stopped = true
      schedule()
      if (clock.current === lifetime) clock.current = null
      document.removeEventListener('visibilitychange', foreground)
      window.removeEventListener('focus', foreground)
    }
  }, [active, initialCause, read, refresh])
  return read
}

function activityRevision(activity: RuntimeSubagentStatus[], selectedId: string | undefined) {
  return JSON.stringify(activity.map(({ updatedAtMs, ...status }) => ({
    ...status,
    // Only the open worker needs fresh progress details on timestamp-only updates.
    ...(status.agentId === selectedId ? { updatedAtMs } : {}),
  })).sort((left, right) => left.id.localeCompare(right.id)))
}
function receiptCommand(
  receipt: RuntimeSubagentReceipt, agentId: string, threadId: string
): SubagentCommand & SubagentFollowupReceipt {
  const ownedRunId = (run: RuntimeSubagentReceipt['backgroundRun']) =>
    run?.agentId === agentId && run.parentSessionId === threadId ? run.runId : undefined
  return {
    clientMessageId: receipt.clientMessageId,
    messageId: receipt.messageId,
    message: receipt.bodySummary,
    status: receipt.status,
    createdAtMs: receipt.acceptedAtMs,
    admittedRunId: ownedRunId(receipt.backgroundRun),
    appliedRunId: ownedRunId(receipt.appliedBackgroundRun),
  }
}
function statusOf(
  summary: RuntimeSubagentSummary,
  activity?: RuntimeSubagentStatus
): RuntimeSubagentStatus {
  return {
    ...activity,
    id: summary.agentId,
    agentId: summary.agentId,
    agentPath: summary.agentId,
    agentName:
      summary.agentName ||
      summary.presentation?.goal
        ?.split('\n')
        .map(line => line.trim())
        .find(line => line && !/^(?:task|任务)\s*[:：]$/i.test(line)) ||
      activity?.agentName ||
      runtimeSubagentName(summary.agentId),
    status: normalizeRuntimeSubagentStatus(summary.status),
    ...(summary.headStatus ? { steerStatus: summary.headStatus } : {}),
  }
}
function artifactPage(value: RuntimeSubagentArtifactResponse): SubagentArtifactPage {
  return {
    content: value.content,
    truncated: value.truncated,
    offset: value.offset ?? 0,
    nextOffset: value.nextOffset,
    revision: value.revision ?? 'legacy-single-page',
    size: value.size ?? new TextEncoder().encode(value.content).byteLength,
  }
}

/** Presentation of existing workers. The parent session and composer stay mounted. */
export function useSubagentWorkspaceHost(
  api: Api | undefined,
  address: RuntimeTaskAddress | null | undefined,
  activity: RuntimeSubagentStatus[],
  parentLabel?: string,
  active = true
) {
  const readAddress = useRuntimeTaskReadAddress(address)
  const taskScope = address
    ? JSON.stringify([address.deviceId, address.taskId, address.threadId ?? null])
    : ''
  const [selected, setSelected] = useState<{
    scope: string
    id: string
    workflowRunId?: string
    workflowNodeId?: string
  } | null>(null)
  const [observation, setObservation] = useState<AgentObservation | null>(null)
  const [commands, setCommands] = useState<Record<string, CommandHistory>>({})
  const [queues, setQueues] = useState<Record<string, FollowupQueue>>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const generation = useRef(0)
  const refreshFlight = useRef<{
    scope: string
    generation: number
    trailing: false | ListRefreshCause
    promise: Promise<void>
  } | null>(null)
  const authority = useRef<{ scope: string; journalScope: string } | null>(null)
  const snapshotRevisions = useRef(new Map<string, string>())
  const selectedId = selected?.scope === taskScope ? selected.id : undefined
  const currentObservation = observation?.scope === taskScope && observation.api === api && observation.address === readAddress ? observation : null
  const workers: Worker[] = currentObservation && address ? currentObservation.value.agents.map(summary => {
    const scope = workerScope(currentObservation, summary)
    return { summary, scope, queueKey: `${address.deviceId}:subagent:${scope}` }
  }) : []
  const worker = workers.find(item => item.summary.agentId === selectedId)
  const summary = worker?.summary
  const journalScope = worker?.scope ?? ''
  const queueWorkers = workers.filter(item => item === worker || queues[item.queueKey]?.items.length)
  const commandScopes = JSON.stringify(queueWorkers.map(item => item.scope).sort())
  const currentState = { api, address, readAddress, taskScope, active, observation: currentObservation, queueWorkers }
  const current = useRef(currentState)
  useLayoutEffect(() => {
    current.current = currentState
  })
  const history = commands[journalScope]?.generation === currentObservation?.generation
    ? commands[journalScope] ?? null
    : null
  const conversationSupported = Boolean(currentObservation?.value.capabilities.conversationStream)
  // Streaming increments reach the workspace through `conversationSource`; this pane
  // root re-renders only when the observation's lifecycle summary changes.
  const { handle: conversationSource, summary: conversation } = useSubagentConversationSource(
    api,
    readAddress,
    selectedId,
    conversationSupported && Boolean(summary),
    { runId: summary?.backgroundRun?.runId, ownerScope: currentObservation?.value.journalScope },
    active
  )
  const valid = useCallback((scope: string, requestGeneration: number) =>
    current.current.api === api && current.current.readAddress === readAddress &&
      current.current.taskScope === scope && generation.current === requestGeneration, [api, readAddress])

  const readList = useCallback(
    (cause: ListRefreshCause = 'event') => {
      const host = current.current
      if (!host.api || !host.readAddress || !valid(taskScope, generation.current)) return Promise.resolve()
      const captured = generation.current
      const existing = refreshFlight.current
      if (existing?.scope === taskScope && existing.generation === captured) {
        if (cause !== 'poll' && existing.trailing !== 'mutation') existing.trailing = cause
        return existing.promise
      }

      const flight: NonNullable<typeof refreshFlight.current> = {
        scope: taskScope,
        generation: captured,
        trailing: false,
        promise: Promise.resolve(),
      }
      const readOnce = async (mutation: boolean) => {
        const currentHost = current.current
        if (
          !currentHost.api ||
          (!currentHost.active && !mutation) ||
          !currentHost.readAddress ||
          currentHost.taskScope !== taskScope ||
          !valid(taskScope, captured)
        )
          return
        try {
          const value = await currentHost.api.listRuntimeSubagents({ address: currentHost.readAddress })
          if (valid(taskScope, captured)) {
            if (
              authority.current?.scope === taskScope &&
              authority.current.journalScope !== value.journalScope
            ) {
              generation.current += 1
              setSelected(null)
              setCommands({})
              setQueues({})
              setDrafts({})
              snapshotRevisions.current.clear()
            }
            authority.current = { scope: taskScope, journalScope: value.journalScope }
            setObservation({
              api: currentHost.api,
              address: currentHost.readAddress,
              scope: taskScope,
              value,
              generation: generation.current,
              connected: true,
            })
          }
        } catch {
          if (valid(taskScope, captured))
            setObservation(previous =>
              previous?.scope === taskScope ? { ...previous, connected: false } : null
            )
        }
      }

      const run = async () => {
        let next: false | ListRefreshCause = cause
        while (next && valid(taskScope, captured)) {
          // Hidden presentation waits; an accepted mutation still needs its authoritative read.
          if (next !== 'mutation' && (!current.current.active || document.visibilityState === 'hidden')) return
          flight.trailing = false
          await readOnce(next === 'mutation')
          next = flight.trailing
        }
      }
      flight.promise = Promise.resolve()
        .then(run)
        .finally(() => {
          if (refreshFlight.current === flight) refreshFlight.current = null
        })
      refreshFlight.current = flight
      return flight.promise
    },
    [taskScope, valid]
  )
  const refreshList = useSubagentRefresh(readList, active, 'event')
  useEffect(() => {
    generation.current += 1
    const effectGeneration = generation.current
    snapshotRevisions.current.clear()
    const stop = listenAccountContextChanges(target => {
      if (target !== address?.deviceId) return
      generation.current += 1
      // Never render one account's public artifacts or recovery handles for another.
      setSelected(null)
      setObservation(null)
      setCommands({})
      setQueues({})
      setDrafts({})
      authority.current = null
      snapshotRevisions.current.clear()
    })
    return () => {
      generation.current += 1
      if (
        refreshFlight.current?.scope === taskScope &&
        refreshFlight.current.generation === effectGeneration
      )
        refreshFlight.current = null
      stop()
    }
  }, [refreshList, address?.deviceId, taskScope])

  const previousActivity = useRef(activity)
  useEffect(() => {
    const previous = previousActivity.current
    previousActivity.current = activity
    if (previous === activity || !active || document.visibilityState === 'hidden') return
    if (activityRevision(previous, selectedId) !== activityRevision(activity, selectedId))
      void refreshList()
  }, [activity, selectedId, active, refreshList])

  const requireWorker = (owner: Worker | undefined) => {
    const live = current.current
    const liveObservation = live.observation
    if (!currentObservation || !liveObservation || !valid(taskScope, currentObservation.generation))
      throw new Error('subagent account or target changed')
    if (!live.active || !live.api || !live.address || !liveObservation.connected || !owner)
      throw new Error('subagent host is disconnected')
    const liveWorker = liveObservation.value.agents.find(item => item.agentId === owner.summary.agentId)
    if (!liveWorker || workerScope(liveObservation, liveWorker) !== owner.scope)
      throw new Error('subagent command owner changed')
    return {
      api: live.api, address: live.address, agentId: liveWorker.agentId, generation: generation.current,
      worker: liveWorker, observation: liveObservation,
    }
  }
  const requireHost = () => requireWorker(worker)
  const commandFlights = useRef(new Map<string, {
    generation: number
    promise: Promise<void>
    trailing: boolean
  }>())
  const readCommands = useCallback(async (cause: ListRefreshCause = 'event', original?: Worker) => {
    const host = current.current
    const observation = host.observation
    if ((!host.active && cause !== 'mutation') || !host.api || !host.readAddress ||
      !observation?.connected || !observation.value.capabilities.receipts)
      return
    const { api, readAddress } = host
    const { generation: captured, value } = observation
    if (!valid(taskScope, captured)) return

    const requests = original ? [original] : host.queueWorkers
    await Promise.allSettled(requests.map(async ({ scope, summary: { agentId } }) => {
      const readIsCurrent = () => {
        if (!valid(taskScope, captured)) return false
        const live = current.current.observation
        return original
          ? Boolean(live?.value.agents.some(item => item.agentId === agentId && workerScope(live, item) === scope))
          : current.current.queueWorkers.some(item => item.scope === scope)
      }
      const existing = commandFlights.current.get(scope)
      if (existing?.generation === captured) {
        if (cause !== 'poll') existing.trailing = true
        return existing.promise
      }
      const flight = { generation: captured, promise: Promise.resolve(), trailing: false }
      const readOnce = async () => {
        let offset = 0
        let epoch: number | undefined
        let retainedCount = 0
        let limit = 256
        const receipts = new Map<string, SubagentCommand & SubagentFollowupReceipt>()
        // The server retains at most 256 identities. Continuation always carries its epoch.
        for (let page = 0; page < 4; page += 1) {
          const result = await api.listRuntimeSubagentCommands({
            address: readAddress, agentId, offset, limit: 64, receiptEpoch: epoch,
          })
          if (!readIsCurrent()) return
          if (
            !Number.isSafeInteger(result.receiptEpoch) ||
            result.receiptEpoch < 0 ||
            result.retainedCount < 0 ||
            result.retainedCount > 256 ||
            result.retainedLimit > 256
          )
            throw new Error('subagent command journal bounds are invalid')
          if (epoch !== undefined && epoch !== result.receiptEpoch)
            throw new Error('subagent command epoch changed')
          epoch = result.receiptEpoch
          retainedCount = result.retainedCount
          limit = result.retainedLimit
          for (const receipt of result.receipts) {
            receipts.set(receipt.clientMessageId, receiptCommand(receipt, agentId, value.threadId))
          }
          if (result.nextOffset === undefined) break
          if (result.nextOffset <= offset) throw new Error('subagent command cursor did not advance')
          offset = result.nextOffset
        }
        const recovery = openJournal(scope)
        recovery.retireBeforeEpoch(epoch ?? 0)
        for (const intent of recovery.load()) {
          const receipt = receipts.get(intent.clientMessageId)
          if (receipt) {
            recovery.update(receipt)
            continue
          }
          const observed = await api.readRuntimeSubagentCommand({
            address: readAddress, agentId, clientMessageId: intent.clientMessageId,
          })
          if (!readIsCurrent()) return
          if (observed.receiptEpoch !== epoch) throw new Error('subagent command epoch changed')
          const command = observed.receipt
            ? receiptCommand(observed.receipt, agentId, value.threadId)
            : { ...intent, message: '', status: 'unknown' }
          if (observed.receipt) recovery.update(command)
          receipts.set(intent.clientMessageId, command)
        }
        if (!readIsCurrent()) return
        setCommands(previous => {
          const prior = previous[scope]
          if (prior?.generation === captured && prior.epoch > (epoch ?? 0)) return previous
          if (prior?.generation === captured && prior.epoch === (epoch ?? 0)) {
            // A concurrently checked terminal receipt cannot regress to an older list snapshot.
            for (const item of prior.items) {
              if (terminal.has(item.status) && !terminal.has(receipts.get(item.clientMessageId)?.status ?? '')) {
                receipts.set(item.clientMessageId, item)
              }
            }
          }
          return {
            ...previous,
            [scope]: { generation: captured, items: [...receipts.values()], epoch: epoch ?? 0, count: retainedCount, limit },
          }
        })
      }
      flight.promise = Promise.resolve().then(async () => {
        while (readIsCurrent()) {
          flight.trailing = false
          await readOnce()
          if (!flight.trailing) break
        }
      }).finally(() => {
        if (commandFlights.current.get(scope) === flight) commandFlights.current.delete(scope)
      })
      commandFlights.current.set(scope, flight)
      return flight.promise
    }))
    // The owner set changes only on selection/queue ownership, not on every receipt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskScope, valid, active, commandScopes, currentObservation?.connected, currentObservation?.value.capabilities.receipts])
  const refreshCommands = useSubagentRefresh(readCommands, active, 'poll')
  const observedRunId = summary?.backgroundRun?.runId
  const observedRunStatus = summary?.status
  useEffect(() => {
    if (active && observedRunId && observedRunId === conversation.runId &&
      steerable.has(observedRunStatus ?? '') && resumable.has(conversation.status ?? ''))
      void refreshList('event').catch(() => undefined)
  }, [active, observedRunId, observedRunStatus, conversation.runId, conversation.status, refreshList])

  const read = async (
    agentId: string,
    kind: 'output' | 'transcript',
    offset: number,
    tail = false
  ) => {
    const host = requireHost()
    if (agentId !== host.agentId) throw new Error('subagent view identity changed')
    const key = `${journalScope}:${kind}`
    const value = await host.api.readSubagentArtifact({
      address: host.address,
      agentId,
      kind,
      limit: 64 * 1024,
      ...(tail
        ? { tail: true }
        : { offset, ...(offset > 0 ? { revision: snapshotRevisions.current.get(key) } : {}) }),
    })
    if (!valid(taskScope, host.generation)) throw new Error('subagent target changed')
    if (value.revision) snapshotRevisions.current.set(key, value.revision)
    return artifactPage(value)
  }
  const agentActivity = summary
    ? activity.find(item => item.agentId === summary.agentId)
    : undefined
  const draft = drafts[journalScope] ?? ''
  const capabilities = currentObservation?.value.capabilities
  const supportsExactFollowups = (target: Worker) => Boolean(
    target.summary.backgroundRun && capabilities?.exactControl && capabilities?.exactContinuation
  )
  const canUseExactFollowups = Boolean(worker && supportsExactFollowups(worker))
  const sendSteer = async (
    owner: Worker | undefined, id: string, message: string, clientMessageId: string, expectedRunId?: string,
    mode?: Parameters<FollowupOptions['send']>[1]
  ) => {
    if (!owner) throw new RuntimeInputRejectedError('subagent view identity changed')
    let host
    try {
      host = requireWorker(owner)
    } catch (error) {
      throw new RuntimeInputRejectedError(error)
    }
    const continuation = resumable.has(owner.summary.status)
    const supportsExact = continuation
      ? host.observation.value.capabilities.exactContinuation
      : host.observation.value.capabilities.exactControl
    const run = supportsExact ? owner.summary.backgroundRun : undefined
    if (id !== host.agentId || (supportsExact && !run) ||
      (run && (run.agentId !== host.agentId ||
        run.parentSessionId !== host.observation.value.threadId ||
        (host.address.threadId != null && host.address.threadId !== run.parentSessionId) ||
        host.worker.backgroundRun?.runId !== run.runId ||
        continuation !== resumable.has(host.worker.status))) ||
      (mode && (!run || continuation || !steerable.has(host.worker.status))) ||
      (mode === 'interrupt' && (!host.observation.value.capabilities.interruptAndSend ||
        !['running', 'pending'].includes(host.worker.status))) ||
      (expectedRunId !== undefined && ((!mode && !continuation) || run?.runId !== expectedRunId)))
      throw new RuntimeInputRejectedError('subagent run identity changed before sending')
    const receipt = await host.api.steerRuntimeSubagent({
      address: run ? { ...host.address, threadId: run.parentSessionId } : host.address,
      agentId: id,
      message,
      clientMessageId,
      ...(run ? { expectedBackgroundRun: run } : {}),
      ...(run && continuation ? { continueOriginalRun: true } : {}),
      ...(mode === 'interrupt' ? { interruptAndSend: true } : {}),
    })
    if (!valid(taskScope, host.generation)) throw new Error('subagent target changed')
    void refreshList('mutation')
    void refreshCommands('mutation', owner).catch(() => undefined)
    return receipt
  }
  const canSendFollowups = Boolean(
    conversationSupported && !conversation.error && capabilities?.steering &&
    capabilities.receipts && history !== null
  )
  const sendQueuedFollowup = useStableEvent(async (
    owner: Worker, scope: string, ownerGeneration: number | undefined,
    item: Parameters<FollowupOptions['send']>[0], mode?: Parameters<FollowupOptions['send']>[1]
  ) => {
    const command: SubagentCommand = {
      clientMessageId: item.subagentClientMessageId,
      message: item.content,
      status: 'sending',
    }
    let recovery: SubagentCommandJournal
    try {
      if (ownerGeneration === undefined || !valid(scope, ownerGeneration))
        throw new Error('subagent account or target changed')
      requireWorker(owner)
      recovery = openJournal(owner.scope)
      recovery.remember(command)
    } catch (error) {
      throw new RuntimeInputRejectedError(error)
    }
    let receipt: RuntimeSubagentSteerResponse
    try {
      receipt = await sendSteer(owner, owner.summary.agentId, item.content, command.clientMessageId, item.turnId, mode)
    } catch (error) {
      if (isRuntimeInputRejected(error) && valid(scope, ownerGeneration)) {
        try {
          recovery.update({ ...command, status: 'rejected' })
        } catch {
          // The command was rejected before it could reach the target.
        }
      }
      throw error
    }
    try {
      recovery.update({ ...command, status: receipt.status, messageId: receipt.messageId })
    } catch {
      // Refresh will reconcile the command against its durable target receipt.
    }
    return receipt
  })
  const registerQueue = useCallback((key: string, queue: FollowupQueue) => {
    setQueues(previous => previous[key] === queue ? previous : { ...previous, [key]: queue })
  }, [])
  const followupQueue = worker ? queues[worker.queueKey] : undefined
  const followupQueueControllers = queueWorkers.filter(supportsExactFollowups).map(owner => {
    const ownerHistory = commands[owner.scope]
    const reviewed = ownerHistory?.generation === currentObservation?.generation ? ownerHistory : undefined
    const queueCapacity = Math.max(0, (reviewed?.limit ?? 256) - (reviewed?.count ?? 0))
    const connected = Boolean(
      active && currentObservation?.connected && capabilities?.steering && capabilities.receipts && reviewed
    )
    const options: FollowupOptions = {
      key: owner.queueKey,
      canQueue: connected && (steerable.has(owner.summary.status) || resumable.has(owner.summary.status)),
      canDispatch: connected && queueCapacity > 0 && resumable.has(owner.summary.status),
      canGuide: connected && queueCapacity > 0 && steerable.has(owner.summary.status),
      canInterrupt: connected && queueCapacity > 0 && capabilities?.interruptAndSend === true &&
        ['pending', 'running'].includes(owner.summary.status),
      runId: owner.summary.backgroundRun?.runId,
      commandEpoch: reviewed?.epoch,
      capacity: queueCapacity,
      receipts: reviewed?.items,
      send: (item, mode) => sendQueuedFollowup(owner, taskScope, currentObservation?.generation, item, mode),
    }
    return createElement(WorkerFollowupController, { key: owner.queueKey, options, onChange: registerQueue })
  })
  const canInterrupt = canSendFollowups && capabilities?.interruptAndSend && capabilities.exactControl &&
    summary?.backgroundRun && ['pending', 'running'].includes(summary.status)
  // Every closure below reads only values listed in the dependencies, so a stable object
  // lets the memoized workspace skip renders caused by unrelated parent-pane updates.
  const workspace = useMemo<SubagentWorkspaceProps | null>(() => summary && currentObservation
      ? {
          agent: {
            ...statusOf(summary, agentActivity),
            ...(conversation.observedActive === false &&
            normalizeRuntimeSubagentStatus(summary.status) === 'running'
              ? {
                  status: conversation.latestAssistantInterrupted
                    ? ('interrupted' as const)
                    : ('done' as const),
                }
              : {}),
          },
          parentLabel,
          role: summary.presentation?.role,
          goal: summary.presentation?.goal,
          directory: summary.presentation?.directory,
          progress: summary.presentation?.progress,
          runId: summary.backgroundRun?.runId,
          workflowRunId: selected?.workflowRunId,
          workflowNodeId: selected?.workflowNodeId,
          connected: currentObservation.connected && !conversation.error,
          conversationSource: conversationSupported ? conversationSource : undefined,
          conversationActive: conversation.observedActive,
          conversationLoading: conversation.loading,
          conversationError: conversation.error,
          conversationKey: conversation.key,
          conversationRunId: conversation.runId,
          conversationActivityTaskId: conversation.activityTaskId,
          toolsCatalogTaskId: address?.taskId,
          toolsCatalogServerId: address?.deviceId,
          draft,
          onDraftChange: value =>
            setDrafts(current => ({
              ...current,
              [journalScope]:
                typeof value === 'function' ? value(current[journalScope] ?? '') : value,
            })),
          onRestoreUnsentDraft: value => {
            if (!currentObservation || !valid(taskScope, currentObservation.generation)) return
            setDrafts(current => current[journalScope]
              ? current
              : { ...current, [journalScope]: value })
          },
          canSteer: canSendFollowups,
          canReadTranscript: currentObservation.value.capabilities.publicTranscript,
          onReadArtifact: (id, kind, offset) => read(id, kind, offset),
          onReadLatest: async (id, kind) => {
            const host = requireHost()
            if (id !== host.agentId) throw new Error('subagent view identity changed')
            return read(id, kind, 0, currentObservation.value.capabilities.pages)
          },
          onSteer: (id, message, clientMessageId) => sendSteer(worker, id, message, clientMessageId),
          onInterruptAndSend: canInterrupt
            ? (id, message, clientMessageId) => sendSteer(worker, id, message, clientMessageId, summary.backgroundRun?.runId, 'interrupt')
            : undefined,
          ...(canUseExactFollowups ? {
            onGuideQueuedFollowup: steerable.has(summary.status) ? id => followupQueue?.sendNow(id, 'guide') : undefined,
            onInterruptQueuedFollowup: canInterrupt ? id => followupQueue?.sendNow(id, 'interrupt') : undefined,
            onQueueFollowup: message => followupQueue?.enqueue(message) ?? false,
            followupRunPending: steerable.has(summary.status),
            queuedFollowups: followupQueue?.items,
            queuedFollowupsPaused: followupQueue?.paused,
            onCancelQueuedFollowup: followupQueue?.remove,
            onEditQueuedFollowup: (id: string) => {
              const content = followupQueue?.remove(id)
              if (!content) return
              setDrafts(current => ({
                ...current,
                [journalScope]: current[journalScope]
                  ? `${current[journalScope]}\n\n${content}`
                  : content,
              }))
            },
            onResumeQueuedFollowups: followupQueue?.resume,
            onReorderQueuedFollowups: followupQueue?.reorder,
          } : {}),
          onLookupCommand: async (id, clientMessageId) => {
            const host = requireHost()
            if (id !== host.agentId) throw new Error('subagent view identity changed')
            const value = await host.api.readRuntimeSubagentCommand({
              address: host.address,
              agentId: id,
              clientMessageId,
            })
            if (!valid(taskScope, host.generation)) throw new Error('subagent target changed')
            if (!value.receipt ||
              value.receipt.clientMessageId !== clientMessageId ||
              (value.agentId !== undefined && value.agentId !== id) ||
              (value.threadId !== undefined && value.threadId !== host.observation.value.threadId))
              return null
            const observed = receiptCommand(value.receipt, id, host.observation.value.threadId)
            try {
              openJournal(journalScope).update(observed)
            } catch {
              // The authoritative read also settles the in-memory queue when local storage fails.
            }
            setCommands(previous => {
              const prior = previous[journalScope]
              if (!prior || prior.generation !== host.generation || prior.epoch !== value.receiptEpoch)
                return previous
              const items = prior.items.filter(item => item.clientMessageId !== observed.clientMessageId)
              return { ...previous, [journalScope]: { ...prior, items: [...items, observed] } }
            })
            return { ...receiptAsSteer(value.receipt), agentId: id }
          },
          commandHistory: history?.items,
          commandEpoch: history?.epoch,
          retainedCommandCount: history?.count,
          commandLimit: history?.limit,
          canArchiveCommands:
            currentObservation.value.capabilities.receipts &&
            Boolean(
              history &&
              history.items.length === history.count &&
              history.items.every(item => terminal.has(item.status))
            ),
          onArchiveCommands: async (confirmedMessageIds, expectedEpoch) => {
            const host = requireHost()
            const value = await host.api.archiveRuntimeSubagentCommands({
              address: host.address,
              agentId: host.agentId,
              confirmedMessageIds,
              expectedEpoch,
            })
            if (!valid(taskScope, host.generation)) throw new Error('subagent target changed')
            if (
              !Number.isSafeInteger(value.receiptEpoch) ||
              value.receiptEpoch !== expectedEpoch + 1
            )
              throw new Error('subagent command archive epoch is unconfirmed')
            openJournal(journalScope).retireBeforeEpoch(value.receiptEpoch)
            setCommands(previous => ({
              ...previous,
              [journalScope]: {
                generation: host.generation, items: [], epoch: value.receiptEpoch,
                count: 0, limit: history?.limit ?? 256,
              },
            }))
            await refreshCommands('mutation', worker)
            return true
          },
          onCommandIntent: command => {
            requireHost()
            openJournal(journalScope).remember(command)
          },
          onCommandUpdate: command => {
            if (!currentObservation || !valid(taskScope, currentObservation.generation))
              throw new Error('subagent target changed')
            openJournal(journalScope).update(command)
          },
          canStop:
            conversation.observedActive !== false &&
            summary.presentation?.canStop === true &&
            currentObservation.value.capabilities.stop &&
            Boolean(summary.backgroundRun),
          onStop: async id => {
            const host = requireHost()
            if (id !== host.agentId || !summary.backgroundRun || !summary.presentation?.canStop)
              throw new Error('subagent cannot be stopped independently')
            const result = await host.api.stopRuntimeSubagent({
              address: host.address,
              agentId: id,
              expectedBackgroundRun: summary.backgroundRun,
            })
            if (!valid(taskScope, host.generation)) throw new Error('subagent target changed')
            await refreshList('mutation')
            if (!valid(taskScope, host.generation)) throw new Error('subagent target changed')
            return result
          },
          onClose: () => setSelected(null),
        }
      : null,
    // Scope-sensitive actions are rebuilt from the listed values each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      summary,
      currentObservation,
      agentActivity,
      conversation,
      conversationSource,
      conversationSupported,
      parentLabel,
      selected,
      address,
      api,
      draft,
      journalScope,
      history,
      selectedId,
      taskScope,
      refreshList,
      refreshCommands,
      canSendFollowups,
      canUseExactFollowups,
      canInterrupt,
      followupQueue,
    ]
  )
  const statuses = currentObservation
    ? currentObservation.value.agents.map(item =>
        statusOf(
          item,
          activity.find(agent => agent.agentId === item.agentId)
        )
      )
    : activity
  const sourceMatches = useCallback(
    (source?: RuntimeSourceAgent) =>
      Boolean(
        source &&
        summary &&
        currentObservation?.connected &&
        source.agentId === summary.agentId &&
        source.parentSessionId === currentObservation.value.threadId &&
        (source.backgroundRun
          ? source.backgroundRun.runId === summary.backgroundRun?.runId &&
            source.backgroundRun.agentId === summary.agentId &&
            source.backgroundRun.parentSessionId === currentObservation.value.threadId
          : !summary.backgroundRun)
      ),
    [summary, currentObservation]
  )
  return {
    statuses,
    workspace,
    followupQueueControllers,
    sourceMatches,
    openAgent: (id: string, workflowRunId?: string, workflowNodeId?: string) => {
      setSelected({ scope: taskScope, id, workflowRunId, workflowNodeId })
      void refreshList()
    },
  }
}
