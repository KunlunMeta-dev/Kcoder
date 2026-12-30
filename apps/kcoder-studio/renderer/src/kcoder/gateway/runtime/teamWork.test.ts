import { expect, test, vi } from 'vitest'
import { GatewayRpcError } from '../../gatewayRpc'
import { request } from './catalog'
import type { GatewayRuntimeCore } from './core'

const root = { deviceId: 'target', workspacePath: '/repo', threadId: 'root', workId: 'work' }
const graph = {
  threadId: 'root',
  workId: 'work',
  graphId: 'g',
  graphRevision: 1,
  state: 'draft',
  title: 'project',
  nodes: [{ nodeId: 'n', sourceThreadId: 'other', workId: 'n1', dependsOn: [] }],
  attempts: [],
}

function setup() {
  const caps = new Set(['teamWorkReadV1', 'teamWorkPlanV1', 'teamWorkRunV1'])
  const client = {
    supportsExperimental: (key: string) => caps.has(key),
    request: vi.fn().mockResolvedValue({ graphs: [graph] }),
  }
  const task = { taskId: 'task', serverId: 'target', workspacePath: '/repo', threadId: 'root' }
  const runtime = {
    workspaceScanGeneration: 0,
    disposed: false,
    tasks: new Map([['task', task]]),
    taskConnection: async () => ({ task, server: { id: 'target' }, client, taskId: 'task' }),
    clientByTask: new Map([['task', client]]),
    appServerDisconnectedClients: new Set(),
    taskIndexReview: new Set(),
    threadKey: (server: string, thread: string) => server + thread,
    serverForParams: vi
      .fn()
      .mockResolvedValue({ id: 'target', transport: 'local', workspacePath: '/repo' }),
    withWorkspaceReadClient: async (_: unknown, run: (value: typeof client) => Promise<unknown>) =>
      run(client),
  } as unknown as GatewayRuntimeCore
  return {
    runtime,
    client,
    caps,
    call: (method: string, body: Record<string, unknown> = {}) =>
      request.call(runtime, 'runtime.teamWork.request', { ...root, method, body }),
  }
}

test('team reads never attach or start a task and do not trust a different root', async () => {
  const { client, call, runtime } = setup()
  runtime.clientByTask.clear()
  expect(await call('team/list')).toEqual({ graphs: [graph] })
  expect(client.request.mock.calls[0].slice(0, 2)).toEqual([
    'team/list',
    { threadId: 'root', workId: 'work' },
  ])
  client.request.mockResolvedValue({ graphs: [{ ...graph, threadId: 'wrong' }] })
  await expect(call('team/list')).rejects.toThrow()
  await expect(
    call('team/start', { graphId: 'g', graphRevision: 1, requestId: 'start' })
  ).rejects.toThrow()
  expect(client.request).toHaveBeenCalledTimes(2)
})

test('team writes require a matching negotiation and owner through settlement', async () => {
  const { runtime, client, call, caps } = setup()
  const start = { graphId: 'g', graphRevision: 1, requestId: 'start' }
  await expect(call('team/worker/claim')).rejects.toThrow()
  await expect(call('team/start', { ...start, workId: 'not-owned' })).rejects.toThrow()
  caps.delete('teamWorkReadV1')
  await expect(call('team/start', start)).rejects.toThrow()
  expect(client.request).not.toHaveBeenCalled()
  caps.add('teamWorkReadV1')
  client.request.mockImplementationOnce(async () => {
    runtime.clientByTask.clear()
    return {
      graph,
      operation: { requestId: 'start', graphId: 'g', method: 'team/start', state: 'accepted' },
    }
  })
  await expect(call('team/start', start)).rejects.toThrow()
  expect(client.request).toHaveBeenCalledTimes(1)
})

