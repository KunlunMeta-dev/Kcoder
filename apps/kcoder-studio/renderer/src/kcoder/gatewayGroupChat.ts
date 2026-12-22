import {
  isGroupChatCallProcessResult,
  isGroupChatCreateResult,
  isGroupChatControlResult,
  isGroupChatDeleteResult,
  isGroupChatListResult,
  isGroupChatReadResult,
  isGroupChatValidateResult,
  type GroupChatArbitrationSetParams,
  type GroupChatCreateParams,
  type GroupChatControlParams,
  type GroupChatControlResult,
  type GroupChatCharterUpdateParams,
  type GroupChatDeleteParams,
  type GroupChatDecisionConfirmParams,
  type GroupChatDecisionEditParams,
  type GroupChatDecisionResolveParams,
  type GroupChatDraft,
  type GroupChatListParams,
  type GroupChatBudgetExtendParams,
  type GroupChatMemberControlParams,
  type GroupChatMemberJoinParams,
  type GroupChatPlanFinalizeParams,
  type GroupChatPlanToTaskParams,
  type GroupChatQuestionSkipParams,
  type GroupChatConsultAskParams,
  type GroupChatSendParams,
  type GroupRoomState,
} from '../../../shared/generated/contracts'
import type { GatewayClient } from './gatewayRuntimeTypes'

type GroupGateway = Pick<GatewayClient, 'connect' | 'request' | 'supportsExperimental'>
type RoomObserver = (room: GroupRoomState, readOnly: boolean) => void
const roomObservers = new WeakMap<GroupGateway, RoomObserver>()

/** A transport owner observes validated receipts even when its room view changes. */
export function observeGatewayGroupRooms(client: GroupGateway, observe: RoomObserver): () => void {
  roomObservers.set(client, observe)
  return () => {
    if (roomObservers.get(client) === observe) roomObservers.delete(client)
  }
}
const SETUP_CAPABILITY = 'groupChatSetupV1'
const RUNTIME_CAPABILITY = 'groupChatRuntimeV1'
export const GROUP_CHAT_LIST_CAPABILITY = 'groupChatListV1'
export const GROUP_CHAT_CALL_PROCESS_CAPABILITY = 'groupChatCallProcessV1'
export const GROUP_CHAT_FOLLOW_UP_CAPABILITY = 'groupChatFollowUpV1'
export const GROUP_CHAT_CONSULT_CAPABILITY = 'groupChatConsultV1'
export const GROUP_CHAT_ARBITRATION_CAPABILITY = 'groupChatArbitrationV1'
export const GROUP_CHAT_DECISION_POLICY_CAPABILITY = 'groupChatDecisionPolicyV2'
export const GROUP_CHAT_PLAN_TASK_CAPABILITY = 'groupChatPlanTaskV1'
export const GROUP_CHAT_SOURCE_CAPABILITY = 'groupChatSourceConversationV1'
type Control = 'start' | 'pause' | 'resume' | 'advance' | 'abandonStep' | 'close' | 'typing'
type RoomCommandLocation = { roomId: string; expectedSequence: number }

