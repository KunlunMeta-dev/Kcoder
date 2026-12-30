import { isDeepStrictEqual } from 'node:util';
import { requireCapturedNativeRemoteSourceClient } from './remotes/source-client-owner.mjs';
import { threadIdFrom, turnIdFrom } from './broker-request-identity.js';

const MAX_RUNS = 32;
const MAX_HELD = 16;
const MAX_BYTES = 256 * 1024;
const HOLD_MS = 90_000;
const running = status => ['running', 'paused'].includes(status?.state);
const source = client => {
  if (client?.channel !== 'runtime' || !client.initialized || client.nativeManagementOnly ||
      client.nativeRemoteSourceOwner?.pairedDevice) return;
  try { return requireCapturedNativeRemoteSourceClient(client.nativeRemoteSourceOwner); }
  catch { return; }
};

// A project reader can establish a candidate binding, never answer the member's
// question. Only a successful resume of that specific conversation may receive
// the original input, after fresh Native run and turn checks.
export class BrokerTeamInteractions {
  #broker;
  #runs = new Map();
  #held = new Map();
  #bytes = 0;

  constructor(broker) { this.#broker = broker; }

  #live(run) {
    return this.#runs.get(run.address.graphId) === run && run.client.teamRunV2 === true &&
      this.#broker.threadOwners.get(run.address.threadId) === run.client &&
      source(run.client) === run.source;
  }

  observe(pending, response) {
    if (!['team/run/start', 'team/run/control', 'team/run/read'].includes(pending.method)) return;
    const status = response.result;
    const { threadId, workId, graphId } = pending.params;
    const client = pending.client;
    const authority = source(client);
    if (!authority || !status?.runId || status.graphId !== graphId ||
        this.#broker.threadOwners.get(threadId) !== client) return;
    const previous = this.#runs.get(graphId);
    if (running(status) && previous?.source === authority && previous.runId === status.runId &&
        previous.revision === status.graphRevision) return;
    if (previous) this.#forget(previous);
    if (!running(status) || this.#runs.size >= MAX_RUNS) return;
    this.#runs.set(graphId, {
      client, source: authority, address: { threadId, workId, graphId },
      runId: status.runId, revision: status.graphRevision,
    });
  }

  // Presence only. Prompt contents and the authority to answer stay with
  // the member and follow the separate, verified handoff on resume.
  hints(pending, response) {
    if (pending.method === 'team/project/overview') return this.#overview(pending, response);
    const status = response.result;
    if (pending.method !== 'team/run/read' || !status?.runRevision || !running(status) ||
        !this.#held.size || pending.client.teamRunRevisionV1 !== true) return response;
    const run = this.#runs.get(status.graphId);
    if (!run || run.client !== pending.client || !this.#live(run) ||
        run.runId !== status.runId || run.revision !== status.graphRevision) return response;
    const members = status.members.map(member => {
      if (member.state !== 'running' || !member.turnId) return member;
      for (const item of this.#held.values()) {
        if (item.run === run && item.threadId === member.threadId && item.turnId === member.turnId) {
          return { ...member, interaction: item.message.method === 'approval/request' ? 'approval' : 'question' };
        }
      }
      return member;
    });
    return { ...response, result: { ...status, members } };
  }

  #overview({ client }, response) {
    const authority = source(client);
    if (!this.#held.size || !authority || client.teamProjectOverviewV1 !== true ||
        !response.result?.items) return response;
    const items = response.result.items.map(row => {
      if (!row.active || !row.run) return row;
      const run = this.#runs.get(row.run.graphId);
      if (!run || run.runId !== row.run.runId || run.revision !== row.run.graphRevision ||
          run.address.threadId !== row.threadId || run.address.workId !== row.workId ||
          (!client.authorizationOwner && client !== run.client) ||
          client.authorizationOwner !== run.client.authorizationOwner || !this.#live(run)) return row;
      try {
        if (!isDeepStrictEqual(authority.localPilotBinding(), run.source.localPilotBinding())) return row;
      } catch { return row; }
      const waiting = new Set();
      for (const item of this.#held.values()) if (item.run === run) waiting.add(item.threadId);
      return waiting.size ? { ...row, attention: row.attention + waiting.size } : row;
    });
    return { ...response, result: { ...response.result, items } };
  }

  #invalidate(run) {
    if (!run || !this.#live(run)) return;
    void this.#broker.continuousWork.teamChange(this.#broker, {
      jsonrpc: '2.0', method: 'team/changed',
      params: { ...run.address, graphRevision: run.revision },
    });
  }

  // A bounded hint for the local owner dialogue, never dispatch authority.
  backgroundProjects(owner) {
    return [...this.#runs.values()].filter(run => run.client.authorizationOwner === owner && this.#live(run))
      .map(run => run.address.graphId.slice(0, 96));
  }

  #forget(run) {
    this.#runs.delete(run.address.graphId);
    for (const item of this.#held.values()) {
      if (item.run === run) this.#remove(item, true);
    }
  }

