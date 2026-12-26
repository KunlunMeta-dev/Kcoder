import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { WorkspaceAppServerBroker } from '../src/workspace-app-server-broker.js'
import { captureNativeRemoteSourceClient } from '../src/remotes/source-client-owner.mjs'

const fixtures = JSON.parse(await readFile(new URL('../../../scripts/contracts/fixtures.group-chat.json', import.meta.url), 'utf8'))
const valid = name => structuredClone(fixtures[name].valid[0].value)
const setup = 'groupChatSetupV1'
const runtime = 'groupChatRuntimeV1'
const list = 'groupChatListV1'
const voteRevision = 'groupChatVoteRevisionV1'
const events = 'groupChatEventsV1'
const privatePeers = 'groupChatGatewayPeersV1'
const privateRequest = 'kcoder/groupPeer/requestV1'
const privateClose = 'kcoder/groupPeer/closeV1'
const privateEvent = 'kcoder/groupPeer/eventV1'
const caps = { residentThreads: true, integrationScopeV1: true, [setup]: true, [runtime]: true, groupChatEventsV1: true }
const initialize = (offer = caps) => ({
  protocolVersion: '2026-07-27', clientInfo: { name: 'group-fixture', version: '1' },
  capabilities: { experimental: offer },
})
const initialized = (offer = caps) => ({
  protocolVersion: '2026-07-27', serverInfo: { name: 'native', version: '1' },
  capabilities: { experimental: offer },
})

function fixture(transport, options = {}) {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  const broker = new WorkspaceAppServerBroker({ child, residentThreads: true, targetTransport: transport,
    remotePlatform: 'linux', maxMessageBytes: 2 * 1024 * 1024, serverId: 'group-test',
    adapter: { rawPassthrough: true, toUpstream: message => ({ upstream: [message], client: [] }),
      fromUpstream: message => ({ upstream: [], client: [message] }) },
    ...options,
  })
  const requests = []
  let buffer = ''
  child.stdin.on('data', chunk => {
    buffer += chunk.toString('utf8')
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n')
      requests.push(JSON.parse(buffer.slice(0, end)))
      buffer = buffer.slice(end + 1)
    }
  })
  const client = owner => {
    let active = true
    const value = { channel: 'runtime', authorizationOwner: owner, messages: [],
      send(message) { this.messages.push(message); return true }, pause() {}, resume() {}, close() {} }
    broker.attach(value)
    const target = { id: 'group-target', runtime: 'kcoder', transport }
    value.nativeRemoteSourceOwner = captureNativeRemoteSourceClient({
      client: value, broker, sourceTarget: target, authorizationOwner: owner,
      session: { allowedServerIds: new Set([target.id]) }, verifySession: () => active,
      getTarget: id => id === target.id ? target : null, targetSignature: JSON.stringify,
      accountIdentity: () => null, accountGeneration: () => 1,
    })
    value.revoke = () => { active = false }
    return value
  }
  const request = async (client, id, method, params) => {
    const previous = requests.length
    broker.receive(client, JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    await new Promise(resolve => setImmediate(resolve))
    return requests.length > previous ? requests.at(-1) : null
  }
  const respond = async message => {
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    await new Promise(resolve => setImmediate(resolve))
  }
  return { broker, child, client, request, respond, requests }
}

test('opt-in request observation preserves group creation and records actual upstream forwarding', async () => {
  const before = process.env.KCODER_E2E_AUTH_OBSERVE
  process.env.KCODER_E2E_AUTH_OBSERVE = '1'
  const records = []
  const originalWarn = console.warn
  console.warn = line => { records.push(JSON.parse(line)) }
  let f
  try {
    f = fixture('local')
    const owner = f.client('owner')
    const init = await f.request(owner, 'init', 'initialize', initialize())
    await f.respond({ id: init.id, result: initialized() })
    const params = valid('GroupChatCreateParams')
    const create = await f.request(owner, 'create', 'group/create', params)
    assert.deepEqual(create.params, params)
    await f.respond({ id: create.id, result: valid('GroupChatCreateResult') })
    assert.equal(owner.messages.at(-1).id, 'create')
    assert.deepEqual(records.filter(value => value.method === 'group/create').map(value => value.stage),
      ['admitted', 'forwarded', 'responded'])
    assert.ok(records.every(value => !Object.hasOwn(value, 'params') && !Object.hasOwn(value, 'clientId')))
  } finally {
    f?.broker.clearTransientState()
    console.warn = originalWarn
    if (before === undefined) delete process.env.KCODER_E2E_AUTH_OBSERVE
    else process.env.KCODER_E2E_AUTH_OBSERVE = before
  }
})

