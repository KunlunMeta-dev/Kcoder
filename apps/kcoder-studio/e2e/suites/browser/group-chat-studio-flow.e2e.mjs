import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { closeRpcAndWait, initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createRoomFromWizard, createStudioGroup, expandConversationActivity, groupProviderScript, openMoreControls, readStudioGroupEvents, showRoomRecord, showRoomTab } from './group-chat-studio-fixture.mjs'

const ballotReason = 'owned ballot opinion'
const obsoleteBallotReason = 'obsolete owned opinion'
const correctionText = 'Preserve the recovery journal before any restore'
const finalText = '# Verified recovery plan\nRestore the checkpoint and then validate the journal.'
const memberThinking = 'Checking the recovery journal before drafting a proposal.'

function requestData(body) {
  return body.messages.flatMap(message => {
    const blocks = Array.isArray(message.content) ? message.content.map(block => block.text) : [message.content]
    return blocks.flatMap(text => {
      if (typeof text !== 'string') return []
      try { return [JSON.parse(text)] } catch { return [] }
    })
  })
}

function controlledResponses(gate, recordError, readMembers) {
  let bids = 0
  const ballots = new Map()
  const requestedReads = new Set()
  return ({ requestNumber, memberRequestNumber, body }) => {
    try {
      const data = requestData(body)
      const assignment = data.find(message => message?.kind === 'assignment')
      // The ordinary task the final plan is handed to: one agent, no group assignment.
      const transcript = JSON.stringify(body.messages ?? [])
      if (!assignment && transcript.includes('Restore from the checkpoint.')) {
        gate.taskPrompt = transcript
        return [{ delta: { role: 'assistant', content: 'Starting with the first step.' }, finishReason: 'stop' }]
      }
      assert.ok(memberRequestNumber <= 42, 'Bounded deterministic model fixture')
      assert.ok(assignment, 'Each Native member request exposes its typed assignment')
      const tools = new Set(body.tools.map(item => item.function.name))
      const decisions = data.filter(message => message?.kind === 'decision').map(item => item.decision.draft)
      let name, args, ready
      if (tools.has('SubmitProposal')) {
        assert.ok(data.some(item => item?.kind === 'workspace_baseline_changed'))
        assert.ok(tools.has('Read'), 'Workspace read is offered to a discussing member')
        if (!requestedReads.has(assignment.yourAlias)) {
          requestedReads.add(assignment.yourAlias)
          return [
            { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-workspace-read-${requestNumber}`, type: 'function',
              function: { name: 'Read', arguments: JSON.stringify({ file_path: 'README.md' }) } }] } },
            { finishReason: 'tool_calls' },
          ]
        }
        const reads = body.messages.filter(message => message.role === 'tool')
        assert.ok(JSON.stringify(reads).includes('Owned baseline change'), 'The actual workspace tool result reaches the member')
        readMembers.add(assignment.yourAlias)
        name = 'SubmitProposal'
        args = { title: 'Recovery proposal', summary: 'Keep a rollback path', markdown: 'Keep the journal before restore.', assumptions: [], risks: [] }
        ready = () => gate.completeProposals
      } else if (tools.has('SubmitReview')) {
        name = 'SubmitReview'
        args = { reviews: data.filter(item => item?.kind === 'proposal' && item.speaker !== assignment.yourAlias)
          .map(item => ({ proposal: item.label, strengths: ['Keeps rollback'] })) }
      } else if (tools.has('RequestFloor')) {
        const bid = ++bids
        if (bid === 1) {
          name = 'RequestFloor'
          args = { tag: 'add', importance: 3, reason: 'Explain the rollback path' }
        } else {
          name = 'PassTurn'
          args = {}
          if (bid > 2) ready = () => gate.advance
        }
      } else if (tools.has('PostMessage')) {
        // Let the original assignment exhaust its tool reminders. Hold the *new*
        // assignment so that the test can verify its retryOf and subsequent cancellation.
        if (!gate.speechRequest && !transcript.includes('The previous attempt did not submit an accepted result.')) {
          return [{ delta: { role: 'assistant', content: 'The phase tool was omitted' } }, { finishReason: 'stop' }]
        }
        if (!gate.speechRequest) {
          gate.speechRequest = requestNumber
          return [{ delta: { role: 'assistant', content: 'uncommitted speech' } }, { ready: () => false }]
        }
        name = 'PassTurn'
        args = {}
        ready = () => gate.advance
      } else if (tools.has('ProposeDecisions')) {
        name = 'ProposeDecisions'
        args = { decisions: [{ question: 'How should recovery work?', options: [{ label: 'Restore' }, { label: 'Replay' }] }] }
      } else if (tools.has('SubmitBallot')) {
        const revision = assignment.purpose.ballotRevision
        const number = ballots.get(revision) ?? 0
        ballots.set(revision, number + 1)
        assert.equal(decisions.length, 1)
        const [decision] = decisions
        const ranking = decision.options.map(option => option.optionId)
        if (number > 0) ranking.reverse()
        assert.ok(!JSON.stringify(body.messages).includes(ballotReason), 'Unrevealed ballots stay outside peer context')
        assert.ok(!JSON.stringify(body.messages).includes(obsoleteBallotReason), 'Voided ballots stay outside peer context')
        name = 'SubmitBallot'
        const reason = revision === 1 ? obsoleteBallotReason : ballotReason
        args = { votes: [{ decision: decision.decisionId, ranking, abstain: false, reason: `${reason} ${number + 1}` }] }
        if (number > 0) ready = revision === 1 ? () => false : () => gate.reveal
      } else if (tools.has('SubmitPlan')) {
        assert.equal(decisions.length, 1)
        name = 'SubmitPlan'
        args = { conclusion: 'Restore from the checkpoint.', actions: [{ step: 'Restore the checkpoint', verification: 'The journal validates' }], markdown: '# Recovery steps\nRestore the checkpoint.', decisionCoverage: [{ decision: decisions[0].decisionId, section: 'Recovery steps' }] }
      } else if (tools.has('SubmitAudit')) {
        name = 'SubmitAudit'
        args = { faithful: false, issues: [{ problem: 'The journal validation step is missing from the draft.' }] }
      } else {
        throw new Error('Unexpected Native group assignment')
      }
      return [
        ...(name === 'SubmitProposal' ? [{ delta: { role: 'assistant', reasoning_content: `${memberThinking}\n` } }] : []),
        { ready, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-group-${requestNumber}`, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] } },
        { finishReason: 'tool_calls' },
      ]
    } catch (error) {
      recordError(error.message)
      return [{ delta: { role: 'assistant', content: 'Fixture rejected the request' }, finishReason: 'stop' }]
    }
  }
}

