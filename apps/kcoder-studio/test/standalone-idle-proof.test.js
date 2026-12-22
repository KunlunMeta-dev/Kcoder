import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { brokerFixture, fakeClient, validInitializeParams } from './workspace-app-server-broker.test-support.js';
import { createThreadExclusions } from '../src/broker-thread-exclusions.js';
import { bindStandaloneIdle } from '../src/broker-standalone-idle.js';

const root = process.platform === 'win32' ? 'C:/owned' : '/owned';
const path = root + '/Documents/KCoder/2026-12-12/chat-01234567';
const original = 'original_12';
const wanted = 'wanted';
const instanceId = 'current';
const accepted = { accepted:true, instanceId, standaloneThreadId:original };

function fixture() {
  const target = { id:'local', transport:'local', runtime:'kcoder' };
  const session = {}, registry = new Map();
  let current = true;
  function add(cwd, { login = session, authorized = true, standalone = true, generation = 0 } = {}) {
    const f = brokerFixture({ residentThreads:true, standaloneHost:standalone });
    const { broker, upstream, respond, child } = f;
    Object.assign(child,{ exitCode:null, signalCode:null });
    Object.assign(broker,{ targetId:'local', agentMessageTargetSignature:'sig' });
    const client = fakeClient();
    client.standaloneThreadIndexOwnerCurrent = () => current;
    client.authorizationOwner = 'owned';
    registry.set(cwd, new Set([broker]));
    bindStandaloneIdle(broker, cwd, cwd === root || !standalone ? undefined : () => authorized && current);
    client.threadExclusions = createThreadExclusions({
      session:login, target, broker, client, signature:'sig', key:cwd, accountGeneration:generation,
      brokersFor:key => registry.get(key), workspaceBrokerKey:(_target,value) => value,
    });
    broker.attach(client);
    const optional = { serverStandaloneIdleV1:true, threadStandaloneCheckV1:true };
    broker.receive(client,JSON.stringify({ id:1, method:'initialize', params:{ ...validInitializeParams(),
      capabilities:{ experimental:{ gatewayThreadExclusionsV1:true,threadListExactIdV1:true,...optional } } } }));
    for (const key of Object.keys(optional))
      assert.equal(upstream[0].params.capabilities.experimental[key], standalone ? true : undefined);
    respond({ id:upstream[0].id, result:{ cwd, capabilities:{ threadResume:true, experimental:{
      residentThreads:true, serverIdleShutdownV1:true, threadStandaloneIndexV1:true,
      threadListCompleteness:true, threadListExactIdV1:true, ...optional,
    } } } });
    for (const key of Object.keys(optional))
      assert.equal(client.messages.at(-1).result.capabilities.experimental[key],undefined);
    return { ...f, client, cwd };
  }
  const base = add(root);
  async function shutdown(peer, { response = accepted, status = 0, verifyCurrent, shouldRequest = true } = {}) {
    const { broker, child, upstream, respond } = peer;
    broker.detach(peer.client);
    const stopping = broker.stopWhenIdle(verifyCurrent);
    assert.equal(upstream.at(-1).method,'server/resources/read');
    respond({ id:upstream.at(-1).id, result:{ instanceId } });
    await tick();
    const request = upstream.at(-1);
    assert.equal(request.method,'server/shutdown/idle');
    assert.deepEqual(request.params,{ instanceId, ...(verifyCurrent ? { workspaceHandover:true } :
      shouldRequest ? { standaloneChat:true } : {}) });
    respond({id:request.id, result:response});
    if (response.accepted) {
      child.exitCode = status;
      child.emit('close',status,null);
      registry.delete(peer.cwd);
    }
    return stopping;
  }
  async function read(source = base, threadId = wanted) {
    source.broker.receive(source.client, JSON.stringify({ id:3, method:'gateway/thread/exclusions',
      params:{ threadId,workspacePaths:[path] } }));
    await tick();
  }
  const reply = async (checked, threadId = wanted) => {
    const request = base.upstream.at(-1);
    assert.equal(request.method,'thread/standalone/check');
    assert.deepEqual(request.params, {threadId:wanted, anchors:[original]});
    base.respond({id:request.id, result:{threadId,checked}});
    await tick();
    return base.client.messages.at(-1);
  };
  return { add, base, shutdown, read, reply, registry, revoke:() => { current = false; } };
}

