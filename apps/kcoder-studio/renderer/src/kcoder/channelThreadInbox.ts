import { getRuntimeConfig, joinAppPath } from '@/config/runtime'
import type { RuntimeTaskAddress } from '@/types/api'
import { channelPlatforms, type ChannelPlatform } from './channelPlatforms'

export interface ChannelInboxItem {
  id: string
  platform: ChannelPlatform
  preview: string
  receivedAtMs: number | null
  state: 'queued' | 'running' | 'unknown'
}

export interface ChannelThreadInbox {
  version: 1
  items: ChannelInboxItem[]
  hasMore: boolean
  sources: { id: string; platform: ChannelPlatform }[]
  active: { id: string; turnId: string } | null
}

export const CHANNEL_MESSAGE_QUERY_LIMIT = 40
export const isChannelInputId = (value: unknown): value is string =>
  typeof value === 'string' && /^channel-[0-9a-f]{64}$/.test(value)

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const platform = (value: unknown): value is ChannelPlatform =>
  typeof value === 'string' && Object.hasOwn(channelPlatforms, value)

function validateInbox(value: unknown, ids: readonly string[]): ChannelThreadInbox {
  if (!record(value) || value.version !== 1 || typeof value.hasMore !== 'boolean' ||
      !Array.isArray(value.items) || value.items.length > 32 ||
      !Array.isArray(value.sources) || value.sources.length > ids.length ||
      (value.active !== null && (!record(value.active) || !isChannelInputId(value.active.id) ||
        typeof value.active.turnId !== 'string' || !value.active.turnId.trim()))) {
    throw new Error('CHANNEL_INBOX_INVALID')
  }
  const itemIds = new Set<string>()
  for (const item of value.items) {
    if (!record(item) || !isChannelInputId(item.id) || itemIds.has(item.id) ||
        !platform(item.platform) || typeof item.preview !== 'string' || item.preview.length > 2000 ||
        (item.receivedAtMs !== null && (!Number.isSafeInteger(item.receivedAtMs) || Number(item.receivedAtMs) < 0)) ||
        (item.state !== 'queued' && item.state !== 'running' && item.state !== 'unknown')) {
      throw new Error('CHANNEL_INBOX_INVALID')
    }
    itemIds.add(item.id)
  }
  const remaining = new Set(ids)
  for (const source of value.sources) {
    if (!record(source) || !isChannelInputId(source.id) || !platform(source.platform) ||
        !remaining.delete(source.id)) {
      throw new Error('CHANNEL_INBOX_INVALID')
    }
  }
  return value as unknown as ChannelThreadInbox
}

export async function readChannelThreadInbox(
  target: Pick<RuntimeTaskAddress, 'deviceId' | 'workspacePath' | 'threadId'>,
  ids: readonly string[],
  signal: AbortSignal
): Promise<ChannelThreadInbox | null> {
  if (!target.deviceId || !target.workspacePath || !target.threadId) return null
  const params = new URLSearchParams({
    serverId: target.deviceId, workspacePath: target.workspacePath, threadId: target.threadId,
  })
  for (const id of new Set(ids.filter(isChannelInputId).slice(0, CHANNEL_MESSAGE_QUERY_LIMIT)))
    params.append('clientMessageId', id)
  signal.throwIfAborted()
  const path = joinAppPath(getRuntimeConfig().appBasePath, '/api/channels/inbox')
  const response = await fetch(`${path}?${params}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  signal.throwIfAborted()
  if ([401, 403, 404].includes(response.status)) return null
  if (response.status === 409) {
    const failure: unknown = await response.json().catch(() => null)
    signal.throwIfAborted()
    if (record(failure) && failure.code === 'CHANNEL_TASK_TARGET_UNAVAILABLE') return null
  }
  if (!response.ok) throw new Error('CHANNEL_INBOX_UNAVAILABLE')
  const value: unknown = await response.json()
  signal.throwIfAborted()
  return validateInbox(value, params.getAll('clientMessageId'))
}
