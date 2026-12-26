interface TranscriptClient {
  supportsExperimental?(name: string): boolean
  request<T>(method: string, params: Record<string, unknown>): Promise<T>
}

export interface ThreadReadResult {
  contextUsage?: unknown
  thread?: Record<string, unknown>
  historyReset?: boolean
  messages?: Array<Record<string, unknown>>
  rangeStart?: number
  rangeEnd?: number
  hasMoreBefore?: boolean
  beforeCursor?: string | null
}

export const INITIAL_TRANSCRIPT_LIMIT = 200
export const NATIVE_TRANSCRIPT_PAGE_LIMIT = 100
// Only explicit full reads have a separate page budget. Normal first reads
// stop at their requested row count, including when byte limits split a page.
const MAX_FULL_READ_PAGES = 32

export async function requestTranscriptWindow(
  client: TranscriptClient,
  threadId: string,
  assertOwner: () => Promise<void>,
  limit: number | 'full'
): Promise<ThreadReadResult> {
  const params = { threadId, limit: NATIVE_TRANSCRIPT_PAGE_LIMIT }
  let latest = await requestTranscriptPage<ThreadReadResult>(client, params)
  const visited = new Set<string>()
  let page = latest
  const pages = [latest.messages ?? []]
  let rows = pages[0].length
  while (page.hasMoreBefore && page.beforeCursor && !visited.has(page.beforeCursor) && page.rangeStart != null &&
    (limit === 'full' ? visited.size < MAX_FULL_READ_PAGES - 1 : rows < limit)) {
    await assertOwner()
    visited.add(page.beforeCursor)
    const remaining = limit === 'full' ? params.limit : Math.min(params.limit, limit - rows)
    const older = await requestTranscriptPage<ThreadReadResult>(client, {
      ...params, limit: remaining, beforeCursor: page.beforeCursor,
    })
    if (older.historyReset) {
      // This page is the new tail. Nothing from the previous snapshot survives.
      if (latest.historyReset) return older
      latest = older
      page = older
      pages.length = 0
      rows = 0
    } else {
      if (older.rangeEnd !== page.rangeStart || !Number.isSafeInteger(older.rangeStart) ||
        older.rangeStart == null || older.rangeStart < 0 || older.rangeStart >= page.rangeStart ||
        !older.messages?.length || older.messages.length > remaining) break
      page = older
    }
    pages.push(page.messages ?? [])
    rows += page.messages?.length ?? 0
  }
  return {
    ...latest,
    messages: pages.reverse().flat(),
    rangeStart: page.rangeStart,
    hasMoreBefore: page.hasMoreBefore === true || (page.rangeStart ?? 0) > 0,
    beforeCursor: page.beforeCursor ?? null,
  }
}

export async function requestTranscriptPage<T extends object>(
  client: TranscriptClient,
  params: Record<string, unknown>
): Promise<T & { historyReset?: boolean }> {
  const indexed = client.supportsExperimental?.('threadIndexedPagesV1') === true
  const method = indexed ? 'thread/read/indexed' : 'thread/read'
  const opaque = typeof params.beforeCursor === 'string' && params.beforeCursor.startsWith('tp1:')
  const fresh = { ...params }
  delete fresh.beforeCursor
  if (opaque && !indexed) return { ...(await client.request<T>(method, fresh)), historyReset: true }
  try {
    return await client.request<T>(method, params)
  } catch (error) {
    if (!opaque || !(error instanceof Error) || error.message !== 'TRANSCRIPT_CURSOR_STALE')
      throw error
    return { ...(await client.request<T>(method, fresh)), historyReset: true }
  }
}