test('a clean shutdown requires a fresh scoped Native proof on each later lookup', async () => {
  const f = fixture();
  assert.equal((await f.shutdown(f.add(path))).status,'stopped');
  await f.read();
  const first = await f.reply([{threadId:original, workspacePath:path}]);
  assert.deepEqual(first.result,{threadId:wanted, excluded:[0]});
  await f.read();
  assert.deepEqual((await f.reply([])).result, {threadId:wanted, excluded:[]});
  assert.equal(f.base.upstream.length,3);
  await f.read(f.base,original);
  assert.equal(f.base.upstream.length,3);
  assert.deepEqual(f.base.client.messages.at(-1).result.excluded,[]);
});

test('no client may send the internal check method on its normal connection', () => {
  const f = fixture();
  f.base.broker.receive(f.base.client,JSON.stringify({id:3,method:'thread/standalone/check',
    params:{threadId:wanted,anchors:[original]}}));
  assert.equal(f.base.client.messages.at(-1).error.code,-32601);
  assert.equal(f.base.upstream.length,1);
});

test('a receipt is not enough until its exact child exits normally', async () => {
  const f = fixture(), peer = f.add(path);
  peer.broker.detach(peer.client);
  const stopping = peer.broker.stopWhenIdle();
  peer.respond({id:peer.upstream.at(-1).id, result:{instanceId}});
  await tick();
  peer.respond({id:peer.upstream.at(-1).id, result:accepted});
  await tick();
  await f.read();
  assert.equal(f.base.upstream.length,1);
  assert.deepEqual(f.base.client.messages.at(-1).result.excluded,[]);
  peer.child.emit('close',0,null);
  f.registry.delete(path);
  assert.equal((await stopping).status,'stopped');
  await f.read();
  assert.deepEqual((await f.reply([{threadId:original,workspacePath:path}])).result.excluded,[0]);
});

test('a missing shutdown reply cannot be recovered from the process exit code', async () => {
  const f = fixture(), peer = f.add(path);
  peer.broker.detach(peer.client);
  const stopping = peer.broker.stopWhenIdle();
  peer.respond({id:peer.upstream.at(-1).id,result:{instanceId}});
  await tick();
  assert.equal(peer.upstream.at(-1).method,'server/shutdown/idle');
  peer.child.emit('close',0,null);
  f.registry.delete(path);
  await stopping;
  await f.read();
  assert.equal(f.base.upstream.length,1);
  assert.deepEqual(f.base.client.messages.at(-1).result.excluded,[]);
});

test('a different target process invalidates the old observation even after it exits', async () => {
  const f = fixture();
  await f.shutdown(f.add(path));
  await f.shutdown(f.add(path, {standalone:false}), {shouldRequest:false});
  await f.read();
  assert.deepEqual(f.base.client.messages.at(-1).result.excluded,[]);
  assert.equal(f.base.upstream.length,1);
});

test('a duplicate anchor cannot prove an exclusion for either retired directory', async () => {
  const f = fixture();
  const second = path.replace('01234567','12345678');
  for (const name of [path,second]) await f.shutdown(f.add(name));
  f.base.broker.receive(f.base.client,JSON.stringify({id:42,method:'gateway/thread/exclusions',
    params:{threadId:wanted,workspacePaths:[path,second]}}));
  await tick();
  assert.deepEqual(f.base.client.messages.at(-1).result.excluded,[]);
  assert.equal(f.base.upstream.length,1);
});

async function retiredBatch(count) {
  const f = fixture();
  const paths = Array.from({length:count}, (_,index) => path.replace('01234567', String(index).padStart(8,'0')));
  const entries = paths.map((workspacePath,i) => ({ threadId:'anchor_'+i,workspacePath }));
  for (const row of entries)
    await f.shutdown(f.add(row.workspacePath), {response:{ ...accepted,standaloneThreadId:row.threadId }});
  const query = workspacePaths => f.base.broker.receive(f.base.client,JSON.stringify({
    id:43,method:'gateway/thread/exclusions',params:{threadId:wanted,workspacePaths},
  }));
  query(paths);
  return { f, entries, paths, query };
}

