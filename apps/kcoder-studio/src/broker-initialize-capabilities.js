import { ASSIGNMENT, canAssign } from './team-worker-pilot/assignment-policy.mjs';
import { LOCAL_CHECK, canCheck } from './team-worker-pilot/gateway.mjs';
import { PEER_CHECK, canUsePeer } from './team-worker-pilot/requests.mjs';
import { DEVICE_REVIEW } from './team-device-review.mjs';
import { TEAM_WORK_CAPABILITIES } from './broker-team-work.mjs';
import { GROUP_CHAT_PEER_CAPABILITY, GROUP_CHAT_RUNTIME_CAPABILITY, GROUP_CHAT_EVENTS_CAPABILITY, GROUP_CHAT_LIST_CAPABILITY, GROUP_CHAT_CALL_PROCESS_CAPABILITY, GROUP_CHAT_PERSONAL_EXPERT_CAPABILITY, GROUP_CHAT_OFFICE_READ_CAPABILITY, GROUP_CHAT_WEB_CAPABILITY, GROUP_CHAT_VOTE_REVISION_CAPABILITY, GROUP_CHAT_MEMBER_CONTROL_CAPABILITY, GROUP_CHAT_BUDGET_EXTENSION_CAPABILITY, GROUP_CHAT_ABANDON_STEP_CAPABILITY, GROUP_CHAT_AUTHOR_CONTROL_CAPABILITY, GROUP_CHAT_CHARTER_UPDATE_CAPABILITY, GROUP_CHAT_MEMBER_JOIN_CAPABILITY, GROUP_CHAT_CLOSE_CAPABILITY, GROUP_CHAT_DELETE_CAPABILITY, GROUP_CHAT_CONSULT_CAPABILITY, GROUP_CHAT_FOLLOW_UP_CAPABILITY, GROUP_CHAT_ARBITRATION_CAPABILITY, GROUP_CHAT_DECISION_POLICY_CAPABILITY, GROUP_CHAT_PLAN_TASK_CAPABILITY, GROUP_CHAT_SOURCE_CAPABILITY, GROUP_CHAT_WORKSPACE_CAPABILITY, GROUP_CHAT_SETUP_CAPABILITY, stripSharedGroupRuntime, projectGroupCapabilities } from './broker-group-chat.mjs';
import { AGENT_MESSAGE_CAPABILITIES, projectAgentMessageCapabilities } from './broker-agent-messages.js';
import { DURABLE_DRAFT_CAPABILITY, durableDraftReady } from './broker-durable-attachment-drafts.js';
import { supportsPeerMessages, projectPeerMessageHistory } from './broker-peer-message-compat.js';
import { ROUTER_CAPABILITY, BACKGROUND_REPLY_CAPABILITY, WAKE_READ_CAPABILITY } from './agent-message-router-private.js';
import { SESSION_READ_CAPABILITY } from './agent-message-router-session-read.js';
import { TASK_BOARD_READ_CAPABILITY } from './agent-message-router-task-board.js';
import { SESSION_ADDRESS_EXPECTATION_CAPABILITY } from '../shared/sessionAddressExpectation.mjs';
import { SHARED_THREADS_CAPABILITY } from './broker-shared-threads.js';
import { ASYNC_QUESTIONS_CAPABILITY, projectAsyncQuestionCapabilities } from './broker-async-questions.js';
import { TASK_EXPERT_CAPABILITY, EXPERT_CREATION_CAPABILITY, TASK_EXPERT_LIGHT_READ_CAPABILITY, projectTaskExpertCapabilities } from './broker-task-expert.js';
import { THREAD_RUNTIME_HANDOFF_CAPABILITY } from '../shared/threadRuntimeHandoff.mjs';
import { WEB_SEARCH_CAPABILITIES } from './broker-web-search.js';
import { projectMigrationHistoryJob } from './broker-migration-history.js';
import { CONTINUOUS_WORK_CAPABILITY, CONTINUOUS_WORK_READ_CAPABILITY, CONTINUOUS_WORK_PARTIAL_LIST_CAPABILITY, CONTINUOUS_WORK_NO_EPHEMERAL_CAPABILITY, CONTINUOUS_WORK_INPUT_CAPABILITY, CONTINUOUS_WORK_CONTROL_CAPABILITY, CONTINUOUS_WORK_TEXT_QUEUE, CONTINUOUS_WORK_LIFECYCLE } from './broker-continuous-work.mjs';
import { projectThreadRunSummary, projectThreadTranscriptObservation, projectThreadTranscriptSnapshot } from './broker-thread-summary.js';
import { INTEGRATION_CLIENT_CAPABILITIES, projectIntegrationCapabilities } from './integrations/core/admission.mjs';
import { publicSharedCapabilities } from './broker-native-session-capabilities.js';
import { MIGRATION_SOURCE_INTERNAL_CAPABILITY } from './migration-source-private.js';
import { THREAD_RESIDENCY_CAPABILITY, THREAD_MAINTENANCE_CAPABILITY, THREAD_MAINTENANCE_CANCEL_CAPABILITY, THREAD_REWIND_CAPABILITY, projectThreadResidencyCapabilities, projectThreadResidencyResponse } from './broker-thread-residency.js';
import { ownsStandaloneThreadIndex, STANDALONE_THREAD_INDEX_CAPABILITY, STANDALONE_SEARCH_CAPABILITY } from './broker-standalone-thread-index.js';

