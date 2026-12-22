import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroupViaRpc, groupProviderScript } from './group-chat-studio-fixture.mjs'

function requestData(body) {
  return body.messages.flatMap(message => {
    const blocks = Array.isArray(message.content) ? message.content.map(block => block.text) : [message.content]
    return blocks.flatMap(text => {
      if (typeof text !== 'string') return []
      try { return [JSON.parse(text)] } catch { return [] }
    })
  })
}

function correctionResponses(target, marker, observed) {
  return ({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 24, 'Bounded deterministic correction fixture')
      const data = requestData(body)
      const assignment = data.find(item => item?.kind === 'assignment')
      assert.ok(assignment, 'A member request must carry its anonymous assignment')
      const tools = new Set(body.tools.map(tool => tool.function.name))
      if (data.some(item => item?.kind === 'user_corrections' && item.corrections.includes(marker))) {
        assert.ok(tools.has('RequestFloor'), 'The corrected generation must return to discussion')
        observed.correctedRequests.push(requestNumber)
        return [{ ready: () => false }]
      }
      if ((target === 'proposing' && tools.has('SubmitProposal')) ||
          (target === 'auditing' && tools.has('SubmitAudit'))) {
        observed.interruptedRequests.push(requestNumber)
        return [{ ready: () => false }]
      }
      const decisions = data.filter(item => item?.kind === 'decision').map(item => item.decision.draft)
      let name, args, ready
      if (tools.has('SubmitProposal')) {
        name = 'SubmitProposal'
        args = { title: 'Reversible rollout', summary: 'Use a flag', markdown: 'Stage behind a flag.', assumptions: [], risks: [] }
      } else if (tools.has('SubmitReview')) {
        name = 'SubmitReview'
        args = { reviews: data.filter(item => item?.kind === 'proposal' && item.speaker !== assignment.yourAlias)
          .map(item => ({ proposal: item.label, strengths: ['Reversible'] })) }
      } else if (tools.has('RequestFloor')) {
        name = 'PassTurn'
        args = {}
      } else if (tools.has('ProposeDecisions')) {
        name = 'ProposeDecisions'
        args = { decisions: [{ question: 'Which rollout?', options: [{ label: 'Staged' }, { label: 'Immediate' }] }] }
      } else if (tools.has('SubmitBallot')) {
        assert.equal(decisions.length, 1)
        name = 'SubmitBallot'
        args = { votes: [{ decision: decisions[0].decisionId,
          ranking: decisions[0].options.map(option => option.optionId), abstain: false, reason: 'Preserve rollback' }] }
        // Keep voting observable before allowing the automatic host to reach audit.
        ready = () => observed.releaseBallots
      } else if (tools.has('SubmitPlan')) {
        assert.equal(decisions.length, 1)
        name = 'SubmitPlan'
        args = { conclusion: 'Stage the rollout.', actions: [{ step: 'Enable the flag in staging', verification: 'Health checks pass' }],
          markdown: '# Rollout\nRetain a rollback switch and verify health checks.',
          decisionCoverage: [{ decision: decisions[0].decisionId, section: 'Rollout' }] }
      } else {
        throw new Error('Unexpected correction fixture assignment')
      }
      return [
        { ready, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-correction-${requestNumber}`, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] } },
        { finishReason: 'tool_calls' },
      ]
    } catch (error) {
      observed.errors.push(error.message)
      return [{ finishReason: 'stop' }]
    }
  }
}

/** Supplement the registered voting correction case with proposal and audit interruptions. */
export async function verifyAdditionalCharterPhases(source, phases = ['proposing', 'auditing']) {
  assert.ok(phases.length > 0 && phases.every(phase => ['proposing', 'auditing'].includes(phase)),
    'Select only the registered proposal or audit correction cases')
  for (const phase of phases) {
    await runE2E(source, {
      testId: `group-chat-studio-charter-${phase}`,
      tier: 'full-integration',
      modelPolicy: 'Actual Electron, Native and correction composer; deterministic responses test cancellation and versioned history only',
    }, async context => {
      const marker = `Highest priority correction during ${phase}: retain a rollback switch.`
      const observed = { interruptedRequests: [], correctedRequests: [], errors: [], releaseBallots: false }
      const script = groupProviderScript(correctionResponses(phase, marker, observed))
      const model = await startApprovalModelFixture(context, { responseSteps: script.steps })
      context.addCleanup('retain phase correction observations', () => context.writeArtifactJsonInternal('phase-correction-model.json', {
        phase, ...observed, outcomes: model.requestOutcomes,
      }))
      const { binarySha256, page, workbench } = await createStudioGroupViaRpc(context, model, {
        topic: `Correct the room during ${phase}`,
        members: ['Architect', 'Reviewer'],
        groupSettings: { auto_adopt_decisions: true, quiet_countdown_secs: 1, bid_window_secs: 60 },
      })
      const room = workbench.getByTestId('group-chat-room')
      const roomId = await room.getAttribute('data-room-id')
      assert.ok(roomId)
      const origin = new URL(page.url()).origin
      const observer = await openPageGatewayRpc(context, page,
        { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, `correction-${phase}-observer`)
      await initializeRpc(observer, `correction-${phase}-observer`, {
        integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
      })
      const state = async () => (await observer.request('group/read', { roomId, limit: 1 })).room
      const events = async () => {
        const rows = []
        let cursor = 0
        for (let index = 0; index < 32; index++) {
          const chunk = await observer.request('group/read', { roomId, afterSequence: cursor, limit: 16 })
          rows.push(...chunk.events)
          if (chunk.nextAfterSequence >= chunk.observedThrough) return rows
          cursor = chunk.nextAfterSequence
        }
        throw new Error('Correction evidence exceeded the page budget')
      }
      await startConfiguredMeeting(room)
      if (phase === 'auditing') {
        await expect(room).toHaveAttribute('data-phase', 'voting', { timeout: 30000 })
        observed.releaseBallots = true
        await expect(room).toHaveAttribute('data-phase', phase, { timeout: 30000 })
      } else {
        await expect(room).toHaveAttribute('data-phase', phase)
      }
      await waitFor(() => observed.interruptedRequests.length >= 1, 10000, 'a member call held in the original phase')
      const before = await state()
      assert.equal(before.phase, phase)
      if (phase === 'auditing') assert.ok(before.plan?.version)
      const interrupted = [...observed.interruptedRequests]
      const composer = room.getByTestId('group-chat-correction')
      await composer.getByRole('textbox').click({ button: 'right' })
      await page.getByTestId('group-redirect-option').click()
      await composer.getByRole('textbox').fill(marker)
      await composer.getByRole('button', { name: /^(Send correction|发送纠正)$/ }).click()
      await expect(room).toHaveAttribute('data-phase', 'discussing')
      await waitFor(() => interrupted.every(requestNumber => model.requestOutcomes
        .some(outcome => outcome.requestNumber === requestNumber && outcome.aborted)),
      10000, 'all former phase calls cancelled')
      await waitFor(() => observed.correctedRequests.length >= 1, 10000, 'the next member request used the correction block')
      const after = await state()
      assert.equal(after.charterRevision, before.charterRevision + 1)
      assert.deepEqual(after.charter.corrections, [...(before.charter.corrections ?? []), marker])
      assert.deepEqual(after.budget, before.budget)
      const rows = await events()
      const updates = rows.filter(row => row.kind === 'CharterUpdated')
      assert.equal(updates.length, 1, 'One click must produce one durable correction')
      assert.equal(updates[0].payload.from, phase)
      assert.equal(updates[0].payload.revised.revision, after.charterRevision)
      const oldCalls = rows.filter(row => row.kind === 'CallStarted' && row.sequence < updates[0].sequence &&
        row.payload.purpose.type === (phase === 'proposing' ? 'proposal' : 'audit'))
      assert.ok(oldCalls.length, 'The interrupted generation remains in history')
      assert.ok(oldCalls.every(call => rows.some(row => row.kind === 'CallSettled' &&
        row.payload.callId === call.payload.callId && row.payload.outcome === 'cancelled')),
      'Every original phase call must have an authoritative cancelled settlement')
      assert.equal(rows.some(row => row.kind === 'PlanFinalized'), false)
      if (phase === 'auditing') {
        assert.equal(updates[0].payload.voidedPlanVersion, before.plan.version)
        assert.equal(after.plan ?? null, null)
        assert.ok(rows.some(row => row.kind === 'CallSettled' &&
          row.payload.submission?.type === 'plan_submitted' && row.sequence < updates[0].sequence),
        'The superseded plan remains in the append-only history')
      }
      assert.deepEqual(observed.errors, [])
      const result = { binarySha256, actualElectron: true, phase, correctionSubmittedThroughUi: true,
        allOldCallsCancelled: true, correctionVisibleInNextContext: true, originalHistoryRetained: true,
        oldPlanVoided: phase === 'auditing', offlineProviderCalls: model.requests.length }
      await context.writeArtifactJsonInternal('phase-correction-result.json', result)
      return result
    })
  }
}
