import { isGroupChatEventParams } from '../../../shared/generated/contracts'
import { createGatewayGroupChat, observeGatewayGroupRooms } from './gatewayGroupChat'
import { GatewayRpcClient, GatewayRpcError } from './gatewayRpc'
import type { GatewayClient } from './gatewayRuntimeTypes'

export interface GroupWorkspaceScope {
  key: string
  deviceId: string
  workspacePath?: string
  configurationScope?: string
  token: string
}

type Status = 'loading' | 'ready' | 'unavailable' | 'error'
type ReviewCapability = (signal: AbortSignal) => Promise<boolean>
type Socket = { client: GatewayClient; cleanup: () => void }
type Workspace = {
  scope: GroupWorkspaceScope
  status: Status
  socket: Socket | undefined
  retry: ReturnType<typeof setTimeout> | undefined
  cancelInspection?: () => void
  rooms: Map<string, number>
}

const reconnectDelays = [0, 250, 750, 1500, 3000, 6000, 6000, 6000]

/** Keep a room's logical peer with the workbench, independently of its view. */
export class GroupWorkspaceConnections {
  private workspaces = new Map<string, Workspace>()
  private selected: Workspace | undefined
  private visible = false
  private readonly changed: () => void
  private readonly open: (scope: GroupWorkspaceScope) => GatewayClient

  constructor(
    changed: () => void,
    open = ({ deviceId, token, workspacePath }: GroupWorkspaceScope): GatewayClient =>
      new GatewayRpcClient(deviceId, token, WebSocket, 'runtime', workspacePath, undefined, 'groupWorkspace')
  ) {
    this.changed = changed
    this.open = open
  }

  snapshot(key: string, visible: boolean): { client: GatewayClient | null; status: Status } {
    const workspace = this.workspaces.get(key)
    // Never trigger trust recovery from a hidden probe before select opens the group socket.
    if (visible && workspace?.status === 'unavailable' && !this.foreground(workspace))
      return { client: null, status: 'loading' }
    return {
      status: workspace?.status ?? (this.selected?.scope.key === key ? 'error' : 'loading'),
      client: visible && workspace?.status === 'ready' ? workspace.socket?.client ?? null : null,
    }
  }

  select(scope: GroupWorkspaceScope | undefined, visible: boolean, inspectReview?: ReviewCapability) {
    const previous = this.selected
    const wasVisible = this.visible
    this.visible = visible
    let workspace = scope && this.workspaces.get(scope.key)
    if (workspace && workspace.scope.token !== scope?.token) {
      this.remove(workspace)
      workspace = undefined
    }
    if (scope && !workspace) {
      workspace = { scope, status: 'loading', socket: undefined, retry: undefined, rooms: new Map() }
      this.workspaces.set(scope.key, workspace)
    }
    this.selected = workspace
    if (previous && previous !== workspace && !previous.rooms.size) this.remove(previous)
    if (workspace && !workspace.socket && workspace.retry === undefined &&
        (workspace.status === 'loading' || (visible && (!wasVisible || previous !== workspace)))) {
      if (!visible && inspectReview && !workspace.rooms.size) {
        if (!workspace.cancelInspection) this.inspect(workspace, inspectReview)
      } else this.connect(workspace)
    }
    if (workspace && !visible && workspace.status === 'ready') this.releaseIdle(workspace)
    this.changed()
  }

  reconnect(key: string) {
    const workspace = this.workspaces.get(key)
    if (!workspace || workspace !== this.selected) return false
    this.closeSocket(workspace)
    this.connect(workspace, 0)
    return true
  }

  get hasWorkspaces() {
    return this.workspaces.size > 0
  }

  retireTarget(deviceId?: string) {
    const before = this.workspaces.size
    for (const workspace of this.workspaces.values()) {
      if (!deviceId || workspace.scope.deviceId === deviceId) this.remove(workspace)
    }
    if (before !== this.workspaces.size) this.changed()
  }

  reconcileConfigurations(current: ReadonlyMap<string, string>) {
    const before = this.workspaces.size
    for (const workspace of this.workspaces.values()) {
      const scope = current.get(workspace.scope.deviceId)
      if (!scope || scope !== workspace.scope.configurationScope) this.remove(workspace)
    }
    if (before !== this.workspaces.size) this.changed()
  }

  dispose() {
    for (const workspace of this.workspaces.values()) this.remove(workspace)
    this.selected = undefined
  }

  private foreground(workspace: Workspace) {
    return workspace === this.selected && this.visible
  }

  private releaseIdle(workspace: Workspace) {
    if (this.foreground(workspace) || workspace.rooms.size) return
    if (workspace === this.selected) this.closeSocket(workspace)
    else this.remove(workspace)
  }

