import { BrokerResumeNotificationBuffer } from './broker-resume-notification-buffer.js';
import { asyncQuestionReplayIdentity } from './broker-async-question-answer.js';
import { allowsAsyncQuestionNotification } from './broker-async-questions.js';
import { KNOWLEDGE_HUB_AGENT_TOOL_CAPABILITY } from '../shared/knowledgeHubMethods.mjs';

// This capability belongs to the Gateway, not to the app-server protocol.
export const SHARED_THREADS_CAPABILITY = 'gatewaySharedThreadsV1';
export const SHARED_RESUME = Symbol('shared-resume');
const READS = new Set(['tools/catalog', 'agent/list', 'asyncQuestion/list', 'runtime.providers.list',
  'thread/agentMessage/policy/read',
  // These observations still require per-client Team capability and scope checks.
  'team/list', 'team/read', 'team/run/read', 'team/run/preview', 'team/run/diff', 'team/artifact/read']);
const EVENTS = new Set(['turn/started', 'turn/completed', 'turn/failed', 'turn/interrupted',
  'item/started', 'item/delta', 'item/completed', 'item/event',
  'thread/goal/updated', 'thread/goal/continuation', 'approval/resolved', 'question/resolved', 'asyncQuestion/changed',
  'turn/steer/applied', 'turn/steer/dropped', 'thread/evicted', 'thread/maintenance']);

/** Shared transcript membership is separate from the controller of a turn/resources. */
export class BrokerSharedThreads {
  #broker;
  #members = new Map();
  #resumes = new Set();
  #buffer;
  #starts = new Map();
  #modelUpdates = new Map();

  constructor(broker) {
    this.#broker = broker;
    this.#buffer = new BrokerResumeNotificationBuffer(() => broker.initializeResponse?.result?.sessionId);
  }

  enabled(client) {
    return this.#broker.shareability === 'resident' && client?.initialized === true &&
      client.channel === 'runtime' && client[SHARED_THREADS_CAPABILITY] === true;
  }