// Initialize negotiation: the backend opt-ins the shared broker always requests,
// per-client frozen choices, and the per-client projection of the cached
// initialize result. Projections read the owning broker and only record the
// client's negotiated peer-message flag.

export const PROTOCOL_VERSION = "2026-07-27";
export const COMPUTER_USE_TURN_STATUS_METHOD = "computerUse/turn/status";
export const COMPUTER_USE_TURN_STATUS_CAPABILITY = "computerUseTurnStatusV1";
export const THREAD_PRESENCE_READ_METHOD = "thread/presence/read";
export const THREAD_PRESENCE_READ_CAPABILITY = "threadPresenceReadV1";
export const INTERACTION_STATUS_READ_METHOD = "interaction/status/read";
export const INTERACTION_STATUS_READ_CAPABILITY = "interactionStatusReadV1";
export const EXTENSIONS_INVENTORY_CAPABILITY = "extensionsInventoryV1";
export const TURN_COLLABORATION_MODE_CAPABILITY = "turnCollaborationModeV1";
const PLUGIN_CONFLICT_METHODS = new Set(["plugin/install", "plugin/read"]);
const AGENT_EXACT_CAPABILITIES = ["agentExactControlV1", "agentExactContinuationV1", "agentInterruptAndSendV1", "backgroundToolTimingV1"];
export const CLIENT_EXPERIMENTAL_CHOICES = ["acpInboundV1", EXTENSIONS_INVENTORY_CAPABILITY, "migrationHistoryWorkerStateV1", "migrationHistorySourceTitleV1", "toolPathPreviewV1", COMPUTER_USE_TURN_STATUS_CAPABILITY, "computerUseSessionAuthorizationV1",
  "sessionLifetimeV1", "computerUseRecoveryV1", "threadRunSummaryV1", "threadGoalStatusBatchV1", "threadListExactIdV1", "threadTranscriptSnapshotV1", "threadTranscriptObservationV1", "threadStreamContextV1", THREAD_PRESENCE_READ_CAPABILITY, STANDALONE_THREAD_INDEX_CAPABILITY, STANDALONE_SEARCH_CAPABILITY, TURN_COLLABORATION_MODE_CAPABILITY,
  INTERACTION_STATUS_READ_CAPABILITY, THREAD_RUNTIME_HANDOFF_CAPABILITY, ASYNC_QUESTIONS_CAPABILITY, TASK_EXPERT_CAPABILITY, EXPERT_CREATION_CAPABILITY, TASK_EXPERT_LIGHT_READ_CAPABILITY, CONTINUOUS_WORK_CAPABILITY, CONTINUOUS_WORK_READ_CAPABILITY, CONTINUOUS_WORK_PARTIAL_LIST_CAPABILITY, CONTINUOUS_WORK_INPUT_CAPABILITY, CONTINUOUS_WORK_CONTROL_CAPABILITY, CONTINUOUS_WORK_TEXT_QUEUE, CONTINUOUS_WORK_LIFECYCLE, ...TEAM_WORK_CAPABILITIES, GROUP_CHAT_SETUP_CAPABILITY, GROUP_CHAT_PERSONAL_EXPERT_CAPABILITY, GROUP_CHAT_OFFICE_READ_CAPABILITY, GROUP_CHAT_WEB_CAPABILITY, ...WEB_SEARCH_CAPABILITIES, ...AGENT_MESSAGE_CAPABILITIES, ...AGENT_EXACT_CAPABILITIES, ...INTEGRATION_CLIENT_CAPABILITIES, THREAD_RESIDENCY_CAPABILITY, THREAD_MAINTENANCE_CAPABILITY, THREAD_MAINTENANCE_CANCEL_CAPABILITY, THREAD_REWIND_CAPABILITY];

