import { afterEach, expect, test, vi } from 'vitest'
import type { GatewayRuntimeCore } from './core'
import type { GatewayServer } from '../../gatewayRpc'
import type { TeamGraph } from './teamWork'
import { notifyProjectMemberSettled } from './teamDispatchWatch'
import {
  disposeProjectExecutions,
  projectExecution,
  projectCanRun,
  projectPrompt,
} from './teamProjectExecution'

const root = {
  deviceId: 'local',
  workspacePath: '/demo',
  threadId: 'owner',
  workId: 'team-project-test',
}
function makePlan(): TeamGraph {
  return {
    graphId: 'graph-1',
    graphRevision: 7,
    workId: root.workId,
    threadId: root.threadId,
    title: 'Snake',
    state: 'waiting_review',
    resultId: 'report-results',
    nodes: [
      {
        nodeId: 'code',
        workId: 'team-node-code',
        sourceThreadId: 'first',
        title: 'Develop',
        dependsOn: [],
      },
      {
        nodeId: 'test',
        workId: 'team-node-test',
        sourceThreadId: 'second',
        title: 'Run tests',
        dependsOn: ['code'],
      },
    ],
    attempts: [],
  }
}
const owned = new Set<GatewayRuntimeCore>()
function setup(graph = makePlan()) {
  const server = { id: 'local', workspacePath: '/demo', transport: 'local' } as GatewayServer
  const taskId = (thread: string) => 'kcoder:local:' + thread
  const receipts = new Map<string, { threadId: string; turnId: string; status: string }>()
  const set = (id: string, status: string) =>
    receipts.set(id, { threadId: id, turnId: 'turn-' + id, status })
  const sent: string[] = []
  const clients = new Map<string, unknown>()
  const requests = vi.fn(
    async (thread: string, method: string, params: Record<string, unknown>) => {
      expect(params.threadId).toBe(thread)
      if (method === 'team/read') return { graph }
      if (method === 'turn/receipt/read') return { receipt: receipts.get(thread) ?? null }
      throw Error('Unexpected RPC')
    }
  )
  const sendTask = vi.fn(
    async (
      params: { address: { threadId: string }; message: string; clientMessageId: string },
      target: unknown,
      interrupt: boolean,
      client: unknown
    ) => {
      const thread = params.address.threadId
      expect(target).toBe(server)
      expect(interrupt).toBe(false)
      expect(client).toBe(clients.get(taskId(thread)))
      sent.push(thread)
      set(thread, 'running')
      return { accepted: true, deviceId: 'local', taskId: taskId(thread), turnId: 'turn-' + thread }
    }
  )
  const threads = ['owner', 'first', 'second', 'third', 'fourth', 'fifth']
  for (const thread of threads)
    clients.set(taskId(thread), {
      supportsExperimental: (name: string) =>
        ['teamWorkReadV1', 'teamWorkCreateV1', 'turnReceiptsV1', 'teamWorkRunV1'].includes(name),
      request: (method: string, params: Record<string, unknown>) =>
        requests(thread, method, params),
    })
  const runtime = {
    workspaceScanGeneration: 0,
    disposed: false,
    activeTurnByTask: new Map(),
    pendingTaskInputs: new Map(),
    pendingTurnStartByTask: new Set<string>(),
    disconnectRecoveryByTask: new Map(),
    trackAsyncJob: vi.fn(),
    taskIndexReview: new Set(),
    appServerDisconnectedClients: new Set(),
    tasks: new Map(
      threads.map(id => [
        taskId(id),
        { taskId: taskId(id), threadId: id, workspacePath: '/demo', serverId: 'local' },
      ])
    ),
    threadByTask: new Map(threads.map(id => [taskId(id), id])),
    threadKey: (_: string, id: string) => taskId(id),
    clientByTask: clients,
    serverForParams: async () => server,
    sendTask,
  } as unknown as GatewayRuntimeCore
  owned.add(runtime)
  const args = {
    action: 'execute',
    confirmed: true,
    english: true,
    graphId: graph.graphId,
    graphRevision: graph.graphRevision,
    preview: projectPrompt(graph, true),
  }
  const check = vi.fn(async () => {})
  const call = (
    p = {},
    resolve?: Parameters<typeof projectExecution>[6],
    ensureRoot?: Parameters<typeof projectExecution>[7]
  ) =>
    projectExecution(
      runtime,
      server,
      root,
      { ...args, ...p },
      check,
      undefined,
      resolve,
      ensureRoot
    )
  return { runtime, graph, call, taskId, sent, set, receipts, sendTask, clients, check, requests }
}
afterEach(() => {
  for (const r of owned) disposeProjectExecutions(r)
  owned.clear()
  localStorage.clear()
  sessionStorage.clear()
  vi.useRealTimers()
})
test('32 independent assignments allocate only four conversations and fill a single freed slot', async () => {
  vi.useFakeTimers()
  const graph = makePlan()
  graph.nodes = Array.from({ length: 32 }, (_, i) => ({
    nodeId: 'm' + i,
    title: 'Member ' + i,
    scopeRef: 'prepare' as const,
    sourceThreadId: 'slot-m' + i,
    workId: 'slot-m' + i,
    dependsOn: [],
  }))
  graph.nodes[31].priority = 'high'
  const { call, sent, set, sendTask } = setup(graph)
  const allocated = new Map<string, string>()
  const resolve = async (member: TeamGraph['nodes'][number], create: boolean) => {
    if (create && !allocated.has(member.nodeId)) {
      allocated.set(member.nodeId, ['first', 'second', 'third', 'fourth', 'fifth'][allocated.size])
    }
    return allocated.get(member.nodeId)
  }
  await call({ action: 'executionStatus' }, resolve)
  expect(allocated.size).toBe(0)
  await call({ strict: true }, resolve)
  await vi.advanceTimersByTimeAsync(3700)
  expect([...allocated.keys()]).toEqual(['m31', 'm0', 'm1', 'm2'])
  expect(sent).toEqual(['first', 'second', 'third', 'fourth'])
  expect(sendTask.mock.calls[0][0].message).toContain('Member 0 (second)')
  expect(sendTask.mock.calls[1][0].message).toContain('Member 31 (first)')
  expect(sendTask.mock.calls[1][0].message).not.toContain('slot-')
  set('second', 'completed')
  await vi.advanceTimersByTimeAsync(2500)
  expect([...allocated.keys()]).toEqual(['m31', 'm0', 'm1', 'm2', 'm3'])
  expect(sent).toEqual(['first', 'second', 'third', 'fourth', 'fifth'])
  const refill = sendTask.mock.calls[4][0].message
  expect(refill).toContain('Member 31 (first) · Already running')
  expect(refill).toContain('Member 1 (third) · Already running')
  expect(refill).toContain('Member 2 (fourth) · Already running')
  expect(refill).not.toContain('Member 0 (second)')
  set('first', 'failed')
  await vi.advanceTimersByTimeAsync(2600)
  expect(allocated.size).toBe(5)
})

