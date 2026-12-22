import { expect, test, vi } from 'vitest'
import { createTestGatewayRuntime, FakeGatewayClient, localGatewayServer } from '../../gatewayRuntime.test-support'
import { generatedConversationPath, readStandaloneIndex } from './standaloneChats'

const home = '/home/account/Documents/KCoder/2026-12-12'
const row = (id: number) => ({
  threadId: 'history-' + id,
  workspacePath: home + '/note-' + String(id).padStart(8, '0'),
  title: 'History ' + id,
  updatedAtMs: 1797065400000 + id,
})
const page = (items: object[], nextCursor?: string) => ({
  items, issueCount: 0, completeness: nextCursor ? 'partial' : 'complete',
  scannedProjects: items.length, ...(nextCursor ? { nextCursor } : {}),
})

function fixture(enabled = true, search = false) {
  const server = localGatewayServer()
  const roots: Array<string | undefined> = []
  const requests: Array<Record<string, unknown>> = []
  const runtime = createTestGatewayRuntime('fixture', {
    loadServers: async () => [server],
    createClient: (_serverId, _token, _channel, path) => {
      roots.push(path)
      const client = new FakeGatewayClient(null)
      client.threadResumeSupported = true
      client.workspaceItems = [{ workspacePath: row(1).workspacePath, projectKey: 'registered', label:'Project' }]
      const supports = client.supportsExperimental.bind(client)
      client.supportsExperimental = capability => capability === 'threadStandaloneIndexV1' ? enabled
        : capability === 'threadStandaloneSearchV1' ? search
        : capability === 'threadWorkspaceLookupV1' || supports(capability)
      const request = client.request.bind(client)
      client.request = async (method, params = {}) => {
        if (method === 'thread/standalone/list') {
          requests.push(params)
          if (params.searchQuery) return page(params.searchQuery === '到店人数' ? [row(2)] : []) as never
          return (params.cursor ? page([{ ...row(3), archivedAt:'2026-12-12T00:00:00.000Z' },row(4)])
            : page([row(1), row(2)], 'next')) as never
        }
        if (search && method === 'thread/read' && path === row(2).workspacePath) {
          return { messages: [{ id: 'message', role: 'user', content: '周六到店人数合计' }] } as never
        }
        if (method === 'thread/workspace/lookup') {
          return { threadId: row(2).threadId, candidates:[{ workspacePath: row(2).workspacePath }],
            issueCount:0, completeness:'complete', scannedProjects:2 } as never
        }
        return request(method, params) as never
      }
      if (path === row(2).workspacePath) {
        client.persistedThreads = [{ id: row(2).threadId, cwd: path, title: 'Authoritative', status: 'idle' }]
      }
      return client
    },
  })
  const list = () => runtime.request('runtime.tasks.list', {}) as Promise<{
    workspaces: { workspaceKind:string;workspacePath:string;tasks:{threadId:string;title:string}[] }[]
  }>
  return { runtime, roots, requests, list }
}

test('one target pages cold conversations without opening each workspace or overriding projects', async () => {
  const f = fixture()
  try {
    const { workspaces } = await f.list()
    expect(f.requests).toEqual([{limit:64},{limit:64,cursor:'next'}])
    expect(workspaces.map(w => w.workspaceKind)).toEqual(['workspace','chat','chat','workspace'])
    expect(workspaces.filter(w => w.workspaceKind === 'chat').flatMap(w => w.tasks.map(t => t.threadId)))
      .toEqual(['history-2','history-4'])
    expect(f.roots.every(path => !path || path === '/workspace' || path === row(1).workspacePath)).toBe(true)
    expect(f.runtime.tasks.size).toBe(0)
    const archived = await f.runtime.listArchivedTasks({}) as { items:{threadId:string}[] }
    expect(archived.items.map(t => t.threadId)).toEqual(['history-3'])
    expect(f.runtime.archivedTasks.size).toBe(0)
    const search = await f.runtime.searchTasks({query:'history 2'})
    expect(search.items).toMatchObject([{title:'History 2', address:{threadId: 'history-2'}}])
    expect(f.roots).not.toContain(row(2).workspacePath)
    const { task } = await f.runtime.storedTask({taskId:'kcoder:local:history-2'})
    expect(task.title).toBe('Authoritative')
    expect(task.workspacePath).toBe(row(2).workspacePath)
    expect(f.roots).toContain(row(2).workspacePath)
  } finally { await f.runtime.disposeAsync() }
})