for (const count of [64,65,256]) {
  test(count + ' retirements are checked in bounded reads with no early result', async () => {
    const { f, entries } = await retiredBatch(count);
    for (let start = 0; start < count; start += 64) {
      const part = entries.slice(start,start+64);
      await tick();
      assert.equal(f.base.client.messages.length,1);
      const request = f.base.upstream.at(-1);
      assert.equal(request.method,'thread/standalone/check');
      assert.deepEqual(request.params,{threadId:wanted,anchors:part.map(row=>row.threadId)});
      f.base.respond({id:request.id,result:{threadId:wanted,checked:part}});
    }
    await tick();
    assert.equal(f.base.upstream.length,1 + Math.ceil(count/64));
    assert.deepEqual(f.base.client.messages.at(-1).result,{threadId:wanted,excluded:entries.map((_,i)=>i)});
  });
}

test('257 directories fail closed and the evicted entry needs an ordinary read', async () => {
  const { f, paths, query } = await retiredBatch(257);
  await tick();
  assert.equal(f.base.client.messages.at(-1).error.code,-32602);
  assert.equal(f.base.upstream.length,1);
  query(paths.slice(0,1));
  await tick();
  assert.deepEqual(f.base.client.messages.at(-1).result,{threadId:wanted,excluded:[]});
  assert.equal(f.base.upstream.length,1);
});

for (const kind of ['other-session', 'other-generation', 'revoked', 'other-owner']) {
  test('capacity preserves a retired check and never assumes a usable client from ' + kind, async () => {
    const f = fixture();
    await f.shutdown(f.add(path));
    for (let i = 0; i < 252; ++i) f.add(root + '/registry-' + i, {standalone:false});
    const held = f.add(path.replace('01234567', '00000254'));
    const peer = f.add(path.replace('01234567', '00000255'), {
      generation:kind === 'other-generation' ? 1 : 0,
    });
    if (kind === 'other-session') {
      peer.broker.detach(peer.client);
      // A separate page may hold the same process without a registration in this login.
      const unrelated = fakeClient();
      Object.assign(unrelated, { initialized:true, authorizationOwner:peer.client.authorizationOwner,
        threadListExactIdV1:true, gatewayThreadExclusionsV1:true, standaloneThreadIndexOwnerCurrent:() => true });
      peer.broker.clients.add(unrelated);
    }
    if (kind === 'revoked') peer.client.standaloneThreadIndexOwnerCurrent = () => false;
    if (kind === 'other-owner') peer.client.authorizationOwner = 'replaced';
    f.add(root + '/first-new', {standalone:false});
    f.add(root + '/second-new', {standalone:false});
    await f.read();
    assert.deepEqual((await f.reply([{threadId:original,workspacePath:path}])).result.excluded, [0]);
    f.base.broker.receive(f.base.client, JSON.stringify({id:8,method:'gateway/thread/exclusions',
      params:{threadId:wanted,workspacePaths:[held.cwd]}}));
    await tick();
    assert.equal(held.upstream.length, 1);
    assert.deepEqual(f.base.client.messages.at(-1).result, {threadId:wanted, excluded:[]});
  });
}

test('registering an unrelated workspace during paged checks leaves the evicted path for direct verification', async () => {
  const { f, entries } = await retiredBatch(256);
  for (let start = 0; start < entries.length; start += 64) {
    await tick();
    const request = f.base.upstream.at(-1);
    assert.equal(request.method, 'thread/standalone/check');
    if (start === 64) f.add(path.replace('01234567', 'eeeeeeee'));
    f.base.respond({id:request.id, result:{threadId:wanted, checked:entries.slice(start, start + 64)}});
  }
  await tick();
  assert.deepEqual(f.base.client.messages.at(-1).result,
    {threadId:wanted, excluded:entries.slice(1).map((_, i) => i + 1)});
});