for (const transport of ['local', 'ssh']) {
  test(`${transport} group setup retains explicit Native scope and the original creation identity`, async () => {
    const f = fixture(transport)
    try {
      const owner = f.client('owner')
      const old = f.client('old-client')
      const native = await f.request(owner, 'init', 'initialize', initialize())
      assert.equal(native.params.capabilities.experimental[setup], true)
      assert.equal(native.params.capabilities.experimental[runtime], undefined)
      assert.equal(native.params.capabilities.experimental.groupChatEventsV1, undefined)
      await f.respond({ id: native.id, result: initialized() })
      await f.request(old, 'init', 'initialize', initialize({ integrationScopeV1: true }))
      assert.equal(owner.messages.at(-1).result.capabilities.experimental[setup], true)
      assert.equal(owner.messages.at(-1).result.capabilities.experimental[runtime], undefined)
      assert.equal(owner.messages.at(-1).result.capabilities.experimental.groupChatEventsV1, undefined)
      assert.equal(old.messages.at(-1).result.capabilities.experimental[setup], false)
      assert.equal(await f.request(owner, 'start', 'group/start', { roomId: 'room-1', expectedSequence: 1 }), null)
      assert.equal(owner.messages.at(-1).error.message, 'GROUP_CHAT_DISABLED')
      const params = valid('GroupChatCreateParams')
      assert.equal(await f.request(old, 'old-create', 'group/create', params), null)
      assert.equal(await f.request(owner, undefined, 'group/create', params), null)
      const create = await f.request(owner, 'create', 'group/create', params)
      assert.deepEqual(create.params, params)
      await f.respond({ id: create.id, result: valid('GroupChatCreateResult') })
      assert.equal(owner.messages.at(-1).id, 'create')
      assert.equal(owner.messages.at(-1).result.room.roomId, 'room-1')

      const unavailable = await f.request(owner, 'git-unavailable', 'group/create', params)
      await f.respond({ id: unavailable.id, error: {
        code: -32000, message: 'GROUP_CHAT_GIT_UNAVAILABLE', data: { privatePath: 'not forwarded' },
      } })
      assert.deepEqual(owner.messages.at(-1).error, { code: -32000, message: 'GROUP_CHAT_GIT_UNAVAILABLE' })
      const unconfirmed = await f.request(owner, 'unconfirmed-create', 'group/create', params)
      await f.respond({ id: unconfirmed.id, error: { code: -32000, message: 'GROUP_CHAT_SETUP_UNAVAILABLE' } })
      assert.deepEqual(owner.messages.at(-1).error, { code: -32034, message: 'GROUP_CHAT_CREATION_UNCONFIRMED' })

      const readParams = valid('GroupChatReadParams')
      const read = await f.request(owner, 'read', 'group/read', readParams)
      await f.respond({ id: read.id, result: valid('GroupChatReadResult') })
      assert.deepEqual(owner.messages.at(-1).result, valid('GroupChatReadResult'))
      const wrongRead = await f.request(owner, 'wrong-read', 'group/read', readParams)
      const wrongRoom = valid('GroupChatReadResult')
      wrongRoom.room.roomId = 'another-room'
      await f.respond({ id: wrongRead.id, result: wrongRoom })
      assert.equal(owner.messages.at(-1).error.message, 'GROUP_CHAT_SETUP_UNAVAILABLE')
      const before = owner.messages.length
      await f.respond({ method: 'group/event', params: { roomId: 'room-1', event: { payload: 'hidden' } } })
      assert.equal(owner.messages.length, before)

      const pending = await f.request(owner, 'retry', 'group/create', params)
      owner.revoke()
      await f.respond({ id: pending.id, result: valid('GroupChatCreateResult') })
      assert.deepEqual(owner.messages.at(-1).error, { code: -32034, message: 'GROUP_CHAT_CREATION_UNCONFIRMED' })
    } finally { f.broker.clearTransientState() }
  })
}