export function clientExperimentalChoices(experimental = {}) {
  const choices = Object.fromEntries(CLIENT_EXPERIMENTAL_CHOICES.map(name =>
    [name, experimental[name === 'migrationHistoryWorkerStateV1' ? 'migrationHistoryWorkerStateClientV1' : name] === true]));
  // Legacy Office clients omit this independent choice. An explicit false
  // must remain distinguishable from omission at assistant admission.
  if (!Object.hasOwn(experimental, 'agentDefinitionManagementV1')) delete choices.agentDefinitionManagementV1;
  choices[LOCAL_CHECK] = experimental[LOCAL_CHECK] === true;
  choices[ASSIGNMENT] = experimental[ASSIGNMENT] === true;
  choices[PEER_CHECK] = experimental[PEER_CHECK] === true;
  choices[DEVICE_REVIEW] = experimental[DEVICE_REVIEW] === true;
  choices.gatewayThreadExclusionsV1 = experimental.gatewayThreadExclusionsV1 === true;
  return choices;
}

export function backendInitializeParams(params, nativeManagementOnly, groupPeerParent, dedicatedGroup = false, standaloneHost = false) {
  const experimental = stripSharedGroupRuntime(publicSharedCapabilities(params?.capabilities?.experimental));
  delete experimental.migrationHistoryWorkerStateClientV1;
  delete experimental[SHARED_THREADS_CAPABILITY];
  delete experimental.gatewayThreadExclusionsV1;
  delete experimental[LOCAL_CHECK];
  delete experimental[PEER_CHECK];
  delete experimental[ASSIGNMENT];
  delete experimental[DEVICE_REVIEW];
  delete experimental.teamWorkerV1;
  delete experimental.serverStandaloneIdleV1;
  delete experimental.threadStandaloneCheckV1;
  return { ...params, capabilities: { ...params?.capabilities, experimental: {
    ...experimental, projectAutomations: true, sessionLifetimeV1: true,
    studioWorkModesV1: true, inlineWidgetsV1: true, isolatedWidgetsV1: true, mcpAppsV1: true,
    // Native binding must not depend on which presentation client connects first.
    interactionBindingV1: true,
    [MIGRATION_SOURCE_INTERNAL_CAPABILITY]: true,
    [ROUTER_CAPABILITY]: true, [BACKGROUND_REPLY_CAPABILITY]: true, [SESSION_READ_CAPABILITY]: true, [WAKE_READ_CAPABILITY]: true,
    [TASK_BOARD_READ_CAPABILITY]: true,
    [CONTINUOUS_WORK_NO_EPHEMERAL_CAPABILITY]: true,
    ...Object.fromEntries(CLIENT_EXPERIMENTAL_CHOICES.map(name => [name, true])),
    ...(standaloneHost && !nativeManagementOnly && !dedicatedGroup
      ? { serverStandaloneIdleV1:true, threadStandaloneCheckV1:true, integrationScopeV1:true } : {}),
    ...(!nativeManagementOnly && (groupPeerParent || dedicatedGroup) ? {
      ...(dedicatedGroup ? { [GROUP_CHAT_RUNTIME_CAPABILITY]: true, [GROUP_CHAT_EVENTS_CAPABILITY]: true }
        : { [GROUP_CHAT_PEER_CAPABILITY]: true }),
      [GROUP_CHAT_LIST_CAPABILITY]: true, [GROUP_CHAT_CALL_PROCESS_CAPABILITY]: true, groupChatListPhaseV1: true,
      [GROUP_CHAT_VOTE_REVISION_CAPABILITY]: true, [GROUP_CHAT_MEMBER_CONTROL_CAPABILITY]: true,
      [GROUP_CHAT_BUDGET_EXTENSION_CAPABILITY]: true, [GROUP_CHAT_ABANDON_STEP_CAPABILITY]: true,
      [GROUP_CHAT_AUTHOR_CONTROL_CAPABILITY]: true, [GROUP_CHAT_CHARTER_UPDATE_CAPABILITY]: true,
      [GROUP_CHAT_MEMBER_JOIN_CAPABILITY]: true, [GROUP_CHAT_CLOSE_CAPABILITY]: true, [GROUP_CHAT_DELETE_CAPABILITY]: true,
      [GROUP_CHAT_CONSULT_CAPABILITY]: true, [GROUP_CHAT_FOLLOW_UP_CAPABILITY]: true,
      [GROUP_CHAT_ARBITRATION_CAPABILITY]: true, [GROUP_CHAT_DECISION_POLICY_CAPABILITY]: true,
      [GROUP_CHAT_PLAN_TASK_CAPABILITY]: true, [GROUP_CHAT_SOURCE_CAPABILITY]: true, [GROUP_CHAT_WORKSPACE_CAPABILITY]: true,
    } : {}),
    // Only a dedicated legacy backend opts out of task routing. A control
    // client on the task broker cannot change the original host's capabilities.
    ...(nativeManagementOnly ? { taskSourcesV1: false, [THREAD_RUNTIME_HANDOFF_CAPABILITY]: false, [STANDALONE_THREAD_INDEX_CAPABILITY]: false, [STANDALONE_SEARCH_CAPABILITY]: false } : {}),
  } } };
}
export function finishClientInitialize(client, response) {
  if (!client) return;
  client.initialized = !response.error;
  if (!response.error) Object.assign(client, client.pendingInitializeChoices);
  client.pendingInitializeChoices = null;
}

