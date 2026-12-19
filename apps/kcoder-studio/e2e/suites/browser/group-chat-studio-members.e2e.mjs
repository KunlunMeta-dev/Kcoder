import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript, openMoreControls } from './group-chat-studio-fixture.mjs'

function groupData(body) {
  return body.messages.flatMap(message => {
    const parts = typeof message.content === 'string' ? [message.content] : message.content?.map(block => block.text) ?? []
    return parts.flatMap(text => {
      try { return [JSON.parse(text)] } catch { return [] }
    })
  })
}

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-members',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron and scoped Native member operations with a bounded local Provider',
}, async context => {
  const gate = { proposals: false, speech: null }
  const errors = []
  const reviewerAlias = 'Member 2'
  let requestedFloor = false
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 36)
      const messages = groupData(body)
      const assignment = messages.find(item => item?.kind === 'assignment')
      assert.ok(assignment)
      const tools = new Set(body.tools.map(item => item.function.name))
      let name, args, ready
      if (tools.has('SubmitProposal')) {
        name = 'SubmitProposal'
        args = { title: 'Recovery options', summary: 'Retain rollback', markdown: 'Keep the original journal.', assumptions: [], risks: [] }
        ready = () => gate.proposals
      } else if (tools.has('SubmitReview')) {
        name = 'SubmitReview'
        args = { reviews: messages.filter(item => item?.kind === 'proposal' && item.speaker !== assignment.yourAlias)
          .map(item => ({ proposal: item.label, strengths: ['Keeps rollback'] })) }
      } else if (tools.has('RequestFloor')) {
        if (assignment.yourAlias === reviewerAlias && !requestedFloor) {
          requestedFloor = true
          name = 'RequestFloor'
          args = { tag: 'add', importance: 3, reason: 'Compare the recovery options' }
        } else {
          name = 'PassTurn'
          args = {}
        }
      } else if (tools.has('PostMessage')) {
        gate.speech = requestNumber
        return [{ delta: { role: 'assistant', content: 'uncommitted speech' } }, { ready: () => false }]
      } else throw new Error('Unexpected fixture request')
      return [
        { ready, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-member-${requestNumber}`, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] } },
        { finishReason: 'tool_calls' },
      ]
    } catch (error) {
      errors.push(error.message)
      return [{ finishReason: 'stop' }]
    }
  })
  const model = await startApprovalModelFixture(context, {
    httpErrorPrompt: JSON.stringify(`"yourAlias":"${reviewerAlias}"`).slice(1, -1),
    httpErrorStatus: 401,
    httpErrorMatchLimit: 1,
    responseSteps: script.steps,
  })
  context.addCleanup('record deterministic member fixture outcomes', () => context.writeArtifactJsonInternal('member-model-observation.json', {
    calls: model.requests.length, outcomes: model.requestOutcomes, errors,
  }))
  const { binarySha256, page, workbench } = await createStudioGroup(context, model, {
    topic: 'Member operation acceptance', members: ['Architect', 'Reviewer', 'Observer'],
    groupSettings: { speak_timeout_secs: 120 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const origin = new URL(page.url()).origin
  const observer = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'member-read-observer')
  await initializeRpc(observer, 'group-member-read-observer', { integrationScopeV1: true, groupChatSetupV1: true })
  const state = async () => (await observer.request('group/read', { roomId, limit: 1 })).room
  const member = async name => (await state()).members.find(item => item.profile.displayName === name)

  assert.equal((await member('Reviewer')).profile.alias, reviewerAlias)
  await startConfiguredMeeting(room)
  // Member operations live behind the room's More controls disclosure.
  await openMoreControls(room)
  const restore = room.getByRole('button', { name: /^(Restore Reviewer|恢复 Reviewer)$/ })
  await expect(restore).toBeVisible({ timeout: 20000 })
  assert.equal((await member('Reviewer')).status.reason, 'authentication_failed')
  await restore.click()
  await waitFor(async () => (await member('Reviewer')).status.state === 'online', 10000, 'the authorized Native member restoration')
  gate.proposals = true
  await expect(room).toHaveAttribute('data-phase', 'discussing', { timeout: 30000 })
  await waitFor(() => gate.speech, 10000, 'the restored member’s live speech')
  const speaking = (await state()).floor.holder.memberId
  assert.equal(speaking, (await member('Reviewer')).profile.memberId)

  async function remove(name) {
    await room.getByRole('button', { name: new RegExp(`^(Remove|移除) ${name}$`) }).click()
    await room.getByRole('button', { name: /^(Remove member|确认移除)$/ }).click()
    await waitFor(async () => (await member(name)).status.state === 'removed', 10000, `removal of ${name}`)
  }
  await remove('Observer')
  assert.equal((await state()).floor.holder.memberId, speaking)
  assert.equal(model.requestOutcomes.find(item => item.requestNumber === gate.speech)?.closed, false)
  await remove('Reviewer')
  await waitFor(() => model.requestOutcomes.find(item => item.requestNumber === gate.speech)?.aborted, 10000, 'the removed member’s cancelled speech')
  await waitFor(async () => (await state()).paused === 'too_few_members', 10000, 'the durable too-few-members pause')
  let cursor = 0
  let cancelled = false
  for (let pageIndex = 0; pageIndex < 32; pageIndex++) {
    const chunk = await observer.request('group/read', { roomId, afterSequence: cursor })
    cancelled ||= chunk.events.some(event => event.kind === 'CallSettled' && event.payload.memberId === speaking &&
      event.payload.purpose.type === 'speak' && event.payload.cancelReason === 'member_removed')
    if (chunk.nextAfterSequence >= chunk.observedThrough) break
    cursor = chunk.nextAfterSequence
  }
  assert.equal(cancelled, true)
  assert.deepEqual(errors, [])
  return { binarySha256, actualElectron: true, restoredFreshEngine: true, unrelatedSpeechPreserved: true,
    ownedSpeechCancelled: true, tooFewMembersPaused: true, offlineProviderCalls: model.requests.length }
})