test('dedicated SSH groups negotiate direct Native commands and keep events with their room owner', async () => {
  const f = fixture('ssh', { dedicatedGroup: true })
  try {
    const owner = f.client('owner')
    const offer = { ...caps, [list]: true }
    const init = await f.request(owner, 'init', 'initialize', initialize(offer))
    assert.equal(init.params.capabilities.experimental[runtime], true)
    assert.equal(init.params.capabilities.experimental[list], true)
    assert.equal(init.params.capabilities.experimental[events], true)
    assert.equal(init.params.capabilities.experimental[privatePeers], undefined)
    await f.respond({ id: init.id, result: initialized(offer) })
    const negotiated = owner.messages.at(-1).result.capabilities.experimental
    assert.equal(negotiated[runtime], true)
    assert.equal(negotiated[list], true)
    assert.equal(negotiated[events], true)
    assert.equal(negotiated[privatePeers], undefined)
    assert.equal(f.broker.acceptsClient, false)
    assert.throws(() => f.client('another-owner'), /Dedicated group runtime already owned/)
    assert.equal(await f.request(owner, 'unrelated', 'thread/list', {}), null)
    assert.equal(owner.messages.at(-1).error.code, -32601)

    const listRequest = await f.request(owner, 'list', 'group/list', valid('GroupChatListParams'))
    assert.equal(listRequest.method, 'group/list')
    await f.respond({ id: listRequest.id, result: valid('GroupChatListResult') })
    assert.equal(owner.messages.at(-1).id, 'list')

    const event = valid('GroupChatEventParams')
    const beforeRead = owner.messages.length
    await f.respond({ method: 'group/event', params: event })
    assert.equal(owner.messages.length, beforeRead)
    const read = await f.request(owner, 'read', 'group/read', valid('GroupChatReadParams'))
    assert.equal(read.method, 'group/read')
    await f.respond({ id: read.id, result: valid('GroupChatReadResult') })
    const afterRead = owner.messages.length
    await f.respond({ method: 'group/event', params: { ...event, roomId: 'other' } })
    assert.equal(owner.messages.length, afterRead)
    await f.respond({ method: 'group/event', params: event })
    assert.equal(owner.messages.at(-1).method, 'group/event')
    owner.revoke()
    const afterRevoke = owner.messages.length
    await f.respond({ method: 'group/event', params: event })
    assert.equal(owner.messages.length, afterRevoke)
    assert.equal(await f.request(owner, 'revoked', 'group/list', valid('GroupChatListParams')), null)
    assert.equal(owner.messages.at(-1).error.message, 'GROUP_CHAT_AUTHORITY_UNAVAILABLE')
  } finally { f.broker.clearTransientState() }
})

test('dedicated SSH group retirement closes its Native input after the last client detaches', async () => {
  const f = fixture('ssh', { dedicatedGroup: true })
  try {
    const owner = f.client('owner')
    assert.deepEqual(await f.broker.stopWhenIdle(), { status: 'busy' })
    assert.equal(f.child.stdin.writableEnded, false)
    f.broker.detach(owner)
    f.child.stdin.once('finish', () => f.child.emit('close', 0, null))
    assert.deepEqual(await f.broker.stopWhenIdle(), { status: 'stopped' })
    assert.equal(f.child.stdin.writableEnded, true)
  } finally { f.broker.clearTransientState() }
})