test('knowledge actions require their own capability and published attempts match the graph', async () => {
  const { caps, call, client } = setup()
  await expect(call('team/knowledge/read', { graphId: 'g' })).rejects.toThrow()
  expect(client.request).not.toHaveBeenCalled()
  caps.add('teamWorkKnowledgeV1')
  const output = { nodeId: 'n', attemptId: 'latest', text: 'Notes' }
  client.request.mockResolvedValue({
    graph: {
      ...graph,
      resultId: 'result',
      state: 'completed',
      attempts: [{ nodeId: 'n', attemptId: 'latest', generation: 2, state: 'verified' }],
    },
    outputs: [output],
  })
  await expect(call('team/knowledge/read', { graphId: 'g' })).resolves.toMatchObject({
    outputs: [output],
  })
})

test.each(['team/result/read', 'team/knowledge/read'])(
  '%s bounds each complete report in UTF-8 bytes',
  async method => {
    const { caps, call, client } = setup()
    caps.add('teamWorkReviewV1')
    caps.add('teamWorkKnowledgeV1')
    const report = '测'.repeat(21845) + '!'
    const read = (text: string) => {
      client.request.mockResolvedValueOnce({
        graph: {
          ...graph,
          resultId: 'result',
          state: 'completed',
          attempts: [{ nodeId: 'n', attemptId: 'latest', generation: 2, state: 'verified' }],
        },
        outputs: [{ nodeId: 'n', attemptId: 'latest', text }],
      })
      return call(method, { graphId: 'g' })
    }
    await expect(read(report)).resolves.toMatchObject({ outputs: [{ text: report }] })
    await expect(read(report + '!')).rejects.toThrow()
  }
)

test('an external executor must match the one confirmed by the user', async () => {
  const { caps, call, client } = setup()
  caps.add('teamExecutorClaudeV1')
  await expect(call('capabilities')).resolves.toMatchObject({ executor: 'claude' })
  await expect(
    call('team/start', { graphId: 'g', graphRevision: 1, requestId: 'launch' })
  ).resolves.toEqual({ refused: true })
  expect(client.request).not.toHaveBeenCalled()
})

test('local topology check requires opt-in and rejects impossible or oversized receipts', async () => {
  const { caps, client, call } = setup()
  const body = { requestId: 'check', graphId: 'g', graphRevision: 1, action: 'run' }
  await expect(call('team/local-check', body)).rejects.toThrow()
  caps.add('teamWorkLocalCheckV1')
  expect(await call('capabilities')).toMatchObject({ localCheck: true })
  const localCheck = { state: 'released', starts: 1, available: 4, actual: 2, order: [1, 0] }
  client.request.mockResolvedValue({ localCheck })
  expect(await call('team/local-check', body)).toEqual({ localCheck })
  for (const invalid of [
    { starts: 2 },
    { available: -1 },
    { actual: -2 },
    { order: [0, 0] },
    { order: [1] },
    { state: 'other' },
  ]) {
    client.request.mockResolvedValue({ localCheck: { ...localCheck, ...invalid } })
    await expect(call('team/local-check', body)).rejects.toThrow()
  }
})

test('only stop and revoke accept a graph-free owner receipt with the right foreign keys', async () => {
  const { caps, client, call } = setup()
  caps.add('teamWorkKnowledgeV1')
  caps.add('teamWorkReviewV1')
  for (const [method, action] of [
    ['team/control', 'stop'],
    ['team/knowledge/set', 'revoke'],
  ]) {
    const operation = { method, graphId: 'g', requestId: 'r', state: 'accepted' }
    const params = { graphId: 'g', graphRevision: 1, requestId: 'r', action }
    client.request.mockResolvedValue({ operation })
    expect(await call(method, params)).toEqual({ operation })
    await expect(
      call(method, { ...params, action: action === 'stop' ? 'pause' : 'publish' })
    ).rejects.toThrow()
    client.request.mockResolvedValue({ operation: { ...operation, graphId: 'other' } })
    await expect(call(method, params)).rejects.toThrow()
  }
})

