import type { RuntimePaneTranscript, RuntimeTranscriptLoader, WorkbenchMessage } from '@/types/workbench'
import type { RuntimeTaskAddress } from '@/types/api'
import { RECENT_PEER_COUNT } from '@/features/workbench/peerMessageWindow'
import { mergeRuntimeTranscriptMessages } from '../runtimeTranscriptMessages'
import { RUNTIME_TRANSCRIPT_PAGE_SIZE } from './paneMessageReducer'

// Each server page has a byte limit as well as a row limit. Keep a finite
// prefetch budget, leaving the first unread cursor for normal scrollback.
const MAX_BACKFILL_PAGES = 10

// A large tool result may force a short page even when the row limit is high.
// Follow the server's cursors, never append cached rows from a previous generation.
export async function restoreTranscriptWindow(
  latest: RuntimePaneTranscript,
  cached: readonly WorkbenchMessage[],
  address: RuntimeTaskAddress,
  read: RuntimeTranscriptLoader,
  isCurrent: () => boolean,
  earlierThan?: number
): Promise<RuntimePaneTranscript> {
  const peer = cached.find(row => row.peerAgent !== undefined)
  const needsEarlierRow = (page: RuntimePaneTranscript) => {
    if (earlierThan !== undefined) return page.rangeStart != null && page.rangeStart >= earlierThan
    const peers = page.messages.filter(row => row.peerAgent !== undefined)
    // A cold tab has no cached anchor. A single recent peer can be separated
    // from the rest by many ordinary turns, or by large tool outputs.
    if (peers.length > 0 && peers.length < RECENT_PEER_COUNT) return true
    return peer && !peers.some(row => row.id === peer.id) &&
      (peer.runtimeMessageIndex == null || peer.runtimeMessageIndex < (page.rangeStart ?? 0))
  }
  let page = latest
  const visited = new Set<string>()
  while (page.hasMoreBefore && page.beforeCursor && !visited.has(page.beforeCursor) &&
    visited.size < MAX_BACKFILL_PAGES && needsEarlierRow(page) && isCurrent()) {
    visited.add(page.beforeCursor)
    let previous: RuntimePaneTranscript
    try {
      previous = await read(address, { beforeCursor: page.beforeCursor, limit: 2 * RUNTIME_TRANSCRIPT_PAGE_SIZE })
    } catch (error) {
      // A valid latest page must remain readable if optional prefetch is unavailable.
      if (!isCurrent() || (error instanceof Error && error.name === 'AbortError')) throw error
      break
    }
    if (!isCurrent()) break
    if (previous.historyReset) {
      page = previous
      continue
    }
    if (previous.rangeEnd !== page.rangeStart || previous.rangeStart == null ||
        page.rangeStart == null || previous.rangeStart >= page.rangeStart) break
    const messages = mergeRuntimeTranscriptMessages(previous.messages, page.messages)
    page = {
      ...page, messages, rangeStart: previous.rangeStart,
      beforeCursor: previous.beforeCursor, hasMoreBefore: previous.hasMoreBefore,
      fullContent: !previous.hasMoreBefore && !messages.some(row => row.contentTruncated),
    }
  }
  return page
}
