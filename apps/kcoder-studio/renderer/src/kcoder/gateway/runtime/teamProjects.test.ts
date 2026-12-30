import { expect, test, vi } from 'vitest'
import { notifyAccountContextChange } from '../../accountContextEvents'
import { GatewayRpcError } from '../../gatewayRpc'
import type { GatewayRuntimeCore } from './core'
import { teamProjects, validProject, type ProjectList } from './teamProjects'

const plan = {
  id: 'release',
  title: '验收',
  tasks: [
    { id: 'left', title: 'Reproduce', dependsOn: [] },
    { id: 'right', title: 'Inspect', dependsOn: [] },
    { id: 'join', title: 'Verify', dependsOn: ['left', 'right'] },
  ],
}

function setup() {
  const server = { id: 'current', workspacePath: '/owned', transport: 'local' }
  const client = {
    supportsExperimental: vi.fn((name: string) => name.length > 0),
    request: vi.fn().mockResolvedValue({ items: [] }),
  }
  const connectClient = vi.fn()
  const read = vi.fn(async (_: unknown, run: (c: typeof client) => Promise<unknown>) => run(client))
  const runtime = {
    disposed: false,
    tasks: new Map(),
    workspaceDescriptorCache: new Map(),
    configurationEpochByTarget: new Map(),
    serverForParams: vi.fn().mockResolvedValue(server),
    withWorkspaceReadClient: read,
    withTransientClient: read,
    connectClient,
  } as unknown as GatewayRuntimeCore
  const call = (args = {}) =>
    teamProjects(runtime, { deviceId: server.id, action: 'list', ...args })
  return { call, client, read, server, runtime, connectClient }
}

const row = {
  freshness: 'current',
  phase: 'pending',
  requirementsRevision: 1,
  revision: 1,
  threadId: 'thread-1',
  workId: 'team-project-release',
  title: 'Release',
}

test('draft validation rejects cycles, duplicates and excessive titles before creating conversations', async () => {
  expect(validProject(plan)).toBe(true)
  const { call, connectClient } = setup()
  for (const bad of [
    { ...plan, tasks: [] },
    { ...plan, title: '中'.repeat(171) },
    { ...plan, tasks: [{ ...plan.tasks[0], dependsOn: ['left'] }] },
    { ...plan, tasks: [plan.tasks[2], plan.tasks[0], plan.tasks[1]] },
    { ...plan, tasks: [plan.tasks[0], plan.tasks[0]] },
    { ...plan, tasks: [plan.tasks[0], { ...plan.tasks[2], dependsOn: ['left', 'left'] }] },
    { ...plan, tasks: Array.from({ length: 33 }, (_, n) => ({ ...plan.tasks[0], id: 'n' + n })) },
  ])
    await expect(call({ action: 'create', plan: bad })).rejects.toThrow('TEAM_PROJECT_INVALID')
  expect(connectClient).not.toHaveBeenCalled()
})

test('the directory is read-only, excludes member sessions and walks bounded pages with a cursor', async () => {
  const { call, client, connectClient } = setup()
  for (let i = 1; i <= 10; i++)
    client.request.mockResolvedValueOnce({
      items: [{ ...row, workId: 'team-node-' + i }],
      nextCursor: 'p' + i,
      partial: i === 5,
    })
  expect(await call()).toMatchObject({
    supported: true,
    projects: [],
    incomplete: true,
    nextCursor: 'p10',
  })
  expect(client.request).toHaveBeenCalledTimes(10)
  client.request
    .mockResolvedValueOnce({ items: [row] })
    .mockResolvedValueOnce({ archivedWorkIds: [row.workId], restrictedWorkIds: [] })
  expect(await call({ cursor: 'p10' })).toMatchObject({
    projects: [
      {
        deviceId: 'current',
        workspacePath: '/owned',
        threadId: row.threadId,
        title: 'Release',
        archived: true,
      },
    ],
    incomplete: false,
  })
  expect(client.request.mock.calls[10]?.slice(0, 2)).toEqual([
    'work/list',
    { cursor: 'p10', allowPartial: true },
  ])
  expect(connectClient).not.toHaveBeenCalled()
})

const overview = {
  threadId: row.threadId,
  workId: row.workId,
  mode: 'report',
  completed: 1,
  total: 4,
  running: 2,
  attention: 1,
  active: true,
  updatedAtMs: 1700000000000,
}

