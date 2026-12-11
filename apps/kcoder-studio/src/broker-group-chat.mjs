import { isContract } from '../shared/generated/validator.mjs'
import { requireCapturedNativeRemoteSourceClient } from './remotes/source-client-owner.mjs'

export const GROUP_CHAT_SETUP_CAPABILITY = 'groupChatSetupV1'
export const GROUP_CHAT_PERSONAL_EXPERT_CAPABILITY = 'groupChatPersonalExpertV1'
export const GROUP_CHAT_OFFICE_READ_CAPABILITY = 'groupChatOfficeReadV1'
export const GROUP_CHAT_WEB_CAPABILITY = 'groupChatWebV1'
export const GROUP_CHAT_RUNTIME_CAPABILITY = 'groupChatRuntimeV1'
export const GROUP_CHAT_LIST_CAPABILITY = 'groupChatListV1'
export const GROUP_CHAT_CALL_PROCESS_CAPABILITY = 'groupChatCallProcessV1'
export const GROUP_CHAT_VOTE_REVISION_CAPABILITY = 'groupChatVoteRevisionV1'
export const GROUP_CHAT_MEMBER_CONTROL_CAPABILITY = 'groupChatMemberControlV1'
export const GROUP_CHAT_BUDGET_EXTENSION_CAPABILITY = 'groupChatBudgetExtensionV1'
export const GROUP_CHAT_ABANDON_STEP_CAPABILITY = 'groupChatAbandonStepV1'
export const GROUP_CHAT_FOLLOW_UP_CAPABILITY = 'groupChatFollowUpV1'
export const GROUP_CHAT_CONSULT_CAPABILITY = 'groupChatConsultV1'
export const GROUP_CHAT_ARBITRATION_CAPABILITY = 'groupChatArbitrationV1'
export const GROUP_CHAT_DECISION_POLICY_CAPABILITY = 'groupChatDecisionPolicyV2'
export const GROUP_CHAT_PLAN_TASK_CAPABILITY = 'groupChatPlanTaskV1'
export const GROUP_CHAT_SOURCE_CAPABILITY = 'groupChatSourceConversationV1'
export const GROUP_CHAT_WORKSPACE_CAPABILITY = 'groupChatWorkspaceV1'
export const GROUP_CHAT_CLOSE_CAPABILITY = 'groupChatCloseV1'
export const GROUP_CHAT_DELETE_CAPABILITY = 'groupChatDeleteV1'
export const GROUP_CHAT_AUTHOR_CONTROL_CAPABILITY = 'groupChatAuthorControlV1'
export const GROUP_CHAT_CHARTER_UPDATE_CAPABILITY = 'groupChatCharterUpdateV1'
export const GROUP_CHAT_MEMBER_JOIN_CAPABILITY = 'groupChatMemberJoinV1'
export const GROUP_CHAT_EVENTS_CAPABILITY = 'groupChatEventsV1'
export const GROUP_CHAT_PEER_CAPABILITY = 'groupChatGatewayPeersV1'
const PEER_PREFIX = 'kcoder/groupPeer/'
const PEER_REQUEST = `${PEER_PREFIX}requestV1`
export const GROUP_CHAT_PEER_CLOSE = `${PEER_PREFIX}closeV1`
const PEER_EVENT = `${PEER_PREFIX}eventV1`
const MAX_PEERS = 64
const CALL_PROCESS_READ = 'group/call/process.read'
const SETUP = new Map([
  ['group/validate', ['GroupChatDraft', 'GroupChatValidateResult']],
  ['group/create', ['GroupChatCreateParams', 'GroupChatCreateResult']],
  ['group/read', ['GroupChatReadParams', 'GroupChatReadResult']],
  [CALL_PROCESS_READ, ['GroupChatCallProcessParams', 'GroupChatCallProcessResult']],
  ['group/list', ['GroupChatListParams', 'GroupChatListResult']],
])
const RUNTIME = new Map([
  ...['start', 'pause', 'resume', 'advance', 'abandonStep', 'close', 'typing'].map(name => [`group/${name}`, 'GroupChatControlParams']),
  ['group/message/send', 'GroupChatSendParams'],
  ['group/budget/extend', 'GroupChatBudgetExtendParams'],
  ['group/charter/update', 'GroupChatCharterUpdateParams'],
  ['group/delete', 'GroupChatDeleteParams'],
  ['group/member/remove', 'GroupChatMemberControlParams'],
  ['group/member/restore', 'GroupChatMemberControlParams'],
  ['group/author/set', 'GroupChatMemberControlParams'],
  ['group/member/add', 'GroupChatMemberJoinParams'],
  ['group/decision/update', 'GroupChatDecisionEditParams'],
  ['group/decision/confirm', 'GroupChatDecisionConfirmParams'],
  ['group/decision/resolve', 'GroupChatDecisionResolveParams'],
  ['group/question/skip', 'GroupChatQuestionSkipParams'],
  ['group/consult/ask', 'GroupChatConsultAskParams'],
  ['group/arbitration/set', 'GroupChatArbitrationSetParams'],
  ['group/plan/finalize', 'GroupChatPlanFinalizeParams'],
  ['group/plan/toTask', 'GroupChatPlanToTaskParams'],
])
const OPAQUE_ID = /^[A-Za-z0-9_.-]{1,256}$/
const hasAuthority = client => {
  try {
    requireCapturedNativeRemoteSourceClient(client?.nativeRemoteSourceOwner)
    return true
  } catch {
    return false
  }
}
const negotiated = (client, capabilities) => client?.channel === 'runtime' && client?.initialized === true &&
  client?.integrationScopeV1 === true && capabilities?.integrationScopeV1 === true &&
  client?.[GROUP_CHAT_SETUP_CAPABILITY] === true && capabilities?.[GROUP_CHAT_SETUP_CAPABILITY] === true