  private closeSocket(workspace: Workspace) {
    workspace.cancelInspection?.()
    clearTimeout(workspace.retry)
    workspace.retry = undefined
    const socket = workspace.socket
    workspace.socket = undefined
    socket?.cleanup()
    socket?.client.close()
  }

  private remove(workspace: Workspace) {
    if (this.workspaces.get(workspace.scope.key) !== workspace) return
    this.workspaces.delete(workspace.scope.key)
    this.closeSocket(workspace)
  }

  private inspect(workspace: Workspace, read: ReviewCapability) {
    const controller = new AbortController()
    // Let this render's workspace commands register their pending connections
    // first. Capability inspection never borrows a live room's transport.
    const timer = setTimeout(async () => {
      try {
        const ready = await read(controller.signal)
        if (controller.signal.aborted) return
        workspace.cancelInspection = undefined
        workspace.status = ready ? 'ready' : 'unavailable'
        this.changed()
      } catch {
        if (!controller.signal.aborted) this.connect(workspace)
      }
    }, 0)
    workspace.cancelInspection = () => {
      workspace.cancelInspection = undefined
      clearTimeout(timer)
      controller.abort()
    }
  }

  private connect(workspace: Workspace, retry?: number) {
    workspace.cancelInspection?.()
    const client = this.open(workspace.scope)
    const api = createGatewayGroupChat(client)
    const ownsSocket = () => workspace.socket?.client === client
    const lifetime = new AbortController()
    let connected = false
    let checking = false
    const stopObserving = observeGatewayGroupRooms(client, (room, readOnly) => {
      if (!ownsSocket()) return
      const previous = workspace.rooms.get(room.roomId)
      if (previous !== undefined && previous > room.lastSequence) return
      if (readOnly || room.paused || room.phase === 'closed' || room.phase === 'finalized') {
        workspace.rooms.delete(room.roomId)
        if (connected) this.releaseIdle(workspace)
      } else {
        workspace.rooms.set(room.roomId, room.lastSequence)
      }
    })
    const failed = (error: unknown, attempt: number | undefined) => {
      if (!ownsSocket()) return
      this.closeSocket(workspace)
      const delay = attempt === undefined ? undefined : reconnectDelays[attempt]
      if (delay !== undefined && (this.foreground(workspace) || workspace.rooms.size) &&
          !(error instanceof GatewayRpcError && error.reason === 'unauthorized') &&
          !(error instanceof Error && error.message === 'GROUP_CHAT_AUTHORITY_UNAVAILABLE')) {
        workspace.status = 'loading'
        workspace.retry = setTimeout(() => {
          workspace.retry = undefined
          this.connect(workspace, (attempt ?? 0) + 1)
        }, delay)
      } else workspace.status = 'error'
      this.changed()
    }
    const closed = () => {
      if (connected) failed(undefined, 0)
    }
    const notice = (event: Event) => {
      const message = (event as CustomEvent<{ method?: string; params?: unknown }>).detail
      if (!connected || checking || this.foreground(workspace) || message?.method !== 'group/event' ||
          !isGroupChatEventParams(message.params)) return
      const { roomId, event: update } = message.params
      const after = workspace.rooms.get(roomId)
      if (after === undefined || update.sequence <= after || !('kind' in update) ||
          !['Paused', 'RoomClosed', 'PlanFinalized'].includes(update.kind)) return
      // A notification only wakes a read. A confirmed page retires the attachment.
      checking = true
      void api.read(roomId, after, lifetime.signal).catch(() => {}).finally(() => { checking = false })
    }
    workspace.socket = { client, cleanup: () => {
      lifetime.abort()
      stopObserving()
      client.removeEventListener('close', closed)
      client.removeEventListener('notification', notice)
    } }
    workspace.status = 'loading'
    client.addEventListener('close', closed)
    client.addEventListener('notification', notice)
    this.changed()
    void (async () => {
      await client.connect()
      if (!ownsSocket()) return
      const ready = ['groupChatSetupV1', 'groupChatListV1', 'groupChatRuntimeV1'].every(name =>
        client.supportsExperimental?.(name) === true
      )
      if (ready) {
        connected = true
        // Attach through the original workspace's room reads. A reconnect never replays a write.
        for (const [roomId, after] of [...workspace.rooms]) {
          await api.read(roomId, after, lifetime.signal)
          if (!ownsSocket()) return
        }
      }
      if (!ownsSocket()) return
      workspace.status = ready ? 'ready' : 'unavailable'
      if (ready) this.releaseIdle(workspace)
      else this.closeSocket(workspace)
      this.changed()
    })().catch(error => failed(error, retry))
  }
}
