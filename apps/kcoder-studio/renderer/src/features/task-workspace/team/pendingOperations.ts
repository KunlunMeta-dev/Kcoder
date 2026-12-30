import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { getRuntimeConfig } from '@/config/runtime'
import {
  captureAccountContextRevision,
  verifiedAccountContextScopes,
} from '@/kcoder/accountContextEvents'
import type { TeamMethod, TeamRoot } from '@/kcoder/gateway/runtime/teamWork'
import { workspacePathKey } from '@/lib/workspace-path-identity'

export type PendingTeamOperation = { method: TeamMethod; requestId: string }

const mutations = new Set<TeamMethod>([
  'team/integration/check',
  'team/integration/feedback',
  'team/integration/accept',
  'team/integration/retain',
  'team/library/save',
  'team/knowledge/set',
  'team/site/take',
  'team/site/return',
  'team/plan/save',
  'team/start',
  'team/control',
  'team/retry',
  'team/review/record',
])
export const teamRequestId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function lookup(value: unknown): PendingTeamOperation | undefined {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, 'method') ||
    !Object.hasOwn(value, 'requestId')
  )
    return
  const row = value as PendingTeamOperation
  if (
    mutations.has(row.method) &&
    typeof row.requestId === 'string' &&
    row.requestId.length === 36 &&
    teamRequestId.test(row.requestId)
  )
    return { method: row.method, requestId: row.requestId }
}

const fallback = new Map<
  string,
  { value: PendingTeamOperation; persisted: boolean; current: () => boolean }
>()

export function teamReceiptScope(root: TeamRoot, owner: string) {
  const { deviceId, workspacePath, threadId, workId } = root
  const mount = getRuntimeConfig().appBasePath
  const scope = verifiedAccountContextScopes().get(deviceId)
  const account = captureAccountContextRevision()
  const current = () =>
    account(deviceId) &&
    getRuntimeConfig().appBasePath === mount &&
    verifiedAccountContextScopes().get(deviceId) === scope
  const persist = !!scope?.trim() && !!deviceId && !!workspacePath && !!threadId && !!workId
  // The view epoch can change on reload. The verified account/target fingerprint remains stable.
  const namespace = JSON.stringify([
    mount,
    deviceId,
    scope,
    workspacePathKey(workspacePath),
    threadId,
    workId,
    persist ? null : owner,
  ])
  return { current, persist, partition: bytesToHex(sha256(new TextEncoder().encode(namespace))) }
}

/** The saved pair is only a selector for team/operation/read. Never replay it or treat it as authority. */
export function createPendingOperations(root: TeamRoot, owner: string) {
  const { current, persist, partition } = teamReceiptScope(root, owner)
  const key = 'kcoder.team-pending.v1:' + partition

  function get(): PendingTeamOperation | undefined {
    if (!current()) return
    const entry = fallback.get(key)
    const remembered = entry?.current() ? { ...entry.value } : undefined
    if (remembered && !entry?.persisted) return remembered
    if (!persist) return
    let raw: string | null
    try {
      raw = window.sessionStorage.getItem(key)
    } catch {
      return remembered
    }
    if (!raw || raw.length > 192) return
    try {
      return lookup(JSON.parse(raw))
    } catch {
      return undefined
    }
  }

  function put(intent: PendingTeamOperation): boolean {
    const value = lookup(intent)
    if (!value || !current()) return false
    const existing = get()
    if (existing) return false
    let persisted = false
    if (persist) {
      try {
        window.sessionStorage.setItem(key, JSON.stringify(value))
        persisted = true
      } catch {
        /* Storage denied or full. Keep the view-switch fence. */
      }
    }
    for (const [id, entry] of fallback) if (!entry.current()) fallback.delete(id)
    fallback.set(key, { value, current, persisted })
    return true
  }

  function clear(expected: PendingTeamOperation): boolean {
    const found = get()
    if (!found || found.method !== expected.method || found.requestId !== expected.requestId)
      return false
    const entry = fallback.get(key)
    if (entry?.current() && !entry.persisted) return fallback.delete(key)
    try {
      window.sessionStorage.removeItem(key)
      fallback.delete(key)
      return true
    } catch {
      return false
    }
  }

  return { get, put, clear }
}