const runtimeNegotiated = (client, capabilities, dedicated = false) => negotiated(client, capabilities) &&
  capabilities[dedicated ? GROUP_CHAT_RUNTIME_CAPABILITY : GROUP_CHAT_PEER_CAPABILITY] === true &&
  client[GROUP_CHAT_RUNTIME_CAPABILITY] === true
const listNegotiated = (client, capabilities, dedicated) => runtimeNegotiated(client, capabilities, dedicated) &&
  capabilities[GROUP_CHAT_LIST_CAPABILITY] === true && client[GROUP_CHAT_LIST_CAPABILITY] === true
const LIST_CURSOR = /^[0-9a-f]{32}:[1-9][0-9]{0,7}$/

export function stripSharedGroupRuntime(experimental) {
  delete experimental.groupChatListPhaseV1
  delete experimental[GROUP_CHAT_CALL_PROCESS_CAPABILITY]
  for (const name of [GROUP_CHAT_RUNTIME_CAPABILITY, GROUP_CHAT_EVENTS_CAPABILITY, GROUP_CHAT_LIST_CAPABILITY, GROUP_CHAT_VOTE_REVISION_CAPABILITY, GROUP_CHAT_MEMBER_CONTROL_CAPABILITY, GROUP_CHAT_BUDGET_EXTENSION_CAPABILITY, GROUP_CHAT_ABANDON_STEP_CAPABILITY, GROUP_CHAT_CONSULT_CAPABILITY, GROUP_CHAT_FOLLOW_UP_CAPABILITY, GROUP_CHAT_ARBITRATION_CAPABILITY, GROUP_CHAT_DECISION_POLICY_CAPABILITY, GROUP_CHAT_PLAN_TASK_CAPABILITY, GROUP_CHAT_SOURCE_CAPABILITY, GROUP_CHAT_WORKSPACE_CAPABILITY, GROUP_CHAT_AUTHOR_CONTROL_CAPABILITY, GROUP_CHAT_CHARTER_UPDATE_CAPABILITY, GROUP_CHAT_MEMBER_JOIN_CAPABILITY, GROUP_CHAT_CLOSE_CAPABILITY, GROUP_CHAT_DELETE_CAPABILITY, GROUP_CHAT_PEER_CAPABILITY, 'groupChatV1']) delete experimental[name]
  return experimental
}

