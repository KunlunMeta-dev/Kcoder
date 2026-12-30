import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createRoomFromWizard, groupProviderScript, openMoreControls, openStudioGroup, showRoomRecord } from './group-chat-studio-fixture.mjs'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-author',
  tier: 'full-integration',
  modelPolicy: 'Actual Electron and Native arbiter choice, handoff among deliberating members, recorder refusal and live author replacement with bounded deterministic Provider responses',
}, async context => {
  const authorRequests = []
  const errors = []
  const held = [{ ready: () => false }]
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 24)
      const tools = new Set(body.tools.map(tool => tool.function.name))
      if (tools.has('SubmitProposal') || tools.has('RequestFloor')) return held
      assert.ok(tools.has('ProposeDecisions'))
      const messages = body.messages.flatMap(message =>
        Array.isArray(message.content) ? message.content.map(part => part.text) : [message.content],
      )
      const assignment = messages.flatMap(text => {
        try { return [JSON.parse(text)] } catch { return [] }
      }).find(message => message?.kind === 'assignment')
      assert.ok(assignment)
      authorRequests.push({ requestNumber, alias: assignment.yourAlias })
      if (authorRequests.length === 1) return held
      assert.equal(authorRequests.length, 2)
      const args = { decisions: [{ question: 'How should the new author proceed?', options: [{ label: 'Restore' }, { label: 'Replay' }] }] }
      return [
        { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-author-${requestNumber}`, type: 'function',
          function: { name: 'ProposeDecisions', arguments: JSON.stringify(args) } }] } },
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
  context.addCleanup('record author fixture outcomes', () => context.writeArtifactJsonInternal('author-model-observation.json', {
    calls: model.requests.length, outcomes: model.requestOutcomes, authorRequests, errors,
  }))
  const { binarySha256, page, workbench } = await openStudioGroup(context, model, { bid_window_secs: 60 })
  const room = workbench.getByTestId('group-chat-room')
  const origin = new URL(page.url()).origin
  const observer = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'author-observer')
  const initialized = await initializeRpc(observer, 'legacy-author-peer', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
  })
  assert.equal(initialized.capabilities.experimental.groupChatRuntimeV1, true)
  assert.notEqual(initialized.capabilities.experimental.groupChatAuthorControlV1, true)
  const owner = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'author-owner')
  const negotiated = await initializeRpc(owner, 'author-control-owner', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true, groupChatAuthorControlV1: true,
  })
  assert.equal(negotiated.capabilities.experimental.groupChatAuthorControlV1, true)
  let roomId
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

  // A Studio-created room has a recorder beside the deliberating members. The arbiter the
  // wizard chose is the author; the role moves among deliberating members and never to
  // the recorder, which only keeps the record.
  await createRoomFromWizard({ page, workbench }, { topic: 'Arbiter handoff with a recorder', arbiter: 'Reviewer' })
  roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  await startConfiguredMeeting(room)
  await expect(room).toHaveAttribute('data-phase', 'proposing')
  // Both held proposals reach the Provider before later request counts are taken.
  await waitFor(() => script.record.member === 2, 10000, 'the recorder room’s two held proposals')
  const recorderRoom = await state()
  const recorder = recorderRoom.members.find(item => item.profile.role === 'recorder')?.profile
  assert.ok(recorder)
  const named = name => recorderRoom.members.find(item => item.profile.displayName === name)?.profile
  const [chosenArbiter, other] = [named('Reviewer'), named('Architect')]
  assert.ok(chosenArbiter && other)
  assert.equal(recorderRoom.author, chosenArbiter.memberId)
  assert.notEqual(recorderRoom.author, recorder.memberId)
  await openMoreControls(room)
  // The member list never offers the recorder the role, and the host refuses one sent directly.
  await expect(room.getByRole('button', { name: new RegExp(`^(Make ${recorder.displayName} the author|由 ${recorder.displayName} 执笔)$`) })).toHaveCount(0)
  await assert.rejects(owner.request('group/author/set', {
    roomId, expectedSequence: (await state()).lastSequence, memberId: recorder.memberId,
  }), /GROUP_CHAT_INVALID_STATE/)
  assert.equal((await state()).author, chosenArbiter.memberId)
  // Handing the role to the other deliberating member is allowed.
  const handoffButton = room.getByRole('button', { name: /^(Make Architect the author|由 Architect 执笔)$/ })
  await handoffButton.scrollIntoViewIfNeeded()
  const geometry = await handoffButton.evaluate(button => {
    const rect = button.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    const panel = button.closest('details')
    const body = panel?.querySelector('.studio-card-body')
    const summary = panel?.querySelector('summary')
    const box = element => element ? ({ x: element.getBoundingClientRect().x, y: element.getBoundingClientRect().y,
      width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height }) : null
    return { targetOwnsPoint: button === hit || button.contains(hit),
      button: box(button), summary: box(summary), body: box(body) }
  })
  await context.writeArtifactJsonInternal('author-handoff-hit-target.json', geometry)
  assert.equal(geometry.targetOwnsPoint, true, 'The advanced header must not cover the member handoff')
  await handoffButton.click()
  await waitFor(async () => (await state()).author === other.memberId, 10000, 'the confirmed handoff to Architect')
  const handedOff = (await events()).filter(row => row.kind === 'AuthorHandoff')
  assert.deepEqual(handedOff.map(row => row.payload.memberId), [other.memberId])
  await expect(room.getByRole('button', { name: /^(Make Reviewer the author|由 Reviewer 执笔)$/ })).toBeVisible()
  await expect(room.getByRole('button', { name: /^(Make Architect the author|由 Architect 执笔)$/ })).toHaveCount(0)
  await room.getByRole('button', { name: /^(End room|结束群聊)$/ }).click()
  await room.getByRole('button', { name: /^(Confirm end room|确认结束群聊)$/ }).click()
  await expect(room).toHaveAttribute('data-phase', 'closed')

  // A room without a recorder (created over RPC, as older clients did) still supports a
  // live author handoff from the Studio member controls.
  const topic = 'Handoff an active author'
  const draft = {
    charter: { topic, goal: 'Verify a live author handoff' },
    members: ['Architect', 'Reviewer'].map(displayName => ({ displayName, workMode: 'kcoder', provider: 'fixture', model: 'group-fixture' })),
    author: 0, language: 'en', budget: { totalTokens: 200000, discussionMessages: 15 },
  }
  assert.deepEqual((await owner.request('group/validate', draft)).errors, [])
  roomId = (await owner.request('group/create', { clientRequestId: 'owned-author-handoff-room', draft })).room.roomId
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(workbench).toBeVisible({ timeout: 15000 })
  await workbench.getByRole('button', { name: topic, exact: true }).click()
  await expect(room).toHaveAttribute('data-room-id', roomId)
  await expect(workbench.getByRole('heading', { name: topic })).toBeVisible()
  const baseline = script.record.member

  async function advance(from, target, requestCount) {
    await waitFor(() => script.record.member >= baseline + requestCount, 10000, `owned calls in ${from}`)
    const before = await state()
    assert.equal(before.phase, from)
    try {
      await observer.request('group/advance', { roomId, expectedSequence: before.lastSequence })
    } catch (error) {
      assert.match(error.message, /GROUP_CHAT_COMMAND_UNCONFIRMED/)
    }
    await expect(room).toHaveAttribute('data-phase', target, { timeout: 20000 })
  }

  await startConfiguredMeeting(room)
  await expect(room).toHaveAttribute('data-phase', 'proposing')
  await advance('proposing', 'discussing', 2)
  await advance('discussing', 'listing_decisions', 4)
  await waitFor(() => authorRequests.length === 1, 10000, 'the original author’s held decision call')
  const before = await state()
  const reviewer = before.members.find(item => item.profile.displayName === 'Reviewer')?.profile
  assert.ok(reviewer)
  const architect = before.members.find(item => item.profile.memberId === before.author)?.profile
  assert.equal(architect.displayName, 'Architect')
  assert.equal(authorRequests[0].alias, architect.alias)
  await assert.rejects(observer.request('group/author/set', {
    roomId, expectedSequence: before.lastSequence, memberId: reviewer.memberId,
  }), /GROUP_CHAT_DISABLED/)

  await openMoreControls(room)
  await room.getByRole('button', { name: /^(Make Reviewer the author|由 Reviewer 执笔)$/ }).click()
  await showRoomRecord(room)
  await expect(room.getByRole('heading', { name: 'How should the new author proceed?' })).toBeVisible({ timeout: 20000 })
  await waitFor(() => model.requestOutcomes.find(item => item.requestNumber === authorRequests[0].requestNumber)?.aborted,
    10000, 'the replaced author’s stream was cancelled')
  assert.deepEqual(authorRequests.map(item => item.alias), [architect.alias, reviewer.alias])
  const rows = await events()
  const handoff = rows.find(row => row.kind === 'AuthorHandoff')
  assert.equal(handoff?.payload.memberId, reviewer.memberId)
  const original = rows.find(row => row.kind === 'CallSettled' &&
    row.payload.memberId === architect.memberId && row.payload.purpose.type === 'list_decisions')
  assert.equal(original?.payload.cancelReason, 'author_changed')
  assert.equal(original?.payload.responseEffect, 'not_counted')
  const replacement = rows.find(row => row.kind === 'CallStarted' &&
    row.payload.memberId === reviewer.memberId && row.payload.purpose.type === 'list_decisions')
  assert.ok(handoff.sequence < original.sequence && original.sequence < replacement.sequence)
  assert.equal((await state()).author, reviewer.memberId)
  assert.deepEqual(errors, [])
  return { binarySha256, actualElectron: true, wizardArbiterIsAuthor: true, recorderAuthorRefused: true,
    deliberatingHandoff: true, previousAuthorCancelled: true,
    replacementStartedAfterSettlement: true, unnegotiatedPeerDenied: true, offlineProviderCalls: model.requests.length }
})