test('a real member turn is distinct from a successful report and from its sibling', async () => {
  vi.useFakeTimers()
  const { call, sent, sendTask, set } = setup()
  expect(await call({ action: 'executionStatus' })).toMatchObject({ state: 'ready' })
  expect(sent).toEqual([])
  const snapshot = await call()
  expect(snapshot.members.map(m => m.state)).toEqual(['running', 'blocked'])
  expect(sent).toEqual(['first'])
  const message = sendTask.mock.calls[0][0].message
  expect(message).toContain('Develop')
  expect(message).not.toContain('Run tests')
  expect(message).not.toContain('report-results')
  await vi.advanceTimersByTimeAsync(1600)
  expect(sent).toEqual(['first'])
  set('first', 'completed')
  await vi.advanceTimersByTimeAsync(1600)
  expect(sent).toEqual(['first', 'second'])
  expect(sendTask.mock.calls[1][0].message).toContain('Develop (first)')
  expect(sendTask.mock.calls[1][0].clientMessageId).not.toBe(
    sendTask.mock.calls[0][0].clientMessageId
  )
  set('second', 'completed')
  expect((await call()).state).toBe('completed')
  expect(sent).toEqual(['first', 'second'])
})
test('a long design turn hands off to development then testing after a missing receipt and a disconnected client', async () => {
  vi.useFakeTimers()
  const graph = makePlan()
  graph.title = '象棋'
  graph.nodes[0].title = '象棋游戏原型设计'
  graph.nodes[1].title = '游戏开发'
  graph.nodes.push({
    nodeId: 'verify',
    title: '游戏测试',
    sourceThreadId: 'third',
    workId: 'team-node-3',
    dependsOn: ['test'],
  })
  const { call, clients, set, taskId, sent, sendTask, requests, runtime } = setup(graph)
  const rootId = taskId('owner')
  const rootClient = clients.get(rootId)
  const reconnect = vi.fn(async () => {
    if (!clients.has(rootId)) clients.set(rootId, rootClient)
  })
  await call({}, undefined, reconnect)
  await vi.advanceTimersByTimeAsync(24 * 60 * 1000)
  expect(sent).toEqual(['first'])
  clients.delete(rootId)
  requests.mockRejectedValueOnce(new Error('transport disconnected'))
  notifyProjectMemberSettled(runtime, taskId('first'), 'unrelated')
  expect(clients.has(rootId)).toBe(false)
  notifyProjectMemberSettled(runtime, taskId('first'), 'turn-first')
  await vi.advanceTimersByTimeAsync(50)
  expect((await call({ action: 'executionStatus' })).state).toBe('rechecking')
  set('first', 'unknown')
  await vi.advanceTimersByTimeAsync(600)
  expect(sent).toEqual(['first'])
  set('first', 'completed')
  await vi.advanceTimersByTimeAsync(1050)
  expect(sent).toEqual(['first', 'second'])
  expect(sendTask.mock.calls[1][0].message).toContain('象棋游戏原型设计 (first)')
  set('second', 'completed')
  notifyProjectMemberSettled(runtime, taskId('second'), 'turn-second')
  notifyProjectMemberSettled(runtime, taskId('second'), 'turn-second')
  await vi.advanceTimersByTimeAsync(5)
  expect(sent).toEqual(['first', 'second', 'third'])
  expect(sendTask.mock.calls[2][0].message).toContain('游戏开发 (second)')
  expect(sendTask.mock.calls[2][0].message).not.toContain('象棋游戏原型设计 (first)')
})

