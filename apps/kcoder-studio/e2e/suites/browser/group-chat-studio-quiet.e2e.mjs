import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript } from './group-chat-studio-fixture.mjs'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-quiet',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron and Native with bounded local proposals, reviews and floor passes',
}, async context => {
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    assert.ok(memberRequestNumber <= 10)
    const tools = body.tools.map(tool => tool.function.name)
    let name = 'PassTurn'
    let args = {}
    if (tools.includes('SubmitProposal')) {
      name = 'SubmitProposal'
      args = { title: 'Owned quiet proposal', summary: 'Keep the floor open', markdown: 'Check the quiet transition.', assumptions: [], risks: [] }
    } else if (tools.includes('SubmitReview')) {
      name = 'SubmitReview'
      const data = body.messages.flatMap(message => {
        const blocks = Array.isArray(message.content) ? message.content.map(block => block.text) : [message.content]
        return blocks.flatMap(text => {
          if (typeof text !== 'string') return []
          try { return [JSON.parse(text)] } catch { return [] }
        })
      })
      const alias = data.find(item => item.kind === 'assignment')?.yourAlias
      const proposals = data.filter(item => item.kind === 'proposal' && item.speaker !== alias)
      assert.equal(proposals.length, 1)
      args = { reviews: [{ proposal: proposals[0].label, strengths: ['Checks the correct timer'] }] }
    }
    assert.ok(tools.includes(name))
    return [
      { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `quiet-${requestNumber}`,
        type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
      { finishReason: 'tool_calls' },
    ]
  })
  const model = await startApprovalModelFixture(context, {
    responseSteps: script.steps,
  })
  const { binarySha256, page, workbench } = await createStudioGroup(context, model, {
    topic: 'Owned discussion quiet countdown',
    groupSettings: { quiet_countdown_secs: 20 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const baseUrl = new URL(page.url()).origin
  const rpc = await openPageGatewayRpc(context, page, { baseUrl, wsUrl: baseUrl.replace(/^http/, 'ws') }, 'quiet-observer')
  await initializeRpc(rpc, 'quiet-observer', { integrationScopeV1: true, groupChatSetupV1: true })
  await startConfiguredMeeting(room)
  const keep = room.getByRole('button', { name: /^(Continue discussion|继续讨论)$/ })
  await expect(keep).toBeVisible({ timeout: 15000 })
  const { room: before } = await rpc.request('group/read', { roomId, limit: 1 })
  assert.equal(before.phase, 'discussing')
  assert.ok(before.floor.quiet)
  await keep.press('Enter')
  await waitFor(async () => {
    const changed = await rpc.request('group/read', { roomId, afterSequence: before.lastSequence, limit: 16 })
    assert.equal(changed.room.phase, 'discussing')
    return changed.events.some(event => event.kind === 'QuietCancelled' && event.payload.reason === 'user_typing')
  }, 7000, 'the confirmed quiet cancellation')
  await expect(keep).toHaveCount(0)
  await expect(room.getByRole('paragraph').filter({ hasText: /^(Discussion|讨论)$/ })).toBeFocused()
  await room.getByRole('button', { name: /^(Pause|暂停)$/ }).click()
  return { binarySha256, actualElectron: true, confirmedQuietCancellation: true,
    discussionRetained: true, focusReturned: true, offlineProviderCalls: model.requests.length }
})
