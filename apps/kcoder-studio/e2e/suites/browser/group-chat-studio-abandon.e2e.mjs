import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript, openMoreControls, showRoomRecord, showRoomTab } from './group-chat-studio-fixture.mjs'

const privateReason = 'Private ballot for the abandoned step'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-abandon',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron and Native abandon control with deterministic local Provider responses',
}, async context => {
  const ballots = []
  const errors = []
  const held = [{ ready: () => false }]
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 24)
      const tools = new Set(body.tools.map(tool => tool.function.name))
      let name, args
      if (tools.has('SubmitProposal') || tools.has('RequestFloor')) return held
      if (tools.has('ProposeDecisions')) {
        name = 'ProposeDecisions'
        args = { decisions: [{ question: 'Which recovery path?', options: [{ label: 'Restore' }, { label: 'Replay' }] }] }
      } else if (tools.has('SubmitBallot')) {
        ballots.push(requestNumber)
        if (ballots.length > 1) return held
        const decision = body.messages.flatMap(message => {
          const parts = Array.isArray(message.content) ? message.content.map(part => part.text) : [message.content]
          return parts.flatMap(part => {
            try { return [JSON.parse(part)] } catch { return [] }
          })
        }).find(message => message?.kind === 'decision')?.decision.draft
        assert.ok(decision)
        name = 'SubmitBallot'
        args = { votes: [{ decision: decision.decisionId, ranking: decision.options.map(option => option.optionId), abstain: false, reason: privateReason }] }
      } else throw new Error('Unexpected Native group assignment')
      return [
        { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-abandon-${requestNumber}`, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] } },
        { finishReason: 'tool_calls' },
      ]
    } catch (error) {
      errors.push(error.message)
      return [{ finishReason: 'stop' }]
    }
  })
  const model = await startApprovalModelFixture(context, {
    responseSteps: script.steps,
  })
  context.addCleanup('record abandon fixture outcomes', () => context.writeArtifactJsonInternal('abandon-model-observation.json', {
    calls: model.requests.length, outcomes: model.requestOutcomes, errors,
  }))
  const { binarySha256, page, workbench } = await createStudioGroup(context, model, {
    topic: 'Abandon a sealed voting step', groupSettings: { bid_window_secs: 60 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const origin = new URL(page.url()).origin
  const observer = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'abandon-observer')
  const initialized = await initializeRpc(observer, 'abandon-legacy-observer', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
  })
  assert.equal(initialized.capabilities.experimental.groupChatRuntimeV1, true)
  assert.notEqual(initialized.capabilities.experimental.groupChatAbandonStepV1, true)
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

  async function advance(from, target, requestCount) {
    await waitFor(() => script.record.member >= requestCount, 10000, `owned calls in ${from}`)
    const before = await state()
    assert.equal(before.phase, from)
    try {
      await observer.request('group/advance', { roomId, expectedSequence: before.lastSequence })
    } catch (error) {
      assert.match(error.message, /GROUP_CHAT_COMMAND_UNCONFIRMED/)
    }
    await expect(room).toHaveAttribute('data-phase', target, { timeout: 20000 })
  }

  await startConfiguredMeeting(room, { manual: true })
  await expect(room).toHaveAttribute('data-phase', 'proposing')
  await advance('proposing', 'discussing', 2)
  await advance('discussing', 'listing_decisions', 4)
  await showRoomRecord(room)
  await expect(room.getByRole('heading', { name: 'Which recovery path?' })).toBeVisible({ timeout: 20000 })
  // Automatic workflow opens the ballot even when the final choice belongs to the user.
  if (!(await state()).policy.automaticWorkflow) {
    await room.getByTestId('group-chat-decisions').getByRole('button', { name: /^(Confirm decisions|确认决策项)$/ }).click()
  }
  await expect(room).toHaveAttribute('data-phase', 'voting')
  await showRoomTab(room, 'meeting')
  await waitFor(() => ballots.length === 2, 12000, 'two owned ballots')
  await waitFor(async () => (await events()).some(row => row.kind === 'CallSettled' &&
    row.payload.submission?.type === 'ballots_sealed'), 12000, 'one sealed ballot')

  const before = await state()
  assert.equal(before.phase, 'voting')
  await assert.rejects(
    observer.request('group/abandonStep', { roomId, expectedSequence: before.lastSequence }),
    /GROUP_CHAT_DISABLED/,
  )
  assert.equal((await state()).phase, 'voting')
  await openMoreControls(room)
  const abandon = room.getByRole('button', { name: /^(Abandon step|作废本步)$/ })
  const confirm = room.getByRole('button', { name: /^(Abandon and return to discussion|确认作废并返回讨论)$/ })
  await abandon.click()
  await expect(confirm).toBeVisible()
  await room.getByRole('button', { name: /^(Close|关闭)$/ }).click()
  await expect(confirm).toBeHidden()
  assert.equal((await state()).phase, 'voting')
  await abandon.click()
  await confirm.click()
  await expect(room).toHaveAttribute('data-phase', 'discussing')
  await waitFor(() => model.requestOutcomes.find(item => item.requestNumber === ballots[1])?.aborted,
    10000, 'the abandoned ballot stream cancelled')
  await waitFor(async () => (await events()).some(row => row.kind === 'CallSettled' &&
    row.payload.purpose.type === 'ballot' && row.payload.cancelReason === 'step_abandoned' &&
    row.payload.responseEffect === 'not_counted'), 10000, 'the durable abandoned call outcome')

  const rows = await events()
  const receipt = rows.find(row => row.kind === 'StepAbandoned')
  assert.ok(receipt)
  assert.equal(receipt.payload.voidedBallotRevision, 1)
  assert.equal(receipt.payload.snapshot.phaseGeneration, before.phaseGeneration + 1)
  assert.equal(rows.filter(row => row.kind === 'StepAbandoned').length, 1)
  assert.equal(rows.some(row => row.kind === 'BallotsRevealed'), false)
  assert.ok(!JSON.stringify(rows).includes(privateReason))
  assert.deepEqual((await state()).budget, before.budget)
  assert.deepEqual(errors, [])
  return { binarySha256, actualElectron: true, sealedVoteVoided: true, ownedBallotCancelled: true,
    missingResponseUncharged: true, unnegotiatedPeerDenied: true, offlineProviderCalls: model.requests.length }
})