for (const change of ['reopen', 'logout']) {
  test('capacity eviction cannot hide a concurrent ' + change, async () => {
    const { f, entries } = await retiredBatch(256);
    for (let start = 0; start < entries.length; start += 64) {
      await tick();
      const request = f.base.upstream.at(-1);
      if (start === 192) {
        f.add(path.replace('01234567', 'eeeeeeee'));
        if (change === 'reopen') f.add(entries[0].workspacePath);
        else f.revoke();
      }
      f.base.respond({id:request.id, result:{threadId:wanted, checked:entries.slice(start, start + 64)}});
    }
    await tick();
    assert.equal(f.base.client.messages.at(-1).error.code, -32020);
    assert.equal(f.base.client.messages.at(-1).result, undefined);
  });
}

test('reopening a directory from a previous page invalidates the entire in-flight batch', async () => {
  const { f, entries, paths } = await retiredBatch(65);
  await tick();
  const first = f.base.upstream.at(-1);
  f.base.respond({id:first.id,result:{threadId:wanted,checked:entries.slice(0,64)}});
  await tick();
  const second = f.base.upstream.at(-1);
  assert.deepEqual(second.params.anchors,[entries[64].threadId]);
  f.add(paths[0]);
  f.base.respond({id:second.id,result:{threadId:wanted,checked:entries.slice(64)}});
  await tick();
  assert.equal(f.base.client.messages.at(-1).error.code,-32020);
  assert.equal(f.base.client.messages.at(-1).result,undefined);
});

for (const reason of ['other-instance','missing-anchor','abnormal-exit','legacy','handover','other-login','generation','not-current']) {
  test('no reusable retirement for ' + reason, async () => {
    const f = fixture();
    const peer = f.add(path,{ standalone:reason !== 'legacy', authorized:reason !== 'not-current',
      login:reason === 'other-login' ? {} : undefined, generation:reason === 'generation' ? 1 : 0 });
    await f.shutdown(peer,{
      response:reason === 'other-instance' ? {...accepted, instanceId:'stale'} :
        reason === 'missing-anchor' ? {accepted:true,instanceId} : accepted,
      verifyCurrent:reason === 'handover' ? () => true : undefined,
      status:reason === 'abnormal-exit' ? 1 : 0,
      shouldRequest:reason !== 'legacy' && reason !== 'not-current',
    });
    await f.read();
    assert.equal(f.base.upstream.length,1);
    assert.deepEqual(f.base.client.messages.at(-1).result.excluded,[]);
  });
}

for (const reason of ['restarted','expired','wrong-thread','wrong-path','unrequested-anchor','repeated']) {
  test('a pending read never accepts ' + reason + ' evidence', async () => {
    const f = fixture();
    await f.shutdown(f.add(path));
    await f.read();
    if (reason === 'restarted') f.add(path);
    if (reason === 'expired') f.revoke();
    const row = {threadId:reason === 'unrequested-anchor' ? 'elsewhere' : original,
      workspacePath:reason === 'wrong-path' ? root : path};
    const result = await f.reply(reason === 'repeated' ? [row,row] : [row],
      reason === 'wrong-thread' ? original : wanted);
    assert.ok(result.error);
    assert.equal(result.result,undefined);
  });
}

test('a client, terminal or running turn keeps a standalone host, and a Native refusal is final', async () => {
  const f = fixture();
  const peer = f.add(path);
  assert.equal((await peer.broker.stopWhenIdle()).status,'busy');
  const extra = fakeClient();
  peer.broker.attach(extra);
  peer.broker.detach(peer.client);
  peer.broker.detach(extra);
  peer.broker.liveTerminals.add('terminal');
  assert.equal((await peer.broker.stopWhenIdle()).status,'busy');
  peer.broker.liveTerminals.clear();
  peer.broker.activeTurns.set('thread',{});
  assert.equal((await peer.broker.stopWhenIdle()).status,'busy');
  peer.broker.activeTurns.clear();
  assert.equal(peer.upstream.length,1);
  const refused = await f.shutdown(peer,{response:{accepted:false,reason:'persistentHost'}});
  assert.deepEqual(refused,{status:'busy',reason:'persistentHost'});
  assert.equal(peer.broker.idleShutdown.closing,false);
  assert.equal(peer.child.exitCode,null);
});