  has(id) { return this.#held.has(id); }

  acceptsResolution(message) {
    const actual = message.params;
    const item = this.#held.get(actual.requestId);
    if (!item) return true;
    const expected = item.message.params;
    const field = item.message.method === 'approval/request' ? 'approvalId' : 'questionId';
    const attempt = actual.turn?.attemptId ?? actual.attemptId;
    const prior = expected.turn?.attemptId ?? expected.attemptId;
    return actual[field] === expected[field] && actual.threadId === expected.threadId &&
      actual.turnId === expected.turnId && actual.appServerEpoch === expected.appServerEpoch &&
      (attempt == null || prior == null || prior === attempt);
  }

  // Called only after all normal interaction identity and replay checks.
  capture(message) {
    const { threadId, turnId, appServerEpoch } = message.params;
    const field = message.method === 'approval/request' ? 'approvalId' : 'questionId';
    if (!threadId || !turnId || !appServerEpoch || !message.params[field] ||
        this.#held.size >= MAX_HELD || this.#broker.ephemeralThreadOwners.has(threadId)) return false;
    const candidates = [...this.#runs.values()].filter(run => this.#live(run) && run.address.threadId !== threadId);
    if (!candidates.length) return false;
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (this.#bytes + bytes > MAX_BYTES) return false;
    const item = { message, threadId, turnId, bytes };
    item.timer = setTimeout(() => this.#remove(item, true), HOLD_MS);
    item.timer.unref?.();
    this.#bytes += bytes;
    this.#held.set(message.id, item);
    void this.#identify(item, candidates).catch(() => this.#remove(item, true));
    return true;
  }

  async #check(item, run) {
    if (!this.#live(run)) return false;
    const response = await this.#read('team/run/read', run.address);
    if (!this.#live(run) || this.#held.get(item.message.id) !== item) return false;
    const pending = { client: run.client, method: 'team/run/read', params: run.address };
    const broker = this.#broker;
    const { result } = broker.continuousWork.projectResponse(response, pending,
      broker.threadOwners, broker.ephemeralThreadOwners);
    return running(result) && result.runId === run.runId && result.graphRevision === run.revision &&
      result.members.filter(member => member.threadId === item.threadId && member.state === 'running' &&
        (member.turnId === item.turnId || member.turnId == null)).length === 1;
  }

  async #identify(item, candidates) {
    for (const run of candidates) {
      if (this.#held.get(item.message.id) !== item) return;
      if (!await this.#check(item, run)) continue;
      item.run = run;
      this.#invalidate(run);
      if (item.owner) this.#deliver(item);
      return;
    }
    this.#remove(item, true);
  }

  #read(method, params) {
    return new Promise(resolve => this.#broker.sendInternalRequest(method, params, { onResponse: resolve }));
  }

  resumed(threadId, client) {
    if (this.#broker.threadOwners.get(threadId) !== client) return;
    for (const item of this.#held.values()) {
      if (item.threadId !== threadId || item.owner) continue;
      item.owner = client;
      item.source = source(client);
      if (item.run) this.#deliver(item);
    }
  }

  #deliver(item) {
    void this.#releaseToMember(item).catch(() => this.#remove(item, true));
  }

  async #releaseToMember(item) {
    const { owner, run, threadId, turnId, message } = item;
    const broker = this.#broker;
    const memberSource = item.source;
    const current = () => {
      try {
        return this.#live(run) && memberSource && source(owner) === memberSource &&
          owner.authorizationOwner === run.client.authorizationOwner &&
          broker.threadOwners.get(threadId) === owner && !broker.ephemeralThreadOwners.has(threadId) &&
          isDeepStrictEqual(memberSource.localPilotBinding(), run.source.localPilotBinding());
      } catch { return false; }
    };
    if (!current() || !await this.#check(item, run) || !current()) return this.#remove(item, true);
    const response = await this.#read('turn/receipt/read', {
      threadId, clientMessageId: `project-member-${run.address.graphId}-${threadId}`,
    });
    const receipt = response.result?.receipt;
    const attempt = message.params.attemptId ?? message.params.turn?.attemptId;
    if (!current() || response.error || receipt?.threadId !== threadId || receipt.turnId !== turnId ||
        receipt.status !== 'running' || (attempt != null && receipt.attemptId !== attempt))
      return this.#remove(item, true);
    if (!this.#remove(item, false) || broker.sharedInteractions.rejectUnownedRequest(message)) return;
    broker.serverRequests.set(message.id, owner);
    broker.sharedInteractions.request(message, owner, () =>
      source(owner) === memberSource && broker.threadOwners.get(threadId) === owner);
    broker.sharedInteractions.sendToClient(owner, message, { detachUnqueued: true });
  }

  terminal(message) {
    const threadId = threadIdFrom(message), turnId = turnIdFrom(message);
    for (const item of this.#held.values()) {
      if (item.threadId !== threadId || item.turnId !== turnId) continue;
      const prior = item.message.params.attemptId ?? item.message.params.turn?.attemptId;
      const attempt = message.params.attemptId ?? message.params.turn?.attemptId;
      if (prior != null && attempt != null && prior !== attempt) continue;
      if (['turn/completed', 'turn/failed', 'turn/interrupted'].includes(message.method) ||
          (['approval/resolved', 'question/resolved'].includes(message.method) &&
            item.message.id === message.params.requestId &&
            item.message.params.appServerEpoch === message.params.appServerEpoch))
        this.#remove(item, false);
    }
  }

  #remove(item, refuse) {
    if (this.#held.get(item.message.id) !== item) return false;
    this.#held.delete(item.message.id);
    this.#invalidate(item.run);
    this.#bytes -= item.bytes;
    clearTimeout(item.timer);
    if (refuse && !this.#broker.closed) this.#broker.refuseUnownedInteraction(item.message);
    return true;
  }

  detach(client) {
    for (const run of this.#runs.values()) if (run.client === client) this.#forget(run);
    for (const item of this.#held.values()) if (item.owner === client) this.#remove(item, true);
  }

  clear() {
    this.#runs.clear();
    for (const item of this.#held.values()) this.#remove(item, false);
  }
}