test('native title suggestions refuse forged response identities and never auto-retry', async () => {
  const { caps, client, call } = setup()
  const other = { ...graph.nodes[0], nodeId: 'x', sourceThreadId: 'peer', workId: 'peer' }
  const body = { requestId: 'req', title: 'Goal', nodes: [graph.nodes[0], other] }
  await expect(call('team/plan/suggest', body)).rejects.toThrow()
  caps.add('teamWorkSuggestV1')
  client.request.mockResolvedValue({ nodes: body.nodes, order: ['n', 'x'] })
  expect(await call('team/plan/suggest', body)).toMatchObject({ order: ['n', 'x'] })
  client.request.mockResolvedValue({
    nodes: [body.nodes[0], { ...other, workId: 'different' }],
    order: ['n', 'x'],
  })
  await expect(call('team/plan/suggest', body)).rejects.toThrow()
  client.request.mockRejectedValue(Error('dropped connection'))
  await expect(call('team/plan/suggest', body)).rejects.toThrow()
  expect(client.request).toHaveBeenCalledTimes(3)
})

test('only preflight refusals identify an uncharged dependency proposal', async () => {
  const { caps, client, call } = setup()
  caps.add('teamWorkSuggestV1')
  const other = { ...graph.nodes[0], nodeId: 'x', sourceThreadId: 'peer', workId: 'peer' }
  const body = { requestId: 'req', title: 'Goal', nodes: [graph.nodes[0], other] }
  for (const [message, reason] of [
    ['suggestion_already_requested', 'duplicate'],
    ['team_suggestion_limit', 'limit'],
  ] as const) {
    client.request.mockRejectedValueOnce(new GatewayRpcError(message, -32602))
    expect(await call('team/plan/suggest', body)).toEqual({
      refused: true,
      planningRefusal: reason,
    })
    client.request.mockRejectedValueOnce(new GatewayRpcError(message, -32034))
    await expect(call('team/plan/suggest', body)).rejects.toThrow()
  }
  expect(client.request).toHaveBeenCalledTimes(4)
})

test('team/changed only reaches an attached negotiated client in its original target and workspace', async ({
  onTestFinished,
}) => {
  const { forwardNotification } = await import('./notifications')
  const { registerRuntimeTransport } = await import('@/lib/runtime-transport')
  const { subscribeLocalExecutorEvents } = await import('@/host/localExecutor')
  const { runtime, caps, client, call } = setup()
  const received = vi.fn()
  onTestFinished(registerRuntimeTransport(() => {}))
  onTestFinished(await subscribeLocalExecutorEvents(received))
  Object.assign(runtime, {
    taskByThread: new Map([['targetroot', 'task']]),
    notificationReplayGuard: { accept: () => true },
    forwardAcceptedNotification: vi.fn(),
  })
  const notice = { threadId: 'root', workId: 'work', graphId: 'g', graphRevision: 9 }
  const deliver = (params: Record<string, unknown>, server = 'target') =>
    forwardNotification.call(
      runtime,
      'team/changed',
      params,
      server,
      client as unknown as import('../../gatewayRuntimeTypes').GatewayClient
    )
  await deliver(notice)
  expect(received).not.toHaveBeenCalled()
  caps.add('teamWorkEventsV1')
  expect(await call('capabilities')).toMatchObject({ read: true, events: true, attached: true })
  await deliver({ ...notice, privateText: 'never passed' })
  await deliver({ ...notice, graphRevision: 0 })
  await deliver({ ...notice, graphRevision: 1.5 })
  await deliver({ ...notice, threadId: 'other' })
  await deliver(notice, 'other')
  expect(received).not.toHaveBeenCalled()
  await deliver(notice)
  expect(received).toHaveBeenCalledExactlyOnceWith({
    event: 'response.team.changed',
    payload: { deviceId: 'target', workspacePath: '/repo', change: notice },
  })
  runtime.clientByTask.clear()
  await deliver({ ...notice, graphRevision: 10 })
  expect(received).toHaveBeenCalledTimes(1)
  expect(await call('capabilities')).toMatchObject({ events: false, attached: false })
})

