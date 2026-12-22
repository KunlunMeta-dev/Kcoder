import assert from 'node:assert/strict'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { capturePageGatewayRpc, closeRpcAndWait, initializeRpc } from '../../harness/rpc.mjs'
import { runE2E } from '../../harness/run-context.mjs'
import { startStudioGroupHost } from './group-chat-studio-fixture.mjs'
import { isContract } from '../../../shared/generated/validator.mjs'
import { groupRoomFixtureDraft } from '../../harness/group-room-draft.mjs'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-latency',
  tier: 'manual-live',
  modelPolicy: 'Model-independent owned Windows Electron/Core observation with one empty task and one blank room, no model calls; records latency without replacing functional deadlines',
  retainSuccessLogs: true,
}, async context => {
  assert.equal(process.platform, 'win32', 'UNMET_PREREQUISITE: actual Windows Core observation required')
  const model = await startApprovalModelFixture(context, {})
  // UI navigation retains its separate functional gates. This observation owns
  // an ordinary task/Core and must reach that resource before testing its cleanup.
  const { binarySha256, page, observeNativeIdle } = await startStudioGroupHost(context, model, {},
    { desktopEnv: { KCODER_E2E_AUTH_OBSERVE: '1' } })
  assert.equal(typeof observeNativeIdle, 'function')
  const origin = new URL(page.url()).origin
  const connect = await capturePageGatewayRpc(context, page,
    { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') })
  let rpc = await connect('latency-observer')
  const experimental = {
    integrationScopeV1: true, groupChatSetupV1: true,
    groupChatListV1: true, groupChatRuntimeV1: true,
    taskSourcesV1: true, threadRuntimeHandoffV1: true,
    interactionBindingV1: true, threadCreationReceiptsV1: true,
    gatewaySharedThreadsV1: true,
    groupChatArbitrationV1: true, groupChatDecisionPolicyV2: true,
  }
  await initializeRpc(rpc, 'latency-observer', experimental)
  const timings = []
  const samples = []
  const blankRoomSamples = []
  context.addCleanup('retain bounded Native latency observations', () =>
    context.writeArtifactJsonInternal('native-latency.json', { binarySha256, timings, samples, blankRoomSamples }))
  const measure = async (method, params = {}, timeoutMs = 20000) => {
    const start = performance.now()
    try {
      const value = await rpc.request(method, params, timeoutMs)
      timings.push({ method, elapsedMs: performance.now() - start })
      return value
    } catch (failure) {
      timings.push({ method, elapsedMs: performance.now() - start, failed: true })
      throw failure
    }
  }
  // Host selection is an explicit ordinary-task action. Merely opening the
  // group list leaves the frontend in its legacy process with no Core to sample.
  assert.equal((await measure('group/list')).rooms.length, 0)
  const created = await measure('thread/start', { clientRequestId: `owned-native-latency-${context.seed}` }, 60000)
  assert.ok(created.thread.id)
  await closeRpcAndWait(rpc)
  rpc = await connect('latency-core-observer')
  await initializeRpc(rpc, 'latency-core-observer', experimental)
  let replacements = 0
  const readThread = async () => {
    for (;;) {
      try { return await measure('thread/read', { threadId: created.thread.id, limit: 1 }) } catch (failure) {
        if (replacements >= 2 || !failure.message.startsWith('RPC connection closed;')) throw failure
        // A read can be repeated after a retired namespace. The task's original
        // creation request is never repeated, and fresh peers authenticate again.
        replacements++
        await closeRpcAndWait(rpc)
        rpc = await connect(`latency-reconnected-${replacements}`)
        await initializeRpc(rpc, 'latency-reconnected', experimental)
      }
    }
  }
  assert.equal((await readThread()).thread.id, created.thread.id)
  // Keep one authenticated Node peer while replacing the UI document. No page
  // remains to poll Native, and the fixture owns no rooms or running turns.
  await page.goto('about:blank', { waitUntil: 'domcontentloaded' })
  // Capture the Core independently of transport recovery. A read may discover
  // a retired peer namespace; that failure must not erase idle observations.
  for (let index = 0; index < 3; index++) samples.push(await observeNativeIdle())
  for (let index = 0; index < 3; index++) {
    assert.equal((await readThread()).thread.id, created.thread.id)
  }
  // Compare the same Core before and after a blank room. No meeting starts and
  // no model is invoked; any background work stays distinct from UI polling.
  const blankParams = {
    clientRequestId: `owned-native-latency-room-${context.seed}`, decisionPolicyV2: true,
    draft: groupRoomFixtureDraft(),
  }
  assert.equal(isContract('GroupChatCreateParams', blankParams), true, 'the blank-room probe follows the generated contract')
  const blank = await measure('group/create', blankParams)
  assert.equal(blank.room.phase, 'configuring')
  for (let index = 0; index < 3; index++) blankRoomSamples.push(await observeNativeIdle())
  assert.equal(model.requests.length, 0)
  return { actualElectron: true, modelCalls: 0, observationOnly: true, blankRoomsCreated: 1,
    originalFunctionalDeadlinesUnchanged: true, readPeerReplacements: replacements, binarySha256 }
})