for (const capability of ['groupChatPersonalExpertV1', 'groupChatOfficeReadV1', 'groupChatWebV1',
  'groupChatConsultV1', 'groupChatArbitrationV1', 'groupChatDecisionPolicyV2', 'groupChatPlanTaskV1',
  'groupChatSourceConversationV1', 'groupChatWorkspaceV1']) {
  test(`${capability} requires both a Native offer and the current authorized group client`, async () => {
    const f = fixture('local', { retentionParentV1: true })
    try {
      const first = f.client('owner')
      const legacy = f.client('legacy')
      const unaffiliated = f.client('unaffiliated')
      const offer = await f.request(first, 'init', 'initialize', initialize({ ...caps, [capability]: true }))
      assert.equal(offer.params.capabilities.experimental[capability], true)
      await f.respond({ id: offer.id, result: initialized({ ...caps, [capability]: true, [privatePeers]: true }) })
      await f.request(legacy, 'legacy', 'initialize', initialize())
      unaffiliated.revoke()
      await f.request(unaffiliated, 'unaffiliated', 'initialize', initialize({ ...caps, [capability]: true }))
      assert.equal(first.messages.at(-1).result.capabilities.experimental[capability], true)
      assert.equal(legacy.messages.at(-1).result.capabilities.experimental[capability], false)
      assert.equal(unaffiliated.messages.at(-1).result.capabilities.experimental[capability] === true, false)
    } finally { f.broker.clearTransientState() }
  })
}

test('the Gateway asks Native for every group capability its peers can use', async () => {
  // Peer requests run under the Gateway's own Native connection, so a capability it does
  // not request stays off for every desktop client.
  const f = fixture('local', { retentionParentV1: true })
  try {
    const offer = await f.request(f.client('owner'), 'init', 'initialize', initialize())
    for (const capability of ['groupChatConsultV1', 'groupChatArbitrationV1', 'groupChatDecisionPolicyV2', 'groupChatPlanTaskV1',
      'groupChatSourceConversationV1', 'groupChatWorkspaceV1', 'groupChatCharterUpdateV1', 'groupChatDeleteV1']) {
      assert.equal(offer.params.capabilities.experimental[capability], true, capability)
    }
  } finally { f.broker.clearTransientState() }
})

test('an older Native target leaves group setup unavailable', async () => {
  const f = fixture('local')
  try {
    const owner = f.client('owner')
    const native = await f.request(owner, 'init', 'initialize', initialize())
    await f.respond({ id: native.id, result: initialized({ residentThreads: true, integrationScopeV1: true }) })
    assert.equal(owner.messages.at(-1).result.capabilities.experimental[setup], undefined)
    assert.equal(await f.request(owner, 'read', 'group/read', valid('GroupChatReadParams')), null)
    assert.equal(owner.messages.at(-1).error.code, -32601)
  } finally { f.broker.clearTransientState() }
})

for (const [name, options, granted] of [
  ['a Windows component parent without receipt retention', { groupPeerParentV1: true }, true],
  ['no verified Native parent', {}, false],
]) {
  test(`group peers follow the verified Native parent: ${name}`, async () => {
    const f = fixture('local', options)
    try {
      assert.equal(f.broker.retentionParentV1, false)
      const owner = f.client('owner')
      const offer = await f.request(owner, 'init', 'initialize', initialize({ ...caps, [list]: true }))
      assert.equal(offer.params.capabilities.experimental[privatePeers], granted ? true : undefined)
      assert.equal(offer.params.capabilities.experimental[list], granted ? true : undefined)
      // A Native that claims peers anyway stays closed without the Gateway parent.
      await f.respond({ id: offer.id, result: initialized({ ...caps, [list]: true, [privatePeers]: true }) })
      const projected = owner.messages.at(-1).result.capabilities.experimental
      assert.equal(projected[runtime] === true, granted)
      assert.equal(projected[list] === true, granted)
    } finally { f.broker.clearTransientState() }
  })
}