test('team worksite attaches one verified terminal to its original runtime and never to a replay', async () => {
  const { runtime, client, caps, call } = setup()
  const registerStartedTerminal = vi.fn().mockReturnValue({ session_id: 'public:owned' })
  Object.assign(runtime, { remoteSessions: { registerStartedTerminal } })
  const address = {
    graphId: 'g',
    graphRevision: 5,
    nodeId: 'n',
    attemptId: 'run',
    worktreeId: 'workspace',
  }
  const take = { ...address, requestId: 'take', expectedToken: '1'.repeat(64) }
  const response = {
    graph: {
      ...graph,
      state: 'paused',
      graphRevision: 6,
      attempts: [{ nodeId: 'n', attemptId: 'run', generation: 1, state: 'verified' }],
    },
    operation: { graphId: 'g', method: 'team/site/take', requestId: 'take', state: 'accepted' },
  }
  await expect(call('team/site/take', take)).rejects.toThrow()
  caps.add('teamWorkSiteV1')
  caps.add('teamWorkReviewV1')
  expect(await call('capabilities')).toMatchObject({ site: true })
  client.request.mockResolvedValueOnce({ ...response, session_id: 'terminal-1', testPort: 14000 })
  expect(await call('team/site/take', take)).toMatchObject({
    terminal: { sessionId: 'public:owned', testPort: 14000 },
  })
  expect(registerStartedTerminal).toHaveBeenCalledTimes(1)
  client.request.mockResolvedValueOnce(response)
  expect(await call('team/site/take', take)).toEqual(response)
  client.request.mockResolvedValueOnce({ ...response, session_id: 'terminal-2', testPort: 100 })
  await expect(call('team/site/take', take)).rejects.toThrow()
  expect(registerStartedTerminal).toHaveBeenCalledTimes(1)
  runtime.clientByTask.clear()
  await expect(call('team/site/read', address)).rejects.toThrow()
})

test('a worksite preview must stay on the exact graph revision and attempted task', async () => {
  const { client, call, caps } = setup()
  caps.add('teamWorkSiteV1')
  caps.add('teamWorkReviewV1')
  const address = {
    graphId: 'g',
    graphRevision: 4,
    nodeId: 'n',
    attemptId: 'run',
    worktreeId: 'workspace',
  }
  const site = {
    ...address,
    history: [],
    options: [{ worktreeId: 'workspace', label: 'source' }],
    branch: 'main',
    head: 'a'.repeat(40),
    token: 'b'.repeat(64),
    files: [' M src/file'],
    dirty: true,
    truncated: false,
    diff: '+note',
  }
  const active = {
    ...graph,
    state: 'waiting_review',
    graphRevision: 4,
    attempts: [{ nodeId: 'n', attemptId: 'run', generation: 1, state: 'verified' }],
  }
  client.request.mockResolvedValueOnce({ graph: active, site })
  expect(await call('team/site/read', address)).toMatchObject({ site })
  for (const change of [
    { attemptId: 'other' },
    { graphRevision: 3 },
    { worktreeId: 'elsewhere' },
    { token: 'bad' },
  ]) {
    client.request.mockResolvedValueOnce({ graph: active, site: { ...site, ...change } })
    await expect(call('team/site/read', address)).rejects.toThrow()
  }
})

