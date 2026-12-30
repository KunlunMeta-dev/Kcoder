import { isRuntimeDebugEnabled } from '@/lib/diagnosticPreferences'
import type {
  RuntimeDeviceWorkspace,
  RuntimeGoalStatus,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'
import type { RuntimePaneTranscript } from '@/types/workbench'
import { runtimeNameForCurrentHost } from '@/kcoder/legacyRuntimeAbi'
import { RuntimeTaskMachine, getRuntimeTaskLifecycleKey } from './RuntimeTaskMachine'
import { advanceRuntimeWorkActivityWatermark } from './workListProjection'
import type {
  LocalTurnWait,
  RuntimeTaskLifecycleEvent,
  RuntimeTaskLifecycleSnapshot,
  RuntimeTaskLifecycleStoreSnapshot,
} from './types'

type Listener = () => void

interface SyncTranscriptOptions {
  preserveActiveTurn?: boolean
  settlesActiveTurn?: boolean
}

const EMPTY_STORE_SNAPSHOT: RuntimeTaskLifecycleStoreSnapshot = {
  version: 0,
  tasks: new Map(),
  runningTaskKeys: new Set(),
  unreadTaskKeys: new Set(),
}

export class RuntimeTaskLifecycleStore {
  private readonly machines = new Map<string, RuntimeTaskMachine>()
  private readonly listeners = new Set<Listener>()
  private readonly unreadStorageKey: string
  private readonly legacyUnreadStorageKey: string
  private readonly removedUnreadKeys = new Set<string>()
  private currentTaskKey: string | null = null
  private windowFocused = true
  private persistedUnreadSerialized: string | null = null
  private version = 0
  private snapshot = EMPTY_STORE_SNAPSHOT

  constructor(userId: number | string | null | undefined) {
    const scope = userId ?? 'anonymous'
    this.unreadStorageKey = `kcoder.runtimeTaskLifecycle.${scope}.unread.v1`
    this.legacyUnreadStorageKey = `wework.runtimeTaskLifecycle.${scope}.unread.v1`
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): RuntimeTaskLifecycleStoreSnapshot => this.snapshot

  getTask(address: RuntimeTaskAddress | null | undefined): RuntimeTaskLifecycleSnapshot | null {
    if (!address) return null
    return this.machines.get(getRuntimeTaskLifecycleKey(address))?.getSnapshot() ?? null
  }

  syncRuntimeWork(runtimeWork: RuntimeWorkListResponse | null | undefined): void {
    if (!runtimeWork) return

    let changed = false
    for (const { workspace, task } of collectRuntimeTasks(runtimeWork)) {
      const address = getRuntimeTaskAddress(workspace, task)
      changed =
        this.reduceMachine(address, {
          type: 'executor_snapshot_received',
          address,
          task,
        }) || changed
    }
    if (changed) this.publish()
  }

  setCurrentTask(address: RuntimeTaskAddress | null | undefined): void {
    const nextKey = address ? getRuntimeTaskLifecycleKey(address) : null
    if (nextKey === this.currentTaskKey) return
    this.currentTaskKey = nextKey
    if (address && this.windowFocused) {
      this.dispatch(address, { type: 'marked_read' })
      return
    }
    this.publish()
  }

  setWindowFocused(focused: boolean): void {
    if (this.windowFocused === focused) return
    this.windowFocused = focused
    if (focused && this.currentTaskKey) {
      const machine = this.machines.get(this.currentTaskKey)
      if (machine?.dispatch({ type: 'marked_read' })) this.publish()
    }
  }

  sendRequested(address: RuntimeTaskAddress, localWait?: LocalTurnWait): void {
    this.dispatch(address, { type: 'send_requested', activityWatermark: advanceRuntimeWorkActivityWatermark(), localWait })
  }

  sendAccepted(address: RuntimeTaskAddress, localWait?: LocalTurnWait): void {
    this.dispatch(address, { type: 'send_accepted', localWait })
  }

  sendRejected(address: RuntimeTaskAddress, clientMessageId?: string): void {
    this.dispatch(address, { type: 'send_rejected', activityWatermark: advanceRuntimeWorkActivityWatermark(), clientMessageId })
  }

  stopRequested(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'stop_requested' })
  }

  stopRejected(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'stop_rejected' })
  }

  executorStarted(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'executor_started' })
  }

  executorSettled(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'executor_settled', activityWatermark: advanceRuntimeWorkActivityWatermark() })
  }

  turnStarted(address: RuntimeTaskAddress, turnId?: string): void {
    this.dispatch(address, { type: 'turn_started', turnId })
  }

  turnSettled(address: RuntimeTaskAddress, turnId?: string): void {
    this.dispatch(address, { type: 'turn_settled', turnId, activityWatermark: advanceRuntimeWorkActivityWatermark() })
  }

  syncTranscript(
    address: RuntimeTaskAddress,
    transcript: RuntimePaneTranscript,
    options: SyncTranscriptOptions = {}
  ): void {
    const hasStreamingAssistant = transcript.messages.some(
      message => message.role === 'assistant' && message.status === 'streaming'
    )
    const hasSettledAssistant = transcript.messages.some(
      message => message.role === 'assistant' && message.status !== 'streaming'
    )
    const currentLifecycle = this.getTask(address)
    const ignoreStaleIdleTranscript =
      transcript.running === false &&
      options.preserveActiveTurn === true &&
      (currentLifecycle?.derived.isForegroundRunning ?? false)
    const ignoreStaleRunningTranscript =
      transcript.running === true &&
      currentLifecycle?.execution.known && !currentLifecycle.derived.isForegroundRunning &&
      !hasStreamingAssistant &&
      hasSettledAssistant

    if (transcript.running === true && !ignoreStaleRunningTranscript) {
      this.executorStarted(address)
    } else if (transcript.running === false && !ignoreStaleIdleTranscript) {
      this.executorSettled(address)
    }

    if (options.settlesActiveTurn === true) {
      this.turnSettled(address)
    } else if (hasStreamingAssistant && transcript.running !== false) {
      this.dispatch(address, { type: 'turn_recovered', streaming: true })
    } else if (transcript.running === false && !ignoreStaleIdleTranscript) {
      this.turnSettled(address)
    }
  }

  turnActivity(address: RuntimeTaskAddress, turnId: string): void {
    const current = this.machines.get(getRuntimeTaskLifecycleKey(address))?.getState()
    if (current?.activeTurnId && current.activeTurnId !== turnId) return
    if (
      current?.executionPhase === 'idle' &&
      current.activeTurnId === null &&
      current.expectedExecutorRunning === false
    )
      return
    this.turnStarted(address, turnId)
  }

  resetBackgroundActivity(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'background_reset' })
  }

  backgroundActivity(address: RuntimeTaskAddress, agentId: string, status: string): void {
    if (agentId) this.dispatch(address, { type: 'background_activity', agentId, status })
  }

  goalStatusReceived(address: RuntimeTaskAddress, goalStatus: RuntimeGoalStatus | null): void {
    if (this.getTask(address)?.goalStatus === goalStatus) return
    this.dispatch(address, { type: 'goal_status_received', goalStatus })
  }

  markRead(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'marked_read' })
  }

  removeTarget(targetId: string): void {
    let changed = false
    for (const key of this.readUnreadKeys()) {
      if (key.startsWith(`${targetId}\0`)) {
        this.removedUnreadKeys.add(key)
        changed = true
      }
    }
    for (const key of this.machines.keys()) {
      if (key.startsWith(`${targetId}\0`)) changed = this.machines.delete(key) || changed
    }
    if (changed) this.publish()
  }

  remove(address: RuntimeTaskAddress): void {
    const key = getRuntimeTaskLifecycleKey(address)
    const persisted = this.readUnreadKeys().has(key)
    const deleted = this.machines.delete(key)
    if (persisted) this.removedUnreadKeys.add(key)
    if (deleted || persisted) this.publish()
  }

  rename(previous: RuntimeTaskAddress, next: RuntimeTaskAddress): void {
    const previousKey = getRuntimeTaskLifecycleKey(previous)
    const nextKey = getRuntimeTaskLifecycleKey(next)
    if (previousKey === nextKey) return

    const previousMachine = this.machines.get(previousKey)
    if (!previousMachine) {
      if (this.readUnreadKeys().has(previousKey)) {
        this.removedUnreadKeys.add(previousKey)
        this.ensureMachine(next).dispatch({ type: 'marked_unread' })
        if (this.currentTaskKey === previousKey) this.currentTaskKey = nextKey
        this.publish()
      }
      return
    }
    const previousState = previousMachine.getState()
    const localWait = previous.deviceId === next.deviceId ? previousState.localTurnWait : undefined
    const nextMachine = this.ensureMachine(next)
    const nextState = nextMachine.getState()
    // Events can already be routed to the canonical task while create is pending.
    // Only an unknown or purely optimistic destination may inherit send progress.
    const preserveResolvedExecution =
      nextState.expectedExecutorRunning !== null ||
      nextState.turnPhase !== 'idle' ||
      nextState.executionPhase === 'idle' ||
      (nextState.executionPhase !== 'unknown' && nextState.task?.optimistic !== true)
    if (!preserveResolvedExecution) {
      nextMachine.dispatch({
        type: 'executor_snapshot_received',
        address: next,
        task: previousState.task ?? emptyRuntimeTaskSummary(next),
      })
    }
    if (previousState.goalStatus !== null && nextState.goalStatus === null) {
      nextMachine.dispatch({
        type: 'goal_status_received',
        goalStatus: previousState.goalStatus,
      })
    }
    if (!preserveResolvedExecution) {
      if (previousState.executionPhase === 'starting') {
        nextMachine.dispatch({ type: 'send_requested', localWait })
      } else if (previousState.executionPhase === 'running') {
        nextMachine.dispatch({ type: 'executor_started' })
      }
      if (previousState.turnPhase === 'streaming') {
        nextMachine.dispatch({ type: 'turn_started' })
      } else if (previousState.turnPhase === 'submitting') {
        nextMachine.dispatch({ type: 'send_requested', localWait })
      } else if (previousState.turnPhase === 'awaiting') {
        nextMachine.dispatch({ type: 'send_requested', localWait })
        nextMachine.dispatch({ type: 'send_accepted' })
      }
    }
    if (previousState.unread) nextMachine.dispatch({ type: 'marked_unread' })
    this.machines.delete(previousKey)
    this.removedUnreadKeys.add(previousKey)
    if (this.currentTaskKey === previousKey) this.currentTaskKey = nextKey
    this.publish()
  }

  private dispatch(address: RuntimeTaskAddress, event: RuntimeTaskLifecycleEvent): void {
    if (this.reduceMachine(address, event)) this.publish()
  }

  private reduceMachine(address: RuntimeTaskAddress, event: RuntimeTaskLifecycleEvent): boolean {
    const machine = this.ensureMachine(address)
    const previous = machine.getSnapshot()
    let changed = machine.dispatch(event)
    const next = machine.getSnapshot()
    debugRuntimeLifecycleTransition(event, previous, next)
    if (
      previous.derived.isRunning &&
      !next.derived.isRunning &&
      next.goalStatus !== 'active' &&
      (!this.windowFocused || next.key !== this.currentTaskKey)
    ) {
      changed = machine.dispatch({ type: 'marked_unread' }) || changed
    }
    if (next.derived.isRunning || (this.windowFocused && next.key === this.currentTaskKey)) {
      changed = machine.dispatch({ type: 'marked_read' }) || changed
    }
    return changed
  }

  private ensureMachine(address: RuntimeTaskAddress): RuntimeTaskMachine {
    const key = getRuntimeTaskLifecycleKey(address)
    const existing = this.machines.get(key)
    if (existing) return existing

    const machine = new RuntimeTaskMachine(address, this.readUnreadKeys().has(key))
    this.machines.set(key, machine)
    return machine
  }

  private publish(): void {
    const tasks = new Map<string, RuntimeTaskLifecycleSnapshot>()
    const runningTaskKeys = new Set<string>()
    const unreadTaskKeys = new Set<string>()
    for (const [key, machine] of this.machines) {
      const task = machine.getSnapshot()
      tasks.set(key, task)
      if (task.derived.isRunning) runningTaskKeys.add(key)
      if (task.derived.shouldShowUnread) unreadTaskKeys.add(key)
    }
    this.version += 1
    this.snapshot = {
      version: this.version,
      tasks,
      runningTaskKeys,
      unreadTaskKeys,
    }
    this.persistUnreadKeys(unreadTaskKeys)
    this.listeners.forEach(listener => listener())
  }

  private readUnreadKeys(): Set<string> {
    if (typeof window === 'undefined') return new Set()
    try {
      const value = JSON.parse(
        window.localStorage.getItem(this.unreadStorageKey) ??
          window.localStorage.getItem(this.legacyUnreadStorageKey) ??
          '[]'
      )
      const keys = new Set<string>(
        Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
      )
      this.persistedUnreadSerialized = serializeUnreadKeys(keys)
      return keys
    } catch {
      return new Set()
    }
  }

  private persistUnreadKeys(keys: ReadonlySet<string>): void {
    if (typeof window === 'undefined') return
    // An incomplete work list cannot prove that unread tasks on other targets
    // or later pages have been read or deleted.
    const retained = this.readUnreadKeys()
    for (const key of this.machines.keys()) retained.delete(key)
    for (const key of this.removedUnreadKeys) retained.delete(key)
    for (const key of keys) retained.add(key)
    const serialized = serializeUnreadKeys(retained)
    if (serialized === this.persistedUnreadSerialized) {
      this.removedUnreadKeys.clear()
      return
    }
    try {
      window.localStorage.setItem(this.unreadStorageKey, serialized)
      this.persistedUnreadSerialized = serialized
      this.removedUnreadKeys.clear()
    } catch (error) {
      console.warn('Failed to persist runtime task unread state', error)
    }
  }
}

