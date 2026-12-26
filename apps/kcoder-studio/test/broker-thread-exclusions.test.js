import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createThreadExclusions } from '../src/broker-thread-exclusions.js';
import { retainThreadExclusionReader, scheduleBrokerIdle } from '../src/workspace-broker-release.js';
import { brokerFixture, fakeClient, validInitializeParams } from './workspace-app-server-broker.test-support.js';

function fixture() {
  const target = {id:'local', runtime:'kcoder', transport:'local'};
  const session = {};
  const registry = new Map();
  let authorized = true;
  function add(name, identity = session, optIn = true, selectedTarget = target, options = {}) {
    const cwd = (process.platform === 'win32' ? 'C:/owned/' : '/owned/') + name;
    const { broker, child, upstream, respond } = brokerFixture({residentThreads:true});
    const client = fakeClient();
    client.authorizationOwner = options.owner ?? 'first';
    client.standaloneThreadIndexOwnerCurrent = () => authorized;
    Object.assign(child, {exitCode:null,signalCode:null});
    Object.assign(broker, {targetId:'local',agentMessageTargetSignature:'sig'});
    registry.set(cwd, new Set([broker]));
    client.threadExclusions = createThreadExclusions({
      session:identity,target:selectedTarget, broker, client, signature:'sig', key:cwd,
      accountGeneration: options.generation ?? 0,
      brokersFor:key => registry.get(key), workspaceBrokerKey:(_target,path) => path,
    });
    broker.attach(client);
    broker.receive(client, JSON.stringify({ id:1, method:'initialize', params:{...validInitializeParams(),
      capabilities:{experimental:{threadListExactIdV1:true,gatewayThreadExclusionsV1:optIn}}} }));
    assert.equal(upstream[0].params.capabilities.experimental.gatewayThreadExclusionsV1, undefined);
    respond({id:upstream[0].id,result:{cwd:options.cwd ?? cwd,capabilities:{
      threadResume:options.resume ?? true, experimental:{residentThreads:true, threadResume:true,
        threadListExactIdV1:true,threadListCompleteness:true,gatewayThreadExclusionsV1:true}}}});
    const enabled = client.messages.at(-1).result.capabilities.experimental.gatewayThreadExclusionsV1;
    return { cwd, broker, client, upstream, enabled, reply:(fields = {}) => respond({id:upstream.at(-1).id,
      result:{threads:[],issueCount:0,completeness:'complete', ...fields}}) };
  }
  const root = add('base');
  const read = (paths, id = 2, from = root) => from.broker.receive(from.client, JSON.stringify({
    jsonrpc:'2.0', id, method:'gateway/thread/exclusions',params:{threadId:'wanted',workspacePaths:paths},
  }));
  return {add,root,read,registry,session,target,revoke:() => {authorized = false;}};
}

test('capacity eviction during a live check cannot exclude an unregistered peer', async () => {
  const f = fixture();
  const first = f.add('a'), last = f.add('b');
  for (let i = 0; i < 254; ++i) f.add('fill-' + i);
  f.read([first.cwd, last.cwd]);
  first.reply();
  await tick();
  f.add('new');
  last.reply();
  await tick();
  assert.deepEqual(f.root.client.messages.at(-1).result, {threadId:'wanted', excluded:[1]});
});

test('only a known current peer with a complete exact negative is excluded', async () => {
  const f = fixture();
  assert.equal(f.root.enabled,true);
  const a = f.add('a'), b = f.add('b'), foreign = f.add('separate',{}), legacy = f.add('old',f.session,false);
  f.read([a.cwd, b.cwd, foreign.cwd, legacy.cwd]);
  assert.equal(foreign.upstream.length,1);
  assert.equal(legacy.upstream.length,1);
  assert.equal(a.upstream.at(-1).method,'thread/list');
  assert.deepEqual(a.upstream.at(-1).params,{threadId:'wanted',allowPartial:true,limit:1});
  a.reply();
  b.reply({threads:[{id:'wanted',title:'never return this field'}]});
  await tick();
  assert.deepEqual(f.root.client.messages.at(-1),{jsonrpc:'2.0',id:2,result:{threadId:'wanted',excluded:[0]}});
  assert.equal(a.client.messages.length,1);
  f.read([a.cwd],3);
  assert.equal(a.upstream.length,3);
  a.reply({threads:[{id:'wanted'}]});
  await tick();
  assert.deepEqual(f.root.client.messages.at(-1).result.excluded,[]);
});

for (const fault of ['partial','unexpectedId','cursor','disconnect','replacement','logout','restart','resumeLost']) {
  test('a changing workspace cannot be discarded during a batch: ' + fault, async () => {
    const f = fixture();
    const a = f.add('a'), b = f.add('b');
    f.read([a.cwd,b.cwd]);
    a.reply();
    await tick();
    if (fault === 'disconnect') a.broker.child.exitCode = 1;
    if (fault === 'replacement') f.add('a');
    if (fault === 'logout') f.revoke();
    if (fault === 'restart') a.broker.retireAdmissionForRestart();
    if (fault === 'resumeLost') a.broker.initializeResponse.result.capabilities.threadResume = false;
    b.reply(fault === 'partial' ? {completeness:'partial',issueCount:1} :
      fault === 'cursor' ? {nextCursor:'partial'} : fault === 'unexpectedId' ? {threads:[{id:'other'}]} : {});
    await tick();
    assert.equal(f.root.client.messages.at(-1).id,2);
    assert.ok(f.root.client.messages.at(-1).error);
  });
}