test('pause during reconciliation cancels rechecks and cannot duplicate the original send', async () => {
  vi.useFakeTimers()
  const { call, set, sent, requests } = setup()
  await call()
  requests.mockRejectedValueOnce(new Error('read timeout'))
  await vi.advanceTimersByTimeAsync(1350)
  await call({ action: 'pauseExecution' })
  set('first', 'completed')
  await vi.advanceTimersByTimeAsync(90000)
  expect(sent).toEqual(['first'])
  await call()
  expect(sent).toEqual(['first', 'second'])
})

test('starts four ready members and fills only a released slot with the fifth', async () => {
  vi.useFakeTimers()
  const graph = makePlan()
  const threads = ['first', 'second', 'third', 'fourth', 'fifth']
  graph.nodes = threads.map(id => ({
    nodeId: id,
    title: 'Work ' + id,
    workId: 'team-node-' + id,
    sourceThreadId: id,
    dependsOn: [],
  }))
  const { call, set, sent, sendTask } = setup(graph)
  await call()
  expect(sent).toEqual(threads.slice(0, 4))
  for (const [index, [input]] of sendTask.mock.calls.entries()) {
    for (const peer of threads.slice(0, 4).filter(id => id !== threads[index])) {
      expect(input.message).toContain('(' + peer + ')')
    }
    expect(input.message).not.toContain('fifth')
  }
  await vi.advanceTimersByTimeAsync(1500)
  expect(sent).toHaveLength(4)
  set('second', 'completed')
  await vi.advanceTimersByTimeAsync(1500)
  expect(sent).toEqual(threads)
  const brief = sendTask.mock.calls[4][0].message
  for (const peer of ['first', 'third', 'fourth']) expect(brief).toContain('(' + peer + ')')
  expect(brief).not.toContain('(second)')
})

