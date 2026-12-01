import assert from 'node:assert/strict'
import test from 'node:test'
import { isContract } from '../../shared/generated/validator.mjs'
import { groupRoomFixtureDraft } from './group-room-draft.mjs'

test('blank and source probe requests follow the generated contract without product limits', () => {
  for (const source of [false, true]) {
    const params = { clientRequestId: 'owned-probe-request', decisionPolicyV2: true,
      draft: groupRoomFixtureDraft(), ...(source ? { sourceThreadId: 'owned-source-thread' } : {}) }
    assert.equal(isContract('GroupChatCreateParams', params), true)
    assert.deepEqual(params.draft.budget, {})
    delete params.draft.charter
    assert.equal(isContract('GroupChatCreateParams', params), false, 'an empty charter must still be represented')
  }
})

test('a convergence fixture opts into a finite speech limit without imposing a token limit', () => {
  const budget = { discussionMessages: 2 }
  const draft = groupRoomFixtureDraft({ budget })
  assert.equal(isContract('GroupChatCreateParams', {
    clientRequestId: 'owned-convergence-request', decisionPolicyV2: true, draft,
  }), true)
  assert.deepEqual(draft.budget, { discussionMessages: 2 })
  draft.budget.discussionMessages = 3
  assert.deepEqual(budget, { discussionMessages: 2 })
  assert.deepEqual(groupRoomFixtureDraft().budget, {})
})