test('unknown clients and malformed scopes cannot trigger an internal read', () => {
  const f = fixture();
  const a = f.add('a');
  for (const client of [f.add('legacy', f.session, false),f.add('private',f.session,true,{...f.target,security:{}}),
    f.add('remote',f.session,true,{...f.target, transport:'ssh'}),f.add('mobile',{deviceId:'m'})]) {
    assert.notEqual(client.enabled,true);
    f.read([a.cwd],2,client);
    assert.equal(client.client.messages.at(-1).error.code,-32601);
  }
  for (const paths of [[],[a.cwd,a.cwd],['relative'],[a.cwd + '/../b'],Array(257).fill(a.cwd)]) {
    f.read(paths);
    assert.equal(f.root.client.messages.at(-1).error.code,-32602);
  }
  assert.equal(a.upstream.length,1);
});

test('a requested but unadvertised exclusion capability cannot be called', () => {
  const f = fixture();
  const peer = f.add('peer');
  for (const options of [{cwd:'relative'}, {resume:false}]) {
    const source = f.add('source', f.session, true, f.target, options);
    assert.notEqual(source.enabled, true);
    f.read([peer.cwd], 2, source);
    assert.equal(source.client.messages.at(-1).error?.code, -32601);
    assert.equal(peer.upstream.length, 1);
  }
});

test('only the same login owner and generation may query a registered workspace', async () => {
  const f = fixture();
  const old = f.add('old');
  const current = f.add('new', f.session, true, f.target, {generation:1});
  const other = f.add('other', f.session, true, f.target, {owner:'second'});
  f.read([current.cwd, other.cwd, old.cwd]);
  assert.deepEqual([current.upstream.length, other.upstream.length, old.upstream.length], [1, 1, 2]);
  old.reply();
  await tick();
  assert.deepEqual(f.root.client.messages.at(-1).result.excluded, [2]);
});

test('invalid request envelopes and reserved ids do not issue a Native read', () => {
  const f = fixture();
  const peer = f.add('peer');
  for (const [id, jsonrpc] of [[-1, '2.0'], [2.5, '2.0'], [2, '1.0']]) {
    f.root.broker.receive(f.root.client, JSON.stringify({ id, jsonrpc, method:'gateway/thread/exclusions',
      params:{threadId:'wanted', workspacePaths:[peer.cwd]} }));
    assert.equal(f.root.client.messages.at(-1).error?.code, -32600);
  }
  f.root.broker.receive(f.root.client, JSON.stringify({ id:3, method:'gateway/thread/exclusions',
    params:{threadId:'nUL', workspacePaths:[peer.cwd]} }));
  assert.equal(f.root.client.messages.at(-1).error?.code, -32602);
  assert.equal(peer.upstream.length, 1);
});

function idleFixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(), a = f.add('peer');
  a.broker.detach(a.client);
  const stopped = [];
  const schedule = (key, broker, delay = 100, expedite = true) => scheduleBrokerIdle(
    key, broker, delay, expedite, { registry:f.registry, idleMs:100, schedule, remove:() => {} });
  a.broker.onIdleStateChange = broker => schedule(a.cwd, broker);
  a.broker.stopWhenIdle = async () => { stopped.push(a.cwd); return {status:'stopped'}; };
  schedule(a.cwd, a.broker);
  return { ...f, a, stopped };
}

test('a registered idle peer keeps its deadline across zero-client reads', async t => {
  const f = idleFixture(t);
  const timer = f.a.broker.idleTimer;
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(30);
    f.read([f.a.cwd], i+2);
    assert.equal(f.a.broker.hasPendingWork, true);
    f.a.reply();
    await tick();
    assert.deepEqual(f.root.client.messages.at(-1).result.excluded, [0]);
    assert.equal(f.a.broker.idleTimer, timer);
  }
  t.mock.timers.tick(10);
  assert.equal(f.stopped.length, 1);
});

test('when the original deadline expires the pending read drains before a guarded stop', async t => {
  const f = idleFixture(t);
  t.mock.timers.tick(90);
  f.read([f.a.cwd]);
  t.mock.timers.tick(20);
  assert.equal(f.stopped.length, 0);
  f.a.reply();
  await tick();
  t.mock.timers.tick(1);
  assert.equal(f.stopped.length, 1);
});

test('one lookup cannot release another lookup or renew the idle period', t => {
  const f = idleFixture(t);
  const first = retainThreadExclusionReader(f.a.broker);
  const last = retainThreadExclusionReader(f.a.broker);
  t.mock.timers.tick(110);
  first();
  first();
  t.mock.timers.tick(100);
  assert.equal(f.stopped.length, 0);
  assert.equal(f.a.broker.hasProtectedIdleResources, true);
  last();
  assert.equal(f.a.broker.hasProtectedIdleResources, false);
  t.mock.timers.tick(1);
  assert.equal(f.stopped.length, 1);
});