export function projectGroupCapabilities(experimental, client, dedicated = false) {
  const result = stripSharedGroupRuntime({ ...experimental })
  if (Object.hasOwn(result, GROUP_CHAT_SETUP_CAPABILITY)) {
    result[GROUP_CHAT_SETUP_CAPABILITY] = negotiated(client, result) && hasAuthority(client)
  }
  for (const capability of [GROUP_CHAT_PERSONAL_EXPERT_CAPABILITY, GROUP_CHAT_OFFICE_READ_CAPABILITY, GROUP_CHAT_WEB_CAPABILITY]) {
    if (Object.hasOwn(result, capability)) {
      result[capability] = result[GROUP_CHAT_SETUP_CAPABILITY] === true
        && result[capability] === true
        && client[capability] === true
    }
  }
  if (experimental[dedicated ? GROUP_CHAT_RUNTIME_CAPABILITY : GROUP_CHAT_PEER_CAPABILITY] === true &&
      result[GROUP_CHAT_SETUP_CAPABILITY]) {
    const runtime = runtimeNegotiated(client, experimental, dedicated)
    result[GROUP_CHAT_RUNTIME_CAPABILITY] = runtime
    result[GROUP_CHAT_EVENTS_CAPABILITY] = runtime && client[GROUP_CHAT_EVENTS_CAPABILITY] === true &&
      (!dedicated || experimental[GROUP_CHAT_EVENTS_CAPABILITY] === true)
    result[GROUP_CHAT_LIST_CAPABILITY] = listNegotiated(client, experimental, dedicated)
    if (client[GROUP_CHAT_CALL_PROCESS_CAPABILITY] === true) {
      result[GROUP_CHAT_CALL_PROCESS_CAPABILITY] = runtime && experimental[GROUP_CHAT_CALL_PROCESS_CAPABILITY] === true
    }
    if (client.groupChatListPhaseV1) result.groupChatListPhaseV1 = result[GROUP_CHAT_LIST_CAPABILITY] && experimental.groupChatListPhaseV1 === true
    for (const capability of [GROUP_CHAT_VOTE_REVISION_CAPABILITY, GROUP_CHAT_MEMBER_CONTROL_CAPABILITY, GROUP_CHAT_BUDGET_EXTENSION_CAPABILITY, GROUP_CHAT_ABANDON_STEP_CAPABILITY, GROUP_CHAT_CONSULT_CAPABILITY, GROUP_CHAT_FOLLOW_UP_CAPABILITY, GROUP_CHAT_ARBITRATION_CAPABILITY, GROUP_CHAT_DECISION_POLICY_CAPABILITY, GROUP_CHAT_PLAN_TASK_CAPABILITY, GROUP_CHAT_SOURCE_CAPABILITY, GROUP_CHAT_WORKSPACE_CAPABILITY, GROUP_CHAT_AUTHOR_CONTROL_CAPABILITY, GROUP_CHAT_CHARTER_UPDATE_CAPABILITY, GROUP_CHAT_MEMBER_JOIN_CAPABILITY, GROUP_CHAT_CLOSE_CAPABILITY, GROUP_CHAT_DELETE_CAPABILITY]) {
      result[capability] = runtime && experimental[capability] === true && client[capability] === true
    }
  }
  return result
}

export function isGroupMethod(method) {
  return typeof method === 'string' && method.startsWith('group/')
}

export function isPrivateGroupMethod(method) {
  return typeof method === 'string' && method.startsWith(PEER_PREFIX)
}