async function openMemberProcess(room, call) {
  await showRoomTab(room, 'meeting')
  await openMoreControls(room)
  await room.getByTestId(`group-member-process-${call.memberId}`).click()
  const dialog = room.getByTestId('group-member-conversation')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('combobox').selectOption(call.callId)
  return dialog
}

async function seeMemberThinking(message) {
  await expandConversationActivity(message)
  const thinking = message.getByTestId('assistant-thinking-toggle')
  await expect(thinking).toBeVisible({ timeout: 10000 })
  if (await thinking.getAttribute('aria-expanded') === 'false') await thinking.click()
  await expect(message.getByTestId('assistant-thinking-content')).toContainText(memberThinking)
}

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-flow',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron and Native execution with deterministic local group model responses',
}, async context => {
  const gate = { advance: false, reveal: false, speechRequest: null, completeProposals: false }
  const errors = []
  const readMembers = new Set()
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(controlledResponses(gate, error => errors.push(error), readMembers))
  // This finite-budget fixture reports complete synthetic usage. Missing usage is charged
  // conservatively by Native and exercises admission failure instead of this manual flow.
  const usage = { prompt_tokens: 256, completion_tokens: 128, total_tokens: 384 }
  const model = await startApprovalModelFixture(context, { responseSteps: script.steps, usage })
  context.addCleanup('record deterministic group fixture outcomes', () => context.writeArtifactJsonInternal('group-model-observation.json', {
    calls: model.requests.length, outcomes: model.requestOutcomes, errors, workspaceReadMembers: [...readMembers],
    syntheticProviderUsage: usage,
  }))
  const { binarySha256, page, workbench, topic, workspace } = await createStudioGroup(context, model, {
    topic: 'Studio recovery deliberation', groupSettings: { quiet_countdown_secs: 2, bid_window_secs: 60, speak_timeout_secs: 120 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const origin = new URL(page.url()).origin
  async function openObserver(label, process = false) {
    const connection = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, label)
    const initialized = await initializeRpc(connection, label, { integrationScopeV1: true, groupChatSetupV1: true,
      ...(process ? { groupChatRuntimeV1: true, groupChatCallProcessV1: true } : {}) })
    assert.equal(initialized.capabilities.experimental.groupChatCallProcessV1 === true, process)
    return connection
  }
  let observer = await openObserver('group-read-observer')
  let observerLabel = 'group-read-observer'
  const read = afterSequence => observer.request('group/read', { roomId, afterSequence, limit: 16 })

  // Verify cold end-and-delete independently of the conversation handoff below.
  const deleteTopic = 'Delete an unstarted room'
  await createRoomFromWizard({ page, workbench }, { topic: deleteTopic })
  const deletedRoomId = await room.getAttribute('data-room-id')
  assert.ok(deletedRoomId && deletedRoomId !== roomId)
  await expect(room).toHaveAttribute('data-phase', 'configuring')
  await openMoreControls(room)
  const endAndDelete = /^(End and delete permanently|结束并永久删除)$/
  await room.getByRole('button', { name: endAndDelete }).click()
  const openRoomDeleteDialog = page.getByTestId('group-chat-delete-room')
  await expect(openRoomDeleteDialog.getByText(deleteTopic, { exact: false })).toBeVisible()
  const callsBeforeDelete = model.requests.length
  await openRoomDeleteDialog.getByRole('button', { name: endAndDelete }).click()
  await expect(openRoomDeleteDialog).toBeHidden()
  await expect(workbench.getByRole('button', { name: deleteTopic, exact: true })).toHaveCount(0)
  await assert.rejects(observer.request('group/read', { roomId: deletedRoomId, limit: 1 }), /GROUP_CHAT_ROOM_UNAVAILABLE/)
  assert.equal((await read(0)).room.phase, 'configuring')
  assert.equal(model.requests.length, callsBeforeDelete)
  await context.writeArtifactJsonInternal('group-open-room-deletion.json', {
    endedAndDeleted: true, originalRoomUnchanged: true, newModelCalls: 0,
  })
  await workbench.getByRole('button', { name: topic, exact: true }).click()
  await expect(room).toHaveAttribute('data-room-id', roomId)

  context.addCleanup('record last authoritative room state', async () => {
    const latest = await observer.request('group/read', { roomId, limit: 1 }, 2000).catch(() => null)
    if (latest) await context.writeArtifactJsonInternal('group-room-observation.json', {
      phase: latest.room.phase, paused: latest.room.paused ?? null, sequence: latest.room.lastSequence,
      decisions: latest.room.decisions.map(item => ({ state: item.state, revision: item.draft.optionRevision })),
    })
  })
  const events = async predicate => {
    let cursor = 0
    for (let pageIndex = 0; pageIndex < 32; pageIndex++) {
      const chunk = await read(cursor)
      const found = chunk.events.find(predicate)
      if (found) return found
      if (chunk.nextAfterSequence >= chunk.observedThrough) return null
      cursor = chunk.nextAfterSequence
    }
    throw new Error('Owned room evidence exceeded the page budget')
  }

  const readme = join(workspace, 'README.md')
  const originalReadme = await readFile(readme)
  const initialBaseline = (await read(0)).room.baseline
  await writeFile(readme, Buffer.concat([originalReadme, Buffer.from('\nOwned baseline change\n')]))
  await startConfiguredMeeting(room, { manual: true })

  // The read-only observer never attaches to the actor. Leave its only Studio
  // view for longer than the Native detach grace, then let the proposals finish.
  await waitFor(() => readMembers.size > 0, 20000, 'Native members ready to submit proposals')
  const activeRoom = (await read(0)).room
  const workingMember = activeRoom.members.find(member => readMembers.has(member.profile.alias)).profile.memberId
  const workingCall = (await events(event => event.kind === 'CallStarted' &&
    event.payload.memberId === workingMember && event.payload.purpose.type === 'proposal'))?.payload
  assert.ok(workingCall)
  await assert.rejects(observer.request('group/call/process.read', { roomId, callId: workingCall.callId }), /GROUP_CHAT_DISABLED/)
  const liveProcess = await openMemberProcess(room, workingCall)
  const liveProposal = liveProcess.locator(`[data-message-id="${workingCall.callId}"]`)
  await seeMemberThinking(liveProposal)
  await expect(liveProposal.getByText('Keep the journal before restore.', { exact: true })).toHaveCount(0)
  const workspaceTool = liveProposal.locator('[data-tool-detail-toggle]').first()
  await expect(workspaceTool).toBeVisible()
  if (await workspaceTool.getAttribute('aria-expanded') === 'false') await workspaceTool.click()
  await expect(liveProposal.getByText('Owned baseline change', { exact: false })).toBeVisible()
  await liveProcess.getByRole('button', { name: /^(Back to the meeting|返回会议)$/ }).click()
  await page.getByTestId('settings-button').click()
  await page.getByTestId('settings-menu-button').click()
  await expect(workbench).toBeHidden()
  const leftAt = Date.now()
  await waitFor(() => Date.now() - leftAt > 31_000, 35_000, 'leave the room beyond the detach grace')
  const background = (await read(0)).room
  assert.equal(background.paused ?? null, null, 'Leaving the room must keep the original actor attached')
  assert.equal(background.phase, 'proposing')
  gate.completeProposals = true
  await expect.poll(async () => (await read(0)).room.phase, { timeout: 30000 }).toBe('discussing')
  await expect(workbench).toBeHidden()
  await context.writeArtifactJson('group-background-progress.json', {
    backgroundMs: Date.now() - leftAt, nativeDetachGraceMs: 30_000,
    progressedFrom: background.phase, progressedTo: 'discussing', studioViewHidden: true,
  })
  await page.getByTestId('settings-back-button').click()
  await page.getByTestId('group-chat-button').click()

  try {
    await expect(room).toHaveAttribute('data-phase', 'discussing', { timeout: 30000 })
  } catch (failure) {
    const native = (await read(0)).room
    await context.writeArtifactJsonInternal('group-phase-failure.json', {
      nativePhase: native.phase, nativeSequence: native.lastSequence,
      nativePause: native.paused ?? null,
      visiblePhase: await room.getAttribute('data-phase'),
      scopeChanges: await workbench.getAttribute('data-scope-changes'),
      roomText: await room.innerText({ timeout: 2000 }).catch(() => 'unavailable'),
    })
    await page.screenshot({ path: context.pathInArtifacts('group-phase-failure.png') })
    throw failure
  }
  const change = await events(event => event.kind === 'BaselineChanged')
  const firstProposal = await events(event => event.kind === 'CallStarted' && event.payload.purpose.type === 'proposal')
  assert.ok(change && firstProposal && change.sequence < firstProposal.sequence)
  assert.deepEqual(change.payload.previous, initialBaseline)
  assert.match(change.payload.current.dirtyDiffSha256, /^[0-9a-f]{64}$/)

  // Explicit redirection uses the same composer as ordinary chat.
  const correction = room.getByTestId('group-chat-correction')
  await correction.getByRole('textbox').click({ button: 'right' })
  await page.getByTestId('group-redirect-option').click()
  const correctionBox = correction.getByRole('textbox')
  await expect(correctionBox).toHaveAccessibleName(/^(Correct the room|纠正群聊)$/)
  await expect(correctionBox).toBeEnabled({ timeout: 20000 })
  await waitFor(() => gate.speechRequest, 20000, 'the held Native speaking call')
  const speaker = (await read(0)).room.floor.holder
  assert.ok(speaker)
  const firstSpeech = await events(event => event.kind === 'CallSettled' &&
    event.payload.purpose.type === 'speak' && event.payload.outcome === 'no_submission')
  assert.equal(firstSpeech?.payload.responseEffect, 'not_counted')
  const speechRetry = await events(event => event.kind === 'CallStarted' && event.payload.retryOf === firstSpeech.payload.callId)
  assert.deepEqual(speechRetry?.payload.purpose, firstSpeech.payload.purpose)

  await correctionBox.fill(correctionText)
  await correction.getByRole('button', { name: /^(Send correction|发送纠正)$/ }).click()
  await expect(correctionBox).toHaveValue('', { timeout: 15000 })
  const corrections = room.getByTestId('group-chat-corrections')
  await showRoomRecord(room)
  await expect(corrections.getByText(correctionText, { exact: true })).toBeVisible()
  // The feed and the record share the meeting tab.
  await showRoomTab(room, 'meeting')
  await expect(room.getByRole('log').getByText(correctionText, { exact: true })).toBeVisible()
  const corrected = await events(event => event.kind === 'CharterUpdated' &&
    event.payload.revised.charter.corrections?.includes(correctionText))
  assert.ok(corrected)
  assert.deepEqual(corrected.payload.revised.charter.corrections, [correctionText])
  assert.equal(corrected.payload.from, 'discussing')
  assert.equal(corrected.payload.discussion, undefined)
  // The correction releases the speaker's floor and cancels the speech written under the old charter.
  assert.deepEqual(corrected.payload.releasedFloor, speaker.token)
  await waitFor(() => model.requestOutcomes.find(item => item.requestNumber === gate.speechRequest)?.aborted, 10000, 'original speaking request cancellation')
  const cancelledSpeech = await events(event => event.kind === 'CallSettled' && event.payload.callId === speechRetry.payload.callId)
  assert.equal(cancelledSpeech?.payload.outcome, 'cancelled')
  assert.ok(cancelledSpeech.sequence > corrected.sequence)

  await room.getByRole('button', { name: /^(Pause|暂停)$/ }).click()
  await expect(room.getByRole('button', { name: /^(Resume|继续)$/ })).toBeVisible()
  const previousBudget = (await read(0)).room.budget
  await openMoreControls(room)
  await room.getByRole('button', { name: /^(Extend budget|追加预算)$/ }).click()
  const extension = room.getByRole('form', { name: /^(Extend budget|追加预算)$/ })
  await extension.getByRole('spinbutton', { name: /^(Additional tokens|追加 Token)$/ }).fill('50000')
  await extension.getByRole('spinbutton', { name: /^(Additional discussion messages|追加讨论消息数)$/ }).fill('3')
  await extension.getByRole('button', { name: /^(Confirm extension|确认追加)$/ }).click()
  await waitFor(async () => {
    const latest = await read(0)
    return latest.room.budget.totalTokens === previousBudget.totalTokens + 50000 &&
      latest.room.budget.discussionMessages === previousBudget.discussionMessages + 3 &&
      latest.room.paused === 'user'
  }, 10000, 'the original paused room’s confirmed budget extension')
  const budgetReceipt = await events(event => event.kind === 'BudgetExtended' && event.payload.reason === 'user_extended')
  assert.equal(budgetReceipt?.payload.budget.totalTokens, previousBudget.totalTokens + 50000)
  assert.equal(budgetReceipt.payload.budget.discussionMessages, previousBudget.discussionMessages + 3)
  await expect(room.getByRole('button', { name: /^(Resume|继续)$/ })).toBeEnabled({ timeout: 15000 })
  await closeRpcAndWait(observer, observerLabel)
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
    await context.writeArtifactJsonInternal('paused-room-reopen-observation.json', route)
    throw error
  }
  observerLabel = 'group-read-observer-reopened'
  observer = await openObserver(observerLabel, true)
  const reopened = (await read(0)).room
  await context.writeArtifactJsonInternal('paused-room-native-observation.json', {
    phase: reopened.phase, paused: reopened.paused ?? null, sequence: reopened.lastSequence,
    originalRoom: reopened.roomId === roomId,
  })
  assert.equal(reopened.roomId, roomId)
  assert.equal(reopened.paused, 'user')
  assert.deepEqual(reopened.budget, budgetReceipt.payload.budget)
  await expect(room.getByRole('button', { name: /^(Resume|继续)$/ })).toBeVisible({ timeout: 15000 })
  assert.deepEqual(reopened.charter.corrections, [correctionText])
  const savedProcess = await openMemberProcess(room, workingCall)
  const savedProposal = savedProcess.locator(`[data-message-id="${workingCall.callId}"]`)
  await seeMemberThinking(savedProposal)
  await expect(savedProposal.getByText('Keep the journal before restore.', { exact: true })).toBeVisible()
  await savedProcess.getByRole('button', { name: /^(Back to the meeting|返回会议)$/ }).click()
  const interrupted = await openMemberProcess(room, speechRetry.payload)
  const interruptedReply = interrupted.locator(`[data-message-id="${speechRetry.payload.callId}"]`)
  await expandConversationActivity(interruptedReply)
  await expect(interruptedReply.getByText('uncommitted speech', { exact: true })).toBeVisible()
  await expect(interruptedReply.getByTestId('turn-process-status')).toHaveText(/^(Interrupted|已中断)$/)
  await interrupted.getByRole('button', { name: /^(Back to the meeting|返回会议)$/ }).click()
  // The record lists the durable correction and links it to its row in the chat feed.
  await showRoomRecord(room)
  await expect(corrections.getByText(correctionText, { exact: true })).toBeVisible()
  await corrections.getByRole('button', { name: correctionText, exact: true }).click()
  await expect(room.getByRole('log').locator('[data-focused]')).toContainText(correctionText)
  await showRoomTab(room, 'meeting')
  await room.getByRole('button', { name: /^(Resume|继续)$/ }).click()
  await expect(room.getByRole('button', { name: /^(Pause|暂停)$/ })).toBeVisible()
  await writeFile(readme, originalReadme)
  await openMoreControls(room)
  await room.getByRole('button', { name: /^(Next step|下一步)$/ }).click()
  try {
    await expect(room).toHaveAttribute('data-phase', 'listing_decisions')
  } catch (failure) {
    const native = (await read(0)).room
    await context.writeArtifactJsonInternal('group-advance-failure.json', {
      nativePhase: native.phase, nativeSequence: native.lastSequence,
      nativePause: native.paused ?? null,
      visiblePhase: await room.getAttribute('data-phase'),
      roomText: await room.innerText({ timeout: 2000 }).catch(() => 'unavailable'),
    })
    await page.screenshot({ path: context.pathInArtifacts('group-advance-failure.png') })
    throw failure
  }
  gate.advance = true

  await showRoomRecord(room)
  const decision = room.getByTestId('group-chat-decisions')
  await expect(decision.getByRole('heading', { name: 'How should recovery work?' })).toBeVisible({ timeout: 30000 })
  await decision.getByRole('button', { name: /^(Edit decision|编辑决策|Edit and void voting round|修改并作废本轮投票)$/ }).click()
  await decision.getByRole('textbox', { name: /^(Decision question|决策问题)$/ }).fill('Which recovery option should we use?')
  await decision.getByRole('button', { name: /^(Add option|添加选项)$/ }).click()
  await decision.getByRole('textbox', { name: /^(Option 3 label|选项 3 标题)$/ }).fill('Staged recovery')
  await decision.getByRole('button', { name: /^(Save decision|保存决策|Save and void voting round|保存并作废本轮投票)$/ }).click()
  await expect(decision.getByRole('heading', { name: 'Which recovery option should we use?' })).toBeVisible()
  const confirmDecisions = decision.getByRole('button', { name: /^(Confirm decisions|确认决策项)$/ })
  if (!(await read(0)).room.policy.automaticWorkflow) await confirmDecisions.click()
  await expect(room).toHaveAttribute('data-phase', 'voting')
  await waitFor(async () => !!await events(event => event.kind === 'CallSettled' && event.payload.submission?.type === 'ballots_sealed'), 10000, 'a sealed vote with the peer still gated')
  const sealed = await events(event => event.kind === 'CallSettled' && event.payload.submission?.type === 'ballots_sealed')
  const sealedProcess = await observer.request('group/call/process.read', { roomId, callId: sealed.payload.callId })
  assert.deepEqual(sealedProcess, { roomId, callId: sealed.payload.callId, available: false, entries: [], nextOffset: 0, hasMore: false })
  await context.writeArtifactJson('group-member-process.json', {
    liveMemberProcess: true, persistedAfterRefresh: true, interruptedProcessReplayed: true, ballotProcessWithheld: true,
  })
  assert.equal(await events(event => JSON.stringify(event).includes(obsoleteBallotReason)), null)
  const revealedReasons = decision.locator('summary').filter({ hasText: /Revealed ballot reasons|已揭晓的投票理由/ })
  await expect(decision.getByRole('heading', { name: 'Which recovery option should we use?' })).toBeVisible()
  await expect(revealedReasons).toHaveCount(0)
  await expect(workbench.getByText(obsoleteBallotReason, { exact: false })).toHaveCount(0)
  await decision.getByRole('button', { name: /^(Edit and void voting round|修改并作废本轮投票)$/ }).click()
  await decision.getByRole('textbox', { name: /^(Decision question|决策问题)$/ }).fill('Which recovery option should we use after review?')
  await decision.getByRole('button', { name: /^(Save and void voting round|保存并作废本轮投票)$/ }).click()
  await waitFor(async () => !!await events(event => event.kind === 'PhaseChanged' && event.payload.from === 'voting' && event.payload.snapshot.phase === 'listing_decisions'), 10000, 'edited ballot returns to decision listing')
  assert.ok(await events(event => event.kind === 'VotingVoided' && event.payload.ballotRevision === 1 && event.payload.reason === 'decision_edited'))
  assert.ok(await events(event => event.kind === 'CallSettled' && event.payload.purpose.type === 'ballot' &&
    event.payload.purpose.ballotRevision === 1 && event.payload.cancelReason === 'step_abandoned'))
  if (!(await read(0)).room.policy.automaticWorkflow) await confirmDecisions.click()
  await expect(room).toHaveAttribute('data-phase', 'voting')
  await waitFor(async () => !!await events(event => event.kind === 'CallSettled' && event.payload.purpose.type === 'ballot' &&
    event.payload.purpose.ballotRevision === 2 && event.payload.submission?.type === 'ballots_sealed'), 10000, 'a sealed vote from the new revision')
  assert.equal(await events(event => JSON.stringify(event).includes(ballotReason)), null)
  await expect(workbench.getByText(ballotReason, { exact: false })).toHaveCount(0)
  gate.reveal = true
  await expect(room).toHaveAttribute('data-phase', 'user_resolving', { timeout: 20000 })
  await expect(decision.getByText(/No suggested choice|暂无建议选项/)).toBeVisible()
  await revealedReasons.focus()
  await expect(revealedReasons).toBeFocused()
  await revealedReasons.press('Enter')
  await expect(decision.getByText(`${ballotReason} 2`, { exact: true })).toBeVisible()
  assert.equal(await events(event => JSON.stringify(event).includes(obsoleteBallotReason)), null)
  await expect(workbench.getByText(obsoleteBallotReason, { exact: false })).toHaveCount(0)
  await decision.getByRole('combobox').selectOption({ label: 'Restore' })
  await decision.getByRole('textbox', { name: /^(Reason for resolution|裁决理由)$/ }).fill('Preserve the tested rollback path')
  await decision.getByRole('button', { name: /^(Resolve decision|裁决)$/ }).click()

  const plan = room.getByTestId('group-chat-plan')
  try {
    await expect(room).toHaveAttribute('data-phase', 'awaiting_final', { timeout: 30000 })
  } catch (failure) {
    try {
      const diagnostic = await openObserver('group-finalization-deadline-observer')
      const { room: current } = await diagnostic.request('group/read', { roomId, limit: 1 })
      const rows = await readStudioGroupEvents(diagnostic, roomId)
      await context.writeArtifactJsonInternal('group-finalization-deadline.json', {
        originalDeadlineMs: 30000, sampledAfterMissedDeadline: true,
        phase: current.phase, paused: current.paused ?? null, sampledRoomSequence: current.lastSequence,
        phaseGeneration: current.phaseGeneration, charterRevision: current.charterRevision,
        budget: current.budget, usage: current.usage,
        members: current.members.map(member => ({ memberId: member.profile.memberId,
          role: member.profile.role, status: member.status, missedResponses: member.missedResponses })),
        plan: current.plan ? { version: current.plan.version, audits: current.plan.audits } : null,
        recent: rows.slice(-24).map(row => 'kind' in row ? {
          kind: row.kind, sequence: row.sequence, atMs: row.atMs,
          purpose: row.payload?.purpose, snapshot: row.payload?.snapshot,
          outcome: row.payload?.outcome, responseEffect: row.payload?.responseEffect,
          cancelReason: row.payload?.cancelReason, providerFailure: row.payload?.providerFailure,
          submission: row.payload?.submission?.type,
        } : { withheld: true, sequence: row.sequence }),
      })
      await page.screenshot({ path: context.pathInArtifacts('group-finalization-deadline.png'), timeout: 5000 })
    } catch (diagnosticFailure) {
      console.error(context.redactText(`Finalization diagnostics failed: ${diagnosticFailure.message}`))
    }
    throw failure
  }
  await expect(plan.getByRole('status').filter({ hasText: /workspace baseline changed|工作区基线已变化/ })).toBeVisible()
  await plan.locator('summary').filter({ hasText: /^(Workspace baseline|工作区基线)$/ }).click()
  await expect(plan.getByText(initialBaseline.head, { exact: true })).toBeVisible()
  await plan.getByRole('button', { name: /^(Edit plan|编辑方案)$/ }).click()
  await plan.getByRole('textbox', { name: /^(Plan Markdown|方案 Markdown)$/ }).fill(finalText)
  await plan.getByRole('button', { name: /^(Finalize plan|定稿)$/ }).click()
  await expect(room).toHaveAttribute('data-phase', 'finalized')
  await expect(room.getByTestId('group-chat-final-body')).toContainText('Restore the checkpoint and then validate the journal.')
  assert.ok(await events(event => event.kind === 'PlanFinalized' && event.payload.editedByUserAfterAudit && event.payload.baselineChanged))
  const reverted = await events(event => event.kind === 'BaselineChanged' && event.sequence > change.sequence)
  assert.deepEqual(reverted?.payload.current, initialBaseline)
  await closeRpcAndWait(observer, observerLabel)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await workbench.getByRole('button', { name: topic, exact: true }).click()
  await expect(room).toHaveAttribute('data-phase', 'finalized')
  await showRoomRecord(room)
  await expect(room.getByTestId('group-chat-final-body')).toContainText('Restore the checkpoint and then validate the journal.')
  const finalRecord = room.getByTestId('group-chat-final-record')
  const actionsToggle = finalRecord.locator('summary')
  await actionsToggle.press('Enter')
  await expect(finalRecord.getByRole('listitem').filter({ hasText: 'Restore the checkpoint' })).toContainText('The journal validates')

  await page.screenshot({ path: context.pathInArtifacts('group-r5-final-plan.png') })
  await showRoomTab(room, 'meeting')
  await page.screenshot({ path: context.pathInArtifacts('group-r5-chat.png') })
  await context.writeArtifactJsonInternal('group-r5-layout.json', await room.evaluate(element => {
    const messages = element.querySelector('[data-testid="group-chat-messages"]')
    return { messageFeedVisible: !!messages && messages.getBoundingClientRect().height > 0,
      timestampCount: messages?.querySelectorAll('time').length ?? 0,
      imageAvatarCount: messages?.querySelectorAll('img').length ?? 0,
      // The offline model is named group-fixture, so fallback avatars are valid;
      // this evidence does not claim that a live model or its brand was tested.
      modelBrandScope: 'offline group-fixture',
      roomWidth: Math.round(element.getBoundingClientRect().width),
      messageBackground: messages ? getComputedStyle(messages).backgroundColor : null }
  }))
  for (const [locale, heading] of [['en', /finalized/i], ['zh-CN', /定稿/]]) {
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.getByTestId('settings-button').click()
    await page.getByTestId('settings-menu-button').click()
    const settings = page.getByTestId('studio-settings-page')
    await expect(settings).toBeVisible({ timeout: 15000 })
    await settings.getByTestId('settings-nav-general').click()
    const language = settings.getByTestId(`general-language-${locale}-button`)
    await language.click()
    await expect(language).toHaveAttribute('aria-pressed', 'true')
    await expect(language).toBeEnabled()
    await settings.getByTestId('settings-back-button').click()
    await page.getByTestId('group-chat-button').click()
    await page.setViewportSize({ width: 430, height: 840 })
    await expect(workbench).toHaveAttribute('lang', locale, { timeout: 15000 })
    // A breakpoint change keeps the active meeting and its record mounted.
    // Use the narrow layout's back controls before focusing the room list.
    await expect(room).toHaveAttribute('data-phase', 'finalized')
    const closeRecord = room.getByTestId('group-chat-record-back')
    if (await closeRecord.isVisible()) await closeRecord.click()
    await room.locator('.group-room-back').click()
    const roomButton = workbench.getByRole('button', { name: topic, exact: true })
    await roomButton.focus()
    await expect(roomButton).toBeFocused()
    await roomButton.press('Enter')
    await expect(room).toHaveAttribute('data-phase', 'finalized', { timeout: 15000 })
    await showRoomRecord(room)
    await expect(finalRecord.locator('#group-plan-heading')).toContainText(heading)
    await expect.poll(() => finalRecord.ariaSnapshot()).toMatch(heading)
    assert.equal(await workbench.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true)
  }
  // Hand the final plan to one ordinary agent task: a new conversation receives the
  // conclusion and verifiable steps, and the room records the link once.
  const handoff = room.getByTestId('group-chat-plan-handoff')
  await expect(handoff).toBeVisible()
  const handoffStarted = Date.now()
  await handoff.getByTestId('group-chat-plan-handoff-start').click()
  try {
    await expect.poll(() => gate.taskPrompt ?? '', { timeout: 60000 }).toContain('The journal validates')
    await expect(page.getByTestId('message-assistant').filter({ hasText: 'Starting with the first step.' }).last())
      .toBeVisible({ timeout: Math.max(1, 60000 - (Date.now() - handoffStarted)) })
  } catch (failure) {
    await context.writeArtifactJson('group-handoff-failure.json', {
      phase: 'ordinary-task-first-request', providerRequests: model.requests.length,
      pendingHandoffs: await page.evaluate(() => Object.keys(localStorage)
        .filter(key => key.startsWith('kcoder.groupPlanTask.v1:')).map(key => {
          try { const value = JSON.parse(localStorage.getItem(key)); return {
            hasRequestId: typeof value.clientRequestId === 'string',
            hasThreadId: typeof value.threadId === 'string', planVersion: value.planVersion,
          } } catch { return { invalid: true } }
        })),
      pageText: await page.locator('body').innerText({ timeout: 2000 }).catch(() => 'unavailable'),
    })
    await page.screenshot({ path: context.pathInArtifacts('group-handoff-failure.png'), timeout: 5000 })
    throw failure
  }
  // The narrow ordinary-task shell has no desktop sidebar. Return through normal
  // history instead of looking for a desktop-only navigation control at this width.
  await page.goBack({ waitUntil: 'domcontentloaded' })
  await expect(workbench).toBeVisible({ timeout: 15000 })
  await workbench.getByRole('button', { name: topic, exact: true }).click()
  await expect(room).toHaveAttribute('data-phase', 'finalized', { timeout: 15000 })
  await showRoomRecord(room)
  await expect(room.getByTestId('group-chat-plan-handoff').getByRole('list')).toBeVisible()
  // The pre-reload observer was closed before visual restoration checks. Read
  // the durable conversion through a fresh authenticated peer after handoff.
  observerLabel = 'group-read-observer-after-handoff'
  observer = await openObserver(observerLabel)
  assert.equal((await read(0)).room.plan.conclusion, 'Restore from the checkpoint.')
  assert.ok(await events(event => event.kind === 'PlanConverted' && event.payload.planVersion > 0))
  const deleter = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'group-delete-observer')
  const deletionInit = await initializeRpc(deleter, 'group-delete-owner', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true, groupChatListV1: true, groupChatDeleteV1: true,
  })
  assert.equal(deletionInit.capabilities.experimental.groupChatDeleteV1, true)
  const terminal = (await deleter.request('group/read', { roomId, limit: 1 })).room
  assert.equal(terminal.phase, 'finalized')
  const peer = (await deleter.request('group/create', {
    clientRequestId: 'owned-peer-before-terminal-deletion',
    draft: {
      charter: { topic: 'Keep this other room', goal: 'Verify peer isolation' },
      members: ['Peer architect', 'Peer reviewer'].map(displayName => ({
        displayName, provider: 'fixture', model: 'group-fixture', workMode: 'kcoder',
      })),
      author: 0, language: 'en', budget: { totalTokens: 200000, discussionMessages: 15 },
    },
  })).room
  assert.notEqual(peer.roomId, roomId)
  const deletion = { roomId, expectedSequence: terminal.lastSequence, confirmed: true }
  await assert.rejects(deleter.request('group/delete', { ...deletion, confirmed: false }), /GROUP_CHAT_DELETE_CONFIRMATION_REQUIRED/)
  await assert.rejects(deleter.request('group/delete', { ...deletion, expectedSequence: terminal.lastSequence - 1 }), /GROUP_CHAT_STALE/)
  assert.equal((await deleter.request('group/read', { roomId, limit: 1 })).room.phase, 'finalized')
  await showRoomTab(room, 'meeting')
  await openMoreControls(room)
  await room.getByRole('button', { name: /^(Delete room|删除群聊)$/ }).click()
  const deleteDialog = page.getByTestId('group-chat-delete-room')
  await expect(deleteDialog.getByText(topic, { exact: false })).toBeVisible()
  await deleteDialog.getByRole('button', { name: /^(Delete permanently|永久删除)$/ }).click()
  await expect(deleteDialog).toBeHidden()
  await expect(workbench.getByRole('button', { name: topic, exact: true })).toHaveCount(0)
  const replay = await deleter.request('group/delete', deletion)
  assert.equal(replay.roomId, roomId)
  assert.match(replay.deletionReceiptSha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(await deleter.request('group/delete', deletion), replay)
  await assert.rejects(deleter.request('group/read', { roomId, limit: 1 }), /GROUP_CHAT_ROOM_UNAVAILABLE/)
  const listed = await deleter.request('group/list', {})
  assert.deepEqual(listed.rooms.map(item => item.roomId), [peer.roomId])
  assert.equal(listed.unavailable, 0)
  assert.deepEqual((await deleter.request('group/read', { roomId: peer.roomId, limit: 1 })).room, peer)
  assert.deepEqual(errors, [])
  assert.equal(readMembers.size, 2)
  return { binarySha256, actualElectron: true, correctionInterruptedSpeech: true, correctionReopened: true, scopedReconnect: true, extendedPausedBudget: true,
    sealedBallots: true, oldRoundVoided: true, reconfirmedRevision: true, tiedTally: true, finalizedAndReopened: true, keyboardAndLocales: true,
    narrowAccessibilityTree: true, pausedBudgetExtensionReopened: true, liveMemberProcess: true,
    memberProcessReplayed: true, interruptedProcessReplayed: true, ballotProcessWithheld: true,
    budgetReceiptSequence: budgetReceipt.sequence, phaseBaselineObserved: true, baselineReversionRecorded: true, originalFloorRetry: true, terminalRoomDeleted: true,
    deletionReceiptReplayed: true, deletionPeerUnchanged: true, openRoomEndedAndDeleted: true, advancedDiagnosticsKeyboard: true, advancedDiagnosticsPrivateBallots: true,
    membersWithSuccessfulWorkspaceRead: readMembers.size, offlineProviderCalls: model.requests.length }
})
