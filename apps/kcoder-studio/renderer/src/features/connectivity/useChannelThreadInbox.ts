import { useEffect, useMemo, useState } from 'react'
import { getRuntimeConfig } from '@/config/runtime'
import { captureAccountContextRevision, listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { listenChannelBindingChanges } from '@/kcoder/channelBindingEvents'
import {
  CHANNEL_MESSAGE_QUERY_LIMIT, isChannelInputId, readChannelThreadInbox, type ChannelThreadInbox,
} from '@/kcoder/channelThreadInbox'
import { isKCoderGatewayPage } from '@/kcoder/gatewayRpc'
import { taskConnectionStatus } from '@/kcoder/taskConnectionStatus'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'

interface InboxOwner {
  deviceId: string
  taskId: string
  threadId: string
  workspacePath: string
  basePath: string
}

export function useChannelThreadInbox(
  address: RuntimeTaskAddress | null,
  messages: WorkbenchMessage[],
  activeTurnId: string | null,
  enabled: boolean,
) {
  const deviceId = address?.deviceId
  const taskId = address?.taskId
  const threadId = address?.threadId
  const workspacePath = address?.workspacePath
  const basePath = getRuntimeConfig().appBasePath
  const owner = useMemo<InboxOwner | null>(() =>
    enabled && isKCoderGatewayPage() && deviceId && taskId && threadId && workspacePath
      ? { deviceId, taskId, threadId, workspacePath, basePath }
      : null,
  [enabled, deviceId, taskId, threadId, workspacePath, basePath])
  const sourceIdsKey = useMemo(() =>
    [...new Set(messages.filter(message => message.role === 'user' && isChannelInputId(message.id))
      .map(message => message.id))].reverse().join(','),
  [messages])
  const [loaded, setLoaded] = useState<{ owner: InboxOwner; inbox: ChannelThreadInbox } | null>(null)

  useEffect(() => {
    if (!owner) return
    let disposed = false
    let scheduled = false
    let request: AbortController | undefined
    const ids = sourceIdsKey ? sourceIdsKey.split(',') : []
    const read = async () => {
      request?.abort()
      const current = new AbortController()
      request = current
      const accountCurrent = captureAccountContextRevision()
      const ownsRead = () => !disposed && request === current && !current.signal.aborted &&
        owner.basePath === getRuntimeConfig().appBasePath && accountCurrent(owner.deviceId)
      try {
        const inbox = await readChannelThreadInbox(owner, ids.slice(0, CHANNEL_MESSAGE_QUERY_LIMIT), current.signal)
        if (!ownsRead()) return
        if (!inbox) {
          setLoaded(null)
          return
        }
        let latestInbox = inbox
        const sources = [...inbox.sources]
        if (ids.length > CHANNEL_MESSAGE_QUERY_LIMIT) {
          const remainingIds = new Set(ids.slice(CHANNEL_MESSAGE_QUERY_LIMIT))
          setLoaded(previous => ({
            owner,
            inbox: {
              ...inbox,
              sources: [...inbox.sources, ...(previous?.owner === owner
                ? previous.inbox.sources.filter(source => remainingIds.has(source.id))
                : [])],
            },
          }))
        }
        for (let offset = CHANNEL_MESSAGE_QUERY_LIMIT; offset < ids.length; offset += CHANNEL_MESSAGE_QUERY_LIMIT) {
          const page = await readChannelThreadInbox(owner, ids.slice(offset, offset + CHANNEL_MESSAGE_QUERY_LIMIT), current.signal)
          if (!ownsRead()) return
          if (!page) {
            setLoaded(null)
            return
          }
          latestInbox = page
          sources.push(...page.sources)
        }
        if (ownsRead()) setLoaded({ owner, inbox: { ...latestInbox, sources } })
      } catch {
        // A failed observation cannot change a previously observed receipt.
      }
    }
    const schedule = () => {
      if (scheduled || disposed || document.visibilityState === 'hidden') return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        if (!disposed && document.visibilityState !== 'hidden') void read()
      })
    }
    schedule()
    const stopChannel = listenChannelBindingChanges(schedule)
    const stopAccount = listenAccountContextChanges(target => {
      if (target !== owner.deviceId) return
      request?.abort()
      setLoaded(null)
      schedule()
    })
    let connection = taskConnectionStatus.read(owner.deviceId, owner.taskId)
    const stopConnection = taskConnectionStatus.subscribe(() => {
      const current = taskConnectionStatus.read(owner.deviceId, owner.taskId)
      if (connection && !current) schedule()
      connection = current
    })
    window.addEventListener('focus', schedule)
    document.addEventListener('visibilitychange', schedule)
    return () => {
      disposed = true
      request?.abort()
      stopChannel()
      stopAccount()
      stopConnection()
      window.removeEventListener('focus', schedule)
      document.removeEventListener('visibilitychange', schedule)
    }
  }, [owner, sourceIdsKey, activeTurnId])

  const inbox = loaded?.owner === owner ? loaded.inbox : null
  const observedIds = useMemo(() => new Set(sourceIdsKey ? sourceIdsKey.split(',') : []), [sourceIdsKey])
  const pending = useMemo(() => inbox ? {
    items: inbox.items.filter(item => !observedIds.has(item.id)),
    hasMore: inbox.hasMore,
  } : null, [inbox, observedIds])
  const projectedMessages = useMemo(() => {
    if (!inbox?.sources.length) return messages
    const sources = new Map(inbox.sources.map(source => [source.id, source.platform]))
    return messages.map(message => {
      const platform = sources.get(message.id)
      return message.role === 'user' && platform && message.source?.source !== 'im'
        ? { ...message, source: { source: 'im' as const, channel_type: platform } }
        : message
    })
  }, [inbox, messages])
  return { pending, messages: projectedMessages, active: inbox?.active ?? null }
}