test('one bounded overview read joins the original IDs, regardless of reply order', async () => {
  const { call, client, read, connectClient } = setup()
  const projects = Array.from({ length: 29 }, (_, i) => ({
    threadId: 'root-' + i,
    workId: 'team-project-' + i,
  }))
  const items = projects.map(ids => ({ ...row, ...ids }))
  client.request
    .mockResolvedValueOnce({ items: items.slice(0, 10), nextCursor: 'second' })
    .mockResolvedValueOnce({ items: items.slice(10, 19), nextCursor: 'third' })
    .mockResolvedValueOnce({ items: items.slice(19), nextCursor: 'fourth' })
    .mockResolvedValueOnce({ archivedWorkIds: [], restrictedWorkIds: [] })
    .mockResolvedValueOnce({
      items: projects.map((ids, i) => ({ ...overview, ...ids, attention: i })).reverse(),
    })
  const page = (await call()) as ProjectList
  expect(page.nextCursor).toBe('fourth')
  expect(page.projects.map(item => item.overview?.attention)).toEqual(
    projects.map((_, index) => index)
  )
  expect(client.request.mock.calls.map(([method]) => method)).toEqual([
    'work/list',
    'work/list',
    'work/list',
    'team/project/listArchived',
    'team/project/overview',
  ])
  expect(client.request.mock.calls.at(-1)?.[1]).toEqual({ ...projects[0], projects })
  expect(read).toHaveBeenCalledTimes(1)
  expect(connectClient).not.toHaveBeenCalled()
})

test('incomplete, conflicting or invalid overviews cannot become matching project facts', async () => {
  const { call, client } = setup()
  const ids = Array.from({ length: 6 }, (_, i) => ({
    workId: 'team-project-' + i,
    threadId: 'root-' + i,
  }))
  client.request
    .mockResolvedValueOnce({ items: ids.map(pair => ({ ...row, ...pair })) })
    .mockResolvedValueOnce({ archivedWorkIds: [], restrictedWorkIds: [] })
    .mockResolvedValueOnce({
      items: [
        { ...overview, ...ids[0] },
        { ...overview, ...ids[1], threadId: ids[0].threadId },
        { ...overview, ...ids[2] },
        { ...overview, ...ids[2] },
        { ...overview, ...ids[3], mode: 'other' },
        { ...overview, ...ids[4], completed: 5 },
      ],
    })
  const page = (await call()) as ProjectList
  expect(page.projects).toHaveLength(6)
  expect(page.projects[0].overview).toEqual({ ...overview, ...ids[0] })
  for (const item of page.projects.slice(1)) expect(item.overview).toBeUndefined()
})

test('secondary read failures keep project names, without implying archive or progress facts', async () => {
  const { call, client } = setup()
  client.request
    .mockResolvedValueOnce({ items: [row], nextCursor: 'second' })
    .mockRejectedValueOnce(Error('page unavailable'))
    .mockRejectedValueOnce(Error('archive read failed'))
    .mockRejectedValueOnce(Error('overview read failed'))
  const page = (await call()) as ProjectList
  expect(page).toMatchObject({
    supported: true,
    canOverview: true,
    incomplete: true,
    nextCursor: 'second',
    projects: [{ title: row.title, archiveUnknown: true }],
  })
  expect(page.projects[0].overview).toBeUndefined()
  expect(page.projects[0].archived).toBeUndefined()
})

test('legacy targets never receive an overview request or infer progress from the root work', async () => {
  const { call, client } = setup()
  client.supportsExperimental.mockImplementation(name => name !== 'teamProjectOverviewV1')
  client.request
    .mockResolvedValueOnce({ items: [row] })
    .mockResolvedValueOnce({ archivedWorkIds: [], restrictedWorkIds: [] })
  const page = (await call()) as ProjectList
  expect(page.canOverview).toBe(false)
  expect(page.projects[0].overview).toBeUndefined()
  expect(client.request.mock.calls.map(c => c[0])).toEqual([
    'work/list',
    'team/project/listArchived',
  ])
})

test('account invalidation retires an overview reply even if the request fails', async () => {
  const { call, client, server } = setup()
  client.request
    .mockResolvedValueOnce({ items: [row] })
    .mockResolvedValueOnce({ archivedWorkIds: [], restrictedWorkIds: [] })
    .mockImplementationOnce(async () => {
      notifyAccountContextChange(server.id)
      throw Error('disconnected')
    })
  await expect(call()).rejects.toThrow('TEAM_OWNER_CHANGED')
})

test('change notifications only read an explicitly negotiated, bounded group of project IDs', async () => {
  const { call, client, connectClient } = setup()
  const root = { workId: row.workId, threadId: row.threadId }
  for (const projects of [
    [],
    [root, root],
    [{ ...root, workId: 'team-node-x' }],
    Array.from({ length: 33 }, (_, i) => ({ ...root, workId: 'team-project-' + i })),
  ]) {
    await expect(call({ action: 'overview', projects })).rejects.toThrow('TEAM_PROJECT_INVALID')
  }
  const request = { action: 'overview', projects: [root] }
  client.supportsExperimental.mockImplementation(name => name !== 'teamProjectOverviewV1')
  await expect(call(request)).rejects.toThrow('TEAM_PROJECT_UNSUPPORTED')
  client.supportsExperimental.mockImplementation(() => true)
  client.request.mockResolvedValueOnce({ items: [overview] })
  expect(await call(request)).toEqual([overview])
  expect(client.request).toHaveBeenCalledTimes(1)
  expect(client.request.mock.calls[0].slice(0, 2)).toEqual([
    'team/project/overview',
    { ...root, projects: [root] },
  ])
  expect(connectClient).not.toHaveBeenCalled()
})