export function turnCollaborationModeAdmissionError(request, client, experimental) {
  if (request.method !== 'turn/start' || !Object.hasOwn(request.params ?? {}, 'collaborationMode')) return null;
  if (client?.initialized !== true || client[TURN_COLLABORATION_MODE_CAPABILITY] !== true ||
      experimental?.[TURN_COLLABORATION_MODE_CAPABILITY] !== true)
    return 'turnCollaborationModeV1 negotiation is required';
  return null;
}

export function projectClientResponse(message, pending) {
  message = projectThreadResidencyResponse(message, pending);
  message = projectPeerMessageHistory(message, pending.method, supportsPeerMessages(pending.client));
  message = projectMigrationHistoryJob(message, pending.method, pending.client);
  if (pending.method === "thread/resume" && message.result?.streamContext && pending.client.threadStreamContextV1 !== true) {
    const { streamContext, ...result } = message.result;
    message = { ...message, result };
  }
  // The shared backend always opts in; only clients that declared the
  // capability receive the additive plugin conflict preview.
  if (PLUGIN_CONFLICT_METHODS.has(pending.method) && message.result?.extensionConflicts !== undefined
      && pending.client[EXTENSIONS_INVENTORY_CAPABILITY] !== true) {
    const { extensionConflicts: _conflicts, ...result } = message.result;
    message = { ...message, result };
  }
  message = projectThreadTranscriptObservation(message, pending.method, pending.client.threadTranscriptObservationV1 === true);
  return projectThreadRunSummary(projectThreadTranscriptSnapshot(message, pending.method,
    pending.client.threadTranscriptSnapshotV1 === true), pending.client.threadRunSummaryV1 === true);
}