test('a non-boolean group peer parent is rejected', () => {
  assert.throws(() => fixture('local', { groupPeerParentV1: 'yes' }))
})

test('the shared Native transport addresses each authorized runtime peer and detaches it independently', async () => {
  const f = fixture('local', { retentionParentV1: true, pendingBudget: { total: 1 } })
  try {
    const first = f.client('first')
    const second = f.client('second')
    const legacy = f.client('legacy')
    const offer = await f.request(first, 'init', 'initialize', initialize())
    assert.equal(offer.params.capabilities.experimental[privatePeers], true)
    assert.equal(offer.params.capabilities.experimental[runtime], undefined)
    await f.respond({ id: offer.id, result: initialized({ ...caps, [privatePeers]: true }) })
    await f.request(second, 'init', 'initialize', initialize())
    await f.request(legacy, 'init', 'initialize', initialize({ integrationScopeV1: true, [setup]: true }))
    for (const client of [first, second]) {
      const projected = client.messages.at(-1).result.capabilities.experimental
      assert.equal(projected[runtime], true)
      assert.equal(projected[events], true)
      assert.equal(projected[privatePeers], undefined)
    }
    assert.equal(legacy.messages.at(-1).result.capabilities.experimental[runtime], false)
    assert.equal(await f.request(first, 'spoof', privateClose, { peerId: 2 }), null)
    assert.equal(first.messages.at(-1).error.message, 'GROUP_CHAT_DISABLED')
    const params = valid('GroupChatReadParams')
    const subscribe = async (client, expected) => {
      const read = await f.request(client, 'read', 'group/read', params)
      assert.equal(read.method, privateRequest)
      assert.deepEqual(read.params, { peerId: expected, method: 'group/read', params, events: true })
      await f.respond({ id: read.id, result: valid('GroupChatReadResult') })
    }
    await subscribe(first, 1)
    await subscribe(second, 2)
    const event = valid('GroupChatEventParams')
    const before = [first, second, legacy].map(client => client.messages.length)
    await f.respond({ method: privateEvent, params: { peerId: 2, notification: event } })
    await f.respond({ method: privateEvent, params: { peerId: 1, notification: { ...event, roomId: 'elsewhere' } } })
    await f.respond({ method: privateEvent, params: { peerId: 1, notification: event, secret: 'never forwarded' } })
    await f.respond({ method: 'group/event', params: event })
    assert.deepEqual([first, second, legacy].map(client => client.messages.length), [before[0], before[1] + 1, before[2]])
    assert.deepEqual(second.messages.at(-1), { jsonrpc: '2.0', method: 'group/event', params: event })

    const command = await f.request(second, 'start', 'group/start', { roomId: params.roomId, expectedSequence: 1 })
    assert.equal(command.params.peerId, 2)
    f.broker.detach(first)
    const close = f.requests.at(-1)
    assert.equal(close.method, privateClose)
    assert.deepEqual(close.params, { peerId: 1 })
    assert.equal(f.broker.closed, false)
    await f.respond({ id: close.id, error: { code: -32000, message: 'cleanup receipt unavailable' } })
    const retry = f.requests.at(-1)
    assert.equal(retry.method, privateClose)
    assert.notEqual(retry.id, close.id)
    assert.deepEqual(retry.params, close.params)
    await f.respond({ id: retry.id, result: true })
    await f.respond({ method: privateEvent, params: { peerId: 1, notification: event } })
    await f.respond({ id: command.id, result: valid('GroupChatControlResult') })
    assert.equal(first.messages.length, before[0])
    assert.equal(second.messages.at(-1).result.room.roomId, params.roomId)

    const send = await f.request(second, 'send', 'group/message/send', valid('GroupChatSendParams'))
    second.revoke()
    await f.respond({ id: send.id, error: { code: 17, message: 'private native diagnostics' } })
    assert.equal(second.messages.at(-1).error.message, 'GROUP_CHAT_COMMAND_UNCONFIRMED')
    const revoked = f.requests.at(-1)
    assert.deepEqual(revoked.params, { peerId: 2 })
    await f.respond({ id: revoked.id, result: true })
    const replacement = f.client('replacement')
    await f.request(replacement, 'init', 'initialize', initialize())
    await subscribe(replacement, 3)
  } finally { f.broker.clearTransientState() }
})

