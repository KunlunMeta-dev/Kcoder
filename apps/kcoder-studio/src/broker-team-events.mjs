import { isContract } from '../shared/generated/validator.mjs';
import { requireCapturedNativeRemoteSourceClient } from './remotes/source-client-owner.mjs';

export const TEAM_EVENTS = 'teamWorkEventsV1';
const key = ({ threadId, workId, graphId }) => JSON.stringify([threadId, workId, graphId]);
const negotiated = (caps) => caps?.teamWorkReadV1 === true && caps[TEAM_EVENTS] === true;

// A successful projection establishes which identities the client has seen.
// Notifications never make a graph available to a new client or carry results.
export class BrokerTeamEvents {
  #views = new WeakMap();

  detach(client) {
    this.#views.delete(client);
  }

  observe(client, result, owners, pending) {
    if (!negotiated(client) || !client.nativeRemoteSourceOwner) return;
    // Workspace member state and held prompts can change without a plan
    // revision. A confirmed controller may receive a same-revision hint.
    const workspace = client.teamProjectOverviewV1 === true && result?.runId &&
      ['team/run/read', 'team/run/start', 'team/run/control'].includes(pending?.method);
    const graphs = workspace
      ? [{ ...pending.params, graphRevision: result.graphRevision }]
      : result?.graph ? [result.graph] : result?.graphs;
    if (!Array.isArray(graphs)) return;
    let views = this.#views.get(client);
    if (!views) this.#views.set(client, (views = new Map()));
    for (const graph of graphs) {
      if (owners?.get(graph.threadId) !== client) continue;
      const id = key(graph);
      const previous = views.get(id);
      views.delete(id);
      const source = client.nativeRemoteSourceOwner;
      const revision = Math.max(graph.graphRevision, previous?.source === source ? previous.revision : 0);
      const liveWorkspace = workspace
        ? ['running', 'paused', 'stopping'].includes(result.state)
        : previous?.source === source && previous.revision === revision && previous.liveWorkspace;
      views.set(id, { source, revision, liveWorkspace });
      if (views.size > 256) views.delete(views.keys().next().value);
    }
  }

  async deliver(broker, message, isTemporary) {
    const params = message.params;
    if (
      message.method !== 'team/changed' ||
      message.jsonrpc !== '2.0' ||
      !Object.keys(message).every((k) => ['method', 'jsonrpc', 'params', 'collectionScope'].includes(k)) ||
      !isContract('TeamChanged', params) ||
      Object.keys(params).length !== 4 ||
      !Number.isSafeInteger(params.graphRevision) ||
      params.graphRevision < 1
    )
      return;
    const client = broker.threadOwners.get(params.threadId);
    const id = key(params);
    const view = this.#views.get(client)?.get(id);
    const current = () =>
      view &&
      !broker.closed &&
      broker.clients.has(client) &&
      broker.threadOwners.get(params.threadId) === client &&
      !isTemporary(params.threadId) &&
      client.channel === 'runtime' &&
      client.initialized &&
      !client.nativeManagementOnly &&
      client.nativeRemoteSourceOwner === view.source &&
      this.#views.get(client)?.get(id) === view &&
      negotiated(client) &&
      negotiated(broker.initializeResponse?.result?.capabilities?.experimental) &&
      (params.graphRevision > view.revision ||
        (view.liveWorkspace && client.teamProjectOverviewV1 === true && params.graphRevision === view.revision));
    if (!current()) return;
    try {
      await requireCapturedNativeRemoteSourceClient(view.source).checkCurrentAuthority();
      if (!current()) return;
      view.revision = params.graphRevision;
      const { threadId, workId, graphId, graphRevision } = params;
      broker.sharedInteractions.sendToClient(client, {
        jsonrpc: '2.0',
        method: 'team/changed',
        collectionScope: 'team',
        params: { threadId, workId, graphId, graphRevision },
      });
    } catch {
      // A lost hint is safe. The caller still has an authenticated read path.
    }
  }
}
