import { expect, test, vi } from 'vitest'
import { createTestGatewayRuntime, FakeGatewayClient, localGatewayServer } from '../../gatewayRuntime.test-support'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import { GatewayRpcError } from '../../gatewayRpc'
import { notifyAccountContextChange } from '../../accountContextEvents'
import { hydratePersistedTask } from './coldTaskIndex'
import { verifyColdWorkspaces, withColdBatch } from './coldWorkspaceReads'
import type { GatewayWorkspaceDescriptor } from './contracts'

const candidates = ['one', 'two', 'target'].map(name => '/home/owned/Documents/KCoder/2026-12-12/' + name + '-12345678')
const [one, two, original] = candidates
const threadId = 'saved_thread'
const taskId = 'kcoder:local:' + threadId

async function fixture(batch: () => unknown, enabled = true, duplicate = false, paths = candidates, initial = paths) {
  const server = localGatewayServer({
    workspaceHints: { version: 1, paths: initial.slice(0, 64), truncated: initial.length > 64 },
  })
  const direct: string[] = []
  const batches: unknown[] = []
  const runtime = createTestGatewayRuntime('fixture', {
    loadServers: async () => [server],
    loadWorkspaceHints: async () => [{ ...server, workspaceHints: { version: 1, paths } }],
    createClient: (_id, _token, _channel, requested) => {
      const path = requested ?? server.workspacePath!
      const client = new FakeGatewayClient(null)
      client.threadResumeSupported = true
      const supports = client.supportsExperimental.bind(client)
      client.supportsExperimental = flag => ['threadListCompleteness', 'threadWorkspaceLookupV1', 'threadListExactIdV1']
        .includes(flag) || (flag === 'gatewayThreadExclusionsV1' ? enabled : supports(flag))
      const request = client.request.bind(client)
      client.request = async <T>(method: string, params: Record<string, unknown> = {}) => {
        if (method === 'thread/workspace/lookup') return {
          threadId, candidates: [{workspacePath: original}], scannedProjects: 3, issueCount: 0, completeness: 'complete',
        } as T
        if (method === 'gateway/thread/exclusions') {
          batches.push(params)
          return await batch() as T
        }
        if (method === 'thread/list') {
          direct.push(path)
          expect(params).toEqual({ limit:1, allowPartial:true, threadId })
          return { threads:path === original || (duplicate && path === two)
            ? [{id:threadId, cwd:path, status:'idle'}] : [], completeness:'complete', issueCount:0 } as T
        }
        return request<T>(method, params)
      }
      const pinned: NonNullable<GatewayClient['requestOnConnection']> = (_connection, method, params) =>
        client.request(method, params)
      return Object.assign(client, {
        requestOnConnection: pinned, diagnosticConnection: { targetId:'local',connectionId:'scope' },
      })
    },
  })
  await runtime.commandClient(server)
  return {runtime, batches, direct, open:() => hydratePersistedTask.call(runtime, taskId, { threadId, deviceId:'local' })}
}

test('only proven negatives can skip a workspace and each new discovery takes a new snapshot', async () => {
  const f = await fixture(() => ({threadId, excluded:[0,1]}))
  try {
    await f.open()
    expect(f.batches).toEqual([{threadId,workspacePaths:[one,two]}])
    expect(f.direct.sort()).toEqual(['/workspace', original].sort())
    expect(f.runtime.tasks.get(taskId)?.workspacePath).toBe(original)
    await f.open()
    expect(f.batches).toHaveLength(2)
  } finally { await f.runtime.disposeAsync() }
})

test.each([254, 255])('cold lookup accounts for the root and the original in addition to %i peers', async count => {
  const paths = Array.from({ length: count }, (_, index) => one.replace('one-', 'peer' + index + '-'))
  const f = await fixture(() => ({ threadId, excluded: paths.map((_, index) => index) }), true, false, paths)
  try {
    if (count === 254) {
      await f.open()
      expect(f.batches).toEqual([{ threadId, workspacePaths: paths }])
      expect(f.direct.sort()).toEqual(['/workspace', original].sort())
      expect(f.runtime.tasks.get(taskId)?.workspacePath).toBe(original)
    } else {
      await expect(f.open()).rejects.toThrow('ORIGINAL_TASK_INDEX_UNAVAILABLE')
      expect(f.batches).toHaveLength(0)
      expect(f.direct).toHaveLength(0)
      expect(f.runtime.tasks.has(taskId)).toBe(false)
    }
  } finally { await f.runtime.disposeAsync() }
})

const firstPage = [two, ...Array.from({ length: 64 }, (_, i) => one.replace('one-', 'first' + i + '-'))]
const expanded = Array.from({ length: 192 }, (_, i) => one.replace('one-', 'live' + i + '-'))

