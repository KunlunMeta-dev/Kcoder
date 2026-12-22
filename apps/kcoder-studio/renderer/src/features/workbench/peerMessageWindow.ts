import type { WorkbenchMessage } from '@/types/workbench'

export const RECENT_PEER_COUNT = 10

export function peerMessageWindow(messages: readonly WorkbenchMessage[]) {
  const peers = messages.flatMap((message, index) =>
    message.peerAgent !== undefined ? [{ id: message.id, index }] : [])
  const navigation = new Map(peers.map(({ id }, index) => [id, {
    position: index + 1,
    total: peers.length,
    previous: peers[index - 1]?.id,
    next: peers[index + 1]?.id,
  }]))
  return {
    navigation,
    retained: peers.slice(-RECENT_PEER_COUNT).map(peer => peer.index),
  }
}

/** Keep indices in transcript order, including an explicitly requested older row. */
export function includePeerRows(range: number[], retained: number[], target: number) {
  if (!retained.length && (target < 0 || range.includes(target))) return range
  const rows = new Set(range)
  for (const index of retained) rows.add(index)
  if (target >= 0) rows.add(target)
  return [...rows].sort((a, b) => a - b)
}