test('integration history is scoped to the latest attempts and a single final acceptance', async () => {
  const { call, client, caps, runtime } = setup()
  const read = () => call('team/integration/read', { graphId: 'g' })
  await expect(read()).rejects.toThrow()
  caps.add('teamWorkIntegrationV1')
  caps.add('teamWorkReviewV1')
  const nodes = ['a', 'b'].map(nodeId => ({
    nodeId,
    workId: 'work-' + nodeId,
    sourceThreadId: 'thread-' + nodeId,
    dependsOn: [],
  }))
  const attempts = nodes.map(({ nodeId }) => ({
    nodeId,
    attemptId: 'run-' + nodeId,
    generation: 1,
    state: 'verified',
  }))
  const active = {
    ...graph,
    nodes,
    attempts,
    graphRevision: 6,
    state: 'waiting_review',
    resultId: 'e'.repeat(64),
  }
  const parts = attempts.map(({ nodeId, attemptId }) => ({
    source: { nodeId, attemptId, worktreeId: 'tree-' + nodeId },
    branch: 'feature/' + nodeId,
    commit: nodeId.repeat(40),
    ranges: [{ path: 'src/file', line: 4, count: 2 }],
  }))
  const checks = ['a', 'b', 'c'].map(key => ({
    events: [{ kind: 'test:pass', line: 7 }],
    revision: key.repeat(40),
    passed: true,
    reason: 'passed',
    matched: 1,
    skipped: 0,
    failures: 0,
    cancelled: 0,
    todo: 0,
    exitCode: 0,
    outputSha256: '1'.repeat(64),
    diagnosticSha256: '2'.repeat(64),
  }))
  const record = {
    id: 'e'.repeat(64),
    graphId: 'g',
    resultId: active.resultId,
    requestId: 'review',
    base: 'main',
    baseCommit: 'd'.repeat(40),
    tree: 'c'.repeat(40),
    test: 'test/source.test.js',
    state: 'verified',
    parts,
    checks,
    conflicts: [],
    notes: [],
  }
  const operation = {
    method: 'team/integration/check',
    requestId: 'review',
    graphId: 'g',
    state: 'accepted',
  }
  const respond = (history: unknown[], state = active.state) => {
    client.request.mockResolvedValueOnce({
      graph: { ...active, state },
      operation,
      history,
      worktrees: [],
    })
    return read()
  }
  const older = {
    ...record,
    id: 'f'.repeat(64),
    requestId: 'old',
    state: 'failed',
    checks: [
      checks[0],
      checks[1],
      {
        ...checks[2],
        passed: false,
        reason: 'process_failed',
        exitCode: 1,
        failures: 1,
        failedLines: [7],
      },
    ],
  }
  const approved = { ...record, state: 'accepted', approvalId: 'approve' }
  await expect(respond([older, record])).resolves.toMatchObject({ history: [older, record] })
  await expect(respond([older, approved], 'completed')).resolves.toMatchObject({
    history: [older, approved],
  })
  for (const rejected of [
    {
      ...record,
      checks: [checks[0], checks[1], { ...checks[2], events: [{ kind: 'test:fail', line: 7 }] }],
    },
    { ...record, parts: [{ ...parts[0], branch: 'HEAD' }, parts[1]] },
    { ...record, checks: [checks[0], checks[1], { ...checks[2], failedLines: [4] }] },
    {
      ...record,
      notes: [
        { requestId: 'note', attemptId: 'run-a', path: 'src/file', line: 6, text: 'outside' },
      ],
    },
    { ...older, checks: [checks[0], checks[1], { ...older.checks[2], failedLines: [0] }] },
    { ...older, checks: [checks[0], checks[1], { ...older.checks[2], failedLines: [7, 8] }] },
  ])
    await expect(respond([rejected])).rejects.toThrow('TEAM_INTEGRATION_INVALID')
  await expect(respond([approved, older], 'completed')).rejects.toThrow('TEAM_INTEGRATION_INVALID')
  await expect(respond([{ ...older, state: 'checking', checks: [] }, record])).rejects.toThrow(
    'TEAM_INTEGRATION_INVALID'
  )
  await expect(respond([older, record], 'completed')).rejects.toThrow('TEAM_INTEGRATION_INVALID')
  const revision = 9
  const branch = 'kcoder/integration/test'
  const commit = '9'.repeat(40)
  const proof = { ...approved, base: branch }
  const retention = {
    state: 'stored',
    candidateId: proof.id,
    requestId: 'kept',
    commit,
    token: '4'.repeat(64),
    threadId: root.threadId,
    worktreeId: 'integration',
    branch,
    base: 'main',
  }
  const kept = {
    graph: { ...active, graphRevision: revision, state: 'completed' },
    history: [proof],
    worktrees: [],
    retention,
    operation: { ...operation, requestId: 'kept', method: 'team/integration/retain' },
  }
  const draft = {
    graphId: graph.graphId,
    graphRevision: revision,
    candidateId: proof.id,
    token: retention.token,
  }
  const prepare = () => call('team/integration/draft', draft)
  await expect(prepare()).rejects.toThrow()
  caps.add('teamWorkRetentionV1')
  await expect(prepare()).rejects.toThrow()
  caps.add('taskDeliveryV1')
  const source = {
    repository: 'example/project',
    branch,
    headCommit: commit,
    baseBranch: 'main',
    baseCommit: proof.baseCommit,
    diffSha256: '6'.repeat(64),
    workingSha256: '7'.repeat(64),
    dirty: false,
  }
  const delivery = {
    deliveryId: '8'.repeat(64),
    threadId: 'root',
    recipient: { deviceId: 'target', taskId: 'task', threadId: 'root' },
    source,
    draft: { title: 'Title', body: 'Changes' },
    nativeEvidenceIds: [],
    request: null,
    comparisonId: null,
    status: {
      pushState: 'unknown',
      pullRequest: null,
      ciState: 'unknown',
      checks: [],
      checksTruncated: false,
      sourceChanged: false,
      limitation: 'notRefreshed',
    },
  }
  await expect(
    call('team/integration/draft', { ...draft, baseBranch: 'another' })
  ).rejects.toThrow()
  for (const [reply, after, valid] of [
    [delivery, kept, true],
    [{ ...delivery, source: { ...source, headCommit: '0'.repeat(40) } }, kept, false],
    [{ ...delivery, source: { ...source, dirty: true } }, kept, false],
    [{ ...delivery, recipient: { ...delivery.recipient, taskId: 'peer' } }, kept, false],
    [delivery, { ...kept, retention: { ...retention, state: 'stale' } }, false],
  ] as const) {
    client.request
      .mockReset()
      .mockResolvedValueOnce(kept)
      .mockResolvedValueOnce(reply)
      .mockResolvedValueOnce(after)
    const result = await prepare()
    if (valid)
      expect(result).toMatchObject({
        deliveryDraft: { ...delivery.draft, repository: 'example/project' },
      })
    else expect(result).not.toHaveProperty('deliveryDraft')
    expect(client.request.mock.calls.map(([method]) => method)).toEqual([
      'team/integration/read',
      'task/delivery/prepare',
      'team/integration/read',
    ])
    expect(client.request.mock.calls[1][1]).toMatchObject({
      threadId: 'root',
      baseBranch: 'main',
      owner: delivery.recipient,
    })
  }
  client.request
    .mockReset()
    .mockResolvedValueOnce({ ...kept, retention: { ...retention, state: 'stale' } })
  expect(await prepare()).not.toHaveProperty('deliveryDraft')
  expect(client.request).toHaveBeenCalledTimes(1)
  runtime.clientByTask.clear()
  await expect(read()).rejects.toThrow()
})