test('rotating workspace hints retain the first page for verification without charging retired chats as live', async () => {
  const union = [...firstPage.slice(0, 64), ...expanded]
  const f = await fixture(() => ({ threadId, excluded: union.map((_, i) => i) }), true, false, expanded, firstPage)
  try {
    await f.open()
    expect(f.batches).toEqual([{ threadId, workspacePaths: union }])
    expect(f.direct.sort()).toEqual(['/workspace', original].sort())
    expect(f.runtime.tasks.get(taskId)?.workspacePath).toBe(original)
  } finally { await f.runtime.disposeAsync() }
})

test('a retired hint without a negative proof still blocks a duplicate binding', async () => {
  const f = await fixture(() => ({
    threadId, excluded: Array.from({ length: 255 }, (_, i) => i + 1),
  }), true, true, expanded, firstPage)
  try {
    await expect(f.open()).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    expect(f.direct).toContain(two)
    expect(f.runtime.tasks.has(taskId)).toBe(false)
  } finally { await f.runtime.disposeAsync() }
})

test.each([false, true])('rotating hints require enough proof to bound the direct reads, batch support %s', async enabled => {
  const f = await fixture(() => ({ threadId, excluded: [0] }), enabled, false, expanded, firstPage)
  try {
    await expect(f.open()).rejects.toThrow('ORIGINAL_TASK_INDEX_UNAVAILABLE')
    expect(f.batches).toHaveLength(enabled ? 1 : 0)
    expect(f.direct).toHaveLength(0)
    expect(f.runtime.tasks.has(taskId)).toBe(false)
  } finally { await f.runtime.disposeAsync() }
})

async function visitedChats(count: number, excluded: number, duplicate = false, enabled = true) {
  const paths = Array.from({ length: count }, (_, i) => i === 0 ? two : one.replace('one-', 'visit' + i + '-'))
  const f = await fixture(() => ({
    threadId, excluded: Array.from({ length: excluded }, (_, i) => i),
  }), enabled, duplicate, [])
  for (const [i, workspacePath] of paths.entries()) {
    const id = 'visited_' + i
    const key = 'kcoder:local:' + id
    f.runtime.tasks.set(key, {
      serverId: 'local', taskId: key, threadId: id, workspacePath, title: id, runtime: 'kcoder',
      persisted: true, running: false, createdAt: i, updatedAt: i, runtimeHandle: { threadId: id },
    })
  }
  return { ...f, paths }
}

test('a 259th conversation checks all earlier workspaces within one bounded batch and the direct reads', async () => {
  const f = await visitedChats(258, 253)
  try {
    await f.open()
    expect(f.batches).toEqual([{ threadId, workspacePaths: f.paths.slice(-256) }])
    expect(f.direct.sort()).toEqual(['/workspace', original, ...f.paths.slice(0, 2), ...f.paths.slice(-3)].sort())
    expect(f.runtime.tasks.get(taskId)?.workspacePath).toBe(original)
    expect(f.runtime.tasks.size).toBe(259)
  } finally { await f.runtime.disposeAsync() }
})

test('overflow leaves recent held clients for exact reads and gives cold directories the batch', async () => {
  const f = await visitedChats(258, 256)
  try {
    const server = (await f.runtime.servers())[0]
    for (const path of f.paths.slice(-3)) await f.runtime.commandClient(server, path)
    await f.open()
    expect(f.batches).toEqual([{ threadId, workspacePaths: f.paths.slice(0, 256) }])
    expect(f.direct.sort()).toEqual(['/workspace', original, ...f.paths.slice(-2)].sort())
    expect(f.runtime.tasks.get(taskId)?.workspacePath).toBe(original)
  } finally { await f.runtime.disposeAsync() }
})

test('a duplicate on a held client omitted from the batch still prevents binding', async () => {
  const f = await visitedChats(257, 256, true)
  try {
    const key = 'kcoder:local:visited_0'
    const prior = f.runtime.tasks.get(key)!
    f.runtime.tasks.delete(key)
    f.runtime.tasks.set(key, prior)
    await f.runtime.commandClient((await f.runtime.servers())[0], two)
    await expect(f.open()).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    expect(f.batches).toEqual([{ threadId, workspacePaths: f.paths.slice(1) }])
    expect(f.direct).toContain(two)
    expect(f.runtime.tasks.has(taskId)).toBe(false)
  } finally { await f.runtime.disposeAsync() }
})

test('a command connection from an old target scope cannot reserve an overflow read', async () => {
  const f = await visitedChats(257, 256)
  try {
    const path = f.paths.at(-1)!
    await f.runtime.commandClient((await f.runtime.servers())[0], path)
    const key = [...f.runtime.commandClientScopeByKey.keys()].find(value => value.endsWith(path))!
    expect(key).toBeDefined()
    f.runtime.commandClientScopeByKey.set(key, 'superseded')
    await f.open()
    expect(f.batches).toEqual([{ threadId, workspacePaths: f.paths.slice(-256) }])
    expect(f.direct.sort()).toEqual(['/workspace', original, two].sort())
  } finally { await f.runtime.disposeAsync() }
})

