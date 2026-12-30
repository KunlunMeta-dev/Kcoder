import { useEffect, useRef, useState } from 'react'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GroupProcessConnection } from './groupCallProcess'
import type { CallProcessPage } from './groupMemberTranscript'

type ProcessCursor = CallProcessPage & Pick<GroupProcessConnection, 'client' | 'roomId'> & {
  callId: string
  offset: number
}

export function useGroupCallProcess({ client, roomId, ready }: GroupProcessConnection, callId: string, settled: boolean, retry: number) {
  const cursor = useRef<ProcessCursor | null>(null)
  const terminal = useRef(settled)
  const [state, setState] = useState<ProcessCursor | null>(null)
  useEffect(() => { terminal.current = settled }, [settled])

  useEffect(() => {
    if (!ready) return
    const owner = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    if (cursor.current?.client !== client || cursor.current.roomId !== roomId || cursor.current.callId !== callId) {
      cursor.current = { client, roomId, callId, entries: [], offset: 0, available: null }
    }
    const transport = createGatewayGroupChat(client)
    const pull = async () => {
      const before = cursor.current
      if (!before || owner.signal.aborted) return
      const settledBeforeRead = terminal.current
      try {
        const page = await transport.readCallProcess(roomId, callId, before.offset, owner.signal)
        if (owner.signal.aborted) return
        const entries = page.entries.length ? [...before.entries, ...page.entries] : before.entries
        const finalRead = !page.hasMore && (settledBeforeRead || entries.at(-1)?.type === 'capture_finished')
        if (page.available !== before.available || page.entries.length || finalRead !== before.finalRead || before.failed) {
          const next = { ...before, entries, offset: page.nextOffset, available: page.available, failed: false, finalRead }
          cursor.current = next
          setState(next)
        }
        if (!finalRead) timer = setTimeout(() => { void pull() }, page.hasMore || terminal.current ? 0 : 600)
      } catch (error) {
        if (owner.signal.aborted) return
        const denied = error instanceof Error && /GROUP_CHAT_(?:AUTHORITY|ROOM)_UNAVAILABLE/.test(error.message)
        const next = denied ? { ...before, entries: [], offset: 0, available: null, failed: true } : { ...before, failed: true }
        cursor.current = next
        setState(next)
      }
    }
    void pull()
    return () => {
      owner.abort()
      clearTimeout(timer)
    }
  }, [client, roomId, callId, ready, retry])

  return state?.client === client && state.roomId === roomId && state.callId === callId ? state : null
}
