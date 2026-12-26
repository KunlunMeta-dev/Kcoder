import test from 'node:test';
import assert from 'node:assert/strict';
import { brokerFixture, fakeClient, validInitializeParams } from './workspace-app-server-broker.test-support.js';

const init = (id, enabled) => JSON.stringify({
  id, method:'initialize', params:{ ...validInitializeParams(),
    capabilities:{ experimental:{ threadListExactIdV1:enabled } } },
});
const list = (id, fields) => JSON.stringify({ id, method:'thread/list', params:{ allowPartial:true, ...fields } });

test('a warm broker advertises and admits exact inventory only for opted-in clients', () => {
  const { broker, upstream, respond } = brokerFixture({ residentThreads:true });
  const legacy = fakeClient(), current = fakeClient();
  broker.attach(legacy);
  broker.attach(current);
  broker.receive(legacy, init(1, false));
  assert.equal(upstream[0].params.capabilities.experimental.threadListExactIdV1, true);
  respond({ id:upstream[0].id, result:{ capabilities:{ experimental:{
    residentThreads:true, threadListExactIdV1:true, threadListCompleteness:true,
  } } } });
  broker.receive(current, init(2, true));
  assert.notEqual(legacy.messages.at(-1).result.capabilities.experimental.threadListExactIdV1, true);
  assert.equal(current.messages.at(-1).result.capabilities.experimental.threadListExactIdV1, true);
  const before = upstream.length;
  broker.receive(legacy, list(3, {threadId:'original'}));
  assert.equal(legacy.messages.at(-1).error.code, -32601);
  assert.equal(upstream.length, before);
  broker.receive(current, list(4, {threadId:'original'}));
  assert.equal(upstream.at(-1).method, 'thread/list');
  assert.equal(upstream.at(-1).params.threadId, 'original');
  const result = { threads:[{id:'original',cwd:'/owned'}], completeness:'complete', issueCount:0 };
  respond({id:upstream.at(-1).id, result});
  assert.deepEqual(current.messages.at(-1).result, result);
  assert.equal(broker.threadOwners.has('original'), false);
  broker.threadOwners.set('original', legacy);
  const ownerMessages = legacy.messages.length;
  broker.receive(current, list(6, {threadId:'original', limit:1}));
  assert.equal(upstream.length, before + 2);
  assert.equal(upstream.at(-1).method, 'thread/list');
  respond({ id:upstream.at(-1).id, result });
  assert.deepEqual(current.messages.at(-1).result, result);
  assert.equal(legacy.messages.length, ownerMessages);
  assert.equal(broker.threadOwners.get('original'), legacy);
  broker.receive(current, JSON.stringify({ id:7, method:'thread/goal/clear', params:{threadId:'original'} }));
  assert.equal(current.messages.at(-1).error.code, -32023);
  assert.equal(upstream.length, before + 2);
  broker.receive(legacy, list(5, {}));
  assert.equal(upstream.at(-1).method, 'thread/list');
  assert.equal(upstream.at(-1).params.threadId, undefined);
});

test('a target without exact inventory support cannot accidentally return unfiltered rows', () => {
  const { broker, upstream, respond } = brokerFixture({ residentThreads:true });
  const current = fakeClient();
  broker.attach(current);
  broker.receive(current, init(1, true));
  respond({ id:upstream[0].id, result:{ capabilities:{ experimental:{ residentThreads:true } } } });
  const before = upstream.length;
  broker.receive(current, list(2, {threadId:'original'}));
  assert.equal(upstream.length, before);
  assert.equal(current.messages.at(-1).error.code, -32601);
});