export function groupAdmissionError(client, message, capabilities, dedicated = false) {
  if (!isGroupMethod(message.method)) return null
  const input = SETUP.get(message.method)?.[0] ?? RUNTIME.get(message.method)
  const runtime = RUNTIME.has(message.method)
  const admitted = message.method === 'group/list' ? listNegotiated(client, capabilities, dedicated)
    : runtime || message.method === CALL_PROCESS_READ ? runtimeNegotiated(client, capabilities, dedicated) : negotiated(client, capabilities)
  const memberControl = message.method === 'group/member/remove' || message.method === 'group/member/restore'
  const budgetExtension = message.method === 'group/budget/extend'
  const authorControl = message.method === 'group/author/set'
  const specific = message.method === CALL_PROCESS_READ ? GROUP_CHAT_CALL_PROCESS_CAPABILITY : memberControl ? GROUP_CHAT_MEMBER_CONTROL_CAPABILITY :
    budgetExtension ? GROUP_CHAT_BUDGET_EXTENSION_CAPABILITY : message.method === 'group/abandonStep' ? GROUP_CHAT_ABANDON_STEP_CAPABILITY : message.method === 'group/consult/ask' ? (message.params?.meetingFollowUp || message.params?.attachments?.length ? GROUP_CHAT_FOLLOW_UP_CAPABILITY : GROUP_CHAT_CONSULT_CAPABILITY) : message.method === 'group/arbitration/set' ? GROUP_CHAT_ARBITRATION_CAPABILITY : message.method === 'group/plan/toTask' ? GROUP_CHAT_PLAN_TASK_CAPABILITY : message.method === 'group/create' && message.params?.sourceThreadId != null ? GROUP_CHAT_SOURCE_CAPABILITY : authorControl ? GROUP_CHAT_AUTHOR_CONTROL_CAPABILITY : message.method === 'group/charter/update' ? GROUP_CHAT_CHARTER_UPDATE_CAPABILITY : message.method === 'group/member/add' ? GROUP_CHAT_MEMBER_JOIN_CAPABILITY : message.method === 'group/close' ? GROUP_CHAT_CLOSE_CAPABILITY : message.method === 'group/delete' ? GROUP_CHAT_DELETE_CAPABILITY : null
  const versionedCreate = message.method === 'group/create' && message.params?.decisionPolicyV2 === true
  if (!input || !admitted || (specific && (capabilities?.[specific] !== true || client?.[specific] !== true)) ||
      (versionedCreate && (capabilities?.[GROUP_CHAT_DECISION_POLICY_CAPABILITY] !== true ||
        client?.[GROUP_CHAT_DECISION_POLICY_CAPABILITY] !== true))) {
    return { code: -32601, message: 'GROUP_CHAT_DISABLED' }
  }
  if (!hasAuthority(client)) return { code: -32001, message: 'GROUP_CHAT_AUTHORITY_UNAVAILABLE' }
  if (message.jsonrpc !== '2.0' || (typeof message.id !== 'string' && (!Number.isSafeInteger(message.id) || message.id < 0))) {
    return { code: -32600, message: 'GROUP_CHAT_REQUEST_ID_REQUIRED' }
  }
  const p = message.params
  if (message.method === 'group/delete' && p?.confirmed !== true) {
    return { code: -32602, message: 'GROUP_CHAT_DELETE_CONFIRMATION_REQUIRED' }
  }
  if (!isContract(input, p) ||
      ((memberControl || authorControl) && !OPAQUE_ID.test(p.memberId)) ||
      (message.method === 'group/plan/toTask' && (!OPAQUE_ID.test(p.clientRequestId) || !OPAQUE_ID.test(p.taskThreadId) ||
        !Number.isSafeInteger(p.planVersion) || p.planVersion < 1 || typeof p.planSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(p.planSha256))) ||
      (budgetExtension && (!Number.isSafeInteger(p.totalTokens) || !Number.isSafeInteger(p.discussionMessages) ||
        p.totalTokens < 0 || p.discussionMessages < 0 || p.discussionMessages > 0xffffffff ||
        (p.totalTokens === 0 && p.discussionMessages === 0))) ||
      (message.method === 'group/list' && ((p.cursor != null && !LIST_CURSOR.test(p.cursor)) ||
        (p.limit != null && (!Number.isSafeInteger(p.limit) || p.limit < 1 || p.limit > 16)))) ||
      (message.method === 'group/create' && (!OPAQUE_ID.test(p.clientRequestId) ||
        (p.sourceThreadId != null && !OPAQUE_ID.test(p.sourceThreadId)))) ||
      (message.method === 'group/read' && (!OPAQUE_ID.test(p.roomId) ||
        (p.afterSequence != null && (!Number.isSafeInteger(p.afterSequence) || p.afterSequence < 0)) ||
        (p.limit != null && (!Number.isSafeInteger(p.limit) || p.limit < 1 || p.limit > 16)))) ||
      (message.method === CALL_PROCESS_READ && (!OPAQUE_ID.test(p.roomId) || !OPAQUE_ID.test(p.callId) ||
        (p.afterOffset != null && (!Number.isSafeInteger(p.afterOffset) || p.afterOffset < 0 || p.afterOffset > 2 * 1024 * 1024)))) ||
      (runtime && (!OPAQUE_ID.test(p.roomId) ||
        (message.method !== 'group/typing' && (!Number.isSafeInteger(p.expectedSequence) || p.expectedSequence < 1))))) {
    return { code: -32602, message: 'GROUP_CHAT_INVALID_REQUEST' }
  }
  return null
}