test('group model denials retain only a recognized reason for the requesting client', async () => {
  const f = fixture('local', { groupPeerParentV1: true })
  try {
    const owner = f.client('owner')
    const init = await f.request(owner, 'init', 'initialize', initialize())
    await f.respond({ id: init.id, result: initialized({ ...caps, [privatePeers]: true }) })
    const message = 'GROUP_CHAT_MODEL_UNAVAILABLE'
    const params = { roomId: 'room-1', expectedSequence: 1 }
    const reason = 'GROUP_CHAT_MODEL_CREDENTIAL_UNAVAILABLE'
    for (const [id, upstreamReason, expected] of [
      ['known', reason, { data: { reason } }],
      ['unknown', 'GROUP_CHAT_MODEL_PRIVATE_FIXTURE', {}],
    ]) {
      const request = await f.request(owner, id, 'group/start', params)
      await f.respond({ id: request.id, error: {
        code: -32000, message, data: { reason: upstreamReason, detail: 'private fixture' },
      } })
      assert.deepEqual(owner.messages.at(-1), { jsonrpc: '2.0', id, error: { code: -32000, message, ...expected } })
    }
  } finally { f.broker.clearTransientState() }
})

test('group list has an independent capability and a bounded private page', async () => {
  const f = fixture('local', { retentionParentV1: true })
  try {
    const client = f.client('list-owner')
    const legacy = f.client('setup-reader')
    const init = await f.request(client, 'init', 'initialize', initialize({ ...caps, [list]: true, [voteRevision]: true }))
    assert.equal(init.params.capabilities.experimental[list], true)
    assert.equal(init.params.capabilities.experimental[voteRevision], true)
    await f.respond({ id: init.id, result: initialized({ ...caps, [list]: true, [voteRevision]: true, [privatePeers]: true }) })
    assert.equal(client.messages.at(-1).result.capabilities.experimental[list], true)
    assert.equal(client.messages.at(-1).result.capabilities.experimental[voteRevision], true)
    await f.request(legacy, 'init', 'initialize', initialize(caps))
    assert.equal(legacy.messages.at(-1).result.capabilities.experimental[list], false)
    assert.equal(legacy.messages.at(-1).result.capabilities.experimental[voteRevision], false)
    assert.equal(await f.request(legacy, 'deny', 'group/list', {}), null)
    assert.equal(legacy.messages.at(-1).error.message, 'GROUP_CHAT_DISABLED')
    assert.equal(await f.request(client, 'invalid', 'group/list', { cursor: 'arbitrary-owner' }), null)
    const read = await f.request(client, 'list', 'group/list', { limit: 1 })
    assert.equal(read.method, privateRequest)
    assert.equal(read.params.method, 'group/list')
    const page = { rooms: [{ roomId: 'room-1', topic: 'Topic' }], unavailable: 0, nextCursor: '0123456789abcdef0123456789abcdef:1' }
    await f.respond({ id: read.id, result: page })
    assert.deepEqual(client.messages.at(-1).result, page)
    const next = await f.request(client, 'list2', 'group/list', { limit: 1, cursor: page.nextCursor })
    await f.respond({ id: next.id, result: page })
    assert.equal(client.messages.at(-1).error.message, 'GROUP_CHAT_SETUP_UNAVAILABLE')
  } finally { f.broker.clearTransientState() }
})

