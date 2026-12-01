import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript, openMoreControls } from './group-chat-studio-fixture.mjs'

const nextMessage = 'The invited member can consider this new round.'
const newcomer = 'Newcomer'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-join',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron and Native membership with deterministic local Provider responses',
}, async context => {
  const held = [{ ready: () => false }]
  const calls = []
  const speeches = []
  const errors = []
  // Users no longer post chat messages. A member's accepted message is what opens the next
  // discussion round, so the first bidder's floor request is held until the invite settles.
  const gate = { speak: false, newcomerAlias: null }
  const tool = (requestNumber, name, args, ready) => [
    { ready, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-join-${requestNumber}`, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] } },
    { finishReason: 'tool_calls' },
  ]
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 20)
      const tools = body.tools.map(tool => tool.function.name)
      if (tools.includes('SubmitProposal')) return held
      const data = body.messages.flatMap(message => {
        const parts = Array.isArray(message.content) ? message.content.map(part => part.text) : [message.content]
        return parts.flatMap(text => {
          try { return [JSON.parse(text)] } catch { return [] }
        })
      })
      const alias = data.find(message => message?.kind === 'assignment')?.yourAlias
      assert.ok(alias)
      if (tools.includes('PostMessage')) {
        speeches.push({ alias, requestNumber })
        assert.equal(speeches.length, 1)
        return tool(requestNumber, 'PostMessage', { content: nextMessage })
      }
      assert.deepEqual([...tools].sort(), ['PassTurn', 'RequestFloor'])
      const next = JSON.stringify(body.messages).includes(nextMessage)
      calls.push({ alias, next, requestNumber })
      if (calls.length === 1) return tool(requestNumber, 'RequestFloor', { tag: 'add', importance: 3, reason: 'Open the next round' }, () => gate.speak)
      // Hold the newcomer's bid so the room stays in this round while it is inspected.
      if (alias === gate.newcomerAlias) return held
      return tool(requestNumber, 'PassTurn', {})
    } catch (error) {
      errors.push(error.message)
      return [{ finishReason: 'stop' }]
    }
  })
  const model = await startApprovalModelFixture(context, {
    responseSteps: script.steps,
  })
  context.addCleanup('record join fixture outcomes', () => context.writeArtifactJsonInternal('join-model-observation.json', {
    requests: model.requests.length, outcomes: model.requestOutcomes, bids: calls, speeches, errors,
  }))
  const { binarySha256, page, workbench } = await createStudioGroup(context, model, {
    topic: 'Invite a member during discussion', groupSettings: { bid_window_secs: 60 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const origin = new URL(page.url()).origin
  const observer = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'join-observer')
  const initialized = await initializeRpc(observer, 'join-legacy-peer', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
  })
  assert.equal(initialized.capabilities.experimental.groupChatRuntimeV1, true)
  assert.notEqual(initialized.capabilities.experimental.groupChatMemberJoinV1, true)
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

  await startConfiguredMeeting(room)
  await waitFor(() => script.record.member === 2, 10000, 'two owned proposals')
  const proposing = await state()
  assert.equal(proposing.phase, 'proposing')
  try {
    await observer.request('group/advance', { roomId, expectedSequence: proposing.lastSequence })
  } catch (error) {
    assert.match(error.message, /GROUP_CHAT_COMMAND_UNCONFIRMED/)
  }
  await expect(room).toHaveAttribute('data-phase', 'discussing')
  await waitFor(() => calls.length === 2, 10000, 'the original two floor bids')
  await waitFor(async () => (await events()).some(row => row.kind === 'CallSettled' && row.payload.purpose.type === 'floor_bid'),
    10000, 'one original bid has settled while the other remains held')
  assert.ok(calls.every(call => !call.next))

  const before = await state()
  await assert.rejects(observer.request('group/member/add', {
    roomId, expectedSequence: before.lastSequence,
    member: { displayName: 'Newcomer', workMode: 'kcoder', provider: 'fixture', model: 'group-fixture' },
  }), /GROUP_CHAT_DISABLED/)

  await openMoreControls(room)
  const invite = room.getByRole('button', { name: /^(Invite member|邀请成员)$/ })
  await invite.click()
  const dialog = page.getByTestId('group-chat-join-member')
  await dialog.getByRole('textbox', { name: /^(Display name|显示名称)$/ }).fill(newcomer)
  await dialog.getByRole('combobox', { name: /^(Model|模型)$/ }).selectOption({ value: JSON.stringify(['fixture', 'group-fixture']) })
  await dialog.getByRole('button', { name: /^(Confirm invite|确认邀请)$/ }).click()
  await expect(dialog).toBeHidden()
  // The portaled editor dismisses More controls. Focus returns to its visible trigger.
  await expect(room.getByTestId('group-chat-more')).not.toHaveAttribute('open', '')
  await expect(room.getByTestId('group-chat-more-toggle')).toBeFocused()
  const joined = await state()
  const member = joined.members.find(item => item.profile.displayName === newcomer)?.profile
  assert.ok(member)
  gate.newcomerAlias = member.alias
  assert.equal(joined.floor.roundSequence, before.floor.roundSequence)
  assert.ok(!calls.some(call => call.alias === member.alias))

  gate.speak = true
  await waitFor(() => calls.some(call => call.alias === member.alias && call.next), 15000, 'the new member’s bid in the new round')
  assert.equal(speeches.length, 1)
  assert.notEqual(speeches[0].alias, member.alias)
  const rows = await events()
  const joinedEvent = rows.find(row => row.kind === 'MemberJoined')
  assert.equal(joinedEvent?.payload.member.memberId, member.memberId)
  const next = rows.find(row => row.kind === 'CallSettled' && row.payload.submission?.type === 'member_message' &&
    row.payload.submission.content === nextMessage)
  assert.ok(next && joinedEvent.sequence < next.sequence)
  const starts = rows.filter(row => row.kind === 'CallStarted' && row.payload.memberId === member.memberId)
  assert.ok(starts.length > 0)
  assert.ok(starts.every(row => row.sequence > next.sequence && row.payload.purpose.roundSequence === next.sequence))
  assert.deepEqual(errors, [])
  return { binarySha256, actualElectron: true, admittedAfterNativePreparation: true,
    waitedForNextRound: true, newContextObserved: true, unnegotiatedPeerDenied: true,
    focusReturned: true, offlineProviderCalls: model.requests.length }
})