export function createGatewayGroupChat(client: GroupGateway) {
  async function call<T>(
    method: string,
    params: Record<string, unknown>,
    valid: (value: unknown) => value is T,
    signal?: AbortSignal,
    capability = SETUP_CAPABILITY
  ): Promise<T> {
    signal?.throwIfAborted()
    await client.connect()
    signal?.throwIfAborted()
    if (client.supportsExperimental?.(capability) !== true) {
      throw new Error('GROUP_CHAT_DISABLED')
    }
    const result = await client.request(method, params, { signal })
    signal?.throwIfAborted()
    if (!valid(result)) throw new Error('GROUP_CHAT_INVALID_RESPONSE')
    return result
  }

  async function command(
    method: string,
    params: { roomId: string },
    signal?: AbortSignal,
    capability = RUNTIME_CAPABILITY
  ) {
    const receipt = await call(method, { ...params }, isGroupChatControlResult, signal, capability)
    if (receipt.room.roomId !== params.roomId) throw new Error('GROUP_CHAT_INVALID_RESPONSE')
    roomObservers.get(client)?.(receipt.room, false)
    return receipt
  }

  async function read(roomId: string, afterSequence: number, signal?: AbortSignal) {
    const page = await call(
      'group/read', { roomId, afterSequence, limit: 16 }, isGroupChatReadResult, signal
    )
    if (page.room.roomId !== roomId) throw new Error('GROUP_CHAT_INVALID_RESPONSE')
    roomObservers.get(client)?.(page.room, page.readOnly)
    return page
  }

  async function reconcileSequence(
    room: GroupRoomState,
    request: (location: RoomCommandLocation) => Promise<GroupChatControlResult>,
    context: (state: GroupRoomState) => string,
    signal?: AbortSignal
  ) {
    let expectedSequence = room.lastSequence
    for (let attempt = 0; ; attempt++) {
      try {
        signal?.throwIfAborted()
        const location = { roomId: room.roomId, expectedSequence }
        return await request(location)
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'GROUP_CHAT_STALE' || attempt >= 2)
          throw error
        // A stale rejection certainly did not execute. Allow two reconciliations
        // for a baseline and calls arriving together, preserving the user's intent.
        // Unknown acceptance is never replayed.
        const page = await read(room.roomId, expectedSequence, signal)
        if (page.readOnly || page.room.lastSequence !== page.observedThrough ||
            page.room.lastSequence <= expectedSequence || context(page.room) !== context(room))
          throw error
        expectedSequence = page.room.lastSequence
      }
    }
  }

  return {
    readCallProcess: async (roomId: string, callId: string, afterOffset: number, signal?: AbortSignal) => {
      const page = await call('group/call/process.read', { roomId, callId, afterOffset },
        isGroupChatCallProcessResult, signal, GROUP_CHAT_CALL_PROCESS_CAPABILITY)
      if (page.roomId !== roomId || page.callId !== callId || !Number.isSafeInteger(page.nextOffset) ||
          page.nextOffset < afterOffset || (page.entries.length === 0) !== (page.nextOffset === afterOffset) ||
          (page.hasMore && page.entries.length === 0)) {
        throw new Error('GROUP_CHAT_INVALID_RESPONSE')
      }
      return page
    },
    withCurrentCharter: (
      room: GroupRoomState,
      request: (location: RoomCommandLocation) => Promise<GroupChatControlResult>,
      signal?: AbortSignal
    ) => reconcileSequence(room, request, state => JSON.stringify([
      state.phase, state.phaseGeneration, state.paused ?? null, state.charterRevision,
      state.charter, state.author, state.baseline, state.decisions, state.plan?.sha256,
    ]), signal),
    withCurrentBudget: (
      room: GroupRoomState,
      request: (location: RoomCommandLocation) => Promise<GroupChatControlResult>,
      signal?: AbortSignal
    ) => reconcileSequence(room, request, state => JSON.stringify([
      state.phase, state.phaseGeneration, state.paused ?? null, state.charterRevision,
      state.author, state.budget.totalTokens, state.budget.discussionMessages,
    ]), signal),
    // The user pauses this phase even if a speaker takes the floor before the click arrives.
    // A new goal, owner, phase, or existing pause still needs a fresh user action.
    pause: (room: GroupRoomState, signal?: AbortSignal) => reconcileSequence(
      room, location => command('group/pause', location, signal), state => JSON.stringify([
        state.phase, state.phaseGeneration, state.charterRevision, state.paused ?? null,
        state.author, state.policy,
      ]), signal
    ),
    advance: (room: GroupRoomState, signal?: AbortSignal) => reconcileSequence(
      room, location => command('group/advance', location, signal), state => JSON.stringify([
        state.phase, state.phaseGeneration, state.charterRevision, state.paused ?? null,
        state.author, state.policy,
        state.members.map(member => [member.profile, member.status]),
      ]), signal
    ),
    // Recorder settlements change the sequence and usage while a user edits. Only
    // reconcile a definite rejection when every decision/plan and its context stayed put.
    withCurrentMember: (
      room: GroupRoomState, memberId: string,
      request: (location: RoomCommandLocation) => Promise<GroupChatControlResult>,
      signal?: AbortSignal
    ) => reconcileSequence(room, request, state => {
      const member = state.members.find(value => value.profile.memberId === memberId)
      return JSON.stringify([state.phaseGeneration, state.phase, state.paused, state.author,
        state.charterRevision, state.policy, member?.profile, member?.status,
        state.floor.holder?.memberId === memberId])
    }, signal),
    withCurrentSequence: (
      room: GroupRoomState,
      request: (location: RoomCommandLocation) => Promise<GroupChatControlResult>,
      signal?: AbortSignal
    ) => reconcileSequence(room, request,
      state => JSON.stringify({ ...state, lastSequence: 0, usage: null }), signal),
    async deleteRoom(params: GroupChatDeleteParams, signal?: AbortSignal) {
      const result = await call(
        'group/delete',
        { ...params },
        isGroupChatDeleteResult,
        signal,
        'groupChatDeleteV1'
      )
      if (result.roomId !== params.roomId || !/^[0-9a-f]{64}$/.test(result.deletionReceiptSha256))
        throw new Error('GROUP_CHAT_INVALID_RESPONSE')
      return result
    },
    list: (params: GroupChatListParams = {}, signal?: AbortSignal) =>
      call('group/list', { ...(client.supportsExperimental?.('groupChatListPhaseV1') && { includePhase: true }), ...params }, isGroupChatListResult, signal, GROUP_CHAT_LIST_CAPABILITY),
    validate: (draft: GroupChatDraft, signal?: AbortSignal) =>
      call('group/validate', { ...draft }, isGroupChatValidateResult, signal),
    // The wizard owns the request ID and decides when to reconcile a lost reply.
    create: (params: GroupChatCreateParams, signal?: AbortSignal) => {
      if (params.decisionPolicyV2 && client.supportsExperimental?.(GROUP_CHAT_DECISION_POLICY_CAPABILITY) !== true)
        throw new Error('GROUP_CHAT_UNSUPPORTED')
      return call(
        'group/create',
        { ...params },
        isGroupChatCreateResult,
        signal,
        params.sourceThreadId ? GROUP_CHAT_SOURCE_CAPABILITY : undefined
      )
    },
    control: (action: Control, params: GroupChatControlParams, signal?: AbortSignal) =>
      command(`group/${action}`, params, signal),
    extendBudget: (params: GroupChatBudgetExtendParams, signal?: AbortSignal) =>
      command('group/budget/extend', params, signal),
    updateCharter: (params: GroupChatCharterUpdateParams, signal?: AbortSignal) =>
      command('group/charter/update', params, signal),
    removeMember: (params: GroupChatMemberControlParams, signal?: AbortSignal) =>
      command('group/member/remove', params, signal),
    restoreMember: (params: GroupChatMemberControlParams, signal?: AbortSignal) =>
      command('group/member/restore', params, signal),
    setAuthor: (params: GroupChatMemberControlParams, signal?: AbortSignal) =>
      command('group/author/set', params, signal),
    joinMember: (params: GroupChatMemberJoinParams, signal?: AbortSignal) =>
      command('group/member/add', params, signal),
    send: (params: GroupChatSendParams, signal?: AbortSignal) =>
      command('group/message/send', params, signal),
    editDecision: (params: GroupChatDecisionEditParams, signal?: AbortSignal) =>
      command('group/decision/update', params, signal),
    confirmDecisions: (params: GroupChatDecisionConfirmParams, signal?: AbortSignal) =>
      command('group/decision/confirm', params, signal),
    resolveDecision: (params: GroupChatDecisionResolveParams, signal?: AbortSignal) =>
      command('group/decision/resolve', params, signal),
    skipQuestion: (params: GroupChatQuestionSkipParams, signal?: AbortSignal) =>
      command('group/question/skip', params, signal),
    finalizePlan: (params: GroupChatPlanFinalizeParams, signal?: AbortSignal) =>
      command('group/plan/finalize', params, signal),
    // The caller owns the request ID; a retry with the same ID and question returns the original row.
    async consult(params: GroupChatConsultAskParams, signal?: AbortSignal) {
      const receipt = await command(
        'group/consult/ask',
        params,
        signal,
        params.meetingFollowUp || params.attachments?.length ? GROUP_CHAT_FOLLOW_UP_CAPABILITY : GROUP_CHAT_CONSULT_CAPABILITY
      )
      if (receipt.messageSequence == null) throw new Error('GROUP_CHAT_INVALID_RESPONSE')
      return receipt
    },
    // Sets, rather than toggles, model auto arbitration, so the caller can settle a
    // lost receipt from the room's policy instead of resending.
    setArbitration: (params: GroupChatArbitrationSetParams, signal?: AbortSignal) =>
      command('group/arbitration/set', params, signal, GROUP_CHAT_ARBITRATION_CAPABILITY),
    // Links the finalized plan to the task thread created for it; it creates nothing.
    planToTask: (params: GroupChatPlanToTaskParams, signal?: AbortSignal) =>
      command('group/plan/toTask', params, signal, GROUP_CHAT_PLAN_TASK_CAPABILITY),
    read,
  }
}