function debugRuntimeLifecycleTransition(
  event: RuntimeTaskLifecycleEvent,
  previous: RuntimeTaskLifecycleSnapshot,
  next: RuntimeTaskLifecycleSnapshot
): void {
  if (!isRuntimeDebugEnabled()) return
  console.debug('[KCoder Studio] Runtime lifecycle transition', {
    event: event.type,
    taskId: next.address.taskId,
    previousExecution: previous.execution.phase,
    execution: next.execution.phase,
    previousTurn: previous.turn.phase,
    turn: next.turn.phase,
    goalStatus: next.goalStatus,
    changed:
      previous.execution.phase !== next.execution.phase || previous.turn.phase !== next.turn.phase,
  })
}

export function selectRuntimeTaskLifecycle(
  snapshot: RuntimeTaskLifecycleStoreSnapshot,
  address: RuntimeTaskAddress | null | undefined
): RuntimeTaskLifecycleSnapshot | null {
  if (!address) return null
  return snapshot.tasks.get(getRuntimeTaskLifecycleKey(address)) ?? null
}

function collectRuntimeTasks(
  runtimeWork: RuntimeWorkListResponse
): Array<{ workspace: RuntimeDeviceWorkspace; task: RuntimeTaskSummary }> {
  return [
    ...runtimeWork.chats,
    ...runtimeWork.projects.flatMap(project => project.deviceWorkspaces),
  ].flatMap(workspace => workspace.tasks.map(task => ({ workspace, task })))
}

function getRuntimeTaskAddress(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): RuntimeTaskAddress {
  return {
    deviceId: workspace.deviceId,
    taskId: task.taskId,
    threadId: task.threadId,
    workspacePath: task.workspacePath || workspace.workspacePath,
    runtimeHandle: task.runtimeHandle,
  }
}

function emptyRuntimeTaskSummary(address: RuntimeTaskAddress): RuntimeTaskSummary {
  return {
    taskId: address.taskId,
    threadId: address.threadId,
    workspacePath: address.workspacePath ?? '',
    title: address.taskId,
    runtime: runtimeNameForCurrentHost(),
    runtimeHandle: address.runtimeHandle,
  }
}

function serializeUnreadKeys(keys: ReadonlySet<string>): string {
  return JSON.stringify([...keys].slice(-200))
}