test('a verified artifact is an independent, revision-bound read with no review authority', async () => {
  const { caps, client, call, runtime } = setup()
  runtime.clientByTask.clear()
  const method = 'team/artifact/read'
  const key = { nodeId: 'n', attemptId: 'attempt', generation: 1 }
  const body = { graphId: 'g', graphRevision: 1, ...key }
  const artifact = {
    ...key,
    text: 'abc',
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    integrity: 'verified',
    review: 'rejected',
  }
  const stopped = {
    ...graph,
    state: 'stopped',
    resultId: 'r',
    attempts: [{ ...key, state: 'verified' }],
  }
  await expect(call(method, body)).rejects.toThrow()
  caps.add('teamArtifactReadV1')
  expect(await call('capabilities')).toMatchObject({ artifactRead: true, review: false })
  await expect(call(method, { ...body, action: 'approve' })).rejects.toThrow()
  await expect(call('team/result/read', { graphId: 'g' })).rejects.toThrow()
  expect(client.request).not.toHaveBeenCalled()
  const reply = { graph: stopped, artifact }
  client.request.mockResolvedValue(reply)
  await expect(call(method, body)).resolves.toEqual(reply)
  await expect(call(method, { ...body, generation: 2 })).rejects.toThrow()
  await expect(call(method, { ...body, expectedSha256: 'f'.repeat(64) })).rejects.toThrow()
  for (const patch of [
    { outputs: [] },
    { graph: { ...stopped, graphRevision: 2 } },
    { graph: { ...stopped, attempts: [{ ...key, state: 'uncertain' }] } },
    { artifact: { ...artifact, text: '测'.repeat(21846) } },
    { artifact: { ...artifact, review: 'approved' } },
    { artifact: { ...artifact, attemptId: 'old' } },
  ]) {
    client.request.mockResolvedValueOnce({ ...reply, ...patch })
    await expect(call(method, body)).rejects.toThrow()
  }
})

