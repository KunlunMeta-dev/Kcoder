import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { startApprovalModelFixture } from '../../e2e/harness/approval-model.mjs'
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs'
import { login } from '../../e2e/harness/http.mjs'
import { originalSystemdCarrier, originalUserUnit, registerOriginalCarrierCleanup } from '../../e2e/harness/native-systemd-carrier.mjs'
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs'
import { requireExecutable, runE2E, waitFor } from '../../e2e/harness/run-context.mjs'
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs'

const runtime = { integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true, groupChatEventsV1: true, groupChatListV1: true,
  taskSourcesV1: true, threadRuntimeHandoffV1: true, interactionBindingV1: true }
const holding = [{ delta: { role: 'assistant', content: 'unconfirmed fixture output' } }, { ready: () => false }]

await runE2E(import.meta.url, {
  testId: 'group-chat-gateway-independent-peers',
  tier: 'full-integration',
  modelPolicy: 'Model-independent routing and lifecycle with a bounded local Provider',
}, async context => {
  const uid = process.getuid?.()
  if (process.platform !== 'linux' || !uid) throw new Error('UNMET_PREREQUISITE: owned ordinary Linux account with systemd user bus required')
  const runtimeDir = `/run/user/${uid}`
  const bus = await lstat(`${runtimeDir}/bus`).catch(() => null)
  if (!bus?.isSocket() || bus.uid !== uid) throw new Error('UNMET_PREREQUISITE: actual owned systemd user bus required')
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'explicit current Native CLI')
  const binarySha256 = createHash('sha256').update(await readFile(binary)).digest('hex')
  const { path: workspace } = await materializeWorkspace(context, 'git-history', { instanceId: 'group-peers' })
  const model = await startApprovalModelFixture(context, { responseSteps: ({ requestNumber }) => {
    assert.ok(requestNumber <= 4, 'At most two model calls per room')
    return holding
  } })
  const profile = context.pathInState('profile')
  await context.writeStateJson('profile/settings.json', {
    active_provider: 'fixture', model: 'group-fixture', max_retries: 0, group_chat: { enabled: true, auto_adopt_decisions: false },
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: model.baseUrl, default_model: 'group-fixture', context_window_tokens: 128000,
      max_output_tokens: 4096, output_headroom_tokens: 4096, discover_models: false, no_proxy: true } },
  })
  await context.writeStateJson('profile/trusted-folders.json', { trusted: [workspace], never: [] })
  const serversFile = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Owned group fixture', transport: 'local', runtime: 'kcoder', command: binary, workspace },
  ])
  const fixture = { profile, workspace, uid, gid: process.getgid(), activeManagers: new Set(), env: context.isolatedEnvironment({
    XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtimeDir}/bus`,
  }) }
  registerOriginalCarrierCleanup(context, fixture, 'owned-group-carrier')

  const gateway = label => startGateway(context, { label, auth: true, workspace, serversFile, kcoderBin: binary,
    env: { KCODER_CONFIG_DIR: profile }, startTimeoutMs: 45000 })
  const connect = async (host, label, offer = runtime) => {
    const cookie = await login(host.baseUrl, host.authToken)
    context.registerSecret(cookie)
    const token = await waitForGatewayRpcToken(context, host, { headers: { cookie }, expectedToken: 'cookie-auth' })
    const rpc = await openRpc(gatewayRpcUrl(host, 'local', token), { headers: { Cookie: cookie, Origin: host.baseUrl } })
    context.addCleanup(`close ${label}`, () => closeRpcAndWait(rpc, label))
    const initialized = await initializeRpc(rpc, label, offer)
    const capabilities = initialized.capabilities.experimental
    assert.equal(capabilities.groupChatSetupV1, true)
    assert.equal(capabilities.groupChatRuntimeV1, offer.groupChatRuntimeV1 === true)
    assert.equal(capabilities.groupChatEventsV1, offer.groupChatEventsV1 === true)
    assert.equal(capabilities.groupChatListV1, offer.groupChatListV1 === true)
    assert.equal(capabilities.groupChatGatewayPeersV1, undefined)
    return rpc
  }
  const startRoom = async (host, label, calls) => {
    const first = await connect(host, `${label}-first`)
    const second = await connect(host, `${label}-second`)
    const setup = await connect(host, `${label}-setup`, { integrationScopeV1: true, groupChatSetupV1: true })
    const members = ['Architect', 'Reviewer'].map(displayName => ({ displayName, workMode: 'kcoder', provider: 'fixture', model: 'group-fixture' }))
    const draft = {
      charter: { topic: label, goal: 'Compare the peer ownership options' }, members, author: 0, language: 'en', budget: { totalTokens: 200000, discussionMessages: 15 },
    }
    const validation = await first.request('group/validate', draft)
    assert.deepEqual(validation.errors, [])
    const created = await first.request('group/create', { clientRequestId: label, draft })
    const roomId = created.room.roomId
    const listing = await second.request('group/list', {})
    assert.ok(listing.rooms.some(room => room.roomId === roomId && room.topic === label))
    assert.equal(listing.unavailable, 0)
    await assert.rejects(setup.request('group/list', {}), /GROUP_CHAT_DISABLED/)
    await assert.rejects(first.request('kcoder/groupPeer/closeV1', { peerId: 2 }), /GROUP_CHAT_DISABLED/)
    const started = await first.request('group/start', { roomId, expectedSequence: created.room.lastSequence })
    assert.equal(started.room.phase, 'proposing')
    await waitFor(() => model.requests.length === calls, 10000, 'the expected Native group Provider calls')
    await first.request('group/read', { roomId })
    const page = await second.request('group/read', { roomId })
    await setup.request('group/read', { roomId })
    await closeRpcAndWait(first, `${label}-first`)
    const message = { roomId, expectedSequence: page.room.lastSequence, clientMessageId: `${label}-message`, content: 'Keep the current browser peer attached' }
    const sent = await second.request('group/message/send', message)
    const isMessage = frame => frame.method === 'group/event' && frame.params.roomId === roomId && frame.params.event.sequence === sent.messageSequence
    const pushed = await second.waitFor(isMessage, 7000, 'confirmed group message')
    assert.equal(pushed.params.event.kind, 'UserMessage')
    assert.equal(setup.messages().some(isMessage), false)
    await closeRpcAndWait(setup, `${label}-setup`)
    return { roomId, second, sent }
  }

  const direct = await gateway('group-direct-gateway')
  const first = await startRoom(direct, 'group-direct', 2)
  const paused = await first.second.request('group/pause', { roomId: first.roomId, expectedSequence: first.sent.room.lastSequence })
  assert.equal(paused.room.paused, 'user')
  await closeRpcAndWait(first.second, 'group-direct-second')
  await context.stopOwned('group-direct-gateway')

  const resident = await gateway('group-resident-gateway')
  const selector = await connect(resident, 'carrier-selector')
  const ordinary = await selector.request('thread/start', { clientRequestId: 'group-carrier-selection' }, 60000)
  assert.ok(ordinary.thread?.id)
  await closeRpcAndWait(selector, 'carrier-selector')
  const carrier = await originalSystemdCarrier(fixture)
  const original = await originalUserUnit(context, fixture, carrier, 'show', 'group-carrier-original')
  assert.equal(original.ActiveState, 'active')
  assert.ok(Number(original.MainPID) > 0)
  const second = await startRoom(resident, 'group-resident', 4)
  await closeRpcAndWait(second.second, 'group-resident-second')
  await context.stopOwned('group-resident-gateway')

  const replacement = await gateway('group-replacement-gateway')
  const reconnected = await connect(replacement, 'carrier-reconnected')
  const page = await reconnected.request('group/read', { roomId: second.roomId, afterSequence: second.sent.messageSequence - 1 })
  assert.equal(page.room.paused ?? null, null, 'The original group survives loss of the Gateway inside the detach grace')
  assert.equal(page.events[0]?.sequence, second.sent.messageSequence)
  const current = await originalUserUnit(context, fixture, carrier, 'show', 'group-carrier-reconnected')
  assert.equal(current.MainPID, original.MainPID)
  const stopped = await reconnected.request('group/pause', { roomId: second.roomId, expectedSequence: page.room.lastSequence })
  assert.equal(stopped.room.paused, 'user')
  assert.equal(model.requests.length, 4)
  return { binarySha256, direct: true, resident: true, sameCarrierAfterReconnect: true,
    peerEventIsolation: true, authoritativeReplay: true, offlineProviderCalls: 4 }
})
