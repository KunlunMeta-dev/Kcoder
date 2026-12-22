import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript, showRoomRecord, showRoomTab } from './group-chat-studio-fixture.mjs'
import { verifyRecorderRecovery } from './group-chat-studio-recorder-recovery.mjs'

const publicSummary = 'Owned common summary of the two older messages'
const marker = index => `owned-summary-source-${String(index).padStart(2, '0')}`

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-summary',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron, Native group scheduling and bounded loopback summaries',
}, async context => {
  const observations = { proposals: 0, summaries: [], bids: [] }
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    assert.ok(memberRequestNumber <= 8)
    const tools = (body.tools ?? []).map(tool => tool.function.name)
    const messages = JSON.stringify(body.messages)
    const sourceRows = Array.from({ length: 12 }, (_, index) => index).filter(index => messages.includes(marker(index)))
    if (tools.includes('SubmitProposal')) {
      observations.proposals++
      return [{ ready: () => false }]
    }
    if (tools.length === 0) {
      observations.summaries.push({ sourceRows, hadPrivateData: messages.includes('ballots_sealed') })
      return [{ delta: { role: 'assistant', content: publicSummary } }, { finishReason: 'stop' }]
    }
    assert.ok(tools.includes('RequestFloor'))
    observations.bids.push({ sourceRows, summary: messages.includes(publicSummary) })
    return [{ ready: () => false }]
  })
  const model = await startApprovalModelFixture(context, {
    responseSteps: script.steps,
  })
  context.addCleanup('record shared summary proof', () => context.writeArtifactJsonInternal('shared-summary-observation.json', observations))
  const { binarySha256, page, workbench } = await createStudioGroup(context, model, {
    topic: 'Shared summary verification', groupSettings: { summary_trigger_ratio: 0.01, bid_window_secs: 60 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const baseUrl = new URL(page.url()).origin
  const rpc = await openPageGatewayRpc(context, page, { baseUrl, wsUrl: baseUrl.replace(/^http/, 'ws') }, 'group-summary-observer')
  await initializeRpc(rpc, 'group-summary-proof', { integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true })
  const read = afterSequence => rpc.request('group/read', { roomId, afterSequence, limit: 16 })
  await startConfiguredMeeting(room)
  await waitFor(() => observations.proposals === 2, 12000, 'the original owned proposals')
  const messages = []
  for (let index = 0; index < 12; index++) {
    const { room: snapshot } = await read(0)
    const sent = await rpc.request('group/message/send', {
      roomId, expectedSequence: snapshot.lastSequence, clientMessageId: marker(index),
      content: `${marker(index)} ${'An earlier public discussion statement. '.repeat(40)}`,
    })
    messages.push(sent.messageSequence)
  }
  const afterMessages = (await read(0)).room
  try {
    await rpc.request('group/advance', { roomId, expectedSequence: afterMessages.lastSequence })
  } catch (error) {
    assert.match(error.message, /GROUP_CHAT_COMMAND_UNCONFIRMED/)
  }
  await expect(room).toHaveAttribute('data-phase', 'discussing', { timeout: 15000 })
  await waitFor(() => observations.bids.length === 2, 12000, 'both members received the shared summary')
  assert.deepEqual(observations.summaries, [{ sourceRows: [0, 1], hadPrivateData: false }])
  assert.ok(observations.bids.every(bid => bid.summary))
  for (const bid of observations.bids) {
    assert.deepEqual(bid.sourceRows, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  }

  let cursor = 0
  const settled = []
  for (let pageIndex = 0; pageIndex < 16; pageIndex++) {
    const page = await read(cursor)
    settled.push(...page.events.filter(row => row.kind === 'CallSettled' &&
      row.payload.submission?.type === 'summary_created'))
    if (page.nextAfterSequence >= page.observedThrough) break
    cursor = page.nextAfterSequence
  }
  assert.equal(settled.length, 1)
  const summary = settled[0].payload.submission
  assert.equal(summary.coversFromSequence, messages[0])
  assert.equal(summary.coversThroughSequence, messages[1])
  assert.equal(summary.markdown, publicSummary)
  // Shared system summaries stay in the full record; the chat canvas carries participants.
  await showRoomRecord(room)
  const shared = room.getByTestId('group-chat-summary')
  await shared.locator('summary').click()
  await expect(shared.getByText(publicSummary, { exact: true })).toBeVisible()
  await showRoomTab(room, 'meeting')
  await expect(room.getByRole('log').getByText(publicSummary, { exact: true })).toHaveCount(0)
  await room.getByRole('button', { name: /^(Pause|暂停)$/ }).click()
  return { binarySha256, actualElectron: true, oneSharedCall: true, originalTenMessagesKept: true,
    nativeCoverageVerified: true, sharedSummaryInRecord: true, offlineProviderCalls: model.requests.length }
})

await verifyRecorderRecovery(import.meta.url)