test('a renamed cold chat is found only after confirming the matching workspace transcript', async () => {
  const f = fixture(true, true)
  try {
    const search = await f.runtime.searchTasks({ query: '到店人数' })
    expect(search.items).toMatchObject([{
      title: 'History 2', address: { threadId: 'history-2' }, snippet: '周六到店人数合计', matchStart: 2,
    }])
    expect(f.requests.filter(p => p.searchQuery)).toEqual([{ limit: 64, searchQuery: '到店人数' }])
    expect(f.roots).toContain(row(2).workspacePath)
    expect(f.roots).not.toContain(row(4).workspacePath)
    expect(f.runtime.tasks.size).toBe(0)
    const old = fixture()
    try {
      expect((await old.runtime.searchTasks({ query: '到店人数' })).items).toEqual([])
      expect(old.requests.some(p => p.searchQuery)).toBe(false)
      expect(old.roots).not.toContain(row(2).workspacePath)
    } finally { await old.runtime.disposeAsync() }
  } finally { await f.runtime.disposeAsync() }
})

test('bulk archive only counts a cold row after rechecking the original thread', async () => {
  const f = fixture()
  try {
    // Only history-2 can be located independently. A listing alone never
    // authorizes an archive of history-4 or the already archived history-3.
    const result = await f.runtime.archiveAllTasks()
    expect(result.requestedCount).toBe(2)
    expect(result.acceptedCount).toBe(1)
    expect(result.accepted).toBe(false)
    expect(f.runtime.archivedTasks.has('kcoder:local:history-2')).toBe(true)
    expect(f.runtime.archivedTasks.has('kcoder:local:history-4')).toBe(false)
  } finally { await f.runtime.disposeAsync() }
})

test('old targets without the index receive no new RPC', async () => {
  const f = fixture(false)
  try {
    expect((await f.list()).workspaces.map(w => w.workspaceKind)).toEqual(['workspace','workspace'])
    expect(f.requests).toEqual([])
  } finally { await f.runtime.disposeAsync() }
})

test('cancelled and invalid index pages cannot publish earlier rows or turn a hint into a path grant', async () => {
  for (const later of [page([row(1)]),page([row(2)],'next'),page([{...row(2),workspacePath:'/outside'}]),{}]) {
    const request = vi.fn().mockResolvedValueOnce(page([row(1)],'next')).mockResolvedValueOnce(later)
    expect(await readStandaloneIndex({request},()=>false)).toEqual({items:[],issueCount:1})
    expect(request).toHaveBeenCalledTimes(2)
  }
  let retired = false
  const request = vi.fn().mockImplementation(async () => { retired = true; return page([row(1)]) })
  expect(await readStandaloneIndex({request},()=>retired)).toBeUndefined()
  expect(generatedConversationPath('C:\\Users\\QA\\Documents\\KCoder\\2026-12-12\\new-chat-ff11bb22')).toBe(true)
  expect(generatedConversationPath('/home/qa/../Documents/KCoder/2026-12-12/new-chat-ff11bb22')).toBe(false)
})

test('board previews resolve only the selected original, without resuming or granting other paths', async () => {
  const f = fixture()
  try {
    const { workspaces } = await f.list()
    const previews = workspaces.filter(w => w.workspaceKind === 'chat')
    expect(previews[0].tasks[0]).toMatchObject({ runtimeHandle: { standalonePreview: true } })
    expect(f.runtime.tasks.size).toBe(0)
    const inspect = (threadId: string, workspacePath: string, signal?: AbortSignal) =>
      f.runtime.request('runtime.continuousWork.verifyThread', { deviceId: 'local', threadId, workspacePath }, { signal })
    const abort = new AbortController()
    abort.abort()
    await expect(inspect(row(2).threadId, row(2).workspacePath, abort.signal)).rejects.toThrow()
    await expect(inspect(row(2).threadId, '/arbitrary')).rejects.toThrow()
    expect(f.roots).not.toContain('/arbitrary')
    expect(f.runtime.tasks.size).toBe(0)
    await expect(inspect(row(2).threadId, row(2).workspacePath)).resolves.toBe(true)
    expect(f.runtime.tasks.size).toBe(1)
    expect(f.runtime.clientByTask.size).toBe(0)
    expect(f.roots).not.toContain(row(4).workspacePath)
    await expect(inspect(row(2).threadId, row(4).workspacePath)).rejects.toThrow()
    expect(f.roots).not.toContain(row(4).workspacePath)
    expect(f.runtime.tasks.get('kcoder:local:history-2')?.runtimeHandle).not.toHaveProperty('standalonePreview')
  } finally { await f.runtime.disposeAsync() }
})
