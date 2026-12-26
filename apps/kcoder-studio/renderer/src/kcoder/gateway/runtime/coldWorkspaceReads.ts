import { scanWorkspaces } from '../../workspaceScan'
import type { GatewayRuntimeCore } from './core'
import type { GatewayWorkspaceDescriptor } from './contracts'

// A cold lookup may overlap other lookups on the same target. Bound the
// real read operations across them, including the entire lifetime of a
// temporary connection when a supposedly warm client turns out to be gone.
const MAX_READERS = 4

function slots(limit: number) {
  const queue: Array<{ count: number; start: () => void }> = []
  let available = limit
  return async <T>(operation: () => Promise<T>, count = 1) => {
    if (!queue.length && available >= count) available -= count
    else await new Promise<void>(start => queue.push({ count, start }))
    try {
      return await operation()
    } finally {
      available += count
      while (queue.length && queue[0].count <= available) {
        const next = queue.shift()!
        available -= next.count
        next.start()
      }
    }
  }
}

function createPool() {
  return { users: 0, read: slots(MAX_READERS), temporary: slots(1) }
}

const pools = new WeakMap<GatewayRuntimeCore, Map<string, ReturnType<typeof createPool>>>()
type Operation = () => Promise<void>

function acquire(runtime: GatewayRuntimeCore, targetId: string) {
  const targets = pools.get(runtime) ?? new Map<string, ReturnType<typeof createPool>>()
  pools.set(runtime, targets)
  const pool = targets.get(targetId) ?? createPool()
  targets.set(targetId, pool)
  pool.users++
  return { pool, release: () => { if (--pool.users === 0) targets.delete(targetId) } }
}

// The Gateway can dispatch four Native reads per batch. Reserve the same
// budget as direct reads, including when a second task opens concurrently.
export async function withColdBatch<T>(
  runtime: GatewayRuntimeCore, targetId: string, count: number, operation: () => Promise<T>
) {
  const { pool, release } = acquire(runtime, targetId)
  try {
    return await pool.read(operation, Math.min(MAX_READERS, count))
  } finally {
    release()
  }
}

export async function verifyColdWorkspaces(
  runtime: GatewayRuntimeCore,
  targetId: string,
  candidates: GatewayWorkspaceDescriptor[],
  assertCurrent: Operation,
  inspect: (
    workspace: GatewayWorkspaceDescriptor,
    guards: { assertActive: () => void; checkPage: Operation; scheduleTransient: (open: Operation) => Promise<void> }
  ) => Promise<void>,
) {
  const { pool, release } = acquire(runtime, targetId)
  let failed: { cause: unknown } | undefined
  const throwIfFailed = () => {
    if (failed) throw failed.cause
  }
  const check = async () => {
    throwIfFailed()
    await assertCurrent()
    throwIfFailed()
  }
  const scheduleTransient = (open: Operation) => pool.temporary(async () => {
    await check()
    try {
      await open()
    } catch (cause) {
      failed ??= { cause }
      throw cause
    }
  })
  const guards = { assertActive: throwIfFailed, checkPage: check, scheduleTransient }
  try {
    // A failing worker stops dispatch but does not release the discovery
    // until every already-started reader has settled.
    await scanWorkspaces(candidates, workspace => pool.read(async () => {
      try {
        await check()
        await inspect(workspace, guards)
      } catch (cause) {
        failed ??= { cause }
      }
    }), () => Boolean(failed))
    throwIfFailed()
    await assertCurrent()
  } finally {
    release()
  }
}