const READ_ERRORS = new Set([
  'GROUP_CHAT_DISABLED', 'GROUP_CHAT_AUTHORITY_UNAVAILABLE', 'GROUP_CHAT_SETUP_UNAVAILABLE',
  'GROUP_CHAT_ROOM_UNAVAILABLE', 'GROUP_CHAT_INVALID_CURSOR', 'GROUP_CHAT_STALE',
  'GROUP_CHAT_RESPONSE_TOO_LARGE', 'GROUP_CHAT_INVALID_DRAFT',
])
const RUNTIME_ERRORS = new Set([
  'GROUP_CHAT_DISABLED', 'GROUP_CHAT_AUTHORITY_UNAVAILABLE', 'GROUP_CHAT_ROOM_UNAVAILABLE',
  'GROUP_CHAT_STALE', 'GROUP_CHAT_CLIENT_ENDED', 'GROUP_CHAT_RUNTIME_UNAVAILABLE',
  'GROUP_CHAT_RUNTIME_NOT_ACTIVE', 'GROUP_CHAT_BUSY_WORKSPACE', 'GROUP_CHAT_MODEL_UNAVAILABLE',
  'GROUP_CHAT_MEMBER_CAPABILITY_UNAVAILABLE', 'GROUP_CHAT_INVALID_STATE', 'GROUP_CHAT_BASELINE_UNAVAILABLE',
  'GROUP_CHAT_COMMAND_UNCONFIRMED', 'GROUP_CHAT_INVALID_COMMAND', 'GROUP_CHAT_PEER_UNAVAILABLE',
  'GROUP_CHAT_MEMBER_RESTORE_UNAVAILABLE', 'GROUP_CHAT_CHARTER_TOO_LARGE', 'GROUP_CHAT_ATTACHMENT_UNAVAILABLE',
  'GROUP_CHAT_MEMBER_JOIN_INVALID', 'GROUP_CHAT_MEMBER_JOIN_UNAVAILABLE',
  'GROUP_CHAT_MEMBER_LIMIT', 'GROUP_CHAT_MEMBER_PROVIDER_CONFIRMATION_REQUIRED',
    'GROUP_CHAT_DELETE_CONFIRMATION_REQUIRED',
  'GROUP_CHAT_DELETE_NEEDS_TERMINAL', 'GROUP_CHAT_DELETE_UNCONFIRMED',
])
const MODEL_DENIAL_REASONS = new Set([
  'GROUP_CHAT_MODEL_PROVIDER_ID_INVALID', 'GROUP_CHAT_MODEL_PROVIDER_MISMATCH',
  'GROUP_CHAT_MODEL_SELECTION_MISMATCH', 'GROUP_CHAT_MODEL_CONFIGURATION_UNAVAILABLE',
  'GROUP_CHAT_MODEL_NOT_CONFIGURED', 'GROUP_CHAT_MODEL_TOOLS_UNAVAILABLE',
  'GROUP_CHAT_MODEL_TEXT_UNAVAILABLE', 'GROUP_CHAT_MODEL_CONTEXT_LIMIT_UNAVAILABLE',
  'GROUP_CHAT_MODEL_OUTPUT_RESERVATION_UNAVAILABLE', 'GROUP_CHAT_MODEL_TRAINING_MODE',
  'GROUP_CHAT_MODEL_OVERRIDE_FORMAT_UNSUPPORTED', 'GROUP_CHAT_MODEL_OUTPUT_OVERRIDE_MUST_BE_NULL',
  'GROUP_CHAT_MODEL_TEMPLATE_OVERRIDE_UNSUPPORTED', 'GROUP_CHAT_MODEL_OVERRIDE_FIELD_UNSUPPORTED',
  'GROUP_CHAT_MODEL_CANONICAL_NULL_LIMIT_MISSING', 'GROUP_CHAT_MODEL_TRANSPORT_UNAVAILABLE',
  'GROUP_CHAT_MODEL_CREDENTIAL_UNAVAILABLE', 'GROUP_CHAT_MODEL_PRIVATE_REQUEST_UNAVAILABLE',
  'GROUP_CHAT_MODEL_ENGINE_UNAVAILABLE',
])

