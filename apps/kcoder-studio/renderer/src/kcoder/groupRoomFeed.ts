import type {
  GroupChatReadResult,
  GroupRoomState,
  PublicGroupEvent,
} from '../../../shared/generated/contracts'

const RETAINED_EVENTS = 4096
const RETAINED_BYTES = 8 * 1024 * 1024

type PlanTask = Extract<PublicGroupEvent, { kind: 'PlanConverted' }>['payload']

export interface GroupRoomFeedSnapshot {
  room: GroupRoomState | null
  pendingQuestion?: string
  events: readonly PublicGroupEvent[]
  cursor: number
  observedThrough: number
  readOnly: boolean
  hasOlderEvents: boolean
  /** Compact task receipts survive eviction of the large message/event window. */
  lastFinalizedPlan?: {version:number; sha256:string}
  planTasks?: readonly PlanTask[]
}

/** One target/profile/workspace/room owns this cursor across connections. */
export class GroupRoomFeed {
  private readonly roomId: string
  private room: GroupRoomState | null = null
  private events: { event: PublicGroupEvent; bytes: number }[] = []
  private eventSnapshot: readonly PublicGroupEvent[] | undefined
  private bytes = 0
  private observedThrough = 0
  private pendingQuestion?: string
  private readOnly = false
  private nextCursor = 0
  private lastFinalizedPlan?: GroupRoomFeedSnapshot['lastFinalizedPlan']
  private planTasks: PlanTask[] = []
  private planTaskSnapshot: readonly PlanTask[] | undefined

  constructor(roomId: string) {
    this.roomId = roomId
  }

  get cursor() {
    return this.nextCursor
  }

  get hasMore() {
    return this.nextCursor < this.observedThrough
  }

  apply(page: GroupChatReadResult, after: number) {
    const { room, events, observedThrough, nextAfterSequence, readOnly } = page
    if (
      after !== this.nextCursor || room.roomId !== this.roomId ||
      !Number.isSafeInteger(observedThrough) || observedThrough < this.observedThrough ||
      !Number.isSafeInteger(room.lastSequence) || room.lastSequence < (this.room?.lastSequence ?? 1) ||
      room.lastSequence > observedThrough || nextAfterSequence > observedThrough ||
      !Number.isSafeInteger(nextAfterSequence) || nextAfterSequence !== after + events.length ||
      events.length > 16 || (observedThrough > after && events.length === 0) ||
      events.some((event, index) => event.sequence !== after + index + 1 ||
        ('withheld' in event && (!readOnly || event.sequence !== observedThrough)))
    ) {
      throw new Error('GROUP_CHAT_INVALID_PAGE')
    }

    if (events.length) this.eventSnapshot = undefined
    for (const event of events) {
      if ('kind' in event && event.kind === 'PlanFinalized') this.lastFinalizedPlan = {version:event.payload.version, sha256:event.payload.sha256}
      const bytes = JSON.stringify(event).length * 2
      this.events.push({ event, bytes })
      this.bytes += bytes
      if (!('withheld' in event) && event.kind === 'PlanConverted') {
        this.planTasks.push({ ...event.payload })
        this.planTaskSnapshot = undefined
      }
    }
    let firstRetained = 0
    while (this.events.length - firstRetained > RETAINED_EVENTS || this.bytes > RETAINED_BYTES) {
      this.bytes -= this.events[firstRetained++].bytes
    }
    if (firstRetained) this.events.splice(0, firstRetained)
    this.pendingQuestion = page.pendingQuestion ?? undefined
    this.room = room
    this.nextCursor = nextAfterSequence
    this.observedThrough = observedThrough
    this.readOnly = readOnly
  }

  snapshot(): GroupRoomFeedSnapshot {
    return {
      room: this.room,
      pendingQuestion: this.pendingQuestion,
      events: this.eventSnapshot ??= Object.freeze(this.events.map(item => item.event)),
      cursor: this.nextCursor,
      observedThrough: this.observedThrough,
      readOnly: this.readOnly,
      hasOlderEvents: (this.events[0]?.event.sequence ?? this.nextCursor + 1) > 1,
      ...(this.lastFinalizedPlan && {lastFinalizedPlan:this.lastFinalizedPlan}),
      planTasks: this.planTaskSnapshot ??= Object.freeze(this.planTasks.slice()),
    }
  }
}
