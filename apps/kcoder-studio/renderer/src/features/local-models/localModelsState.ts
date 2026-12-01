import type { LocalModelsEvent, LocalModelsSnapshot, LocalModelStatus } from '@/kcoder/localModels'

export interface LocalModelsEventResult {
  snapshot: LocalModelsSnapshot
  /** True when the renderer must re-read the snapshot (gap, reordering or invalidate). */
  resync: boolean
}

/**
 * Applies one pushed event to the current snapshot. Only the next sequence
 * number is applied; older or duplicate events are ignored and any gap asks
 * for a snapshot re-read while the previous data stays visible.
 */
export function applyLocalModelsEvent(
  snapshot: LocalModelsSnapshot,
  event: LocalModelsEvent
): LocalModelsEventResult {
  if (!Number.isSafeInteger(event.seq) || event.seq <= snapshot.seq) return { snapshot, resync: false }
  if (event.seq !== snapshot.seq + 1) return { snapshot, resync: true }
  const seq = event.seq
  switch (event.kind) {
    case 'model': {
      const index = snapshot.models.findIndex(model => model.id === event.model.id)
      const models =
        index === -1
          ? [...snapshot.models, event.model]
          : snapshot.models.map((model, position) => (position === index ? event.model : model))
      return { snapshot: { ...snapshot, seq, models }, resync: false }
    }
    case 'model-removed':
      return {
        snapshot: { ...snapshot, seq, models: snapshot.models.filter(model => model.id !== event.modelId) },
        resync: false,
      }
    case 'runtime':
      return { snapshot: { ...snapshot, seq, runtime: event.runtime }, resync: false }
    case 'settings':
      return { snapshot: { ...snapshot, seq, settings: event.settings }, resync: false }
    case 'host':
      return { snapshot: { ...snapshot, seq, host: event.host }, resync: false }
    case 'endpoint':
      return { snapshot: { ...snapshot, seq, endpoint: event.endpoint }, resync: false }
    case 'invalidate':
      return { snapshot: { ...snapshot, seq }, resync: true }
    default:
      return { snapshot, resync: true }
  }
}

/** Applies buffered events received while a snapshot read was in flight. */
export function applyBufferedEvents(
  snapshot: LocalModelsSnapshot,
  events: readonly LocalModelsEvent[]
): LocalModelsEventResult {
  let current = snapshot
  let resync = false
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    if (event.seq <= current.seq) continue
    const result = applyLocalModelsEvent(current, event)
    current = result.snapshot
    if (result.resync) {
      resync = true
      break
    }
  }
  return { snapshot: current, resync }
}

/** States in which the model files are complete and the model can be registered. */
const DOWNLOADED_STATES: ReadonlySet<LocalModelStatus> = new Set([
  'downloaded',
  'starting',
  'running',
  'stopping',
])

export function isDownloadedStatus(status: LocalModelStatus): boolean {
  return DOWNLOADED_STATES.has(status)
}