test('handing a finalized plan to a task needs its own negotiated capability', async () => {
  const { groupAdmissionError, GROUP_CHAT_PLAN_TASK_CAPABILITY } = await import('../src/broker-group-chat.mjs')
  const base = {
    channel: 'runtime', initialized: true, integrationScopeV1: true,
    groupChatSetupV1: true, groupChatRuntimeV1: true,
  }
  const offered = { integrationScopeV1: true, groupChatSetupV1: true, groupChatGatewayPeersV1: true }
  const message = {
    jsonrpc: '2.0', id: 1, method: 'group/plan/toTask',
    params: { roomId: 'room-1', expectedSequence: 40, clientRequestId: 'plan-task-1', planVersion: 2,
      planSha256: 'a'.repeat(64), taskThreadId: 'thread-7' },
  }
  assert.deepEqual(groupAdmissionError(base, message, offered), { code: -32601, message: 'GROUP_CHAT_DISABLED' })
  const both = { [GROUP_CHAT_PLAN_TASK_CAPABILITY]: true }
  // With the capability the request passes negotiation and stops at the missing authority.
  assert.deepEqual(groupAdmissionError({ ...base, ...both }, message, { ...offered, ...both }),
    { code: -32001, message: 'GROUP_CHAT_AUTHORITY_UNAVAILABLE' })
})

test('starting a room from a conversation needs its own negotiated capability', async () => {
  const { groupAdmissionError, GROUP_CHAT_SOURCE_CAPABILITY } = await import('../src/broker-group-chat.mjs')
  const base = { channel: 'runtime', initialized: true, integrationScopeV1: true, groupChatSetupV1: true }
  const offered = { integrationScopeV1: true, groupChatSetupV1: true }
  const params = { ...valid('GroupChatCreateParams'), sourceThreadId: 'thread-42' }
  const message = { jsonrpc: '2.0', id: 1, method: 'group/create', params }
  assert.deepEqual(groupAdmissionError(base, message, offered), { code: -32601, message: 'GROUP_CHAT_DISABLED' })
  const both = { [GROUP_CHAT_SOURCE_CAPABILITY]: true }
  assert.deepEqual(groupAdmissionError({ ...base, ...both }, message, { ...offered, ...both }),
    { code: -32001, message: 'GROUP_CHAT_AUTHORITY_UNAVAILABLE' })
  // Without a source the ordinary creation does not need it.
  const plain = { ...message, params: valid('GroupChatCreateParams') }
  assert.deepEqual(groupAdmissionError(base, plain, offered), { code: -32001, message: 'GROUP_CHAT_AUTHORITY_UNAVAILABLE' })
})

test('creating a versioned decision policy requires both opt-ins, including source rooms', async () => {
  const { groupAdmissionError, GROUP_CHAT_SOURCE_CAPABILITY: source,
    GROUP_CHAT_DECISION_POLICY_CAPABILITY: policy } = await import('../src/broker-group-chat.mjs')
  const base = { channel: 'runtime', initialized: true, integrationScopeV1: true, groupChatSetupV1: true }
  const offered = { integrationScopeV1: true, groupChatSetupV1: true }
  const message = { jsonrpc: '2.0', id: 1, method: 'group/create',
    params: { ...valid('GroupChatCreateParams'), decisionPolicyV2: true, sourceThreadId: 'thread-42' } }
  const disabled = { code: -32601, message: 'GROUP_CHAT_DISABLED' }
  for (const [clientCaps, nativeCaps] of [
    [{ [policy]: true }, { [policy]: true, [source]: true }],
    [{ [policy]: true, [source]: true }, { [source]: true }],
    [{ [source]: true }, { [policy]: true, [source]: true }],
  ]) assert.deepEqual(groupAdmissionError({ ...base, ...clientCaps }, message,
    { ...offered, ...nativeCaps }), disabled)
  const both = { [policy]: true, [source]: true }
  assert.deepEqual(groupAdmissionError({ ...base, ...both }, message, { ...offered, ...both }),
    { code: -32001, message: 'GROUP_CHAT_AUTHORITY_UNAVAILABLE' })
  // Legacy requests remain valid without either new feature.
  assert.deepEqual(groupAdmissionError(base,
    { ...message, params: valid('GroupChatCreateParams') }, offered),
    { code: -32001, message: 'GROUP_CHAT_AUTHORITY_UNAVAILABLE' })
})
