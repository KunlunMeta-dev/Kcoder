import assert from 'node:assert/strict'
import { isContract } from '../../../shared/generated/validator.mjs'
import { waitFor } from '../../harness/run-context.mjs'
import { groupProviderScript } from './group-chat-studio-fixture.mjs'

function requestData(body) {
  return body.messages.flatMap(message => {
    const blocks = Array.isArray(message.content) ? message.content.map(block => block.text) : [message.content]
    return blocks.flatMap(text => {
      if (typeof text !== 'string') return []
      try { return [JSON.parse(text)] } catch { return [] }
    })
  })
}

/** Script the owned source turn and meeting; inspect only synthetic context markers. */
export function sourceContextResponses(prompt, reply, observed) {
  return groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 24, 'Bound the owned source-context protocol fixture')
      const data = requestData(body)
      const assignment = data.find(item => item?.kind === 'assignment')
      if (!assignment) {
        assert.equal(observed.ordinaryRequests++, 0, 'Never replay the original conversation turn')
        assert.ok(JSON.stringify(body.messages).includes(prompt))
        observed.ordinaryRequestAtMs = Date.now()
        return [{ delta: { role: 'assistant', content: reply } }, { finishReason: 'stop' }]
      }
      const source = data.find(item => item?.kind === 'source_conversation')
      assert.ok(source, 'Every formal member and host request must receive the captured source')
      assert.equal(source.messages, 2)
      assert.equal(source.earlierMessagesOmitted, false)
      assert.ok(source.transcript.includes(prompt))
      assert.ok(source.transcript.includes(reply))
      const tools = new Set(body.tools.map(tool => tool.function.name))
      let name, args
      if (tools.has('SubmitProposal')) {
        name = 'SubmitProposal'
        args = { title: 'Preserve the journal', summary: 'Retain recovery before snapshots',
          markdown: 'Keep the journal, then validate snapshots against it.', assumptions: [], risks: [] }
      } else if (tools.has('SubmitReview')) {
        name = 'SubmitReview'
        args = { reviews: data.filter(item => item?.kind === 'proposal' && item.speaker !== assignment.yourAlias)
          .map(item => ({ proposal: item.label, strengths: ['Preserves the source recovery requirement'] })) }
      } else if (tools.has('PassTurn') && (tools.has('RequestFloor') || tools.has('PostMessage'))) {
        name = 'PassTurn'
        args = {}
      } else if (tools.has('SubmitConvergence')) {
        name = 'SubmitConvergence'
        args = { close: true, reason: 'The proposals already identify the journal and snapshot choices.' }
      } else if (tools.has('ProposeDecisions')) {
        name = 'ProposeDecisions'
        args = { decisions: [{ question: 'Which recovery source should remain authoritative?',
          options: [{ label: 'Journal' }, { label: 'Snapshot only' }] }] }
      } else if (tools.has('SubmitBallot')) {
        assert.ok(observed.meeting.some(item => item.kind === 'ProposeDecisions'))
        return [{ ready: () => false }]
      } else {
        throw new Error(`Unexpected tools before the manual decision checkpoint: ${[...tools].join(', ')}`)
      }
      observed.meeting.push({ kind: name, alias: assignment.yourAlias, requestNumber, atMs: Date.now(),
        includesPrompt: true, includesReply: true, sourceMessages: source.messages })
      return [
        { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `owned-source-${requestNumber}`,
          type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
        { finishReason: 'tool_calls' },
      ]
    } catch (error) {
      observed.errors.push(error.message)
      return [{ delta: { role: 'assistant', content: 'Owned source fixture rejected the request' } }, { finishReason: 'stop' }]
    }
  })
}

/** Verify actual Native request consumers without changing the original conversation. */
export async function verifySourceContextConsumers(context, rpc, roomId, source, observed) {
  const original = await rpc.request('thread/read', { threadId: source.threadId, limit: 8 })
  assert.equal(original.messages.length, 2)
  const read = async () => (await rpc.request('group/read', { roomId, limit: 1 })).room
  const before = await read()
  assert.deepEqual(before.charter.source, source)
  assert.equal(before.policy.autoAdoptDecisions ?? false, false)
  const params = { roomId, expectedSequence: before.lastSequence,
    charter: { topic: 'Source conversation recovery decision',
      goal: 'Compare the journal and snapshots using the original conversation.' } }
  assert.equal(isContract('GroupChatCharterUpdateParams', params), true)
  const updated = await rpc.request('group/charter/update', params)
  assert.deepEqual(updated.room.charter.source, source, 'Changing the topic retains the captured source identity')
  await rpc.request('group/start', { roomId, expectedSequence: updated.room.lastSequence })
  let current
  await waitFor(async () => {
    assert.deepEqual(observed.errors, [])
    current = await read()
    assert.equal(current.paused ?? null, null, 'The source-context meeting must remain healthy')
    const checkpoint = current.policy.automaticWorkflow ? 'voting' : 'listing_decisions'
    return current.phase === checkpoint && current.decisions.length === 1
  }, 30000, 'source context reaches both proposals and the designated host decision request')
  const members = current.members.filter(member => member.profile.role !== 'recorder')
  const proposals = observed.meeting.filter(item => item.kind === 'SubmitProposal')
  assert.deepEqual(proposals.map(item => item.alias).sort(), members.map(member => member.profile.alias).sort())
  const host = members.find(member => member.profile.memberId === current.author)
  assert.ok(host)
  assert.deepEqual(observed.meeting.filter(item => item.kind === 'ProposeDecisions').map(item => item.alias), [host.profile.alias])
  assert.deepEqual(current.charter.source, source, 'Meeting calls never replace the stable source snapshot')
  const after = await rpc.request('thread/read', { threadId: source.threadId, limit: 8 })
  assert.deepEqual(after.messages, original.messages, 'The original conversation messages remain byte-equivalent')
  assert.deepEqual(after.thread, original.thread, 'The meeting must not change the original thread metadata')
  await context.writeArtifactJsonInternal('source-model-context-consumers.json', {
    actualNativeRequests: true, memberProposals: proposals.length, hostDecisionRequests: 1,
    stableSourceSnapshot: true, originalConversationUnchanged: true,
    originalThreadMetadataUnchanged: true,
    sourceMessages: source.messages, modelReasoningNotUnderTest: true,
  })
}