export function projectGroupResponse(message, pending) {
  const contract = SETUP.get(pending.method)
  const runtime = RUNTIME.has(pending.method)
  if (!contract && !runtime) return message
  const create = pending.method === 'group/create'
  const deleting = pending.method === 'group/delete'
  const reject = (code, label, data) => ({ jsonrpc: '2.0', id: message.id, error: {
    code, message: label, ...(data ? { data } : {}),
  } })
  const unknown = () => reject(-32034, create ? 'GROUP_CHAT_CREATION_UNCONFIRMED'
    : deleting ? 'GROUP_CHAT_DELETE_UNCONFIRMED' : 'GROUP_CHAT_COMMAND_UNCONFIRMED')
  const invalid = () => create || runtime ? unknown() : reject(-32603, 'GROUP_CHAT_SETUP_UNAVAILABLE')
  if (!hasAuthority(pending.client)) return create || runtime ? unknown() : reject(-32001, 'GROUP_CHAT_AUTHORITY_UNAVAILABLE')
  if (message.error) {
    const { code, message: label, data } = message.error
    if (runtime) {
      if (!RUNTIME_ERRORS.has(label)) return unknown()
      const reason = label === 'GROUP_CHAT_MODEL_UNAVAILABLE' && MODEL_DENIAL_REASONS.has(data?.reason)
        ? { reason: data.reason } : undefined
      return reject(-32000, label, reason)
    }
    if (!create) return READ_ERRORS.has(label) ? reject(-32000, label) : invalid()
    if (code === -32602 && label === 'GROUP_CHAT_INVALID_DRAFT') {
      return reject(code, label, isContract('GroupChatValidateResult', data) ? data : undefined)
    }
    if (code === -32602 && label === 'GROUP_CHAT_INVALID_REQUEST_ID') return reject(code, label)
    if (code === -32000 && label === 'GROUP_CHAT_GIT_UNAVAILABLE') return reject(code, label)
    if (label === 'GROUP_CHAT_CREATION_REQUEST_CONFLICT' || label === 'GROUP_CHAT_DISABLED') {
      return reject(-32000, label)
    }
    if (label === 'GROUP_CHAT_CREATION_UNCONFIRMED' || label === 'GROUP_CHAT_CREATION_SOURCE_UNAVAILABLE') {
      return reject(-32034, label, typeof data?.roomId === 'string' && OPAQUE_ID.test(data.roomId)
        ? { roomId: data.roomId } : undefined)
    }
    return unknown()
  }
  const result = message.result
  if (deleting) {
    if (!isContract('GroupChatDeleteResult', result) || result.roomId !== pending.params.roomId ||
        !/^[0-9a-f]{64}$/.test(result.deletionReceiptSha256)) return invalid()
    return message
  }
  if (!isContract(runtime ? 'GroupChatControlResult' : contract[1], result)) return invalid()
  if (pending.method === 'group/list') {
    const limit = pending.params.limit ?? 16
    const used = result.rooms.length + result.unavailable
    const ids = new Set(result.rooms.map(room => room.roomId))
    if (!Number.isSafeInteger(result.unavailable) || result.unavailable < 0 || used > limit ||
        ids.size !== result.rooms.length || [...ids].some(id => !OPAQUE_ID.test(id))) return invalid()
    if (result.nextCursor != null) {
      if (!LIST_CURSOR.test(result.nextCursor)) return invalid()
      const [snapshot, offset] = result.nextCursor.split(':')
      const [previousSnapshot, previousOffset] = pending.params.cursor?.split(':') ?? [snapshot, '0']
      if (snapshot !== previousSnapshot || Number(offset) !== Number(previousOffset) + limit) return invalid()
    }
  }
  if (runtime && (result.room.roomId !== pending.params.roomId || !Number.isSafeInteger(result.room.lastSequence) ||
    (pending.method === 'group/message/send' && (!Number.isSafeInteger(result.messageSequence) ||
      result.messageSequence < 1 || result.messageSequence > result.room.lastSequence)))) return invalid()
  if (create && (!OPAQUE_ID.test(result.room.roomId) || result.room.phase !== 'configuring' || result.room.lastSequence !== 1)) return invalid()
  if (pending.method === 'group/read') {
    const after = pending.params.afterSequence ?? 0
    const limit = pending.params.limit ?? 16
    if (result.room.roomId !== pending.params.roomId || !Number.isSafeInteger(result.observedThrough) ||
        result.room.lastSequence > result.observedThrough || result.nextAfterSequence > result.observedThrough ||
        result.events.length > limit || result.nextAfterSequence !== after + result.events.length ||
        (result.observedThrough > after && result.events.length === 0) ||
        result.events.some((event, i) => event.sequence !== after + i + 1) ||
        result.events.some((event, i) => 'withheld' in event &&
          (!result.readOnly || i !== result.events.length - 1 || event.sequence !== result.observedThrough))) return invalid()
  }
  if (pending.method === CALL_PROCESS_READ) {
    const after = pending.params.afterOffset ?? 0
    if (result.roomId !== pending.params.roomId || result.callId !== pending.params.callId ||
        !Number.isSafeInteger(result.nextOffset) || result.nextOffset < after || result.nextOffset > 2 * 1024 * 1024 ||
        (result.entries.length === 0) !== (result.nextOffset === after) ||
        (result.hasMore && result.entries.length === 0) ||
        (!result.available && (after !== 0 || result.entries.length > 0 || result.hasMore))) return invalid()
  }
  return { jsonrpc: '2.0', id: message.id, result }
}