test('independent members run concurrently and their join waits for both', async () => {
  vi.useFakeTimers()
  const graph = makePlan()
  graph.nodes[1].dependsOn = []
  graph.nodes.push({
    nodeId: 'join',
    title: 'Summarize',
    workId: 'team-node-3',
    sourceThreadId: 'third',
    dependsOn: ['test', 'code'],
  })
  const { call, set, sent, sendTask } = setup(graph)
  await call()
  expect(sent).toEqual(['first', 'second'])
  const [a, b] = sendTask.mock.calls.map(([input]) => input.message)
  expect(a).toContain('Your thread ID · first')
  expect(a).toContain('Run tests (second)')
  expect(b).toContain('Your thread ID · second')
  expect(b).toContain('Develop (first)')
  expect(a + b).not.toContain('Summarize')
  expect(a + b).not.toContain('third')
  set('first', 'completed')
  await vi.advanceTimersByTimeAsync(1400)
  expect(sent).toHaveLength(2)
  set('second', 'completed')
  await vi.advanceTimersByTimeAsync(1400)
  expect(sent).toEqual(['first', 'second', 'third'])
  const handoff = sendTask.mock.calls[2][0].message
  expect(handoff).toContain('Develop (first)')
  expect(handoff).toContain('Run tests (second)')
  expect(handoff).not.toContain('Parallel peers')
})
test.each(['failed', 'interrupted', 'unknown'])(
  'a %s upstream turn cannot release the next task',
  async status => {
    vi.useFakeTimers()
    const { call, sent, set } = setup()
    await call()
    set('first', status)
    await vi.advanceTimersByTimeAsync(3000)
    expect((await call()).canStart).toBe(false)
    expect(sent).toEqual(['first'])
  }
)
test('paused dispatch is resumed only by confirmation and never replays accepted work', async () => {
  vi.useFakeTimers()
  const { call, sent, set } = setup()
  await call()
  await call({ action: 'pauseExecution' })
  set('first', 'completed')
  await vi.advanceTimersByTimeAsync(5000)
  expect((await call({ action: 'executionStatus' })).state).toBe('paused')
  expect(sent).toEqual(['first'])
  await call()
  expect(sent).toEqual(['first', 'second'])
})
test('a missing receipt following lost delivery is unknown, even after a remount', async () => {
  const { call, sendTask, set } = setup()
  sendTask.mockRejectedValueOnce(Error('disconnected'))
  expect((await call()).state).toBe('unknown')
  expect((await call()).state).toBe('unknown')
  set('first', 'interrupted')
  expect((await call()).state).toBe('blocked')
  expect(sendTask).toHaveBeenCalledTimes(1)
})
test('a running legacy main turn blocks members and its exact ended turn needs explicit confirmation', async () => {
  const { call, set, sent } = setup()
  set('owner', 'running')
  expect((await call({ action: 'executionStatus' })).canStart).toBe(false)
  expect((await call({ legacyTurnId: 'turn-owner' })).canStart).toBe(false)
  set('owner', 'completed')
  await expect(call()).rejects.toThrow('TEAM_PROJECT_CHANGED')
  expect(sent).toEqual([])
  await call({ legacyTurnId: 'turn-owner' })
  expect(sent).toEqual(['first'])
})
test('missing authority, graph edits and busy members do not hijack another task', async () => {
  const { call, runtime, sent, taskId } = setup()
  await expect(call({ confirmed: false })).rejects.toThrow('TEAM_CONFIRMATION_REQUIRED')
  await expect(call({ graphRevision: 6 })).rejects.toThrow('TEAM_PROJECT_CHANGED')
  await expect(call({ preview: 'changed' })).rejects.toThrow('TEAM_PROJECT_CHANGED')
  runtime.pendingTurnStartByTask.add(taskId('first'))
  expect((await call()).members[0].state).toBe('busy')
  expect(sent).toEqual([])
  expect(localStorage.length).toBe(0)
  runtime.clientByTask.clear()
  await expect(call()).rejects.toThrow('TEAM_OWNER_CHANGED')
})
test('duplicate clicks and shutdown cannot dispatch twice, even across the next dependency tick', async () => {
  vi.useFakeTimers()
  const { call, runtime, sent, set } = setup()
  const first = call()
  await expect(call()).rejects.toThrow('TEAM_PROJECT_BUSY')
  await first
  disposeProjectExecutions(runtime)
  set('first', 'completed')
  await vi.advanceTimersByTimeAsync(3000)
  expect(sent).toEqual(['first'])
})
test('never dispatch through a cycle, duplicate conversation or root binding', () => {
  for (const thread of ['owner', 'first']) {
    const plan = makePlan()
    plan.nodes[1].sourceThreadId = thread
    expect(projectCanRun(plan)).toBe(false)
  }
  const graph = makePlan()
  graph.nodes[0].dependsOn = ['test']
  expect(projectCanRun(graph)).toBe(false)
})