  canJoin(client, threadId, owner) {
    return this.#broker.shareability === 'resident' && client?.initialized === true &&
      client.channel === 'runtime' && (!owner || owner.channel === 'runtime') &&
      !this.#broker.ephemeralThreadOwners.has(threadId) &&
      (this.enabled(client) || this.#members.has(threadId));
  }

  has(threadId, client) { return this.#members.get(threadId)?.has(client) === true; }
  members(threadId) { return this.#members.get(threadId) ?? []; }
  allowsRead(threadId, client, method) { return this.has(threadId, client) && READS.has(method); }

  channelTurnOwnedByAnotherClient(threadId, client) {
    if (!threadId || (!this.has(threadId, client) && this.#broker.threadOwners.get(threadId) !== client))
      return false;
    // The reservation also covers events arriving before turn/start's reply.
    const active = this.#broker.activeTurns.get(threadId);
    if (active) return active.channelManaged === true && active.owner !== client;
    const pending = this.#starts.get(threadId);
    return Boolean(pending?.channelInputOwner && pending.channelInputOwner !== client);
  }

  allowsModelUpdate(threadId, client, request) {
    const params = request.params;
    return this.has(threadId, client) && request.method === 'thread/metadata/update' &&
      params?.threadId === threadId && typeof params.model === 'string' &&
      params.model.trim().length > 0 && params.model.length <= 256 &&
      Object.keys(params).every(key => key === 'threadId' || key === 'model');
  }

  allowsKnowledgeHubSelectionUpdate(threadId, client, request) {
    const params = request.params;
    return this.has(threadId, client) && this.enabled(client) &&
      this.#broker.initializeResponse?.result?.capabilities?.experimental?.[KNOWLEDGE_HUB_AGENT_TOOL_CAPABILITY] === true &&
      request.method === 'thread/metadata/update' && params?.threadId === threadId &&
      (params.knowledgeHubSelection === null || Array.isArray(params.knowledgeHubSelection)) &&
      Object.keys(params).every(key => key === 'threadId' || key === 'knowledgeHubSelection');
  }

  join(threadId, client) {
    if (this.#broker.ephemeralThreadOwners.has(threadId)) return;
    if (!this.#members.has(threadId) && !this.enabled(client)) return;
    let members = this.#members.get(threadId);
    if (!members) this.#members.set(threadId, members = new Set());
    const controller = this.#broker.threadOwners.get(threadId);
    if (controller && this.#broker.clients.has(controller)) members.add(controller);
    members.add(client);
  }

  pendingResume(pending) { this.#resumes.add(pending); }
  abandon(pending) { this.#resumes.delete(pending); this.#buffer.discard(pending); }
  finishResume(pending) {
    this.#resumes.delete(pending);
    return this.#buffer.take(pending);
  }

  replayResumeNotifications(client, messages) {
    for (const message of messages) {
      if (!this.#broker.clients.has(client)) return;
      this.#broker.sendServerNotification(client, message, { resumeReplay: true });
    }
  }

  reconcileDeliveredQuestion(client, message) {
    const { threadId, question } = message.params;
    let identity, locatorIdentity;
    // Live delivery and resume replay can both cover an older pending handoff.
    for (const pending of this.#resumes) {
      if (pending.client !== client || pending.claimedThreadId !== threadId) continue;
      identity ??= asyncQuestionReplayIdentity(message);
      if (question.questions !== undefined)
        locatorIdentity ??= asyncQuestionReplayIdentity(message, true);
      this.#buffer.discardReplayedQuestion(pending, message, identity, locatorIdentity);
    }
  }

  capture(threadId, message) {
    if (!EVENTS.has(message.method)) return;
    // Preserve terminal interaction bindings before live routing clears the
    // active turn, including when recovery buffers this notification.
    this.#broker.sharedInteractions.rememberTerminalTurn(message);
    // Handoff delivery bypasses live routing. Reject mismatched and duplicate
    // receipts before they can enter a queue or consume its bounded capacity.
    if (!this.#broker.sharedInteractions.acceptsResolution(message)) return;
    for (const pending of this.#resumes) {
      // A joined client receives subsequent events live, including while
      // another resume is pending. Preserve only its pre-join handoff.
      if (pending.claimedThreadId !== threadId || pending.expired ||
          !this.#broker.clients.has(pending.client) || this.has(threadId, pending.client)) continue;
      // Undeliverable question updates must not consume this viewer's handoff budget.
      if (!allowsAsyncQuestionNotification(message, pending.client,
        this.#broker.initializeResponse?.result?.capabilities?.experimental)) continue;
      this.#buffer.capture(pending, message);
    }
  }

  notify(threadId, message, owner) {
    if (!EVENTS.has(message.method)) return;
    for (const client of this.#members.get(threadId) ?? []) {
      if (client === owner || !this.#broker.clients.has(client)) continue;
      try {
        this.#broker.sendServerNotification(client, message);
      } catch {
        // A failed viewer socket must not fail shared stdout or prevent the
        // original question owner and other viewers from receiving this frame.
        // The send path may already have detached this viewer before close threw.
        if (!this.#broker.clients.has(client)) continue;
        this.#broker.detach(client);
        try { client.close(); } catch { /* The viewer is already detached. */ }
      }
    }
  }

  admissionError(threadId, client, method, request = {}) {
    if (method === 'thread/resume' && this.canJoin(client, threadId, this.#broker.threadOwners.get(threadId)) && !this.has(threadId, client)) {
      const entries = [...this.#members.values()];
      if (entries.reduce((count, members) => count + members.size, 0) >= 1024 ||
          entries.filter(members => members.has(client)).length >= 64 ||
          (this.#members.get(threadId)?.size ?? 0) >= 32)
        return 'Too many shared conversations are open; close an unused conversation first';
    }
    if (!this.has(threadId, client)) return null;
    const durableFork = method === 'thread/fork' && request.params?.ephemeral !== true;
    if ((method === 'turn/start' || durableFork || this.allowsModelUpdate(threadId, client, request)) && this.#modelUpdates.has(threadId))
      return 'Model selection is still being saved; wait for its result before continuing';
    if (this.allowsModelUpdate(threadId, client, request) &&
        (this.#broker.activeTurns.has(threadId) || this.#starts.has(threadId) || this.#broker.activeAutomationThreads.has(threadId)))
      return 'Another device is responding in this conversation; wait for its turn to finish';
    if (['thread/dispose', 'thread/runtime/handoff/release'].includes(method) && this.#members.get(threadId).size > 1)
      return 'This conversation is still open on another device; close only this client connection';
    if (method !== 'turn/start' && !durableFork) return null;
    const active = this.#broker.activeTurns.get(threadId);
    if ((active && (durableFork || active.owner !== client)) || this.#starts.has(threadId) ||
        (this.#broker.activeAutomationThreads.has(threadId) && !active))
      return 'Another device is responding in this conversation; wait for its turn to finish';
    return null;
  }

  start(pending, requestId) {
    const threadId = pending.params?.threadId;
    if (pending.method?.startsWith('team/') && this.allowsRead(threadId, pending.client, pending.method)) {
      const membership = this.#members.get(threadId);
      const authority = pending.client.nativeRemoteSourceOwner;
      pending.teamViewerCurrent = () => this.#members.get(threadId) === membership &&
        membership.has(pending.client) && pending.client.nativeRemoteSourceOwner === authority;
    }
    if (this.allowsModelUpdate(threadId, pending.client, pending)) {
      this.#modelUpdates.set(threadId, { requestId });
      return;
    }
    if (pending.method !== 'turn/start') return;
    if (pending.client?.channelTaskOwner === true && pending.params?.unattended === true)
      pending.channelInputOwner = pending.client;
    if (!this.has(threadId, pending.client)) return;
    pending.sharedPreviousOwner = this.#broker.threadOwners.get(threadId);
    this.#starts.set(threadId, pending);
    // Establish the turn's controller before any upstream approval or event can arrive.
    this.#broker.threadOwners.set(threadId, pending.client);
    if (pending.sharedPreviousOwner && pending.sharedPreviousOwner !== pending.client &&
        this.#broker.initializeResponse?.result?.capabilities?.experimental?.mcpAppsV1 === true)
      this.#broker.sendInternalRequest('mcp/apps/revoke', { threadId });
  }

  response(pending, response, terminalReceipt = false) {
    const threadId = pending.params?.threadId;
    if (this.allowsModelUpdate(threadId, pending.client, pending)) this.#modelUpdates.delete(threadId);
    if (this.#starts.get(threadId) !== pending) return;
    this.#starts.delete(threadId);
    // An earlier async answer receipt can arrive during this reservation. The
    // confirmed turn must bind its interactions to its own input client again.
    if (!response.error && !terminalReceipt && typeof response.result?.turn?.id === 'string' &&
        response.result.turn.id && this.#broker.clients.has(pending.client))
      this.#broker.threadOwners.set(threadId, pending.client);
    // Reading a completed retry receipt releases control just like a rejected
    // admission; it cannot own a newer turn started by an async answer.
    const owner = this.#broker.threadOwners.get(threadId);
    if ((response.error || terminalReceipt) && (!owner || owner === pending.client)) {
      // The same client may have admitted an async answer while this start was
      // reserved. Its confirmed active turn owns interactions after rejection.
      const previous = this.#broker.activeTurns.get(threadId)?.owner ?? pending.sharedPreviousOwner;
      if (previous && this.#broker.clients.has(previous)) this.#broker.threadOwners.set(threadId, previous);
      // If the previous controller disconnected during admission, the live
      // reserving member can still route new interactions for this thread.
      else if (!owner || !this.#broker.clients.has(owner) || !this.has(threadId, owner))
        this.#broker.threadOwners.delete(threadId);
    }
  }

  settleDetached(requestId) {
    for (const [threadId, pending] of this.#modelUpdates) if (pending.requestId === requestId) this.#modelUpdates.delete(threadId);
  }

  detach(client) {
    for (const [threadId, members] of this.#members) {
      members.delete(client);
      if (!members.size) this.#members.delete(threadId);
    }
    for (const pending of this.#resumes) if (pending.client === client) this.abandon(pending);
  }

  handoff(client) {
    for (const [threadId, members] of this.#members) {
      if (this.#broker.threadOwners.get(threadId) !== client || this.#starts.has(threadId)) continue;
      const next = [...members].find(peer => peer !== client && this.#broker.clients.has(peer));
      if (!next) continue;
      // A remaining viewer can control its next turn. The disconnected
      // client's active turn and interactions keep their original owner.
      this.#broker.threadOwners.set(threadId, next);
    }
  }

  leave(threadId, client) {
    const members = this.#members.get(threadId);
    members?.delete(client);
    if (members?.size === 0) this.#members.delete(threadId);
  }

  delete(threadId) { this.#members.delete(threadId); this.#modelUpdates.delete(threadId); }
  clear() { this.#members.clear(); this.#resumes.clear(); this.#buffer.clear(); this.#starts.clear(); this.#modelUpdates.clear(); }
}
