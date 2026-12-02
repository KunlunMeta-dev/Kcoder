import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript, openMoreControls, showRoomRecord, showRoomTab } from './group-chat-studio-fixture.mjs'
import { verifyAdditionalCharterPhases } from './group-chat-studio-charter-phases.mjs'

const privateReason = 'Private ballot for the original charter'
const revisedGoal = 'Use the revised recovery constraints'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-charter',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron and Native charter revision with deterministic local Provider responses',
}, async context => {
  const ballots = []
  const errors = []
  let newCharterObserved = false
  const held = [{ ready: () => false }]
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 24)
      const tools = new Set(body.tools.map(tool => tool.function.name))
      let name, args
      if (tools.has('RequestFloor')) {
        const context = JSON.stringify(body.messages)
        assert.ok(!context.includes(privateReason))
        if (context.includes(revisedGoal)) newCharterObserved = true
        return held
      }
      if (tools.has('SubmitProposal')) return held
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
        { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-charter-${requestNumber}`, type: 'function',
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
  context.addCleanup('record charter fixture outcomes', () => context.writeArtifactJsonInternal('charter-model-observation.json', {
    calls: model.requests.length, outcomes: model.requestOutcomes, errors,
  }))
  const { binarySha256, page, workbench } = await createStudioGroup(context, model, {
    topic: 'Revise the charter during voting', groupSettings: { bid_window_secs: 60, max_charter_chars: 512 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const origin = new URL(page.url()).origin
  const observer = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'charter-observer')
  const initialized = await initializeRpc(observer, 'charter-legacy-observer', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
  })
  assert.equal(initialized.capabilities.experimental.groupChatRuntimeV1, true)
  assert.notEqual(initialized.capabilities.experimental.groupChatCharterUpdateV1, true)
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
    observer.request('group/charter/update', {
      roomId, expectedSequence: before.lastSequence, charter: { topic: before.charter.topic, goal: revisedGoal },
    }),
    /GROUP_CHAT_DISABLED/,
  )
  await openMoreControls(room)
  const edit = room.getByRole('button', { name: /^(Edit charter|编辑章程)$/ })
  await edit.click()
  const editor = page.getByTestId('group-chat-charter-editor')
  const goal = editor.getByRole('textbox', { name: /^(Goal|目标)$/ })
  const attachments = editor.getByRole('textbox', { name: /^(Workspace file paths|工作区文件路径)/ })
  const save = editor.getByRole('button', { name: /^(Save charter|保存章程)$/ })
  await goal.fill('Oversized charter '.repeat(80))
  await save.click()
  await expect(editor.getByRole('status')).toHaveText(/charter exceeds|章程超过/)
  assert.equal((await state()).charterRevision, before.charterRevision)
  assert.equal((await state()).phase, 'voting')

  await goal.fill(revisedGoal)
  await attachments.fill('../outside.txt')
  await save.click()
  await expect(editor.getByRole('status')).toHaveText(/attachment could not be read|有附件无法/)
  assert.equal((await state()).charterRevision, before.charterRevision)
  await attachments.fill('README.md')
  await save.click()
  await expect(editor).toBeHidden()
  await expect(room).toHaveAttribute('data-phase', 'discussing')
  await expect(room.getByTestId('group-chat-more-toggle')).toBeFocused()
  await waitFor(() => model.requestOutcomes.find(item => item.requestNumber === ballots[1])?.aborted,
    10000, 'the former charter’s in-flight ballot cancelled')
  await waitFor(() => newCharterObserved, 10000, 'the next member call used the revised charter')

  const rows = await events()
  // Configuring the blank room already revised its charter before this intervention.
  const updates = rows.filter(row => row.kind === 'CharterUpdated' && row.sequence > before.lastSequence)
  const update = updates[0]
  assert.equal(update?.payload.revised.revision, before.charterRevision + 1)
  assert.equal(update.payload.voidedBallotRevision, 1)
  assert.equal(updates.length, 1)
  assert.equal(rows.some(row => row.kind === 'BallotsRevealed'), false)
  assert.ok(!JSON.stringify(rows).includes(privateReason))
  const updated = await state()
  const source = await readFile(new URL('../../fixtures/workspaces/git-history/stages/01-initial/README.md', import.meta.url))
  assert.deepEqual(updated.charter.attachments, [{ path: 'README.md', contentSha256: createHash('sha256').update(source).digest('hex') }])
  assert.equal(updated.charter.goal, revisedGoal)
  assert.deepEqual(updated.budget, before.budget)
  assert.deepEqual(errors, [])
  return { binarySha256, actualElectron: true, oversizedRejected: true, escapingAttachmentRejected: true,
    sealedVoteVoided: true, oldCallCancelled: true, newCharterUsed: true, attachmentDigestMatched: true,
    focusReturned: true, offlineProviderCalls: model.requests.length }
})

await verifyAdditionalCharterPhases(import.meta.url)