export class GroupPeerError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** One bounded peer namespace per actual upstream transport. */
export class BrokerGroupPeers {
  #byClient = new Map()
  #byId = new Map()
  #next = 1
  #closing = 0
  #directRoomId = null

  forward(client, message, capabilities, pending) {
    if (!isGroupMethod(message.method)) return message
    if (!hasAuthority(client)) throw new GroupPeerError(-32001, 'GROUP_CHAT_AUTHORITY_UNAVAILABLE')
    if (!runtimeNegotiated(client, capabilities) || !(message.method === 'group/read' || message.method === CALL_PROCESS_READ ||
        message.method === 'group/list' || RUNTIME.has(message.method))) return message
    let peer = this.#byClient.get(client)
    if (!peer) {
      if (this.#byClient.size + this.#closing >= MAX_PEERS || !Number.isSafeInteger(this.#next)) {
        throw new GroupPeerError(-32000, 'GROUP_CHAT_PEER_UNAVAILABLE')
      }
      peer = { client, id: this.#next++, events: client[GROUP_CHAT_EVENTS_CAPABILITY] === true, roomId: null }
      this.#byClient.set(client, peer)
      this.#byId.set(peer.id, peer)
    }
    pending.groupPeerId = peer.id
    return { ...message, method: PEER_REQUEST, params: {
      peerId: peer.id, method: message.method, params: message.params, events: peer.events,
    } }
  }

  observe(pending, response, retire, dedicated = false) {
    if (dedicated && pending.method === 'group/read' && response.result) {
      this.#directRoomId = response.result.room.roomId
      return
    }
    const peer = this.#byId.get(pending.groupPeerId)
    if (!peer || peer.client !== pending.client) return
    if (!hasAuthority(peer.client)) { retire(peer.client); return }
    if (pending.method === 'group/read' && response.result) {
      peer.roomId = response.result.room.roomId
    }
  }

  directNotification(message, client, capabilities) {
    if (message.method !== 'group/event' || Object.hasOwn(message, 'id') || message.jsonrpc !== '2.0' ||
        !runtimeNegotiated(client, capabilities, true) || !hasAuthority(client) ||
        client[GROUP_CHAT_EVENTS_CAPABILITY] !== true || capabilities[GROUP_CHAT_EVENTS_CAPABILITY] !== true ||
        !isContract('GroupChatEventParams', message.params) || message.params.roomId !== this.#directRoomId ||
        !Number.isSafeInteger(message.params.event.sequence)) return
    client.send({ jsonrpc: '2.0', method: 'group/event', params: message.params })
  }

  notification(message, retire) {
    if (message.method !== PEER_EVENT || Object.hasOwn(message, 'id') || message.jsonrpc !== '2.0' ||
        !isContract('GroupChatGatewayEventParams', message.params)) return
    const { peerId, notification } = message.params
    const peer = this.#byId.get(peerId)
    if (!peer) return
    if (!hasAuthority(peer.client)) { retire(peer.client); return }
    if (peer.events && notification.roomId === peer.roomId && Number.isSafeInteger(notification.event.sequence)) {
      peer.client.send({ jsonrpc: '2.0', method: 'group/event', params: notification })
    }
  }

  detach(client, close, fail) {
    const peer = this.#byClient.get(client)
    if (!peer) return
    this.#byClient.delete(client)
    this.#byId.delete(peer.id)
    this.#closing++
    const settle = (response, retried) => {
      // Closing the same peer is idempotent. Reconcile one lost response
      // before treating the shared transport as unreliable.
      if (response.result !== true && !retried) {
        close(peer.id, reply => settle(reply, true))
        return
      }
      if (this.#closing > 0) this.#closing--
      if (response.result !== true) fail()
    }
    close(peer.id, response => settle(response, false))
  }

  clear() {
    this.#byClient.clear()
    this.#byId.clear()
    this.#closing = 0
    this.#directRoomId = null
  }
}