export function projectInitializeCapabilities(broker, message, client, groupCapabilities) {
  if (message.error || !message.result?.capabilities) return message;
  let ready = false;
  try {
    ready = (broker.retentionParentV1 || broker.windowsWorkspaceReceiptParentV2) &&
      message.result.capabilities.experimental?.workspaceOperationReceiptsV2 === true && Boolean(client?.retentionAuthority?.());
  } catch { /* Missing/stale identity is not a capability. */ }
  // The producer descriptor is private until the full lifecycle capability is enabled.
  const { attachmentUploadAdmission: _privateUploadAdmission, ...publicResult } = message.result;
  const experimental = { ...publicSharedCapabilities(message.result.capabilities.experimental), workspaceOperationReceiptsV2: ready,
    stagedAttachmentRetentionReceiptsV1: false };
  // The first (possibly internal) client can warm the native backend. Later
  // presentation clients only receive exact controls they themselves opted into.
  for (const capability of AGENT_EXACT_CAPABILITIES) {
    if (Object.hasOwn(experimental, capability))
      experimental[capability] = experimental[capability] === true && client?.[capability] === true;
  }
  if (Object.hasOwn(experimental, TURN_COLLABORATION_MODE_CAPABILITY))
    experimental[TURN_COLLABORATION_MODE_CAPABILITY] = experimental[TURN_COLLABORATION_MODE_CAPABILITY] === true &&
      client?.[TURN_COLLABORATION_MODE_CAPABILITY] === true;
  experimental[DURABLE_DRAFT_CAPABILITY] = durableDraftReady(broker, message);
  const routerReady = broker.supportsAgentMessageRouter(message);
  experimental[SESSION_ADDRESS_EXPECTATION_CAPABILITY] = routerReady;
  Object.assign(experimental, projectAgentMessageCapabilities(experimental, client));
  if (typeof client?.routeAgentMessage === 'function' && !routerReady)
    for (const capability of AGENT_MESSAGE_CAPABILITIES) if (Object.hasOwn(experimental, capability)) experimental[capability] = false;
  delete experimental[ROUTER_CAPABILITY];
  delete experimental[WAKE_READ_CAPABILITY];
  // A router feature fact between Gateway and Native; clients never call it.
  delete experimental[SESSION_READ_CAPABILITY];
  delete experimental[TASK_BOARD_READ_CAPABILITY];
  if (client) client.peerAgentMessagesNegotiatedV1 = experimental.peerAgentMessagesV1 === true;
  delete experimental[SHARED_THREADS_CAPABILITY];
  if (broker.shareability === "resident" && client?.[SHARED_THREADS_CAPABILITY] === true) experimental[SHARED_THREADS_CAPABILITY] = true;
  if (broker.targetTransport !== 'local') {
    for (const capability of ['computerUseTurnV1', 'computerUseStatusV1', 'computerUseRecoveryV1', 'computerUseSessionAuthorizationV1']) {
      if (Object.hasOwn(experimental, capability)) experimental[capability] = false;
    }
  }
  if (Object.hasOwn(message.result.capabilities.experimental ?? {}, COMPUTER_USE_TURN_STATUS_CAPABILITY)) {
    experimental[COMPUTER_USE_TURN_STATUS_CAPABILITY] = broker.targetTransport === 'local' &&
      client?.[COMPUTER_USE_TURN_STATUS_CAPABILITY] === true &&
      message.result.capabilities.experimental[COMPUTER_USE_TURN_STATUS_CAPABILITY] === true;
  }
  if (Object.hasOwn(message.result.capabilities.experimental ?? {}, "acpInboundV1")) {
    experimental.acpInboundV1 = client?.acpInboundV1 === true && message.result.capabilities.experimental.acpInboundV1 === true;
  }
  if (Object.hasOwn(message.result.capabilities.experimental ?? {}, "migrationHistoryWorkerStateV1")) {
    experimental.migrationHistoryWorkerStateV1 = client?.migrationHistoryWorkerStateV1 === true &&
      message.result.capabilities.experimental.migrationHistoryWorkerStateV1 === true;
  }
  if (Object.hasOwn(message.result.capabilities.experimental ?? {}, "migrationHistorySourceTitleV1")) {
    experimental.migrationHistorySourceTitleV1 = client?.migrationHistorySourceTitleV1 === true &&
      message.result.capabilities.experimental.migrationHistorySourceTitleV1 === true;
  }
  if (Object.hasOwn(experimental, 'threadListExactIdV1')) {
    experimental.threadListExactIdV1 = client?.threadListExactIdV1 === true && experimental.threadListExactIdV1 === true;
  }
  delete experimental.gatewayThreadExclusionsV1;
  delete experimental[LOCAL_CHECK];
  delete experimental[PEER_CHECK];
  delete experimental[ASSIGNMENT];
  delete experimental.teamWorkerV1;
  delete experimental.serverStandaloneIdleV1;
  delete experimental.threadStandaloneCheckV1;
  if (canCheck(broker, client, experimental)) experimental[LOCAL_CHECK] = true;
  if (canAssign(broker, client, experimental)) experimental[ASSIGNMENT] = true;
  else if (client?.[ASSIGNMENT]) client[ASSIGNMENT] = false;
  if (canUsePeer(broker, client, experimental)) experimental[PEER_CHECK] = true;
  if (client?.gatewayThreadExclusionsV1) {
    // Freeze the actual per-connection grant, not just the requested flag.
    client.gatewayThreadExclusionsV1 = experimental.threadListExactIdV1 === true &&
      client.threadExclusions?.register() === true;
    if (client.gatewayThreadExclusionsV1) experimental.gatewayThreadExclusionsV1 = true;
  }
  if (Object.hasOwn(message.result.capabilities.experimental ?? {}, THREAD_PRESENCE_READ_CAPABILITY)) {
    experimental[THREAD_PRESENCE_READ_CAPABILITY] = client?.threadPresenceReadV1 === true &&
      message.result.capabilities.experimental[THREAD_PRESENCE_READ_CAPABILITY] === true;
  }
  if (Object.hasOwn(experimental, STANDALONE_THREAD_INDEX_CAPABILITY)) {
    experimental[STANDALONE_THREAD_INDEX_CAPABILITY] = client?.[STANDALONE_THREAD_INDEX_CAPABILITY] === true &&
      experimental[STANDALONE_THREAD_INDEX_CAPABILITY] === true && ownsStandaloneThreadIndex(client);
  }
  if (Object.hasOwn(experimental, STANDALONE_SEARCH_CAPABILITY)) {
    experimental[STANDALONE_SEARCH_CAPABILITY] = experimental[STANDALONE_THREAD_INDEX_CAPABILITY] === true &&
      client?.[STANDALONE_SEARCH_CAPABILITY] === true && experimental[STANDALONE_SEARCH_CAPABILITY] === true;
  }
  if (Object.hasOwn(experimental, THREAD_RUNTIME_HANDOFF_CAPABILITY)) {
    experimental[THREAD_RUNTIME_HANDOFF_CAPABILITY] = client?.[THREAD_RUNTIME_HANDOFF_CAPABILITY] === true
      && experimental[THREAD_RUNTIME_HANDOFF_CAPABILITY] === true;
  }
  if (Object.hasOwn(message.result.capabilities.experimental ?? {}, INTERACTION_STATUS_READ_CAPABILITY)) {
    experimental[INTERACTION_STATUS_READ_CAPABILITY] = client?.[INTERACTION_STATUS_READ_CAPABILITY] === true &&
      message.result.capabilities.experimental[INTERACTION_STATUS_READ_CAPABILITY] === true;
  }
  projectThreadResidencyCapabilities(experimental, message.result.capabilities.experimental, client);
  if (Object.hasOwn(message.result.capabilities.experimental ?? {}, "threadTranscriptObservationV1")) {
    experimental.threadTranscriptObservationV1 = client?.threadTranscriptObservationV1 === true &&
      message.result.capabilities.experimental.threadTranscriptObservationV1 === true;
  }
  return { ...message, result: { ...publicResult, capabilities: { ...message.result.capabilities,
    experimental: broker.webSearchDiagnostics.capabilities(projectIntegrationCapabilities(
      broker.continuousWork.projectCapabilities(projectTaskExpertCapabilities(projectAsyncQuestionCapabilities(projectGroupCapabilities(
        groupCapabilities(experimental), broker.nativeManagementOnly ? null : client, broker.dedicatedGroup),
      client), client), client), client), client),
  } } };
}
