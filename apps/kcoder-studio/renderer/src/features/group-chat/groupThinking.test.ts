import { expect, it } from 'vitest'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { mentionedMembers } from './groupMentions'
import { thinkingMembers } from './groupThinking'

it('shows only unresolved current meeting calls and clears on settlement, pause or finalization', () => {
  const room = { ...fixtures.GroupChatCreateResult[0].value.room, phase: 'proposing', phaseGeneration: 2 } as GroupRoomState
  const member = room.members[0].profile
  const started = (callId: string, type = 'proposal', generation = 2) => ({
    kind: 'CallStarted', sequence: 2, payload: { callId, memberId: member.memberId,
      purpose: { type }, snapshot: { phaseGeneration: generation } },
  }) as PublicGroupEvent
  const settled = { kind: 'CallSettled', sequence: 3, payload: { callId: 'a' } } as PublicGroupEvent
  expect(thinkingMembers([started('a')], room)).toMatchObject([{name: member.displayName, canSteer: true}])
  const peer = { ...member, memberId: 'peer', displayName: 'Peer' }
  const parallel = { ...room, members: [...room.members, { ...room.members[0], profile: peer }] }
  const second = started('b') as Extract<PublicGroupEvent, { kind: 'CallStarted' }>
  second.payload.memberId = peer.memberId
  const direction = { kind: 'UserMessage', sequence: 3, payload: { content: 'Check the official version', mentions: [peer.memberId], interrupt: false } } as PublicGroupEvent
  const update = { kind: 'CallActivity', sequence: 4, payload: { callId: 'b', activity: 'reading', instructionSequence: 3, plan: ['Find the official version'], step: 0 } } as PublicGroupEvent
  const twins = [room.members[0], { ...room.members[0], profile: { ...member, memberId: 'other', alias: 'other' } }]
  expect(mentionedMembers('@' + member.displayName + '〔other〕 check this', twins)).toEqual(['other'])
  const pending = thinkingMembers([started('a'), second, direction], parallel)
  expect(pending[0].instruction).toBeUndefined()
  expect(pending[1].instruction?.sequence).toBe(3)
  expect(pending[1].update).toBeUndefined()
  expect(thinkingMembers([started('a'), second, direction, update, settled], parallel))
    .toMatchObject([{ name: 'Peer', update: { instructionSequence: 3, activity: 'reading' } }])
  const readOnly = {kind:'ConsultAsked',sequence:5,payload:{question:'当前进度是？',targets:[],meetingFollowUp:true}} as PublicGroupEvent
  const plan = { ...update, payload: {...update.payload, plan:['Read source','Compare versions','Check references'],step:1} } as PublicGroupEvent
  const tick = { ...update, sequence:6, payload:{...update.payload,plan:[],step:0,activity:'searching'} } as PublicGroupEvent
  expect(thinkingMembers([second,direction,plan,readOnly,tick], parallel)[0].update).toMatchObject({
    plan:['Read source','Compare versions','Check references'],step:1,activity:'searching',
  })
  expect(thinkingMembers([started('a'), settled], room)).toEqual([])
  expect(thinkingMembers([started('b', 'message_summary'), started('c', 'consult_answer'), started('d', 'proposal', 1)], room)).toEqual([])
  expect(thinkingMembers([started('a')], { ...room, phase: 'finalized' })).toEqual([])
  expect(thinkingMembers([started('a')], { ...room, paused: 'user' })).toEqual([])
})

it('keeps the member’s last plan and public finding when the chair checks in and advances', () => {
  const room = { ...fixtures.GroupChatCreateResult[0].value.room, phase: 'reviewing', phaseGeneration: 3 } as GroupRoomState
  const memberId = room.members[0].profile.memberId
  const events = [
    { kind: 'CallStarted', sequence: 1, atMs: 100, payload: {callId: 'a', memberId,
      purpose: {type:'proposal'}, snapshot: {phaseGeneration:2}} },
    { kind: 'CallActivity', sequence: 2, atMs: 300, payload: {callId:'a',activity:'reading',
      plan:['Read source','Compare figures'], step:1, caption:'Revenue increased.'} },
    { kind: 'CallActivity', sequence: 3, atMs: 500, payload: {callId:'a',activity:'chair_check_in',plan:[],step:0} },
  ] as PublicGroupEvent[]
  expect(thinkingMembers(events, room, true)).toMatchObject([{advanced:true, chairCheckIn:true, updatedAt:300,
    update:{step:1,caption:'Revenue increased.',plan:['Read source','Compare figures']}}])
  const pulse = {kind:'CallActivity', sequence:4, atMs:900,
    payload:{callId:'a',activity:'streaming',plan:[],step:0}} as PublicGroupEvent
  expect(thinkingMembers([...events, pulse], room, true)).toMatchObject([{updatedAt:900, chairCheckIn:true,
    update:{activity:'streaming', step:1, caption:'Revenue increased.', plan:['Read source','Compare figures']}}])
})
