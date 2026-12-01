import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript, showRoomTab } from './group-chat-studio-fixture.mjs'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-paused-advance',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron and Native manual phase progression with deterministic local Provider responses',
}, async context => {
  const errors = []
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  let proposalRequests = 0
  const script = groupProviderScript(({ body }) => {
    const tools = body.tools.map(tool => tool.function.name)
    if (tools.includes('RequestFloor') || tools.includes('ProposeDecisions')) return [{ ready: () => false }]
    if (tools.includes('SubmitProposal') && ++proposalRequests > 12) errors.push('Provider fixture exceeded its proposal request cap')
    if (!tools.includes('SubmitProposal')) errors.push('Unexpected Provider assignment')
    return [
      { delta: { role: 'assistant', content: 'A deterministic response with no submission' } },
      { finishReason: 'stop' },
    ]
  })
  const model = await startApprovalModelFixture(context, {
    responseSteps: script.steps,
  })
  context.addCleanup('record paused advance provider outcomes', () => context.writeArtifactJsonInternal('paused-advance-observation.json', {
    calls: model.requests.length, proposalRequests,
    requests: model.requests.map(body => ({
      alias: JSON.stringify(body.messages[0]?.content).match(/You are (Member \d+)/)?.[1],
      tools: body.tools?.map(tool => tool.function.name),
      turns: body.messages.map(message => message.role),
    })), outcomes: model.requestOutcomes, errors,
  }))
  const { binarySha256, page, workbench } = await createStudioGroup(context, model, {
    topic: 'Advance a paused group', groupSettings: { bid_window_secs: 60 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const origin = new URL(page.url()).origin
  const observer = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'paused-advance-observer')
  await initializeRpc(observer, 'paused-advance-proof', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
  })
  const state = async () => (await observer.request('group/read', { roomId, limit: 1 })).room
  const events = async () => {
    const rows = []
    let cursor = 0
    for (let pageIndex = 0; pageIndex < 16; pageIndex++) {
      const chunk = await observer.request('group/read', { roomId, afterSequence: cursor, limit: 16 })
      rows.push(...chunk.events)
      if (chunk.nextAfterSequence >= chunk.observedThrough) return rows
      cursor = chunk.nextAfterSequence
    }
    throw new Error('Owned room evidence exceeded the page budget')
  }

  await startConfiguredMeeting(room, { manual: true })
  await waitFor(async () => (await state()).paused === 'insufficient_results', 30000, 'the confirmed insufficient-results pause')
  const before = await state()
  assert.equal(before.phase, 'proposing')
  await waitFor(async () => {
    try {
      await observer.request('group/typing', { roomId })
      return false
    } catch (error) {
      if (!/GROUP_CHAT_RUNTIME_NOT_ACTIVE/.test(error.message)) throw error
      return true
    }
  }, 12000, 'the paused room has released its runtime')

  const recovery = room.getByRole('complementary', { name: /Meeting needs your attention|会议需要你处理/ })
  await expect(recovery).toBeVisible()
  await recovery.getByRole('button', { name: /^(Continue with available material|用现有材料继续)$/ }).click()
  await expect(room).not.toHaveAttribute('data-phase', 'proposing', { timeout: 15000 })
  const after = await state()
  assert.equal(after.roomId, roomId)
  assert.equal(after.paused ?? null, null)
  assert.ok(after.phaseGeneration >= before.phaseGeneration + 1)
  const rows = await events()
  const resumed = rows.find(row => row.kind === 'Resumed' && row.payload.reason === 'insufficient_results')
  assert.ok(resumed && resumed.sequence > before.lastSequence)
  assert.ok(rows.some(row => row.kind === 'PhaseChanged' && row.sequence > resumed.sequence &&
    row.payload.from === 'proposing' && row.payload.snapshot.phase === 'discussing' &&
    row.payload.snapshot.phaseGeneration === before.phaseGeneration + 1 && row.payload.reason === 'skipped'))
  assert.ok(rows.every(row => row.kind !== 'PhaseChanged' || row.payload.snapshot.phase !== 'reviewing'))
  assert.ok(rows.every(row => row.kind !== 'BallotsRevealed'))
  await showRoomTab(room, 'meeting')
  const unanswered = room.getByRole('log').getByText(/No response from|未表态成员/)
  await expect(unanswered).toContainText('Architect')
  await expect(unanswered).toContainText('Reviewer')
  await expect(room.getByText(/command result is unconfirmed|命令结果仍待确认/)).toHaveCount(0)
  await context.writeArtifactJsonInternal('paused-advance-attempts.json', rows.filter(row =>
    row.kind === 'CallStarted' || row.kind === 'CallSettled').map(row => ({
    kind: row.kind, purpose: row.payload.purpose, callId: row.payload.callId,
    memberId: row.payload.memberId, retryOf: row.payload.retryOf, outcome: row.payload.outcome,
  })))
  assert.deepEqual(errors, [])
  return { binarySha256, actualElectron: true, pausedOwnerHadExited: true, originalRoomAdvanced: true,
    advancedWithoutBypassingVote: true, unansweredMembersShown: true, offlineProviderCalls: model.requests.length }
})