test('only a precise pending-assignment refusal on the archive RPC has a dedicated explanation', async () => {
  const { call, runtime, server, client } = setup()
  const taskId = 'kcoder:' + server.id + ':' + row.threadId
  const task = {
    taskId,
    threadId: row.threadId,
    serverId: server.id,
    workspacePath: server.workspacePath,
  }
  Object.assign(runtime, {
    tasks: new Map([[taskId, task]]),
    clientByTask: new Map([[taskId, client]]),
    taskDescriptor: async () => ({ task }),
    readyTaskClient: async () => client,
    taskIndexReview: new Set(),
    threadKey: () => taskId,
    appServerDisconnectedClients: new Set(),
  })
  const archive = {
    action: 'archive',
    threadId: row.threadId,
    workId: row.workId,
    confirmed: true,
    requestId: 'archive',
  }
  const pending = new GatewayRpcError('team_assignment_pending', -32602)
  client.request.mockRejectedValueOnce(pending)
  await expect(call(archive)).resolves.toEqual({ assignmentPending: true })
  for (const error of [
    new GatewayRpcError('team_assignment_pending', -32603),
    new GatewayRpcError('team_assignment_pending: detail', -32602),
    new GatewayRpcError('team_assignment_unavailable', -32602),
  ]) {
    client.request.mockRejectedValueOnce(error)
    await expect(call(archive)).rejects.toBe(error)
  }
  client.request.mockRejectedValueOnce(pending)
  await expect(call({ ...archive, action: 'restore' })).rejects.toBe(pending)
  client.request.mockRejectedValueOnce(pending)
  await expect(call()).rejects.toBe(pending)
})

test('incompatible backends, stale workspaces and changed accounts cannot silently create a project', async () => {
  const { call, client, read, server, runtime, connectClient } = setup()
  server.transport = 'ssh'
  expect(await call()).toMatchObject({ supported: false })
  await expect(call({ action: 'create', plan })).rejects.toThrow('TEAM_PROJECT_UNSUPPORTED')
  server.transport = 'local'
  await expect(call({ action: 'create', workspacePath: '/other', plan })).rejects.toThrow(
    'TEAM_OWNER_CHANGED'
  )
  expect(read).not.toHaveBeenCalled()
  client.supportsExperimental.mockImplementation(name => name !== 'teamWorkCreateV1')
  expect(await call()).toMatchObject({ supported: false })
  expect(client.request).not.toHaveBeenCalled()
  client.supportsExperimental.mockImplementation(() => true)
  client.request.mockImplementationOnce(async () => {
    runtime.configurationEpochByTarget.set(server.id, 3)
    return { items: [row] }
  })
  await expect(call()).rejects.toThrow('TEAM_OWNER_CHANGED')
  expect(connectClient).not.toHaveBeenCalled()
})

test('ambiguous thread receipts stop a retry before another registration or model request', async () => {
  const { call, client, connectClient } = setup()
  for (const receipt of [
    { status: 'unknown' },
    { status: 'ready', threadId: 'a', thread: { id: 'b' } },
  ]) {
    client.request.mockResolvedValueOnce({ receipt })
    await expect(call({ action: 'create', plan, recover: true })).rejects.toThrow(
      'TEAM_CREATION_UNKNOWN'
    )
  }
  expect(client.request.mock.calls.map(c => c[0])).toEqual([
    'thread/creation/read',
    'thread/creation/read',
  ])
  expect(connectClient).not.toHaveBeenCalled()
})

test('Q02 draft boundaries count distinct task rows and direct edges exactly', () => {
  const tasks = Array.from({ length: 32 }, (_, index) => ({
    id: 'n' + index,
    title: 'task ' + index,
    dependsOn: index < 16 ? [] : Array.from({ length: 8 }, (_, i) => 'n' + i),
  }))
  expect(validProject({ ...plan, tasks: tasks.slice(0, 1) })).toBe(true)
  expect(validProject({ ...plan, tasks })).toBe(true)
  expect(
    validProject({ ...plan, tasks: [...tasks, { id: 'extra', title: 'extra', dependsOn: [] }] })
  ).toBe(false)
  tasks[31].dependsOn.push('n8')
  expect(validProject({ ...plan, tasks })).toBe(false)
})
