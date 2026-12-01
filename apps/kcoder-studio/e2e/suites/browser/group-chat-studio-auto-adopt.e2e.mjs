import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { closeRpcAndWait, initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { observePlanTaskReceipt } from '../../harness/group-rpc-observation.mjs'
import { startConfiguredMeeting, createStudioGroupViaRpc, groupProviderScript, groupTextWork, recorderText, selectStudioGroupRoom, showRoomRecord, showRoomTab } from './group-chat-studio-fixture.mjs'
import { verifyArbiterRecovery, verifyArbitrationModes } from './group-chat-studio-arbitration-modes.mjs'
import { verifyConvergenceLimits, verifyUnlimitedHostConvergence } from './group-chat-studio-convergence.mjs'

const question = 'Which rollout should ship first?'
const planText = 'Ship the staged rollout behind the existing flag.'
const consultQuestion = 'Which rollback risk worries you most?'

function requestData(body) {
  return body.messages.flatMap(message => {
    const blocks = Array.isArray(message.content) ? message.content.map(block => block.text) : [message.content]
    return blocks.flatMap(text => {
      if (typeof text !== 'string') return []
      try { return [JSON.parse(text)] } catch { return [] }
    })
  })
}

function hostedResponses(gate, observed, recordError) {
  return ({ requestNumber, memberRequestNumber, body }) => {
    try {
      assert.ok(memberRequestNumber <= 24, 'Bounded deterministic model fixture')
      const data = requestData(body)
      const assignment = data.find(message => message?.kind === 'assignment')
      if (!assignment) {
        // A finalized plan starts one ordinary task through the normal runtime.
        const prompt = JSON.stringify(body.messages ?? [])
        assert.ok(prompt.includes(planText))
        assert.ok(prompt.includes('Stage the rollout.'))
        assert.ok(prompt.includes('Deploy to staging'))
        assert.ok(prompt.includes('Health checks pass'))
        observed.taskRequests++
        assert.equal(observed.taskRequests, 1, 'The handoff must not replay ordinary task inference')
        return [{ delta: { role: 'assistant', content: 'Owned rollout task: starting with staging health checks.' }, finishReason: 'stop' }]
      }
      assert.ok(assignment, 'Each Native member request exposes its typed assignment')
      const tools = new Set(body.tools.map(item => item.function.name))
      const decisions = data.filter(message => message?.kind === 'decision').map(item => item.decision.draft)
      let name, args, ready
      if (tools.has('SubmitProposal')) {
        name = 'SubmitProposal'
        args = { title: 'Staged rollout', summary: 'Ship behind a flag', markdown: 'Roll out in stages.', assumptions: [], risks: [] }
      } else if (tools.has('SubmitReview')) {
        name = 'SubmitReview'
        args = { reviews: data.filter(item => item?.kind === 'proposal' && item.speaker !== assignment.yourAlias)
          .map(item => ({ proposal: item.label, strengths: ['Keeps a rollback path'] })) }
      } else if (tools.has('RequestFloor')) {
        // Every member passes, so the quiet countdown closes the discussion on its own.
        name = 'PassTurn'
        args = {}
      } else if (tools.has('ProposeDecisions')) {
        observed.lister.push(assignment.yourAlias)
        name = 'ProposeDecisions'
        args = { decisions: [{ question, options: [{ label: 'Staged' }, { label: 'Immediate' }] }] }
      } else if (tools.has('SubmitBallot')) {
        assert.equal(decisions.length, 1)
        const [decision] = decisions
        observed.voters.push(assignment.yourAlias)
        name = 'SubmitBallot'
        // Identical rankings give the tally a single suggestion the host can adopt.
        args = { votes: [{ decision: decision.decisionId, ranking: decision.options.map(option => option.optionId),
          abstain: false, reason: 'A staged rollout keeps a rollback path' }] }
        ready = () => gate.ballots
      } else if (tools.has('SubmitPlan')) {
        assert.equal(decisions.length, 1)
        observed.drafter.push(assignment.yourAlias)
        name = 'SubmitPlan'
        args = { conclusion: 'Stage the rollout.', actions: [{ step: 'Deploy to staging', verification: 'Health checks pass' }, { step: 'Promote to production', verification: 'Error rate stays flat' }], markdown: `# Rollout\n${planText}`, decisionCoverage: [{ decision: decisions[0].decisionId, section: 'Rollout' }] }
      } else if (tools.has('SubmitAudit')) {
        name = 'SubmitAudit'
        args = { faithful: true, issues: [] }
      } else {
        throw new Error('Unexpected Native group assignment')
      }
      return [
        { ready, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-adopt-${requestNumber}`, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] } },
        { finishReason: 'tool_calls' },
      ]
    } catch (error) {
      recordError(error.message)
      return [{ delta: { role: 'assistant', content: 'Fixture rejected the request' }, finishReason: 'stop' }]
    }
  }
}

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-auto-adopt',
  tier: 'full-integration',
  modelPolicy: 'Public Native RPC setup followed by actual Electron deliberation, recorder, consultation and finalized-plan handoff to an ordinary task with deterministic local responses; wizard timing is covered separately',
}, async context => {
  const gate = { ballots: false }
  const observed = { lister: [], voters: [], drafter: [], taskRequests: 0 }
  const errors = []
  const providerTimings = []
  const toolKinds = ['SubmitProposal', 'SubmitReview', 'RequestFloor', 'ProposeDecisions',
    'SubmitBallot', 'SubmitPlan', 'SubmitAudit']
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(hostedResponses(gate, observed, error => errors.push(error)))
  const model = await startApprovalModelFixture(context, {
    usage: { prompt_tokens: 256, completion_tokens: 128, total_tokens: 384 },
    responseSteps: request => {
    const work = groupTextWork(request.body)
    const kind = work?.kind ?? toolKinds.find(name =>
      request.body.tools?.some(tool => tool.function?.name === name)) ?? 'ordinary_task'
    if (providerTimings.length < 128)
      providerTimings.push({ requestNumber: request.requestNumber, kind, atMs: Date.now() })
    return script.steps(request)
  } })
  context.addCleanup('record hands-off group fixture outcomes', () => context.writeArtifactJsonInternal('auto-adopt-model-observation.json', {
    calls: model.requests.length, outcomes: model.requestOutcomes, observed, errors, providerTimings,
  }))
  // The shared fixture defaults to manual gates; this room keeps the product default.
  const { binarySha256, page, workbench } = await createStudioGroupViaRpc(context, model, {
    topic: 'Hands-off room with a recorder',
    members: ['Architect', 'Reviewer', 'Operator'],
    groupSettings: { auto_adopt_decisions: true, quiet_countdown_secs: 1, bid_window_secs: 60 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const origin = new URL(page.url()).origin
  let observer = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'auto-adopt-observer')
  await initializeRpc(observer, 'auto-adopt-observer', { integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true })
  const state = async () => (await observer.request('group/read', { roomId, limit: 1 })).room
  const events = async () => {
    const rows = []
    let cursor = 0
    for (let pageIndex = 0; pageIndex < 32; pageIndex++) {
      const chunk = await observer.request('group/read', { roomId, afterSequence: cursor, limit: 16 })
      rows.push(...chunk.events)
      if (chunk.nextAfterSequence >= chunk.observedThrough) return rows
      cursor = chunk.nextAfterSequence
    }
    throw new Error('Owned room evidence exceeded the page budget')
  }

  const created = await state()
  assert.equal(created.members.length, 4)
  assert.equal(created.policy.autoAdoptDecisions, true)
  const recorder = created.members.find(member => member.profile.role === 'recorder')?.profile
  assert.ok(recorder)
  // The first deliberating member hosts; the recorder never arbitrates.
  const arbiter = created.members.find(member => member.profile.memberId === created.author)?.profile
  assert.equal(arbiter?.displayName, 'Architect')
  assert.notEqual(created.author, recorder.memberId)
  const reviewer = created.members.find(member => member.profile.displayName === 'Reviewer')?.profile
  assert.ok(reviewer)

  const confirm = room.getByRole('button', { name: /^(Confirm decisions|确认决策项)$/ })
  const decisions = room.getByTestId('group-chat-decisions')
  const meetingStartedAt = Date.now()
  let votingDeadlineFailure = null
  let finalizationDeadlineFailure = null
  await startConfiguredMeeting(room)
  // The host confirms the arbiter's list itself; ballots are held so the open vote can be inspected.
  try {
    await expect(room).toHaveAttribute('data-phase', 'voting', { timeout: 30000 })
  } catch (failure) {
    votingDeadlineFailure = failure
    try {
      const current = await state()
      const recent = (await events()).slice(-16).map(row => 'kind' in row ? {
        kind: row.kind, sequence: row.sequence, elapsedMs: row.atMs - meetingStartedAt,
        purpose: row.payload?.purpose?.type, responseEffect: row.payload?.responseEffect,
        cancelReason: row.payload?.cancelReason,
      } : { withheld: true, sequence: row.sequence })
      await context.writeArtifactJsonInternal('auto-adopt-phase-failure.json', {
        phase: current.phase, paused: current.paused, sequence: current.lastSequence,
        modelRequests: model.requests.length, recent,
        pageText: await room.innerText({ timeout: 1000 }),
      })
      await page.screenshot({ path: context.pathInArtifacts('auto-adopt-phase-failure.png'), timeout: 5000 })
      await showRoomRecord(room)
      await page.screenshot({ path: context.pathInArtifacts('auto-adopt-record-after-failure.png'), timeout: 5000 })
    } catch (diagnosticFailure) {
      console.error(context.redactText(`Automatic room diagnostics failed: ${diagnosticFailure.message}`))
    }
    // Retain the original deadline failure, but gather bounded downstream evidence.
    // This run still fails even when the remaining functional assertions succeed.
    await expect(room).toHaveAttribute('data-phase', 'voting', { timeout: 30000 })
  }
  await showRoomRecord(room)
  await expect(decisions.getByRole('heading', { name: question })).toBeVisible()
  await expect(confirm).toHaveCount(0)
  await expect(decisions.getByRole('button', { name: /^(Edit decision|编辑决策|Edit and void voting round|修改并作废本轮投票)$/ })).toHaveCount(0)
  await expect(room.getByText(/Review and confirm the decisions|请审阅并确认决策项/)).toHaveCount(0)
  const confirmed = (await events()).find(row => row.kind === 'DecisionsConfirmed')
  assert.ok(confirmed)
  await showRoomTab(room)
  // The minutes header carries the recorder's latest minutes and opens them in full.
  const minutes = room.getByTestId('group-chat-minutes')
  await expect(minutes.getByTestId('group-chat-direction')).toHaveText(recorderText.minutes.direction, { timeout: 30000 })
  await minutes.getByTestId('group-chat-minutes-open').click()
  const minutesDialog = page.getByTestId('group-chat-minutes-dialog')
  await minutesDialog.getByTestId('group-chat-record-minutes').locator('summary').click()
  await expect(minutesDialog.getByTestId('group-chat-consensus')).toContainText(recorderText.minutes.consensus[0])
  await expect(minutesDialog.getByTestId('group-chat-open-questions')).toContainText(recorderText.minutes.openQuestions[0])
  await expect(minutesDialog).toContainText('Owned full minutes body.')
  await page.screenshot({ path: context.pathInArtifacts('group-zip-minutes.png') })
  await minutesDialog.getByTestId('group-chat-record-back').click()
  await expect(minutesDialog).not.toBeVisible()

  await showRoomRecord(room)
  gate.ballots = true

  // A tally with a suggestion is adopted without the user; the arbiter then drafts the plan.
  const plan = room.getByTestId('group-chat-plan')
  try {
    await expect(room).toHaveAttribute('data-phase', 'awaiting_final', { timeout: 30000 })
  } catch (failure) {
    finalizationDeadlineFailure = failure
    const current = await state()
    await context.writeArtifactJsonInternal('auto-adopt-finalization-deadline.json', {
      phase: current.phase, paused: current.paused, sequence: current.lastSequence,
      phaseGeneration: current.phaseGeneration, charterRevision: current.charterRevision,
      budget: current.budget, usage: current.usage,
      recent: (await events()).slice(-24).map(row => 'kind' in row ? {
        kind: row.kind, sequence: row.sequence, purpose: row.payload?.purpose?.type,
        snapshot: row.payload?.snapshot,
        outcome: row.payload?.outcome, cancelReason: row.payload?.cancelReason,
        providerFailure: row.payload?.providerFailure, responseEffect: row.payload?.responseEffect,
      } : { withheld: true, sequence: row.sequence }),
    })
    // Downstream UI diagnostics do not turn this deadline failure into a pass.
    await expect(room).toHaveAttribute('data-phase', 'awaiting_final', { timeout: 30000 })
  }
  await expect(decisions.getByTestId('group-chat-decision-adopted')).toHaveCount(1)
  await expect(decisions.getByTestId('group-chat-decision-adopted')).toBeVisible()
  await expect(decisions.getByText(/^(Selected|已选定) · Staged$/)).toBeVisible()
  await expect(decisions.getByRole('button', { name: /^(Resolve decision|裁决)$/ })).toHaveCount(0)
  await expect(confirm).toHaveCount(0)
  await expect(room.getByTestId('group-chat-attention-open')).toHaveText(/^(Review the plan|审阅方案)$/)
  await expect(plan.getByText(planText, { exact: false })).toBeVisible()
  // The host always ends with a conclusion and verifiable steps.
  await expect(plan.getByTestId('group-chat-plan-conclusion')).toContainText('Stage the rollout.')
  await expect(plan.getByTestId('group-chat-plan-actions').getByRole('listitem')).toHaveCount(2)

  const awaiting = await state()
  assert.equal(awaiting.paused ?? null, null)
  const [decision] = awaiting.decisions
  assert.equal(awaiting.decisions.length, 1)
  assert.equal(decision.resolution?.source, 'tally')
  assert.equal(decision.resolution.chosen, decision.tally?.suggested)
  assert.equal(decision.resolution.rationale ?? null, null)
  const rows = await events()
  const resolved = rows.filter(row => row.kind === 'DecisionResolved')
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0].payload.source, 'tally')
  assert.ok(confirmed.sequence < resolved[0].sequence)
  // The arbiter lists and drafts and all three deliberating members vote; the recorder takes
  // no part in the meeting and only keeps the record.
  assert.deepEqual(observed.lister, [arbiter.alias])
  assert.deepEqual(observed.drafter, [arbiter.alias])
  assert.equal(observed.voters.length, 3)
  assert.ok(!observed.voters.includes(recorder.alias))
  assert.ok(rows.some(row => row.kind === 'CallSettled' && row.payload.memberId === arbiter.memberId &&
    row.payload.submission?.type === 'plan_submitted'))
  const recorderPurposes = new Set(rows.filter(row => row.kind === 'CallStarted' && row.payload.memberId === recorder.memberId)
    .map(row => row.payload.purpose.type))
  assert.ok(recorderPurposes.has('message_summary'))
  assert.ok([...recorderPurposes].every(type => ['message_summary', 'minutes', 'consult_answer'].includes(type)))

  // The author speaks once in the feed. The recorder's account is retained in details.
  await showRoomTab(room, 'meeting')
  const feed = room.getByRole('log')
  const proposalSummary = recorderText.summary({ item: 'proposal', speaker: 'Architect' })
  const proposal = rows.find(row => row.kind === 'CallSettled' &&
    row.payload.memberId === arbiter.memberId && row.payload.submission?.type === 'proposal')
  assert.ok(proposal)
  const bubble = feed.locator(`article[data-summary][data-sequence="${proposal.sequence}"]`)
  // The virtualized feed follows the latest audit. Scroll back to read the first proposal.
  await feed.evaluate(element => { element.scrollTop = 0 })
  try {
    await expect(bubble).toHaveCount(1, { timeout: 30000 })
  } catch (failure) {
    await context.writeArtifactJsonInternal('auto-adopt-summary-failure.json', {
      sourceProposals: rows.filter(row => row.kind === 'CallSettled' && row.payload.submission?.type === 'proposal')
        .map(row => ({ sequence: row.sequence, memberId: row.payload.memberId })),
      summarySources: rows.filter(row => row.kind === 'CallSettled' && row.payload.submission?.type === 'message_summarized')
        .map(row => row.payload.submission.sourceSequence),
      feed: await feed.evaluate(element => ({
        height: element.clientHeight, scrollHeight: element.scrollHeight, top: element.scrollTop,
        rows: [...element.querySelectorAll('article')].map(row => ({
          sequence: row.dataset.sequence, summarized: row.dataset.summary === 'true',
        })),
      })),
    })
    await page.screenshot({ path: context.pathInArtifacts('auto-adopt-summary-failure.png') })
    throw failure
  }
  await expect(bubble.getByRole('heading', { name: /^Architect/ })).toBeVisible()
  await expect(bubble.getByTestId('group-chat-item-summary')).toContainText('Ship behind a flag')
  // Members' own text appears only in the detail, never as its own bubble.
  await expect(feed.getByText('Roll out in stages.', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: context.pathInArtifacts('group-zip-chat.png') })
  await bubble.getByTestId('group-chat-item-summary').click()
  const detail = page.getByTestId('group-chat-detail')
  await expect(detail).toBeVisible()
  await expect(detail.getByTestId('group-chat-detail-summary')).toContainText(proposalSummary)
  await expect(detail.getByTestId('group-chat-detail-original')).toContainText('Roll out in stages.')
  await expect(detail.getByTestId('group-chat-detail-sources')).toBeVisible()
  await detail.getByTestId('group-chat-detail-close').click()
  await expect(detail).toHaveCount(0)
  await expect(bubble.getByRole('button', { name: /^(Details|详情) · Architect$/ })).toBeFocused()

  // Both named members answer in the room's shared message stream.
  await showRoomTab(room)
  const composer = room.locator('form:visible').filter({ has: page.getByRole('textbox') })
  const questionWithTargets = `@Architect @Reviewer ${consultQuestion}`
  await composer.getByRole('textbox').fill(questionWithTargets)
  await composer.locator('button[type="submit"]').click()
  await expect(composer.getByRole('textbox')).toHaveValue('')
  const messages = room.getByTestId('group-chat-messages')
  await waitFor(async () => {
    const rows = await events()
    const question = rows.find(row => row.kind === 'ConsultAsked' && row.payload.question === questionWithTargets)
    return question && rows.filter(row => row.kind === 'CallSettled' &&
      row.payload.purpose.questionSequence === question.sequence &&
      row.payload.submission?.type === 'consult_answered').length === 2
  }, 30000, 'both named members submitted answers')
  // Opening the earlier proposal holds the reader's place. Scroll to the replies as a reader would.
  await messages.evaluate(element => { element.scrollTop = element.scrollHeight })
  for (const member of [arbiter, reviewer]) {
    await expect(messages).toContainText(recorderText.answer({ answerer: member.alias }), { timeout: 30000 })
  }
  const consulted = await events()
  const asked = consulted.find(row => row.kind === 'ConsultAsked' && row.payload.question === questionWithTargets)
  assert.deepEqual(asked?.payload.targets, [arbiter.memberId, reviewer.memberId])
  const answered = consulted.filter(row => row.kind === 'CallSettled' && row.payload.purpose.type === 'consult_answer' &&
    row.payload.purpose.questionSequence === asked.sequence)
  assert.deepEqual(answered.map(row => row.payload.memberId).sort(), [arbiter.memberId, reviewer.memberId].sort())
  assert.ok(answered.every(row => row.payload.submission?.type === 'consult_answered'))
  // A consultation leaves the adopted plan intact while automatic finalization completes.
  assert.equal((await state()).plan.sha256, awaiting.plan.sha256)
  await showRoomTab(room, 'meeting')

  await showRoomRecord(room)
  // All required reviews have passed. Automatic workflow finalizes without a user click.
  await expect(room).toHaveAttribute('data-phase', 'finalized', { timeout: 15000 })
  await expect(room.getByTestId('group-chat-final-body')).toContainText(planText)
  assert.ok((await events()).some(row => row.kind === 'PlanFinalized'))
  assert.equal((await state()).phase, 'finalized')
  await closeRpcAndWait(observer)
  await room.getByTestId('group-chat-plan-handoff-start').click()
  let handoffDeadlineFailure = null
  try {
    await expect(page.getByTestId('message-assistant').filter({ hasText: 'Owned rollout task: starting with staging health checks.' }).last())
      .toBeVisible({ timeout: 60000 })
  } catch (failure) {
    handoffDeadlineFailure = failure
    // Preserve the original sixty-second failure while reading its authoritative task.
    try {
      const identity = await page.evaluate(() => Object.keys(localStorage)
        .filter(key => key.startsWith('kcoder.groupPlanTask.v1:'))
        .map(key => { try { return JSON.parse(localStorage.getItem(key)) } catch { return null } })
        .find(value => typeof value?.clientRequestId === 'string'))
      const reader = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'handoff-deadline-reader')
      try {
        await initializeRpc(reader, 'handoff-deadline-reader', { integrationScopeV1: true,
          groupChatSetupV1: true, groupChatRuntimeV1: true,
          taskSourcesV1: true, gatewaySharedThreadsV1: true, turnReceiptsV1: true,
          interactionBindingV1: true, groupChatPlanTaskV1: true,
          threadCreationReceiptsV1: true, threadRuntimeHandoffV1: true })
        await context.writeArtifactJsonInternal('auto-adopt-handoff-receipt.json',
          await observePlanTaskReceipt(reader, { threadId: identity?.threadId,
            clientRequestId: identity?.clientRequestId,
            clientMessageId: identity ? `${identity.clientRequestId}-plan` : undefined,
            roomId, afterSequence: awaiting.lastSequence }))
      } finally { await closeRpcAndWait(reader) }
    } catch {
      await context.writeArtifactJsonInternal('auto-adopt-handoff-receipt.json', { unavailable: true })
    }
    await context.writeArtifactJsonInternal('auto-adopt-handoff-failure.json', {
      taskRequests: observed.taskRequests,
      pending: await page.evaluate(() => Object.keys(localStorage)
        .filter(key => key.startsWith('kcoder.groupPlanTask.v1:')).map(key => {
          try { const value = JSON.parse(localStorage.getItem(key)); return {
            hasRequestId: typeof value.clientRequestId === 'string',
            hasThreadId: typeof value.threadId === 'string', planVersion: value.planVersion,
          } } catch { return { invalid: true } }
        })),
    })
    await page.screenshot({ path: context.pathInArtifacts('auto-adopt-handoff-failure.png') })
    // Continue read-only checks on the same accepted handoff, without clicking again.
    // A late reply can prove recovery, but the original deadline still fails the run.
    try {
      await expect(page.getByTestId('message-assistant').filter({ hasText: 'Owned rollout task: starting with staging health checks.' }).last())
        .toBeVisible({ timeout: 30000 })
    } catch {
      throw failure
    }
  }
  // Task creation can retire a group peer namespace. Read the original durable
  // room through a fresh connection, without repeating the task creation.
  observer = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'auto-adopt-handoff-observer')
  await initializeRpc(observer, 'auto-adopt-handoff-observer', { integrationScopeV1: true,
    groupChatSetupV1: true, groupChatRuntimeV1: true })
  assert.equal((await events()).filter(row => row.kind === 'PlanConverted').length, 1)
  assert.equal(observed.taskRequests, 1)
  await page.getByTestId('group-chat-button').click()
  await selectStudioGroupRoom(workbench, 'Hands-off room with a recorder')
  await showRoomRecord(room)
  try {
    await expect(room.getByTestId('group-chat-plan-handoff').getByRole('list')).toBeVisible()
  } catch (failure) {
    await context.writeArtifactJsonInternal('auto-adopt-handoff-return-failure.json', {
      phase: (await state()).phase,
      recordedConversions: (await events()).filter(row => row.kind === 'PlanConverted').length,
      ready: await room.getByTestId('group-chat-plan-handoff').getAttribute('data-ready').catch(() => null),
      renderedTasks: await room.getByTestId('group-chat-plan-handoff').getByRole('listitem').count(),
      taskRequests: observed.taskRequests,
    })
    await page.screenshot({ path: context.pathInArtifacts('auto-adopt-handoff-return-failure.png') })
    throw failure
  }
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('group-chat-button')).toBeVisible({ timeout: 30000 })
  await page.getByTestId('group-chat-button').click()
  await selectStudioGroupRoom(workbench, 'Hands-off room with a recorder')
  await showRoomRecord(room)
  const restoredHandoff = room.getByTestId('group-chat-plan-handoff')
  try {
    await expect(restoredHandoff).toHaveAttribute('data-ready', 'true', { timeout: 30000 })
    await expect(restoredHandoff.getByRole('listitem')).toHaveCount(1)
  } catch (failure) {
    const current = await state()
    await context.writeArtifactJsonInternal('auto-adopt-handoff-reload-failure.json', {
      phase: current.phase, sequence: current.lastSequence,
      recordedConversions: (await events()).filter(row => row.kind === 'PlanConverted').length,
      ready: await restoredHandoff.getAttribute('data-ready').catch(() => null),
      renderedTasks: await restoredHandoff.getByRole('listitem').count(),
      taskRequests: observed.taskRequests,
    })
    await page.screenshot({ path: context.pathInArtifacts('auto-adopt-handoff-reload-failure.png') })
    throw failure
  }
  assert.equal((await events()).filter(row => row.kind === 'PlanConverted').length, 1)
  assert.equal(observed.taskRequests, 1, 'Reloading the room must not replay ordinary task inference')
  assert.deepEqual(errors, [])
  const result = { binarySha256, actualElectron: true, createdThroughNativeRpc: true, deliberatingMembers: 3, hostConfirmedDecisions: true, adoptedTally: true,
    arbiterListedAndDrafted: true, summaryBubbleDetail: true, minutesHeader: true, twoMemberConsultation: true,
    awaitingFinalWithoutUserDecision: true, finalized: true, ordinaryTaskHandoff: true, handoffSurvivedReload: true,
    initialVotingDeadlineMet: votingDeadlineFailure === null,
    initialFinalizationDeadlineMet: finalizationDeadlineFailure === null,
    initialHandoffDeadlineMet: handoffDeadlineFailure === null,
    offlineProviderCalls: model.requests.length }
  await context.writeArtifactJsonInternal('auto-adopt-functional-observation.json', result)
  if (votingDeadlineFailure) throw votingDeadlineFailure
  if (finalizationDeadlineFailure) throw finalizationDeadlineFailure
  if (handoffDeadlineFailure) throw handoffDeadlineFailure
  return result
})

await verifyArbitrationModes(import.meta.url)
await verifyConvergenceLimits(import.meta.url)
await verifyUnlimitedHostConvergence(import.meta.url)
await verifyArbiterRecovery(import.meta.url)