test('failed sibling does not block work depending only on a completed node', async () => {
  vi.useFakeTimers()
  const graph = makePlan()
  graph.nodes[1].dependsOn = []
  graph.nodes.push({
    nodeId: 'c',
    title: 'Only B',
    workId: 'team-node-c',
    sourceThreadId: 'third',
    dependsOn: ['test'],
  })
  const { call, set, sent } = setup(graph)
  await call()
  expect(sent).toEqual(['first', 'second'])
  set('first', 'failed')
  set('second', 'completed')
  await vi.advanceTimersByTimeAsync(3000)
  expect(sent).toEqual(['first', 'second', 'third'])
})

test('hosted projects use one target-owned run across reload, pause, resume and stop', async () => {
  const { clients, taskId, call, graph, sent, runtime } = setup()
  const client = clients.get(taskId('owner')) as {
    supportsExperimental: (name: string) => boolean
    request: (method: string, params: Record<string, unknown>) => Promise<unknown>
  }
  const supports = client.supportsExperimental
  client.supportsExperimental = name => name === 'teamRunV2' || supports(name)
  const old = client.request
  const controls: string[] = []
  let state = 'ready'
  let runId: string | null = null
  client.request = async (method, p) => {
    if (!method.startsWith('team/run/')) return old(method, p)
    if (method !== 'team/run/read') {
      expect(p.confirmed).toBe(true)
      controls.push(String(p.action ?? 'start'))
      if (!runId) {
        expect(method).toBe('team/run/start')
        expect(p.strict).toBe(true)
        runId = 'stable'
      } else {
        expect(method).toBe('team/run/control')
        expect(p.runId).toBe(runId)
      }
      state = p.action === 'pause' ? 'paused' : p.action === 'stop' ? 'stopped' : 'running'
    }
    return {
      graphId: graph.graphId,
      graphRevision: graph.graphRevision,
      state,
      runId,
      scheduled: state === 'running',
      canStart: state === 'paused' || state === 'ready',
      canStop: state !== 'stopped',
      strict: true,
      members: [
        {
          nodeId: 'code',
          threadId: runId ? 'first' : null,
          turnId: runId ? 'turn-first' : null,
          state: runId ? 'running' : 'ready',
        },
        { nodeId: 'test', threadId: null, turnId: null, state: 'blocked' },
      ],
    }
  }
  expect(await call({ action: 'executionStatus' })).toMatchObject({ hosted: true, canStart: true })
  expect(await call({ requestId: 'start-1', strict: true })).toMatchObject({
    state: 'running',
    runId: 'stable',
  })
  disposeProjectExecutions(runtime)
  expect(await call({ action: 'executionStatus' })).toMatchObject({
    state: 'running',
    runId: 'stable',
  })
  await expect(
    call({ action: 'stopExecution', runId: 'stale', requestId: 'wrong' })
  ).rejects.toThrow('TEAM_PROJECT_CHANGED')
  expect(await call({ action: 'pauseExecution', runId, requestId: 'pause-1' })).toMatchObject({
    state: 'paused',
  })
  expect(await call({ runId, requestId: 'resume-1' })).toMatchObject({ state: 'running' })
  expect(await call({ action: 'stopExecution', runId, requestId: 'stop-1' })).toMatchObject({
    state: 'stopped',
    canStart: false,
  })
  expect(controls).toEqual(['start', 'pause', 'resume', 'stop'])
  expect(sent).toEqual([])
})

