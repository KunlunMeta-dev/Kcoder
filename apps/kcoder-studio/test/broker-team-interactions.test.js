import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './work-broker.test-support.js';

const caps = {
  teamWorkReadV1: true, teamWorkCreateV1: true, teamWorkPlanV1: true,
  teamWorkReviewV1: true, teamWorkRunV1: true, teamWorkPrepareV1: true,
  teamWorkDeferredMembersV1: true, teamRunV2: true, teamRunRevisionV1: true, turnReceiptsV1: true,
  teamProjectLifecycleV1: true, teamProjectOverviewV1: true,
};
const ref = { threadId: 'root', workId: 'team-project-local', graphId: 'g' };
const member = { nodeId: 'one', threadId: 'leaf', turnId: 'turn-1', state: 'running' };
const view = {
  graphId: 'g', runId: 'run-1', state: 'running', graphRevision: 1, members: [member],
  scheduled: true, canStop: true, canStart: false, strict: false,
};
const prompt = {
  jsonrpc: '2.0', id: 123, method: 'approval/request',
  params: { threadId: 'leaf', turnId: 'turn-1', approvalId: 'action', appServerEpoch: 'epoch',
    action: { type: 'tool', name: 'write', input: { text: 'private-test-data' } } },
};

async function session(t) {
  const f = fixture();
  t.after(() => f.broker.clearTransientState());
  const init = { protocolVersion: '2026-07-27', clientInfo: { name: 'owner', version: '1' },
    capabilities: { experimental: caps } };
  const root = f.client('operator');
  const pending = await f.request(root, 'init', 'initialize', init);
  await f.respond(pending.id, { result: { protocolVersion: init.protocolVersion,
    capabilities: { experimental: { residentThreads: true, ...caps } } } });
  f.broker.threadOwners.set('root', root);
  const run = await f.request(root, 'run', 'team/run/start', {
    ...ref, graphRevision: 1, confirmed: true, requestId: 'go', english: true, strict: false,
  });
  await f.respond(run.id, { result: { ...view, members: [{ nodeId: 'one', state: 'ready' }] } });
  const open = async (name = 'operator') => {
    const client = f.client(name);
    await f.request(client, 'join', 'initialize', init);
    const resume = await f.request(client, 'resume', 'thread/resume', { threadId: 'leaf' });
    await f.respond(resume.id, { result: { thread: { id: 'leaf' } } });
    return client;
  };
  const send = () => f.broker.routeServerMessage(prompt);
  const verify = async (status = view) => {
    await new Promise(resolve => setImmediate(resolve));
    const query = f.requests.at(-1);
    assert.equal(query.method, 'team/run/read');
    assert.deepEqual(query.params, ref);
    await f.respond(query.id, { result: status });
  };
  return { ...f, init, root, send, open, verify };
}

test('an unowned scheduled approval waits for its actual member owner and is delivered exactly once', async t => {
  const f = await session(t);
  f.send();
  f.send();
  await f.verify();
  assert.ok(!f.root.messages.some(m => m.id === prompt.id));
  assert.ok(!f.requests.some(m => m.id === prompt.id));
  const memberOwner = await f.open();
  await f.verify();
  const query = f.requests.at(-1);
  assert.equal(query.method, 'turn/receipt/read');
  assert.deepEqual(query.params, { threadId: 'leaf', clientMessageId: 'project-member-g-leaf' });
  await f.respond(query.id, { result: { receipt: {
    threadId: 'leaf', turnId: 'turn-1', status: 'running', attemptId: 'attempt',
  } } });
  f.send();
  assert.deepEqual(memberOwner.messages.filter(m => m.id === prompt.id), [prompt]);
  assert.equal(f.broker.serverRequests.get(prompt.id), memberOwner);
  assert.equal(f.broker.threadOwners.get('root'), f.root);
  f.broker.receive(memberOwner, JSON.stringify({ jsonrpc: '2.0', id: prompt.id, result: { decision: 'accept' } }));
  assert.equal(f.requests.at(-1).result?.decision, 'accept');
});

for (const reason of ['wrong-turn', 'new-account', 'disconnected', 'revoked', 'ended']) {
  test('a deferred member prompt never leaks after ' + reason, async t => {
    const f = await session(t);
    f.send();
    await f.verify(reason === 'wrong-turn' ? { ...view, members: [{ ...member, turnId: 'other' }] } : view);
    if (reason === 'disconnected') f.broker.detach(f.root);
    if (reason === 'revoked') f.root.revoke();
    if (reason === 'ended') await f.notify({ threadId: 'leaf', turnId: 'turn-1' }, 'turn/completed');
    const observer = await f.open(reason === 'new-account' ? 'another' : 'operator');
    f.send();
    assert.ok(!observer.messages.some(m => m.id === prompt.id));
    assert.ok(!f.root.messages.some(m => m.id === prompt.id));
    assert.equal(f.broker.serverRequests.has(prompt.id), false);
    assert.ok(!f.requests.some(m => m.id === prompt.id && m.result));
  });
}