for (const outcome of ['complete', 'partial', 'revoked']) {
  test('a completed peer stays protected through the last batch response: ' + outcome, async t => {
    const f = idleFixture(t);
    const slow = f.add('slow');
    t.mock.timers.tick(90);
    f.read([f.a.cwd, slow.cwd]);
    f.a.reply();
    await tick();
    assert.equal(f.a.broker.pending.size, 0);
    assert.equal(f.a.broker.hasProtectedIdleResources, true);
    t.mock.timers.tick(20);
    assert.equal(f.stopped.length, 0);
    if (outcome === 'revoked') f.revoke();
    slow.reply(outcome === 'partial' ? {completeness:'partial'} : {});
    await tick();
    const reply = f.root.client.messages.at(-1);
    if (outcome === 'complete') assert.deepEqual(reply.result.excluded, [0,1]);
    else assert.equal(reply.error.code, -32020);
    assert.equal(f.a.broker.hasProtectedIdleResources, false);
    t.mock.timers.tick(1);
    assert.equal(f.stopped.length, 1, 'finish the overdue stop without waiting for a new idle period');
  });
}

test('a timed-out read cannot leave an overdue idle broker stranded', async t => {
  const f = idleFixture(t);
  f.read([f.a.cwd]);
  t.mock.timers.tick(30_001);
  await tick();
  t.mock.timers.tick(1);
  assert.equal(f.root.client.messages.at(-1).error?.code, -32020);
  assert.equal(f.a.broker.hasPendingWork, false);
  assert.equal(f.stopped.length, 1);
});

test('a real turn remains protected after a concurrent read drains', async t => {
  const f = idleFixture(t);
  f.a.broker.activeTurns.set('original', { turnId:'in-flight' });
  f.read([f.a.cwd]);
  t.mock.timers.tick(110);
  f.a.reply();
  await tick();
  t.mock.timers.tick(1);
  assert.equal(f.stopped.length, 0);
  assert.equal(f.a.broker.activeTurns.size, 1);
  f.a.broker.activeTurns.clear();
  t.mock.timers.tick(1_001);
  assert.equal(f.stopped.length, 1);
});

test('a second request receives no exclusions and cannot reuse an in-flight result', async () => {
  const f = fixture(), peer = f.add('peer');
  f.read([peer.cwd], 2);
  f.read([peer.cwd], 3);
  await tick();
  assert.equal(peer.upstream.length, 2);
  assert.deepEqual(f.root.client.messages.at(-1), {jsonrpc:'2.0', id:3, result:{threadId:'wanted',excluded:[]}});
  peer.reply();
  await tick();
  assert.deepEqual(f.root.client.messages.at(-1), {jsonrpc:'2.0', id:2, result:{threadId:'wanted',excluded:[0]}});
});

test('lost root ownership stops dispatch and drains pending reads before refusing', async () => {
  const f = fixture(), peers = Array.from({length:6}, (_, i) => f.add('peer' + i));
  f.read(peers.map(peer => peer.cwd));
  f.root.client.authorizationOwner = 'replaced';
  for (const peer of peers.slice(0, 4)) peer.reply();
  await tick();
  assert.equal(f.root.client.messages.at(-1).error?.code, -32020);
  assert.deepEqual(peers.map(peer => peer.upstream.length), [2,2,2,2,1,1]);
});

test('a real request during an overdue observation owns the next idle deadline', async t => {
  const f = idleFixture(t);
  f.read([f.a.cwd]);
  const id = f.a.upstream.at(-1).id;
  t.mock.timers.tick(110);
  f.a.broker.sendInternalRequest('thread/goal/get', {threadId:'work'});
  const timer = f.a.broker.idleTimer;
  f.a.broker.child.stdout.write(JSON.stringify({id,result:{threads:[],issueCount:0,completeness:'complete'}})+'\n');
  await tick();
  assert.equal(f.a.broker.idleTimer, timer);
  t.mock.timers.tick(110);
  assert.equal(f.stopped.length, 0);
  f.a.reply();
  t.mock.timers.tick(99);
  assert.equal(f.stopped.length, 0);
  t.mock.timers.tick(1);
  assert.equal(f.stopped.length, 1);
});

test('fan out to at most four processes and drain issued reads before failing', async () => {
  const f = fixture();
  const peers = Array.from({length:8},(_,i) => f.add('peer'+i));
  f.read(peers.map(peer => peer.cwd));
  assert.equal(peers.filter(peer => peer.upstream.length === 2).length,4);
  peers[0].reply({completeness:'partial'});
  await tick();
  assert.equal(f.root.client.messages.length,1);
  for (const peer of peers.slice(1,4)) peer.reply();
  await tick();
  assert.equal(f.root.client.messages.at(-1).error.code,-32020);
  assert.equal(peers.filter(peer => peer.upstream.length === 2).length,4);
});
