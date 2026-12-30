import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroupViaRpc, groupProviderScript, groupTextWork } from './group-chat-studio-fixture.mjs'

/** Exercise recorder faults and user pauses through the registered summary suite. */
export async function verifyRecorderRecovery(source) {
  for (const scenario of ['recorder_failure', 'user_pause']) {
    await runE2E(source, {
      testId: `group-chat-studio-summary-${scenario}`,
      tier: 'full-integration',
      modelPolicy: 'Actual Electron and Native; deterministic recorder failures and held calls validate pause ownership, cancellation and ordered backfill only',
    }, async context => {
      const observed = { proposals: 0, failedSummaries: [], heldSummaries: [], errors: [] }
      let failRecorder = scenario === 'recorder_failure'
      let releaseSummary = scenario !== 'user_pause'
      const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
        try {
          assert.ok(memberRequestNumber <= 12, 'Bounded member calls in the recovery fixture')
          const tools = body.tools.map(tool => tool.function.name)
          if (tools.includes('SubmitProposal')) {
            observed.proposals++
            return [
              { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-record-${requestNumber}`, type: 'function',
                function: { name: 'SubmitProposal', arguments: JSON.stringify({
                  title: 'Reversible rollout', summary: 'Retain a rollback switch',
                  markdown: 'Stage the rollout and verify health checks.', assumptions: [], risks: [],
                }) } }] } },
              { finishReason: 'tool_calls' },
            ]
          }
          assert.ok(tools.includes('SubmitReview'))
          return [{ ready: () => false }]
        } catch (failure) {
          observed.errors.push(failure.message)
          return [{ finishReason: 'stop' }]
        }
      })
      const model = await startApprovalModelFixture(context, { responseSteps: request => {
        const work = groupTextWork(request.body)
        if (work?.kind === 'item_summary') {
          if (failRecorder) {
            observed.failedSummaries.push(request.requestNumber)
            assert.ok(observed.failedSummaries.length <= 2, 'The recorder must pause after two failed attempts')
            return [{ finishReason: 'stop' }]
          }
          if (!releaseSummary) {
            observed.heldSummaries.push(request.requestNumber)
            return [
              { ready: () => releaseSummary, delta: { role: 'assistant', content: 'Retain rollback and verify staging health checks.' } },
              { finishReason: 'stop' },
            ]
          }
        }
        return script.steps(request)
      } })
      context.addCleanup('retain recorder recovery evidence', () => context.writeArtifactJsonInternal('recorder-recovery-model.json', {
        scenario, ...observed, outcomes: model.requestOutcomes,
      }))
      const { page, workbench, binarySha256 } = await createStudioGroupViaRpc(context, model, {
        topic: `Recorder recovery: ${scenario}`, members: ['Architect', 'Reviewer'],
      })
      const room = workbench.getByTestId('group-chat-room')
      const roomId = await room.getAttribute('data-room-id')
      assert.ok(roomId)
      const origin = new URL(page.url()).origin
      const observer = await openPageGatewayRpc(context, page,
        { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, `recorder-${scenario}-observer`)
      await initializeRpc(observer, `recorder-${scenario}-observer`, {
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
        throw new Error('Recorder evidence exceeded the page budget')
      }
      const stalled = room.getByTestId('group-chat-recorder-paused')
      await startConfiguredMeeting(room)
      if (scenario === 'recorder_failure') {
        await expect(stalled).toBeVisible({ timeout: 30000 })
        assert.equal((await state()).paused, 'recorder_unavailable')
        assert.equal(observed.failedSummaries.length, 2)
        failRecorder = false
        await stalled.getByRole('button', { name: /^(Retry|重试)$/ }).click()
      } else {
        await waitFor(() => observed.heldSummaries.length === 1, 10000, 'the recorder holding the first summary')
        // A slow recorder must not hold back the independent meeting phase.
        await expect(room).toHaveAttribute('data-phase', 'reviewing', { timeout: 15000 })
        await room.getByRole('button', { name: /^(Pause|暂停)$/ }).click()
        await expect(room.getByRole('button', { name: /^(Resume|继续)$/ })).toBeVisible()
        assert.equal((await state()).paused, 'user')
        await waitFor(() => observed.heldSummaries.every(requestNumber => model.requestOutcomes
          .some(outcome => outcome.requestNumber === requestNumber && outcome.aborted)),
        10000, 'the user pause cancelling the pending summary')
        releaseSummary = true
        const callsAtPause = model.requests.length
        await new Promise(resolve => setTimeout(resolve, 1000))
        assert.equal((await state()).paused, 'user', 'A completed or cancelled summary cannot resume a user pause')
        assert.equal(model.requests.length, callsAtPause)
        await expect(stalled).toHaveCount(0)
        await room.getByRole('button', { name: /^(Resume|继续)$/ }).click()
      }
      await expect(stalled).toHaveCount(0)
      await expect(room.getByTestId('group-chat-item-summary')).toHaveCount(2, { timeout: 30000 })
      const recovered = await state()
      assert.equal(recovered.paused ?? null, null)
      // A member's own public summary can already be visible while the recorder is backfilling.
      await waitFor(async () => (await events()).filter(row =>
        row.kind === 'CallSettled' && row.payload.submission?.type === 'message_summarized').length >= 2,
      30000, 'both durable recorder submissions')
      const rows = await events()
      const proposals = rows.filter(row => row.kind === 'CallSettled' && row.payload.submission?.type === 'proposal')
      const summaries = rows.filter(row => row.kind === 'CallSettled' && row.payload.submission?.type === 'message_summarized')
      assert.equal(proposals.length, 2)
      assert.deepEqual(summaries.map(row => row.payload.submission.sourceSequence), proposals.map(row => row.sequence),
        'Backfill must summarize each original source once, in its original order')
      const pauses = rows.filter(row => row.kind === 'Paused')
      assert.deepEqual(pauses.map(row => row.payload.reason), [scenario === 'recorder_failure' ? 'recorder_unavailable' : 'user'])
      assert.equal(rows.filter(row => row.kind === 'Resumed').length, 1)
      assert.deepEqual(observed.errors, [])
      const result = { binarySha256, actualElectron: true, scenario, originalSourcesRetained: true,
        summariesBackfilledInOrder: true, duplicateSummaries: false,
        userPauseNotAutoResumed: scenario === 'user_pause',
        failureExplainedAndRetried: scenario === 'recorder_failure', offlineProviderCalls: model.requests.length }
      await context.writeArtifactJsonInternal('recorder-recovery-result.json', result)
      return result
    })
  }
}
