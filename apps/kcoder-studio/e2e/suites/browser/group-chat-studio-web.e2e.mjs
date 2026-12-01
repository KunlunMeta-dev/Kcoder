import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript } from './group-chat-studio-fixture.mjs'

const held = [{ ready: () => false }]
const publicFixtureIp = '93.184.216.34'
const marker = 'OWNED_PUBLIC_GROUP_TEXT'

async function startPublicSource(context) {
  if (process.env.KCODER_E2E_GROUP_PUBLIC_LOOPBACK !== '1') return null
  assert.ok(networkInterfaces().lo?.some(address => address.address === publicFixtureIp))
  let stalled = false
  let closed = false
  const paths = []
  const server = createServer((request, response) => {
    paths.push(request.url)
    if (request.url === '/stalled') {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': 100 })
      response.write('owned')
      stalled = true
      response.once('close', () => { closed = true })
    } else if (request.url === '/text') {
      response.writeHead(200, { 'content-type': 'text/plain' }).end(marker)
    } else {
      response.writeHead(404).end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, publicFixtureIp, resolve)
  })
  context.registerPort('owned public-address web fixture', server.address().port)
  context.addCleanup('close owned public-address web fixture', () => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  const origin = `http://${publicFixtureIp}:${server.address().port}`
  return { text: `${origin}/text`, stalledUrl: `${origin}/stalled`, paths,
    stalled: () => stalled, closed: () => closed }
}

function fetchStep(requestNumber, url) {
  return [
    { delta: { role: 'assistant', tool_calls: [{
      index: 0, id: `group-web-${requestNumber}`, type: 'function',
      function: { name: 'WebFetch', arguments: JSON.stringify({ url }) },
    }] } },
    { finishReason: 'tool_calls' },
  ]
}

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-web',
  tier: 'full-integration',
  modelPolicy: 'Actual Native web gate with owned Electron and bounded offline Provider',
}, async context => {
  const publicSource = await startPublicSource(context)
  let privateSource
  let readPublicText = false
  let attempted = 0
  let unissuedDenied = false
  let privateDenied = false
  let failure
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 6)
      const tools = body.tools.map(tool => tool.function.name)
      assert.ok(tools.includes('SubmitProposal'))
      assert.ok(tools.includes('WebSearch') && tools.includes('WebFetch'))
      assert.ok(!tools.includes('WebBrowser') && !tools.includes('bash'))
      const prompt = JSON.stringify(body.messages.find(message => message.role === 'system')?.content ?? '')
      if (!prompt.includes('You are Member 1,')) return held
      const toolResults = body.messages.filter(message => message.role === 'tool')
      const result = JSON.stringify(toolResults.at(-1)?.content ?? '')
      attempted++
      if (attempted === 1) return fetchStep(requestNumber, `${privateSource}?changed=1`)
      if (attempted === 2) {
        assert.match(result, /GROUP_WEB_URL_NOT_ADMITTED/)
        unissuedDenied = true
        return fetchStep(requestNumber, privateSource)
      }
      if (attempted === 3) {
        assert.match(result, /GROUP_WEB_REQUEST_FAILED/)
        privateDenied = true
        return publicSource ? fetchStep(requestNumber, publicSource.text) : held
      }
      assert.equal(attempted, 4)
      assert.ok(result.includes(marker))
      readPublicText = true
      return fetchStep(requestNumber, publicSource.stalledUrl)
    } catch (error) {
      failure = error
      return held
    }
  })
  const model = await startApprovalModelFixture(context, {
    responseSteps: script.steps,
  })
  privateSource = new URL('/group-owned-text', model.baseUrl).href
  const { binarySha256, page, workbench } = await createStudioGroup(context, model, {
    topic: 'Owned room web authorization', members: ['Scout', 'Reviewer'],
    webSources: [privateSource, publicSource?.text, publicSource?.stalledUrl].filter(Boolean),
  })
  const origin = new URL(page.url()).origin
  const rpc = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'web-room-observer')
  const init = await initializeRpc(rpc, 'web-room-observer', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true, groupChatWebV1: true,
  })
  assert.equal(init.capabilities.experimental.groupChatWebV1, true)
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const confirmed = await rpc.request('group/read', { roomId, limit: 1 })
  assert.equal(confirmed.room.webEnabled, true)
  await startConfiguredMeeting(room)
  await waitFor(() => {
    if (failure) throw failure
    return unissuedDenied && privateDenied && (!publicSource || (readPublicText && publicSource.stalled()))
  }, 15000, 'exact URL admission and the Native public network boundary')
  await room.getByRole('button', { name: /^(Pause|暂停)$/ }).click()
  if (publicSource) {
    await waitFor(publicSource.closed, 10000, 'paused group closes its original HTTP response')
    assert.deepEqual(publicSource.paths, ['/text', '/stalled'])
  }
  return { binarySha256, actualElectron: true, webNegotiated: true,
    unissuedDenied, privateDenied, publicTextRead: readPublicText,
    originalHttpResponseCancelled: publicSource?.closed() ?? false,
    offlineProviderCalls: model.requests.length }
})
