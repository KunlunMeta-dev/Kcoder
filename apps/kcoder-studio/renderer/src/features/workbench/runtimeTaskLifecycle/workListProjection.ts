// Lifecycle-owned projection of canonical activity onto directory snapshots.
// This carries values and revision ordering; it does not derive a separate busy state.
import type {
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'
import type { IntegrationRuntimeAcceptance } from '../../../../../shared/generated/contracts'

/** A directory observation can still report a live turn without a negotiated activity value. */
export function hasActiveRuntimeTaskObservation(
  task: Pick<RuntimeTaskSummary, 'running' | 'threadStatus' | 'runSummary'>
): boolean {
  return task.running === true || task.threadStatus === 'active' || task.runSummary?.mainTurn === 'running'
}

/** Translate an authoritative acceptance into the legacy directory activity field. */
export function projectRuntimeAcceptanceActivity<T extends { running: boolean }>(
  task: T,
  state: IntegrationRuntimeAcceptance['state']
): T {
  if (state === 'outcome_unknown') return task
  return { ...task, running: ['queued', 'running', 'waiting_for_user'].includes(state) }
}

// While a task runs, every streamed update bumps updatedAt. Ordering lists by
// that would move it again on each update, so a running task keeps the order
// time it had when first seen running; once it stops its real time applies.
const runningOrderTimes = new Map<string, number>()
const RUNNING_ORDER_TIME_LIMIT = 500

/** Order time for a directory list; stable for the duration of a run. */
export function runtimeTaskOrderTime(
  key: string,
  task: Pick<RuntimeTaskSummary, 'running'>,
  time: number
): number {
  if (!task.running) {
    runningOrderTimes.delete(key)
    return time
  }
  const frozen = runningOrderTimes.get(key)
  if (frozen !== undefined) return frozen
  if (runningOrderTimes.size >= RUNNING_ORDER_TIME_LIMIT) {
    runningOrderTimes.delete(runningOrderTimes.keys().next().value as string)
  }
  runningOrderTimes.set(key, time)
  return time
}

/** Test hook: forget order times frozen for running tasks. */
export function resetRuntimeTaskOrderTimes() {
  runningOrderTimes.clear()
}

const activityObservation = Symbol('runtime-work-activity')
const snapshotObservation = Symbol('runtime-work-snapshot')
let latestRevision = 0
type ObservedTask = RuntimeTaskSummary & {
  [activityObservation]?: { revision: number; running?: boolean; completed?: boolean }
  [snapshotObservation]?: number
}

export function stampRuntimeWorkSnapshot(
  snapshot: RuntimeWorkListResponse,
  watermark: number
): RuntimeWorkListResponse {
  const stampWorkspace = (workspace: RuntimeDeviceWorkspace): RuntimeDeviceWorkspace => {
    // A fulfilled directory response may still contain an offline last-good workspace.
    if (workspace.available === false || workspace.deviceStatus === 'offline' || workspace.error)
      return workspace
    return {
      ...workspace,
      tasks: workspace.tasks.map(task => ({ ...task, [snapshotObservation]: watermark })),
    }
  }
  return {
    ...snapshot,
    projects: snapshot.projects.map(project => ({
      ...project,
      deviceWorkspaces: project.deviceWorkspaces.map(stampWorkspace),
    })),
    chats: snapshot.chats.map(stampWorkspace),
  }
}

export function runtimeWorkActivityWatermark(): number {
  return latestRevision
}

/** Order directory reads against request and settlement transitions. */
export function advanceRuntimeWorkActivityWatermark(): number {
  return ++latestRevision
}

export function runtimeTaskSnapshotWatermark(task: RuntimeTaskSummary): number | undefined {
  return (task as ObservedTask)[snapshotObservation]
}

export function createRuntimeTaskActivity(
  address: RuntimeTaskAddress,
  running?: boolean,
  completed?: boolean
): RuntimeTaskActivity {
  return { address, running, completed, observedAt: Date.now(), revision: ++latestRevision }
}

export interface RuntimeTaskActivity {
  address: RuntimeTaskAddress
  observedAt: number
  running?: boolean
  revision?: number
  completed?: boolean
}

function settledSummary(task: RuntimeTaskSummary, completed?: boolean) {
  return completed && task.runSummary
    ? { runSummary: { ...task.runSummary, recentError: null, latestTurnStatus: 'completed' as const, mainTurn: 'idle' as const } }
    : {}
}

export function reconcileRuntimeTaskActivity(
  current: RuntimeTaskSummary,
  incoming: RuntimeTaskSummary,
  watermark = -1
): RuntimeTaskSummary {
  const observation = (current as ObservedTask)[activityObservation]
  const sourceWatermark = (incoming as ObservedTask)[snapshotObservation] ?? watermark
  if (!observation || observation.revision <= sourceWatermark) return incoming
  // Symbols remain local to the UI projection and never enter JSON caches or RPC payloads.
  return {
    ...incoming,
    ...settledSummary(incoming, observation.completed),
    updatedAt: current.updatedAt,
    ...(observation.running === undefined ? {} : { running: observation.running }),
    [activityObservation]: observation,
  } as ObservedTask
}

export function updateRuntimeWorkActivity(
  current: RuntimeWorkListResponse | null,
  activity: RuntimeTaskActivity
): RuntimeWorkListResponse | null {
  if (!current || !Number.isFinite(activity.observedAt)) return current
  const updateWorkspace = (workspace: RuntimeDeviceWorkspace): RuntimeDeviceWorkspace => {
    if (workspace.deviceId !== activity.address.deviceId) return workspace
    let changed = false
    const tasks = workspace.tasks.map(task => {
      if (task.taskId !== activity.address.taskId) return task
      const previousTime = new Date(task.updatedAt ?? 0).getTime()
      const updatedAt = Math.max(
        Number.isFinite(previousTime) ? previousTime : 0,
        activity.observedAt
      )
      const running = activity.running ?? task.running
      const previousObservation = (task as ObservedTask)[activityObservation]
      if (
        updatedAt === previousTime &&
        running === task.running &&
        activity.revision === previousObservation?.revision
      )
        return task
      changed = true
      return {
        ...task,
        ...settledSummary(task, activity.completed),
        updatedAt,
        ...(activity.running === undefined ? {} : { running }),
        ...(activity.revision === undefined
          ? {}
          : {
              [activityObservation]: {
                revision: activity.revision,
                running: activity.running ?? previousObservation?.running,
                completed: activity.completed ?? (activity.running ? false : previousObservation?.completed),
              },
            }),
      }
    })
    return changed ? { ...workspace, tasks } : workspace
  }
  let projectsChanged = false
  const projects = current.projects.map(project => {
    const deviceWorkspaces = project.deviceWorkspaces.map(updateWorkspace)
    if (deviceWorkspaces.every((workspace, index) => workspace === project.deviceWorkspaces[index]))
      return project
    projectsChanged = true
    return { ...project, deviceWorkspaces }
  })
  const chats = current.chats.map(updateWorkspace)
  const chatsChanged = chats.some((workspace, index) => workspace !== current.chats[index])
  if (!projectsChanged && !chatsChanged) return current
  // This is a projection update, never a directory upsert or an authoritative timestamp write.
  return {
    ...current,
    projects: projectsChanged ? projects : current.projects,
    chats: chatsChanged ? chats : current.chats,
  }
}
