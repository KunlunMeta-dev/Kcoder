import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroupViaRpc, groupProviderScript, readStudioGroupEvents } from './group-chat-studio-fixture.mjs'

const question = 'Which release keeps a rollback path?'
const reservation = 'The rollback threshold still needs operational evidence.'

function dataOf(body) {
  return body.messages.flatMap(message => {
    const values = Array.isArray(message.content) ? message.content.map(part => part.text) : [message.content]
    return values.flatMap(value => {
      try { return typeof value === 'string' ? [JSON.parse(value)] : [] } catch { return [] }
    })
  })
}

/** The meeting keeps receiving bids and objections; its own limits must end both loops. */
export async function verifyConvergenceLimits(source) {
  return verifyConvergenceScenario(source, false)
}

/** Unlimited product budgets still let the host conclude an active discussion. */
export async function verifyUnlimitedHostConvergence(source) {
  return verifyConvergenceScenario(source, true)
}

async function verifyConvergenceScenario(source, unlimited) {
  await runE2E(source, {
    testId: unlimited ? 'group-chat-studio-auto-adopt-unlimited-convergence' : 'group-chat-studio-auto-adopt-convergence-limits',
    tier: 'full-integration',
    modelPolicy: unlimited
      ? 'Actual Windows Electron and Native; deterministic requests prove absent product budgets, host-judged convergence, retained objections and terminal review outcomes'
      : 'Actual Windows Electron and Native; deterministic requests prove speech/revision limits, retained objections and terminal review outcomes',
  }, async context => {
    const expectedSpeeches = unlimited ? 6 : 2
    const finalVersion = 5
    const terminalPhase = unlimited ? 'closed' : 'finalized'
    const observed = { speeches: 0, drafts: [], audits: [], convergence: [], calls: [], timing: {}, errors: [] }
    const gate = { ballots: false, chairBallot: false }
    const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
      try {
        assert.ok(memberRequestNumber <= 48, 'Bounded convergence fixture')
        const data = dataOf(body)
        const assignment = data.find(item => item?.kind === 'assignment')
        assert.match(assignment?.yourAlias ?? '', /^Member \d+$/)
        const tools = new Set(body.tools.map(tool => tool.function.name))
        const decisions = data.filter(item => item?.kind === 'decision').map(item => item.decision.draft)
        let name, args, ready
        if (tools.has('SubmitProposal')) {
          name = 'SubmitProposal'
          args = { title: 'Staged release', summary: 'Retain rollback', markdown: 'Ship in stages behind the existing flag.', assumptions: [], risks: [] }
        } else if (tools.has('SubmitReview')) {
          name = 'SubmitReview'
          args = { reviews: data.filter(item => item?.kind === 'proposal' && item.speaker !== assignment.yourAlias)
            .map(item => ({ proposal: item.label, strengths: ['Retains rollback'] })) }
        } else if (tools.has('RequestFloor')) {
          name = 'RequestFloor'
          args = { tag: 'add', importance: 3, reason: 'Clarify rollback verification' }
        } else if (tools.has('PostMessage')) {
          observed.speeches++
          name = 'PostMessage'
          args = { content: `Rollback observation ${observed.speeches}: verify health before promotion.` }
        } else if (tools.has('SubmitConvergence')) {
          assert.equal(unlimited, true, 'A capped discussion does not require a host convergence check')
          assert.equal(assignment.purpose.afterMessages, 6)
          assert.equal(data.find(item => item?.kind === 'convergence_check')?.messages, 6)
          observed.convergence.push(assignment.yourAlias)
          name = 'SubmitConvergence'
          args = { close: true, reason: 'The existing proposals and six contributions identify the release and rollback choices.' }
        } else if (tools.has('ProposeDecisions')) {
          name = 'ProposeDecisions'
          args = { decisions: [{ question, options: [{ label: 'Staged' }, { label: 'Immediate' }] }] }
        } else if (tools.has('SubmitBallot')) {
          assert.equal(decisions.length, 1)
          name = 'SubmitBallot'
          args = { votes: [{ decision: decisions[0].decisionId,
            ranking: decisions[0].options.map(option => option.optionId), abstain: false, reason: 'Retain rollback' }] }
          ready = () => gate.ballots && (unlimited || assignment.yourAlias !== 'Member 1' || gate.chairBallot)
        } else if (tools.has('SubmitPlan')) {
          const version = assignment.purpose.planVersion
          assert.equal(version, observed.drafts.length + 1)
          assert.ok(version <= finalVersion, 'The chair must finish after a narrowed draft and independent audit')
          if (version === finalVersion) {
            const revision = data.find(item => item?.kind === 'plan_revision')
            assert.match(revision?.instruction ?? '', /narrowest scope/)
            assert.ok(revision.requestedGoal)
          }
          if (version > 1) assert.ok(JSON.stringify(data).includes(reservation), 'The host must see the earlier audit objection')
          observed.drafts.push(version)
          name = 'SubmitPlan'
          args = { conclusion: 'Use the staged release and keep the current rollback flag.',
            actions: [{ step: 'Deploy to staging behind the existing flag', verification: 'Health checks pass; disable the flag if they fail' }],
            markdown: !unlimited && version === finalVersion
              ? 'Limit this plan to staging. Keep the existing flag; a production rollback threshold has not been verified.'
              : `# Staged release ${version}\n\nUse staging first. Verify health checks. Roll back by disabling the existing flag.\n\n## Unresolved reservation\n${reservation}`,
            decisionCoverage: decisions.map(decision => ({ decision: decision.decisionId, section: 'Staged release' })) }
          if (version === 2 || version === 3) {
            const schema = body.tools.find(tool => tool.function.name === 'SubmitPlan').function.parameters
            assert.deepEqual(schema.properties.baseVersion.enum, [version - 1])
            const revision = data.find(item => item?.kind === 'plan_revision')
            assert.ok(revision.plan.includes('Verify health checks.'))
            args = { baseVersion: version - 1, edits: [{ field: 'markdown',
              old: '# Staged release ' + (version - 1), new: '# Staged release ' + version }] }
          }
        } else {
          assert.ok(tools.has('SubmitAudit'))
          observed.audits.push(assignment.purpose.planVersion)
          name = 'SubmitAudit'
          const approved = !unlimited && assignment.purpose.planVersion === finalVersion
          args = { faithful: approved, issues: approved ? [] : [{ problem: reservation }] }
        }
        observed.calls.push({ requestNumber, purpose: assignment.purpose.type, tool: name, atMs: Date.now() })
        return [{ ready, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-convergence-${requestNumber}`,
          type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }, { finishReason: 'tool_calls' }]
      } catch (failure) {
        observed.errors.push(failure.message)
        return [{ finishReason: 'stop' }]
      }
    })
    const model = await startApprovalModelFixture(context, {
      responseSteps: script.steps, usage: { prompt_tokens: 256, completion_tokens: 128, total_tokens: 384 },
    })
    context.addCleanup('retain convergence limit observations', () => context.writeArtifactJsonInternal('convergence-model.json', {
      ...observed, outcomes: model.requestOutcomes,
    }))
    const { page, workbench, binarySha256 } = await createStudioGroupViaRpc(context, model, {
      topic: unlimited ? 'Host concludes an unlimited discussion' : 'Converge at the configured limits', members: ['Architect', 'Reviewer'],
      ...(unlimited ? {} : { budget: { discussionMessages: 2 } }),
      groupSettings: { auto_adopt_decisions: true, max_plan_revisions: 2, quiet_countdown_secs: 1, ...(!unlimited && { ballot_timeout_secs: 3 }) },
    })
    const room = workbench.getByTestId('group-chat-room')
    const roomId = await room.getAttribute('data-room-id')
    assert.ok(roomId)
    const origin = new URL(page.url()).origin
    const rpc = await openPageGatewayRpc(context, page,
      { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'convergence-limit-observer')
    await initializeRpc(rpc, 'convergence-limit-observer', {
      integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
    })
    const state = async () => (await rpc.request('group/read', { roomId, limit: 1 })).room
    const created = await state()
    assert.equal(created.policy.maxPlanRevisions, 2)
    assert.equal(created.policy.bidWindowMs, 20000, 'Use the product bid window so Native preparation fits before its deadline')
    assert.equal(created.budget.totalTokens ?? null, null)
    assert.equal(created.budget.discussionMessages ?? null, unlimited ? null : 2)
    let votingDeadlineFailure = null
    let finalDeadlineFailure = null
    observed.timing.startRequestedAt = Date.now()
    await startConfiguredMeeting(room)
    try {
      await expect(room).toHaveAttribute('data-phase', 'voting', { timeout: 30000 })
    } catch (failure) {
      votingDeadlineFailure = failure
      observed.timing.votingDeadlineAt = Date.now()
      await context.writeArtifactJsonInternal('convergence-voting-deadline-failure.json', {
        room: await state().catch(() => null),
        events: await readStudioGroupEvents(rpc, roomId).catch(() => null), observed,
      })
      // Bounded downstream observation never changes the original failing deadline.
      await expect(room).toHaveAttribute('data-phase', 'voting', { timeout: 30000 }).catch(() => { throw failure })
    }
    observed.timing.votingVisibleAt = Date.now()
    if (observed.speeches !== expectedSpeeches) {
      await context.writeArtifactJsonInternal('convergence-speech-count-failure.json', {
        expectedSpeeches, observed, room: await state().catch(() => null),
        events: await readStudioGroupEvents(rpc, roomId).catch(() => null),
      })
    }
    assert.equal(observed.speeches, expectedSpeeches)
    assert.equal((await state()).usage.discussionMessages, expectedSpeeches)
    observed.timing.ballotsReleasedAt = Date.now()
    gate.ballots = true
    if (!unlimited) {
      // Keep the chair on its own vote while another member finishes. The host must
      // check in and continue the same meeting without admitting a second chair call.
      await expect.poll(async () => {
        const rows = await readStudioGroupEvents(rpc, roomId)
        const chairVote = rows.find(row => row.kind === 'CallStarted' && row.payload.memberId === created.author && row.payload.purpose.type === 'ballot')
        if (!chairVote) return false
        const checkedIn = rows.some(row => row.kind === 'CallActivity' && row.payload.callId === chairVote.payload.callId && row.payload.activity === 'chair_check_in')
        const peerVoted = rows.some(row => row.kind === 'CallSettled' && row.payload.memberId !== created.author && row.payload.purpose.type === 'ballot' && row.payload.outcome === 'submitted')
        return checkedIn && peerVoted
      }, { timeout: 30000 }).toBe(true)
      assert.equal((await state()).paused ?? null, null)
      gate.chairBallot = true
    }
    try {
      await expect.poll(async () => { const current = await state(); return [current.phase, current.plan?.version] }, { timeout: 30000 }).toEqual([terminalPhase, finalVersion])
      observed.timing.finalVisibleAt = Date.now()
    } catch (failure) {
      finalDeadlineFailure = failure
      observed.timing.finalDeadlineAt = Date.now()
      // Preserve the original deadline failure and inspect only the owned public state.
      const current = await state().catch(() => null)
      observed.timing.failureStateReadAt = Date.now()
      const history = await readStudioGroupEvents(rpc, roomId).catch(() => null)
      await context.writeArtifactJsonInternal('convergence-deadline-failure.json', {
        room: current, events: history, observed,
      })
      await expect.poll(async () => { const current = await state(); return [current.phase, current.plan?.version] }, { timeout: 30000 }).toEqual([terminalPhase, finalVersion]).catch(() => { throw failure })
      observed.timing.finalVisibleAt = Date.now()
    }
    const final = await state()
    assert.equal(final.paused ?? null, null)
    assert.equal(final.plan.version, finalVersion)
    assert.match(final.plan.conclusion, /staged release/)
    assert.equal(final.plan.actions.length, 1)
    assert.ok(final.plan.markdown.includes(unlimited ? reservation : 'not been verified'))
    assert.equal(final.plan.audits.length, 1)
    assert.equal(final.plan.audits[0].report.faithful, !unlimited)
    assert.deepEqual(final.plan.audits[0].report.issues.map(issue => issue.problem), unlimited ? [reservation] : [])
    assert.deepEqual(observed.drafts, [1, 2, 3, 4, 5])
    assert.deepEqual(observed.audits, [1, 2, 3, 4, 5])
    const rows = await readStudioGroupEvents(rpc, roomId)
    const convergenceCalls = rows.filter(row => row.kind === 'CallStarted' && row.payload.purpose.type === 'converge')
    const judgments = rows.filter(row => row.kind === 'CallSettled' && row.payload.purpose.type === 'converge')
    assert.equal(observed.speeches, expectedSpeeches)
    assert.equal(observed.convergence.length, unlimited ? 1 : 0)
    assert.equal(convergenceCalls.length, unlimited ? 1 : 0)
    assert.equal(judgments.length, unlimited ? 1 : 0)
    if (unlimited) {
      assert.equal(convergenceCalls[0].payload.memberId, created.author, 'Only the designated host judges convergence')
      assert.equal(judgments[0].payload.callId, convergenceCalls[0].payload.callId)
      assert.equal(judgments[0].payload.outcome, 'submitted')
      assert.equal(judgments[0].payload.submission.type, 'convergence_judged')
      assert.equal(judgments[0].payload.submission.close, true)
    }
    assert.equal(rows.filter(row => row.kind === 'PhaseChanged' && row.payload.reason === 'plan_returned').length, 2)
    assert.equal(rows.filter(row => row.kind === 'PhaseChanged' && row.payload.from === 'awaiting_final' && row.payload.snapshot.phase === 'drafting' && row.payload.reason === 'completed').length, 2)
    assert.equal(rows.filter(row => row.kind === 'PlanVoided').length, 2)
    assert.equal(rows.some(row => row.kind === 'PlanFinalized'), !unlimited)
    assert.equal(rows.some(row => row.kind === 'RoomEnded'), unlimited)
    assert.equal(rows.filter(row => row.kind === 'CallSettled' && row.payload.outcome === 'submitted' &&
      row.payload.submission?.type === 'member_message').length, expectedSpeeches)
    assert.deepEqual(observed.errors, [])
    await expect(room).toHaveAttribute('data-phase', terminalPhase)
    if (unlimited) await expect(room.getByRole('status').filter({ hasText: /No plan was approved|没有可执行的定稿/ })).toBeVisible()
    else await expect(room.getByTestId('group-chat-final-message')).toContainText('Deploy to staging')
    const result = { actualElectron: true, binarySha256, speechLimit: unlimited ? null : 2, acceptedSpeeches: observed.speeches,
      roomTokenLimit: null, hostJudgedConvergence: unlimited,
      revisionLimit: 2, hostRepairs: 2, finalPlanVersion: finalVersion, unresolvedObjectionRetained: unlimited,
      terminalPhase, offlineProviderCalls: model.requests.length,
      initialVotingDeadlineMet: votingDeadlineFailure === null,
      initialFinalizationDeadlineMet: finalDeadlineFailure === null }
    await context.writeArtifactJsonInternal(votingDeadlineFailure || finalDeadlineFailure
      ? 'convergence-functional-observation.json' : 'convergence-limit-result.json', result)
    if (votingDeadlineFailure) throw votingDeadlineFailure
    if (finalDeadlineFailure) throw finalDeadlineFailure
    return result
  })
}