test('a late response cannot approve after the member authorization changes', async t => {
  const f = await session(t);
  f.send();
  await f.verify();
  const client = await f.open();
  await f.verify();
  await f.respond(f.requests.at(-1).id, { result: { receipt: {
    threadId: 'leaf', turnId: 'turn-1', status: 'running', attemptId: 'first',
  } } });
  assert.equal(f.broker.serverRequests.get(prompt.id), client);
  client.revoke();
  f.broker.receive(client, JSON.stringify({ id: prompt.id, result: { decision: 'accept' } }));
  assert.ok(!f.requests.some(frame => frame.id === prompt.id && frame.result));
  assert.equal(f.requests.at(-1).error.code, -32040);
  assert.ok(!f.broker.serverRequests.has(prompt.id));
});

test('wrong resolution cannot retire a waiting card and a different receipt cannot release it', async t => {
  const f = await session(t);
  f.send();
  await f.verify();
  await f.notify({ ...prompt.params, approvalId: 'other', requestId: prompt.id, decision: 'decline',
    reason: 'cancelled' }, 'approval/resolved');
  const member = await f.open();
  await f.verify();
  const receipt = f.requests.at(-1);
  assert.equal(receipt.method, 'turn/receipt/read');
  await f.respond(receipt.id, { result: { receipt: {
    threadId: 'leaf', turnId: 'manual', status: 'running', attemptId: 'other',
  } } });
  assert.ok(!member.messages.some(m => m.id === prompt.id));
  assert.equal(f.requests.at(-1).error.code, -32040);
});

test('the bounded hold expires once without automatic approval or late delivery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await session(t);
  f.send();
  await f.verify();
  t.mock.timers.tick(90_001);
  const late = await f.open();
  f.send();
  assert.equal(f.requests.filter(m => m.id === prompt.id && m.error?.code === -32040).length, 1);
  assert.equal(late.messages.some(m => m.id === prompt.id), false);
  assert.ok(!f.requests.some(frame => frame.id === prompt.id && frame.result));
});

test('a stop event during final receipt verification leaves no prompt to answer', async t => {
  const f = await session(t);
  f.send();
  await f.verify();
  const owner = await f.open();
  await f.verify();
  const request = f.requests.at(-1);
  assert.equal(request.method, 'turn/receipt/read');
  await f.notify({ threadId: 'leaf', turnId: 'turn-1', turn: { id: 'turn-1', status: 'interrupted' } }, 'turn/completed');
  await f.respond(request.id, { result: { receipt: {
    threadId: 'leaf', turnId: 'turn-1', status: 'running', attemptId: 'attempt',
  } } });
  assert.ok(!owner.messages.some(frame => frame.id === prompt.id));
  assert.equal(f.broker.serverRequests.has(prompt.id), false);
});

test('the desktop exit summary only includes projects attached to that login and never resolves pending approvals', async t => {
  const f = await session(t);
  f.send();
  await f.verify();
  assert.deepEqual(f.broker.teamInteractions.backgroundProjects('operator'), ['g']);
  assert.deepEqual(f.broker.teamInteractions.backgroundProjects('other'), []);
  assert.ok(!f.requests.some(request => request.id === prompt.id));
  f.broker.detach(f.root);
  assert.deepEqual(f.broker.teamInteractions.backgroundProjects('operator'), []);
  assert.ok(!f.requests.some(request => request.id === prompt.id && request.result));
});

test('only a verified running member gets an interaction hint, never prompt details', async t => {
  const f = await session(t);
  f.send();
  await f.verify();
  const observe = async turn => {
    const request = await f.request(f.root, 'status', 'team/run/read', ref);
    assert.ok(request);
    await f.respond(request.id, { result: { ...view, members: [turn], runRevision: 'a'.repeat(64) } });
    const response = f.root.messages.at(-1);
    assert.ok(response.result);
    assert.ok(!JSON.stringify(response).includes('private-test-data'));
    return response.result.members[0];
  };
  assert.deepEqual(await observe(member), { ...member, interaction: 'approval' });
  assert.deepEqual(await observe({ ...member, turnId: 'another' }), { ...member, turnId: 'another' });
  assert.equal(f.broker.teamInteractions.has(prompt.id), true);
  await f.notify({ threadId: 'leaf', turnId: 'turn-1', turn: { id: 'turn-1', status: 'interrupted' } }, 'turn/completed');
  assert.deepEqual(await observe(member), member);
});

test('directory attention reflects the same live owner, revision and run without returning prompts', async t => {
  const f = await session(t);
  const {threadId,workId,graphId} = ref;
  const run = {graphId,graphRevision:1,runId:view.runId,state:'running',canStop:true};
  const summary = async (locator, reader = f.root) => {
    const query={threadId,workId,projects:[{threadId,workId}]};
    const call=await f.request(reader, 'catalog', 'team/project/overview', query);
    assert.ok(call);
    await f.respond(call.id, {result:{items:[{threadId,workId,mode:'workspace',
      running:1,active:true,completed:0,total:1,attention:0,run:locator}]}});
    const response = reader.messages.at(-1);
    assert.ok(!JSON.stringify(response).includes('private-test-data'));
    return response.result.items[0].attention;
  };
  assert.equal(await summary(run),0);
  f.send();
  await f.verify();
  assert.equal(await summary(run),1);
  assert.equal(await summary({...run, runId:'different'}),0);
  assert.equal(await summary({...run, graphRevision:2}),0);
  const other = f.client('different-login');
  await f.request(other, 'init-other','initialize',f.init);
  assert.equal(await summary(run,other),0);
  await f.notify({ threadId: 'leaf', turnId: 'turn-1', turn: { id: 'turn-1', status: 'interrupted' } }, 'turn/completed');
  assert.equal(await summary(run),0);
});