test('only negotiated report launches request recoverable failure handling', async () => {
  const { caps, client, call } = setup()
  caps.add('teamWorkReviewV1')
  const address = { graphId: 'g', graphRevision: 1, requestId: 'r' }
  const launch = async (method: string, extra: Record<string, string> = {}) => {
    client.request.mockResolvedValueOnce({
      graph,
      operation: { requestId: 'r', graphId: 'g', method, state: 'accepted' },
    })
    await call(method, { ...address, ...extra })
    return client.request.mock.calls.at(-1)?.[1]
  }
  expect(await launch('team/start')).not.toHaveProperty('reportRecovery')
  caps.add('teamWorkReportRecoveryV1')
  expect(await launch('team/start')).toHaveProperty('reportRecovery', true)
  expect(await launch('team/retry', { nodeId: 'n', attemptId: 'a' })).toHaveProperty(
    'reportRecovery',
    true
  )
  expect(await launch('team/control', { action: 'resume' })).toHaveProperty('reportRecovery', true)
  expect(await launch('team/control', { action: 'stop' })).not.toHaveProperty('reportRecovery')
})

test('revision conflicts retain an editable plan without classifying unrelated refusals as stale drafts', async () => {
  const { client, call } = setup()
  const { GatewayRpcError } = await import('../../gatewayRpc')
  client.request.mockRejectedValue(new GatewayRpcError('stale_revision', -32602))
  const body = { graphId: 'g', graphRevision: 1, requestId: 'r' }
  await expect(
    call('team/plan/save', { ...body, title: 'plan', nodes: graph.nodes })
  ).resolves.toEqual({
    refused: true,
    staleDraft: true,
  })
  await expect(call('team/start', body)).resolves.toEqual({ refused: true })
})

test('only an exact project revision refusal identifies unfinished remote tasks', async () => {
  const { client, runtime } = setup()
  const revision = { graphId: 'g', graphRevision: 1 }
  const save = { title: 'Revised', nodes: graph.nodes, requestId: 'change' }
  const invoke = (method: string, body: object, workId = 'team-project-one') =>
    request.call(runtime, 'runtime.teamWork.request', { ...root, workId, method, body })
  const deny = (code = -32602, message = 'team_assignment_pending') =>
    client.request.mockRejectedValueOnce(new GatewayRpcError(message, code))
  deny()
  expect(await invoke('team/plan/save', { ...save, ...revision })).toEqual({
    refused: true,
    assignmentPending: true,
  })
  deny()
  expect(await invoke('team/plan/save', save)).toEqual({ refused: true })
  deny()
  expect(await invoke('team/plan/save', { ...save, ...revision }, 'work')).toEqual({ refused: true })
  deny()
  expect(await invoke('team/read', { graphId: 'g' })).toEqual({ refused: true })
  deny(-32602, 'team_assignment_pending: private detail')
  expect(await invoke('team/plan/save', { ...save, ...revision })).toEqual({ refused: true })
  deny(-32034)
  await expect(invoke('team/plan/save', { ...save, ...revision })).rejects.toThrow()
})
