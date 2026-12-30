import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { WorkspaceAppServerBroker } from '../src/workspace-app-server-broker.js';
import { captureNativeRemoteSourceClient } from '../src/remotes/source-client-owner.mjs';

export function fixture(transport = 'local') {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const broker = new WorkspaceAppServerBroker({ child, residentThreads: true, targetTransport: transport,
    remotePlatform: transport === 'ssh' ? 'linux' : undefined, maxMessageBytes: 2 * 1024 * 1024,
    serverId: 'continuous-work-test', adapter: { rawPassthrough: true,
      toUpstream: message => ({ upstream: [message], client: [] }),
      fromUpstream: message => ({ upstream: [], client: [message] }) } });
  const requests = []; let buffer = '';
  child.stdin.on('data', chunk => {
    buffer += chunk.toString('utf8');
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n'); requests.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1);
    }
  });
  const client = owner => {
    let active = true;
    const value = { channel: 'runtime', authorizationOwner: owner, messages: [],
      send(message) { this.messages.push(message); return true; }, pause() {}, resume() {}, close() {} };
    broker.attach(value);
    const target = { id: 'fixture-target', runtime: 'kcoder', transport };
    value.nativeRemoteSourceOwner = captureNativeRemoteSourceClient({ client: value, broker, sourceTarget: target, sourceWorkspace: "/fixture",
      authorizationOwner: owner, session: { allowedServerIds: new Set([target.id]) }, verifySession: () => active,
      getTarget: id => id === target.id ? target : null, targetSignature: candidate => JSON.stringify(candidate),
      accountIdentity: () => null, accountGeneration: () => 1 });
    value.revoke = () => { active = false; };
    return value;
  };
  const request = async (owner, id, method, params) => {
    const before = requests.length;
    broker.receive(owner, JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }));
    await new Promise(resolve => setImmediate(resolve));
    return requests.length > before ? requests.at(-1) : null;
  };
  const respond = async (id, payload) => {
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...payload })}\n`);
    await new Promise(resolve => setImmediate(resolve));
  };
  const notify = async (params, method = 'work/changed') => {
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { broker, requests, client, request, respond, notify };
}