test('a duplicate in a previously visited path outside the batch still blocks opening', async () => {
  const f = await visitedChats(258, 256, true)
  try {
    await expect(f.open()).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    expect(f.direct).toContain(two)
    expect(f.runtime.tasks.has(taskId)).toBe(false)
  } finally { await f.runtime.disposeAsync() }
})

test.each([
  { count: 255, excluded: 0, enabled: false, batches: 0 },
  { count: 258, excluded: 3, enabled: true, batches: 1 },
  { count: 511, excluded: 256, enabled: true, batches: 0 },
])('never read more than 256 unconfirmed workspaces for $count prior visits', async ({ count, excluded, enabled, batches }) => {
  const f = await visitedChats(count, excluded, false, enabled)
  try {
    await expect(f.open()).rejects.toThrow('ORIGINAL_TASK_INDEX_UNAVAILABLE')
    expect(f.batches).toHaveLength(batches)
    expect(f.direct).toHaveLength(0)
    expect(f.runtime.tasks.has(taskId)).toBe(false)
  } finally { await f.runtime.disposeAsync() }
})

test.each([true, false])('a competing copy still blocks a binding with batch enabled=%s', async enabled => {
  const f = await fixture(() => ({threadId, excluded:[0]}), enabled, true)
  try {
    await expect(f.open()).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    expect(f.batches.length).toBe(Number(enabled))
    expect(f.direct).toContain(two)
    expect(f.direct.includes(one)).toBe(!enabled)
    expect(f.runtime.tasks.has(taskId)).toBe(false)
  } finally { await f.runtime.disposeAsync() }
})

test.each([
  {}, {threadId:'wrong',excluded:[0]}, {threadId,excluded:[0,0]}, {threadId,excluded:[2]},
  {threadId,excluded:[-1]}, {threadId,excluded:[null]}, {threadId,excluded:['1']},
])('unusable batch evidence never authorizes any read of the original: %o', async result => {
  const f = await fixture(() => result)
  try {
    await expect(f.open()).rejects.toThrow('ORIGINAL_TASK_INDEX_UNAVAILABLE')
    expect(f.direct).toHaveLength(0)
    expect(f.runtime.tasks.size).toBe(0)
  } finally { await f.runtime.disposeAsync() }
})

test('an account change during batch delivery prevents hydration', async () => {
  const f = await fixture(() => {
    notifyAccountContextChange('local')
    return {threadId, excluded:[0,1]}
  })
  try {
    await expect(f.open()).rejects.toThrow()
    expect(f.direct).toHaveLength(0)
    expect(f.runtime.tasks.size).toBe(0)
  } finally { await f.runtime.disposeAsync() }
})

test('a refused workspace batch keeps input blocked until the next complete lookup', async () => {
  const batch = vi.fn()
    .mockRejectedValueOnce(new GatewayRpcError('Original workspace index unavailable', -32020))
    .mockResolvedValue({ threadId, excluded: [0, 1] })
  const f = await fixture(batch)
  try {
    await expect(f.open()).rejects.toThrow('ORIGINAL_TASK_INDEX_UNAVAILABLE')
    expect(f.direct).toHaveLength(0)
    expect(f.runtime.tasks.has(taskId)).toBe(false)
    await f.open()
    expect(f.runtime.tasks.get(taskId)?.workspacePath).toBe(original)
    expect(batch).toHaveBeenCalledTimes(2)
  } finally { await f.runtime.disposeAsync() }
})

test('a different transport failure is not an authoritative directory refusal', async () => {
  const transport = new GatewayRpcError('connection lost', -1)
  const f = await fixture(() => { throw transport })
  try {
    await expect(f.open()).rejects.toBe(transport)
    expect(f.direct).toHaveLength(0)
  } finally { await f.runtime.disposeAsync() }
})

test('batch and direct checks compete for the same per-target slots, including after a rejection', async () => {
  const runtime = createTestGatewayRuntime('fixture', {})
  let unblock!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve })
  const read = vi.fn(async () => {})
  const held = withColdBatch(runtime, 'local', 12, async () => {
    await gate
    throw new Error('disconnected')
  }).catch(error => error)
  const direct = verifyColdWorkspaces(runtime, 'local', [{} as GatewayWorkspaceDescriptor], async () => {}, read)
  try {
    await withColdBatch(runtime, 'other', 4, async () => {})
    expect(read).not.toHaveBeenCalled()
    unblock()
    expect(await held).toMatchObject({message:'disconnected'})
    await direct
    expect(read).toHaveBeenCalledOnce()
  } finally { unblock(); await runtime.disposeAsync() }
})
