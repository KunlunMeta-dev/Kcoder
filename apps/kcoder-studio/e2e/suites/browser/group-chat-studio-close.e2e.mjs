import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { closeRpcAndWait, initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript, openMoreControls, showRoomRecord, showRoomTab } from './group-chat-studio-fixture.mjs'

const privateReason = 'Private ballot for the ended room'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-close',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron and Native room closure with deterministic local Provider responses',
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
        { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-close-${requestNumber}`, type: 'function',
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
  context.addCleanup('record close fixture outcomes', () => context.writeArtifactJsonInternal('close-model-observation.json', {
    calls: model.requests.length, outcomes: model.requestOutcomes, errors,
  }))
  const { binarySha256, page, workbench, topic } = await createStudioGroup(context, model, {
    topic: 'Close a room with a sealed voting step', groupSettings: { bid_window_secs: 60 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const origin = new URL(page.url()).origin
  const observer = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'close-observer')
  const initialized = await initializeRpc(observer, 'close-legacy-observer', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true, groupChatListV1: true,
  })
  assert.equal(initialized.capabilities.experimental.groupChatRuntimeV1, true)
  assert.notEqual(initialized.capabilities.experimental.groupChatCloseV1, true)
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
    observer.request('group/close', { roomId, expectedSequence: before.lastSequence }),
    /GROUP_CHAT_DISABLED/,
  )
  assert.equal((await state()).phase, 'voting')
  const end = room.getByRole('button', { name: /^(End room|结束群聊)$/ })
  const confirm = room.getByRole('button', { name: /^(Confirm end room|确认结束群聊)$/ })
  await openMoreControls(room)
  await end.click()
  await expect(confirm).toBeVisible()
  await room.getByRole('button', { name: /^(Close|关闭)$/ }).click()
  await expect(confirm).toBeHidden()
  assert.equal((await state()).phase, 'voting')
  await openMoreControls(room)
  await end.click()
  await confirm.click()
  await expect(room).toHaveAttribute('data-phase', 'closed')
  await waitFor(() => model.requestOutcomes.find(item => item.requestNumber === ballots[1])?.aborted,
    10000, 'the ended room’s ballot stream cancelled')
  await waitFor(async () => (await events()).some(row => row.kind === 'CallSettled' &&
    row.payload.purpose.type === 'ballot' && row.payload.cancelReason === 'room_closed' &&
    row.payload.responseEffect === 'not_counted'), 10000, 'the durable closed-room outcome')

  const closed = await state()
  const rows = await events()
  const terminal = rows.find(row => row.kind === 'RoomEnded')
  assert.equal(terminal?.payload.closedFrom, 'voting')
  assert.equal(terminal.payload.voidedBallotRevision, 1)
  assert.equal(rows.filter(row => row.kind === 'RoomEnded').length, 1)
  assert.equal(rows.some(row => row.kind === 'BallotsRevealed'), false)
  assert.ok(!JSON.stringify(rows).includes(privateReason))
  assert.deepEqual(closed.budget, before.budget)
  await assert.rejects(observer.request('group/message/send', {
    roomId, expectedSequence: closed.lastSequence, clientMessageId: 'closed-room-message',
    content: 'Cannot add a message to a closed room', mentions: [], interrupt: false,
  }), /GROUP_CHAT_RUNTIME_NOT_ACTIVE|GROUP_CHAT_INVALID_STATE|GROUP_CHAT_COMMAND_UNCONFIRMED/)
  assert.equal((await state()).lastSequence, closed.lastSequence)

  const inventory = await observer.request('group/list', {})
  assert.ok(inventory.rooms.some(item => item.roomId === roomId && item.topic === topic))
  await closeRpcAndWait(observer, 'close-observer')
  await page.reload({ waitUntil: 'domcontentloaded' })
  try {
    await expect(workbench).toBeVisible({ timeout: 15000 })
    await workbench.getByRole('button', { name: topic, exact: true }).click()
  } catch (error) {
    const route = await page.evaluate(() => ({
      path: location.pathname,
      readyState: document.readyState,
      groupWorkspace: !!document.querySelector('[data-testid="group-chat-workspace"]'),
      navigation: !!document.querySelector('[data-testid="group-chat-button"]'),
    }))
    await context.writeArtifactJsonInternal('closed-room-reopen-observation.json', route)
    throw error
  }
  await expect(room).toHaveAttribute('data-phase', 'closed')
  await showRoomTab(room, 'meeting')
  await expect(room.getByTestId('group-chat-phase')).toBeHidden()
  await showRoomRecord(room)
  await expect(room.getByTestId('group-chat-phase-record').getByRole('heading', {name: /^(Closed|已关闭)$/})).toBeVisible()
  await showRoomTab(room)
  await expect(room.getByRole('log').getByText(/Room ended|群聊已结束/)).toHaveCount(0)
  // A closed room offers no steering: no correction box and no step controls.
  await expect(room.getByTestId('group-chat-correction')).toHaveCount(0)
  await expect(room.getByRole('button', { name: /^(Next step|下一步|Abandon step|作废本步|Edit charter|编辑章程)$/, includeHidden: true })).toHaveCount(0)
  assert.deepEqual(errors, [])
  return { binarySha256, actualElectron: true, sealedVoteVoided: true, ownedBallotCancelled: true,
    readOnlyAfterReopen: true, unnegotiatedPeerDenied: true, offlineProviderCalls: model.requests.length }
})
