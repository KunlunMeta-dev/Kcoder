import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { startChromium } from '../../harness/chromium.mjs'
import { startGateway, waitForGatewayRpcToken } from '../../harness/gateway.mjs'
import { groupRoomFixtureDraft } from '../../harness/group-room-draft.mjs'
import { login } from '../../harness/http.mjs'
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs'
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../harness/rpc.mjs'
import { repoRoot, requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs'
import { startSshFixture } from '../../harness/ssh-fixture.mjs'
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs'

const groupCapabilities = {
  integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
  groupChatEventsV1: true, groupChatListV1: true,
}

await assertRendererBuildFresh()
await runE2E(import.meta.url, {
  testId: 'studio-group-chat-dedicated-ssh',
  tier: 'full-integration',
  modelPolicy: 'Real OpenSSH and Native with an owned profile. Room setup and reads use no inference.',
}, async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN ||
    resolve(repoRoot, 'target/debug/kcoder'), 'Native CLI')
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'ssh-group' })
  const profile = context.pathInState('remote-profile')
  const model = await startApprovalModelFixture(context)
  await context.writeStateJson('remote-profile/settings.json', {
    active_provider: 'fixture', model: 'group-fixture', max_retries: 0,
    group_chat: { enabled: true },
    providers: { fixture: {
      api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: model.baseUrl, default_model: 'group-fixture', context_window_tokens: 128000,
      max_output_tokens: 4096, output_headroom_tokens: 4096, discover_models: false, no_proxy: true,
      capabilities: { text: true, tools: true },
    } },
  })
  await context.writeStateJson('remote-profile/trusted-folders.json', { trusted: [workspace], never: [] })
  const ssh = await startSshFixture(context, { configDirectory: profile, strictKnownHost: true })
  const target = 'ssh-group'
  const serversFile = await context.writeStateJson('servers.json', [{
    id: target, label: 'Owned SSH groups', runtime: 'kcoder', transport: 'ssh',
    host: ssh.listenHost, port: ssh.port, user: ssh.user, command: binary, workspace,
  }])
  const gateway = await startGateway(context, { workspace, serversFile, auth: true, kcoderBin: binary,
    env: { ...ssh.gatewayEnv, KCODER_CONFIG_DIR: context.pathInState('local-profile') } })
  const cookie = await login(gateway.baseUrl, gateway.authToken)
  context.registerSecret(cookie)
  const token = await waitForGatewayRpcToken(context, gateway, { headers: { cookie }, expectedToken: 'cookie-auth' })
  const connect = async (label, dedicated) => {
    const url = new URL(gatewayRpcUrl(gateway, target, token))
    if (dedicated) url.searchParams.set('purpose', 'group')
    const rpc = await openRpc(url.href, { headers: { Cookie: cookie, Origin: gateway.baseUrl } })
    context.addCleanup(`close ${label}`, () => closeRpcAndWait(rpc, label))
    const init = await initializeRpc(rpc, label, groupCapabilities)
    return { rpc, native: init.capabilities.experimental }
  }
  const ordinary = await connect('ordinary SSH runtime', false)
  assert.notEqual(ordinary.native.groupChatRuntimeV1, true)
  const owner = await connect('SSH room owner', true)
  for (const capability of Object.keys(groupCapabilities)) assert.equal(owner.native[capability], true, capability)
  assert.equal(owner.native.groupChatGatewayPeersV1, undefined)
  await assert.rejects(owner.rpc.request('thread/list', {}), /only accepts group requests/)
  const topic = 'Owned SSH room'
  const created = await owner.rpc.request('group/create', {
    clientRequestId: 'ssh-group-fixture-creation',
    draft: groupRoomFixtureDraft({ charter: { topic, goal: 'Verify the remote workspace connection' } }),
  })
  const roomId = created.room.roomId
  assert.ok((await owner.rpc.request('group/list', {})).rooms.some(room => room.roomId === roomId))
  assert.equal((await owner.rpc.request('group/read', { roomId })).room.roomId, roomId)
  await closeRpcAndWait(owner.rpc, 'SSH room owner')
  const reconnected = await connect('SSH room reconnect', true)
  assert.equal((await reconnected.rpc.request('group/read', { roomId })).room.roomId, roomId)
  await closeRpcAndWait(reconnected.rpc, 'SSH room reconnect')
  assert.ok(Array.isArray((await ordinary.rpc.request('thread/list', {})).threads))

  const chromium = await startChromium(context, { label: 'ssh-group-browser' })
  const page = await chromium.newPage({ locale: 'en', viewport: { width: 1360, height: 900 } })
  let holdMethod
  let releaseReply
  await page.routeWebSocket(url => url.searchParams.get('purpose') === 'group', socket => {
    const upstream = socket.connectToServer()
    const requests = new Map()
    socket.onMessage(raw => {
      const request = JSON.parse(String(raw))
      if (request.id !== undefined) requests.set(request.id, request.method)
      upstream.send(raw)
    })
    upstream.onMessage(raw => {
      const reply = JSON.parse(String(raw))
      const method = requests.get(reply.id)
      requests.delete(reply.id)
      if (holdMethod && method === holdMethod) {
        holdMethod = undefined
        releaseReply = () => socket.send(raw)
      } else socket.send(raw)
    })
  })
  await page.goto(gateway.baseUrl)
  await page.locator('input[name="token"]').fill(gateway.authToken)
  await page.locator('button[type="submit"]').click()
  await page.getByTestId('group-chat-button').click()
  const row = page.getByRole('button', { name: topic, exact: true })
  await row.waitFor({ state: 'visible' })
  const before = await row.boundingBox()
  assert.ok(before)
  holdMethod = 'group/list'
  await page.locator('.group-chat-sidebar button[title]').first().click()
  await waitFor(() => Boolean(releaseReply), 10_000, 'held SSH room list reply')
  assert.equal(await page.getByText(/^(Loading rooms|正在加载房间)/).count(), 0)
  assert.equal((await row.boundingBox()).y, before.y)
  releaseReply()
  releaseReply = undefined
  holdMethod = 'group/read'
  await row.click()
  await waitFor(() => Boolean(releaseReply), 10_000, 'held SSH room read reply')
  assert.equal(await page.getByText(/^(Opening the room|正在打开房间)/).count(), 0)
  assert.equal((await row.boundingBox()).y, before.y)
  releaseReply()
  await page.getByTestId('group-chat-room').getByRole('heading', { name: topic }).waitFor({ state: 'visible' })
  assert.equal(model.requests.length, 0)
  return { ssh: true, roomCreated: true, reopenedAfterDisconnect: true, ordinaryRuntimeAvailable: true,
    stableRoomListWhileLoading: true, modelCalls: model.requests.length }
})