test('a lost hosted response never falls back to browser dispatch', async () => {
  const { clients, taskId, call, sent } = setup()
  const client = clients.get(taskId('owner')) as { supportsExperimental: (name: string) => boolean }
  const supports = client.supportsExperimental
  client.supportsExperimental = name => name === 'teamRunV2' || supports(name)
  await expect(call({ requestId: 'start-1' })).rejects.toThrow('Unexpected RPC')
  expect(sent).toEqual([])
})

test('configured checks require a fresh assignment and a verified resume on every client', async () => {
  const { clients, taskId, call, set, receipts, graph, sent } = setup()
  const client = clients.get(taskId('owner')) as {
    supportsExperimental: (name: string) => boolean
    request: (method: string, params: Record<string, unknown>) => Promise<unknown>
  }
  const old = client.request
  const support = client.supportsExperimental
  let enabled = false
  let runId: string | null = null
  const rules = [{ nodeId: 'code', file: 'out/记录.txt', command: 'npm test' }]
  const writes: Record<string, unknown>[] = []
  client.supportsExperimental = name =>
    support(name) || name === 'teamRunV2' || (enabled && name === 'teamRunVerificationV1')
  client.request = async (method, body) => {
    if (!method.startsWith('team/run/')) return old(method, body)
    if (method !== 'team/run/read') {
      writes.push(body)
      runId = 'stable'
    }
    return {
      graphId: graph.graphId,
      graphRevision: graph.graphRevision,
      state: runId ? 'paused' : 'ready',
      runId,
      strict: false,
      scheduled: false,
      canStart: true,
      canStop: !!runId,
      members: [
        {
          nodeId: 'code',
          state: runId ? 'completed' : 'ready',
          ...(runId && {
            threadId: 'first',
            turnId: 'prior',
            verification: {
              file: rules[0].file,
              command: rules[0].command,
              status: 'file_missing',
            },
          }),
        },
        { nodeId: 'test', state: 'blocked' },
      ],
    }
  }
  await expect(call({ verification: rules, requestId: 'absent' })).rejects.toThrow(
    'TEAM_VERIFICATION_INVALID'
  )
  enabled = true
  set('first', 'completed')
  expect(await call({ action: 'executionStatus' })).toMatchObject({ verificationSupported: false })
  await expect(call({ verification: rules, requestId: 'retroactive' })).rejects.toThrow(
    'TEAM_PROJECT_CHANGED'
  )
  receipts.clear()
  expect(await call({ action: 'executionStatus' })).toMatchObject({ verificationSupported: true })
  await call({ verification: rules, requestId: 'launch' })
  await call({ requestId: 'recheck', runId: 'stable' })
  expect(writes).toHaveLength(2)
  expect(writes[0].verification).toEqual(rules)
  expect(writes[1].action).toBe('resume_verified')
  expect(writes[1]).not.toHaveProperty('verification')
  expect(sent).toEqual([])
})
