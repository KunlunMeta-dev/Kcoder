import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroupViaRpc, groupProviderScript, openMoreControls, readStudioGroupEvents, showRoomRecord, showRoomTab } from './group-chat-studio-fixture.mjs'

const question = 'Which rollout is safer?'
const rationale = 'The votes are tied; the staged proposal retains the existing rollback switch.'

function dataOf(body) {
  return body.messages.flatMap(message => {
    const text = Array.isArray(message.content) ? message.content.map(part => part.text) : [message.content]
    return text.flatMap(value => {
      try { return typeof value === 'string' ? [JSON.parse(value)] : [] } catch { return [] }
    })
  })
}

function responses(gate, observed, { holdFirst = true } = {}) {
  return ({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 24, 'Bounded arbitration fixture')
      const data = dataOf(body)
      const assignment = data.find(item => item?.kind === 'assignment')
      assert.match(assignment?.yourAlias ?? '', /^Member \d+$/)
      const tools = new Set(body.tools.map(tool => tool.function.name))
      const decisions = data.filter(item => item?.kind === 'decision').map(item => item.decision.draft)
      let name, args, ready
      if (tools.has('SubmitProposal')) {
        name = 'SubmitProposal'
        args = { title: 'Staged rollout', summary: 'Retain the rollback switch', markdown: 'Ship in stages and retain the rollback switch.', assumptions: [], risks: [] }
      } else if (tools.has('SubmitReview')) {
        name = 'SubmitReview'
        args = { reviews: data.filter(item => item?.kind === 'proposal' && item.speaker !== assignment.yourAlias)
          .map(item => ({ proposal: item.label, strengths: ['Retains rollback'] })) }
      } else if (tools.has('RequestFloor')) {
        name = 'PassTurn'
        args = {}
      } else if (tools.has('ProposeDecisions')) {
        name = 'ProposeDecisions'
        args = { decisions: [{ question, options: [{ label: 'Staged' }, { label: 'Immediate' }] }] }
      } else if (tools.has('SubmitBallot')) {
        assert.equal(decisions.length, 1)
        const [decision] = decisions
        const ranking = decision.options.map(option => option.optionId)
        if (assignment.yourAlias !== 'Member 1') ranking.reverse()
        observed.voters.push(assignment.yourAlias)
        name = 'SubmitBallot'
        args = { votes: [{ decision: decision.decisionId, ranking, abstain: false, reason: 'Weigh the rollout and rollback risks' }] }
        ready = () => gate.ballots
      } else if (tools.has('SubmitArbitration')) {
        assert.equal(decisions.length, 1)
        const reveal = data.find(item => item?.kind === 'ballots_revealed')
        assert.ok(reveal)
        assert.equal(reveal.decisions[0].votes.length, 2)
        assert.equal(reveal.decisions[0].tally.suggested ?? null, null)
        assert.ok(reveal.decisions[0].votes.every(vote => /^Member \d+$/.test(vote.speaker)))
        assert.ok(data.some(item => item?.kind === 'proposal'), 'The arbiter must receive the existing proposals')
        observed.arbitrations.push(requestNumber)
        name = 'SubmitArbitration'
        args = { resolutions: [{ decision: decisions[0].decisionId, chosen: decisions[0].options[0].optionId, rationale }] }
        // The first arbitration must be cancelled when the user disables the setting.
        ready = holdFirst && observed.arbitrations.length === 1 ? () => false : () => gate.arbitration
      } else if (tools.has('SubmitPlan')) {
        assert.equal(decisions.length, 1)
        name = 'SubmitPlan'
        args = { conclusion: 'Stage the rollout and retain rollback.',
          actions: [{ step: 'Deploy to staging', verification: 'Health checks pass' }],
          markdown: '# Rollout\n\nAssume the existing flag is available. Verify staging health checks; roll back if they fail. Retain the unresolved operational risks for final confirmation.',
          decisionCoverage: [{ decision: decisions[0].decisionId, section: 'Rollout' }] }
      } else {
        assert.ok(tools.has('SubmitAudit'))
        name = 'SubmitAudit'
        args = { faithful: true, issues: [] }
      }
      return [
        { ready, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-arbitration-${requestNumber}`, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] } },
        { finishReason: 'tool_calls' },
      ]
    } catch (failure) {
      observed.errors.push(failure.message)
      return [{ finishReason: 'stop' }]
    }
  }
}

/** A real Provider failure takes the arbiter offline; recovery must retain its decision. */
export async function verifyArbiterRecovery(source) {
  await runE2E(source, {
    testId: 'group-chat-studio-auto-adopt-arbiter-recovery',
    tier: 'full-integration',
    modelPolicy: 'Actual Electron and Native; one deterministic HTTP 401 proves arbiter offline/pause/restore semantics, never real credential health',
  }, async context => {
    const gate = { ballots: false, arbitration: true }
    const observed = { voters: [], arbitrations: [], errors: [] }
    const script = groupProviderScript(responses(gate, observed, { holdFirst: false }))
    // Message content contains a JSON-encoded assignment; only its arbitration purpose matches.
    const purposeMarker = JSON.stringify(JSON.stringify({ type: 'arbitrate' })).slice(1, -1)
    const model = await startApprovalModelFixture(context, { responseSteps: script.steps,
      httpErrorPrompt: purposeMarker, httpErrorMatchLimit: 1, httpErrorStatus: 401,
      httpErrorCode: 'invalid_api_key', httpErrorMessage: 'Owned arbiter authentication failure',
      usage: { prompt_tokens: 256, completion_tokens: 128, total_tokens: 384 },
    })
    context.addCleanup('retain arbiter recovery observations', () => context.writeArtifactJsonInternal('arbiter-recovery-model.json', {
      ...observed, outcomes: model.requestOutcomes,
    }))
    const { page, workbench, binarySha256 } = await createStudioGroupViaRpc(context, model, {
      topic: 'Restore the offline arbiter', members: ['Architect', 'Reviewer'],
      groupSettings: { auto_adopt_decisions: true, quiet_countdown_secs: 1, bid_window_secs: 60 },
    })
    const room = workbench.getByTestId('group-chat-room')
    const roomId = await room.getAttribute('data-room-id')
    assert.ok(roomId)
    const origin = new URL(page.url()).origin
    const rpc = await openPageGatewayRpc(context, page,
      { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'arbiter-recovery-observer')
    await initializeRpc(rpc, 'arbiter-recovery-observer', {
      integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
    })
    const state = async () => (await rpc.request('group/read', { roomId, limit: 1 })).room
    const events = () => readStudioGroupEvents(rpc, roomId)
    const created = await state()
    const author = created.members.find(member => member.profile.memberId === created.author)
    assert.equal(author.profile.displayName, 'Architect')
    await startConfiguredMeeting(room)
    await expect(room).toHaveAttribute('data-phase', 'voting', { timeout: 30000 })
    gate.ballots = true
    // With two deliberators, losing the host also drops below the two-member minimum.
    const pauseReason = 'too_few_members'
    await waitFor(async () => (await state()).paused === pauseReason, 10000, 'the offline arbiter dropping the room below its member minimum')
    const paused = await state()
    assert.equal(paused.phase, 'user_resolving')
    assert.equal(paused.author, created.author)
    assert.equal(paused.members.find(member => member.profile.memberId === created.author).status.state, 'offline')
    assert.equal(paused.decisions[0].tally.suggested ?? null, null)
    assert.equal(paused.decisions[0].resolution ?? null, null)
    assert.equal(paused.plan ?? null, null)
    const failed = (await events()).filter(row => row.kind === 'CallSettled' && row.payload.purpose.type === 'arbitrate')
    assert.equal(failed.length, 1)
    assert.equal(failed[0].payload.outcome, 'provider_error')
    assert.equal(failed[0].payload.providerFailure, 'authentication_error')
    await waitFor(async () => {
      const rows = await events()
      const ended = new Set(rows.filter(row => row.kind === 'CallSettled').map(row => row.payload.callId))
      return rows.filter(row => row.kind === 'CallStarted').every(row => ended.has(row.payload.callId))
    }, 10000, 'the paused room settling its owned calls')
    await openMoreControls(room)
    await room.getByRole('button', { name: /^(Restore Architect|恢复 Architect)$/ }).click()
    await waitFor(async () => (await state()).members.find(member => member.profile.memberId === created.author).status.state === 'online',
      10000, 'the original arbiter being restored')
    assert.equal((await state()).paused, pauseReason)
    await room.getByTestId('group-chat-more-toggle').click()
    await room.getByRole('button', { name: /^(Resume|继续)$/ }).click()
    await expect(room).toHaveAttribute('data-phase', 'finalized', { timeout: 30000 })
    const final = await state()
    assert.equal(final.author, created.author)
    assert.equal(final.paused ?? null, null)
    assert.equal(final.decisions[0].resolution.source, 'arbiter')
    assert.ok(final.plan.conclusion && final.plan.actions.length)
    const rows = await events()
    assert.equal(rows.filter(row => row.kind === 'CallStarted' && row.payload.purpose.type === 'arbitrate').length, 2)
    assert.equal(rows.some(row => row.kind === 'AuthorHandoff'), false)
    assert.equal(rows.filter(row => row.kind === 'PlanFinalized').length, 1)
    assert.ok(final.plan.audits.length > 0 && final.plan.audits.every(audit =>
      audit.report.faithful && audit.report.planSha256 === final.plan.sha256))
    assert.deepEqual(observed.errors, [])
    const result = { actualElectron: true, binarySha256, arbiterOffline: true, roomPaused: true,
      priorDecisionUnresolved: true, originalArbiterRestored: true, resumedAndIndependentlyReviewed: true,
      finalized: true, offlineProviderCalls: model.requests.length }
    await context.writeArtifactJsonInternal('arbiter-recovery-result.json', result)
    return result
  })
}

/** Tie handling and cancellation use independent owned actual Electron hosts. */
export async function verifyArbitrationModes(source) {
  for (const mode of ['manual', 'model']) {
    await runE2E(source, {
      testId: `group-chat-studio-auto-adopt-tie-${mode}`,
      tier: 'full-integration',
      modelPolicy: 'Actual Electron and Native with deterministic tied ballots; tests live policy switching, cancellation and resolution provenance only',
    }, async context => {
      const gate = { ballots: false, arbitration: false }
      const observed = { voters: [], arbitrations: [], errors: [] }
      const script = groupProviderScript(responses(gate, observed))
      const model = await startApprovalModelFixture(context, { responseSteps: script.steps,
        usage: { prompt_tokens: 256, completion_tokens: 128, total_tokens: 384 },
      })
      context.addCleanup('retain tied arbitration observations', () => context.writeArtifactJsonInternal('arbitration-mode-model.json', {
        mode, ...observed, outcomes: model.requestOutcomes,
      }))
      const { page, workbench, binarySha256 } = await createStudioGroupViaRpc(context, model, {
        topic: `Tied vote: ${mode}`, members: ['Architect', 'Reviewer'],
        groupSettings: { auto_adopt_decisions: true, quiet_countdown_secs: 1, bid_window_secs: 60 },
      })
      const room = workbench.getByTestId('group-chat-room')
      const roomId = await room.getAttribute('data-room-id')
      assert.ok(roomId)
      const origin = new URL(page.url()).origin
      const rpc = await openPageGatewayRpc(context, page,
        { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, `arbitration-${mode}-observer`)
      await initializeRpc(rpc, `arbitration-${mode}-observer`, {
        integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
      })
      const state = async () => (await rpc.request('group/read', { roomId, limit: 1 })).room
      const events = () => readStudioGroupEvents(rpc, roomId)
      await room.getByTestId('group-composer-add').click()
      await page.getByTestId('group-composer-start-meeting').click()
      const agenda = page.getByTestId('group-meeting-agenda')
      await agenda.getByRole('textbox').fill(`Tied vote: ${mode}`)
      await agenda.getByRole('button', { name: /^(Start meeting|发起会议)$/ }).click()
      await expect(room).toHaveAttribute('data-phase', 'voting', { timeout: 30000 })
      gate.ballots = true
      await waitFor(() => observed.arbitrations.length === 1, 30000, 'the arbiter receiving the tied vote')
      await expect(room).toHaveAttribute('data-phase', 'user_resolving')
      const toggle = room.getByTestId('group-chat-arbitration-menu')
      await expect(toggle).toHaveAccessibleName(/Model arbitration|模型裁决/i)
      await expect(toggle).toBeEnabled()
      await toggle.click()
      await page.getByTestId('group-arbitration-manual').click()
      await expect(toggle).toHaveAccessibleName(/Manual arbitration|人工裁决/i)
      await waitFor(() => model.requestOutcomes.some(item =>
        item.requestNumber === observed.arbitrations[0] && item.aborted), 10000, 'the disabled arbitration stream cancelled')
      const manual = await state()
      assert.equal(manual.policy.autoAdoptDecisions ?? false, false)
      assert.equal(manual.decisions[0].resolution ?? null, null)
      assert.equal(manual.decisions[0].tally.suggested ?? null, null)
      await waitFor(async () => (await events()).filter(row => row.kind === 'CallSettled' &&
        row.payload.purpose.type === 'arbitrate' && row.payload.outcome === 'cancelled').length === 1,
      10000, 'the former model arbitration having one durable cancellation')
      if (mode === 'manual') {
        await showRoomRecord(room)
        const decision = room.getByTestId('group-chat-decisions')
        await expect(decision.getByRole('heading', { name: question })).toBeVisible()
        await decision.getByRole('combobox').selectOption({ label: 'Staged' })
        await decision.getByRole('textbox', { name: /^(Reason for resolution|裁决理由)$/ }).fill('Keep the tested rollback path')
        await decision.getByRole('button', { name: /^(Resolve decision|裁决)$/ }).click()
      } else {
        gate.arbitration = true
        await toggle.click()
        await page.getByTestId('group-arbitration-model').click()
        await expect(toggle).toHaveAccessibleName(/Model arbitration|模型裁决/i)
      }
      await expect(room).toHaveAttribute('data-phase', 'finalized', { timeout: 30000 })
      const final = await state()
      assert.ok(final.decisions[0].resolution)
      assert.equal(final.decisions[0].resolution.source ?? 'user', mode === 'manual' ? 'user' : 'arbiter')
      if (mode === 'model') assert.equal(final.decisions[0].resolution.rationale, rationale)
      assert.equal(observed.arbitrations.length, mode === 'manual' ? 1 : 2)
      assert.equal(final.paused ?? null, null)
      assert.ok(final.plan?.conclusion)
      assert.equal(final.plan.actions.length, 1)
      const rows = await events()
      assert.deepEqual(rows.filter(row => row.kind === 'AutoArbitrationChanged').map(row => row.payload.enabled),
        mode === 'manual' ? [false] : [false, true])
      assert.equal(rows.filter(row => row.kind === 'PlanFinalized').length, 1)
      assert.ok(final.plan.audits.length > 0 && final.plan.audits.every(audit =>
        audit.report.faithful && audit.report.planSha256 === final.plan.sha256))
      assert.deepEqual(observed.errors, [])
      await showRoomRecord(room)
      await expect(room.getByTestId('group-chat-final-body')).toContainText('Verify staging health checks')
      await showRoomTab(room, 'meeting')
      const result = { binarySha256, actualElectron: true, mode, tiedVote: true,
        formerArbitrationCancelled: true, resolutionSource: mode === 'manual' ? 'user' : 'arbiter',
        switchResumedUnresolvedDecision: mode === 'model', independentlyReviewedAndFinalized: true,
        offlineProviderCalls: model.requests.length }
      await context.writeArtifactJsonInternal('arbitration-mode-result.json', result)
      return result
    })
  }
}
