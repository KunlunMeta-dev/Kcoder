// Independent authenticated Gateway owner. It holds no network listener or user credentials.
import { fixture } from '../work-broker.test-support.js';
import { ChildProcess } from 'node:child_process';

// This process creates only the private Worker. Drop the real IPC channel
// without injecting replies or changing either side's database.
function partition(cut) {
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (...args) {
    const result = spawn.apply(this, args);
    const send = this.send;
    const emit = this.emit;
    let action;
    this.send = function (message, cb) {
      action = message.action;
      if (cut === 'before:' + action) {
        this.disconnect();
        cb(new Error('partition'));
        return false;
      }
      return send.call(this, message, cb);
    };
    this.emit = function (event, ...args) {
      if (event === 'message' && cut === 'after:' + action && args[0]?.ok) {
        this.disconnect();
        return true;
      }
      return emit.call(this, event, ...args);
    };
    return result;
  };
}
const f = fixture();
const client = f.client('owned');
const experimental = { teamWorkReadV1: true, teamWorkRunV1: true };
const params = {
  protocolVersion: '2026-07-27',
  clientInfo: { name: 'local-pilot', version: '1' },
  capabilities: { experimental },
};
const sent = await f.request(client, 'i', 'initialize', params);
await f.respond(sent.id, {
  result: { ...params, capabilities: { experimental: { ...experimental, residentThreads: true } } },
});
f.broker.threadOwners.set('root', client);
const ref = { threadId: 'root', workId: 'work', graphId: 'graph' };
const query = await f.request(client, 1, 'team/read', ref);
await f.respond(query.id, {
  result: {
    graph: {
      ...ref,
      graphRevision: 1,
      title: 'Fixture',
      state: 'draft',
      attempts: [],
      nodes: [{ nodeId: 'n', sourceThreadId: 'node', workId: 'input', dependsOn: [] }],
    },
  },
});
process.send('ready');
process.once('message', async ({ index, revoke, action, cut }) => {
  try {
    if (revoke) client.revoke();
    if (cut) partition(cut);
    const result = await f.broker.teamWorkerPilot(client, action ?? 'prepare', {
      ...ref,
      graphRevision: 1,
      generation: 1,
      reservationId: 'r' + index,
      workerId: 'w' + index,
      assignmentId: 'a' + index,
      attemptId: 'e' + index,
      units: 5,
    });
    process.send(action ? result : result.state);
  } catch (error) {
    process.send(error.message);
  } finally {
    f.broker.clearTransientState();
    process.disconnect();
  }
});
