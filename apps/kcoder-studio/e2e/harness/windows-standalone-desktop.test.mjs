import assert from 'node:assert/strict';
import test from 'node:test';
import { timingProbe, runWindowsStandaloneDesktop, standaloneHistoryCases, observeSharedWindowTurn, nativeImageSampler } from './windows-standalone-desktop.mjs';

test('an observing window closes before the model finishes and the original task owns the reply', async () => {
  const actions = [];
  const item = { row:'runtime-local-task-row-owned', reply:'prior' };
  const turn = { prompt:'question', partial:'prefix', reply:'end', release:() => actions.push('release') };
  const report = { checks:{} };
  const observer = {
    taskId:async () => 'owned', wait:async (_id, text) => { if (text === turn.partial) actions.push('partial'); },
    visibleCount:async (_id, text) => Number(text === turn.prompt), click:async () => {},
    closeAdditional:async () => actions.push('close-window'), close:() => actions.push('detach'),
  };
  const primary = {
    ...observer, openAdditional:async () => observer, fill:async () => {},
    wait:async (_id, text) => actions.push(text),
  };
  await observeSharedWindowTurn(primary, item, turn, report);
  assert.deepEqual(actions, ['prefix','partial','close-window','release','detach','prefixend']);
  assert.deepEqual(report.checks, { sharedStreamVisible:true, ownerCompletedAfterObserverClosed:true });
});

test('task mismatch releases the pending fixture and detaches without sending anything', async () => {
  const actions = [];
  const observer = { taskId:async () => 'different', wait:async () => {}, click:async () => {},
    close:() => actions.push('detach') };
  const primary = { openAdditional:async () => observer, fill:async () => actions.push('fill') };
  const report = { checks:{} };
  await assert.rejects(observeSharedWindowTurn(primary, { row:'runtime-local-task-row-original' },
    { release:() => actions.push('release') }, report), { name:'AssertionError' });
  assert.deepEqual(actions, ['release','detach']);
  assert.deepEqual(report.checks, {});
});

test('the observer must actually leave the task before releasing its owner’s response', async () => {
  const actions = [];
  let left = false;
  const turn = { prompt:'question', partial:'prefix', reply:'end', navigate:true,
    release:() => actions.push('release') };
  const observer = {
    taskId:async () => left ? null : 'owned',
    wait:async () => {},
    click:async id => { if (id === 'new-chat-button') { left = true; actions.push('switch'); } },
    visibleCount:async (_id, text) => Number(text === turn.prompt && !left),
    close:() => actions.push('detach'),
  };
  const primary = {
    taskId:async () => 'owned', click:async () => {}, fill:async () => {},
    openAdditional:async () => observer, visibleCount:async () => 1,
    wait:async (_id, text) => actions.push(text),
  };
  const report = { checks:{} };
  await observeSharedWindowTurn(primary, { row:'runtime-local-task-row-owned' }, turn, report);
  assert.deepEqual(actions, ['prefix','switch','release','prefixend','detach']);
  assert.deepEqual(report.checks, { sharedStreamVisible:true, observerLeftBeforeCompletion:true,
    ownerCompletedAfterObserverLeft:true });
});

test('owned history variants are bounded and cannot match a different row by substring', () => {
  assert.equal(standaloneHistoryCases({}).length, 3);
  assert.equal(standaloneHistoryCases({ extendedHistory: 500 }).length, 3);
  assert.equal(standaloneHistoryCases({ multipleDirectories: true }).length, 8);
  const rows = standaloneHistoryCases({ extendedHistory: true });
  assert.equal(rows.length, 24);
  for (const row of rows) for (const key of ['prompt', 'reply']) {
    assert.equal(rows.filter(other => other[key].includes(row[key])).length, 1);
  }
});

test('the recovery run requires eight existing chats and a ninth unseen chat', () => {
  const options = { idleRecovery:true, observeIdle:true, shortIdle:true, measureFollowUp:true, multipleDirectories:true };
  const rows = standaloneHistoryCases(options);
  assert.equal(rows.length, 9);
  for (const key of ['prompt','reply']) {
    for (const row of rows) assert.equal(rows.filter(other => other[key].includes(row[key])).length, 1);
  }
  for (const flag of ['observeIdle','shortIdle','measureFollowUp','multipleDirectories'])
    assert.throws(() => standaloneHistoryCases({ ...options, [flag]:false }));
  assert.throws(() => standaloneHistoryCases({ ...options, extendedHistory:true }));
});

test('process observations distinguish reused PIDs and reject duplicate or incomplete samples', () => {
  const original = '12345:133777728478912345';
  const peer = '12999:133777728478912350';
  const replacement = '12345:133777728478912357';
  const rows = [original + '\r\n' + peer + '\r\n2\r\n', peer + '\n1', replacement + '\n' + peer + '\n2', '0'];
  const sample = nativeImageSampler(args => { assert.deepEqual(args, ['identities']); return rows.shift(); });
  assert.deepEqual(sample(), { nativeImages:2, images:[1,2] });
  assert.deepEqual(sample(), { nativeImages:1, images:[2] });
  assert.deepEqual(sample(), { nativeImages:2, images:[2,3] });
  assert.deepEqual(sample(), { nativeImages:0, images:[] });
  for (const invalid of [original + '\n2', 'private\n1', original + '\n' + original + '\n2', '1'])
    assert.throws(() => nativeImageSampler(() => invalid)());
});

const frame = (socket, payload, sent = true) => ({
  method: sent ? 'Network.webSocketFrameSent' : 'Network.webSocketFrameReceived',
  params: { requestId: socket, response: { opcode: 1, payloadData: JSON.stringify(payload) } },
});

test('recovery labels correlate native handshakes without persisting workspace or session identifiers', () => {
  const secret = 'private-observed';
  const probe = timingProbe(Date.now(), false, [{row:'runtime-local-task-row-kcoder:local:' + secret}]);
  for (const [socket, host] of [['first','one'], ['next','one'], ['later','two']]) {
    probe.onEvent(frame(socket, { id:1, method:'initialize' }));
    probe.onEvent(frame(socket, { id:1, result:{ cwd:secret, sessionId:secret + host } }, false));
    probe.onEvent(frame(socket, { id:2, method:'thread/resume', params:{ threadId:secret } }));
    probe.onEvent(frame(socket, { id:2, result:{} }, false));
    probe.onEvent({ method:'Network.webSocketClosed', params:{requestId:socket} });
  }
  assert.deepEqual(probe.calls.filter(call => call.method === 'thread/resume')
    .map(({workspace,host,caseNumber}) => [workspace,host,caseNumber]), [[1,1,1],[1,1,1],[1,2,1]]);
  assert.ok(!JSON.stringify(probe).includes(secret));
});

test('desktop timings distinguish identical request numbers on separate task connections', () => {
  const probe = timingProbe(Date.now());
  const content = 'private fixture content';
  probe.onEvent(frame('socket-a', { id: 1, method: 'thread/start', params: { message:content } }));
  probe.onEvent(frame('socket-b', { id: 1, method: 'turn/start', params: { cwd:content } }));
  probe.onEvent(frame('socket-c', { id: 1, method: content }));
  probe.onEvent(frame('socket-b', { id: 1, error: { message:content } }, false));
  probe.onEvent(frame('socket-a', { id: 1, method:'approval/request', params:{ content } }, false));
  assert.equal(probe.calls[0].endMs, undefined);
  probe.onEvent(frame('socket-a', { id: 1, result: { content } }, false));
  assert.deepEqual(probe.calls.map(({method,failed}) => [method,failed]), [
    ['thread/start',false], ['turn/start',true],
  ]);
  assert.ok(!JSON.stringify(probe.calls).includes(content));
  assert.ok(!JSON.stringify(probe.calls).includes('socket-'));
});

test('oversized, malformed and unrelated frames do not enter bounded desktop timings', () => {
  const probe = timingProbe(Date.now());
  probe.onEvent({method:'Network.webSocketFrameReceived', params:{response:{opcode:1,payloadData:'{'}}});
  probe.onEvent(frame('socket', {id:0,method:'thread/list', params:{ data:'x'.repeat(512*1024) }}));
  assert.equal(probe.calls.length, 0);
  for (let id = 0; id < 500; id++) probe.onEvent(frame('socket', {id,method:'initialize'}));
  assert.equal(probe.calls.length,300);
});

test('inventory measurements distinguish full and exact requests without retaining selectors or replies', () => {
  const probe = timingProbe(Date.now());
  const reply = {id:1, result:{threads:[{id:'private-thread',title:'合成记录'}]}};
  probe.onEvent(frame('socket', {id:1,method:'thread/list',params:{threadId:'private-thread'}}));
  probe.onEvent(frame('socket', reply, false));
  probe.onEvent(frame('socket', {id:2,method:'thread/list',params:{limit:100}}));
  probe.onEvent(frame('socket', {id:2,result:{threads:[]}}, false));
  assert.deepEqual(probe.calls.map(row => [row.exact,row.rows]), [[true,1],[false,0]]);
  assert.equal(probe.calls[0].replyBytes, Buffer.byteLength(JSON.stringify(reply)));
  assert.doesNotMatch(JSON.stringify(probe.calls), /private-thread|合成记录/);
});

test('extended history covers the full 24-row run with a fixed detail limit', () => {
  for (const [extended, expected] of [[true, 1200], [false, 300], [10000, 300]]) {
    const probe = timingProbe(Date.now(), extended);
    for (let id = 0; id < 1240; id++) probe.onEvent(frame('owned', { id, method:'thread/list' }));
    assert.equal(probe.calls.length, expected);
    assert.equal(probe.activity().inventories, 1240);
  }
});

test('the Windows desktop actor refuses an unrelated working directory before any fixture access', async () => {
  await assert.rejects(runWindowsStandaloneDesktop('/unowned/fixture'), {name:'AssertionError'});
});

test('history counters stay usable after detail truncation and never persist socket identities', () => {
  const probe = timingProbe(Date.now());
  for (let n = 0; n < 24; n++) {
    const name = 'private-socket-' + n;
    probe.onEvent(frame(name, { id: 1, method: 'initialize' }));
    probe.onEvent(frame(name, { id: 2, method: 'thread/workspace/lookup' }));
    for (let i = 0; i < n + 2; i++) probe.onEvent(frame(name, { id: 3 + i, method: 'thread/list' }));
    probe.onEvent(frame(name, { id: 50, method: 'thread/resume' }));
  }
  const snapshot = probe.activity();
  assert.equal(probe.calls.length, 300);
  assert.deepEqual(snapshot, { initialized: 24, inventories: 324, lookups: 24, resumes: 24,
    observedOpenSockets: 24, overflow: false });
  probe.onEvent({ method: 'Network.webSocketClosed', params: { requestId: 'private-socket-4' } });
  assert.equal(probe.activity().observedOpenSockets, 23);
  assert.equal(snapshot.observedOpenSockets, 24);
  assert.ok(!JSON.stringify(probe).includes('private-socket-'));
});

test('open channel summaries group only approved method labels and exclude closed clients', () => {
  const probe = timingProbe(Date.now());
  for (const socket of ['a', 'b', 'c']) {
    probe.onEvent(frame(socket, { id: 1, method: 'initialize' }));
    probe.onEvent(frame(socket, { id: 2, method: 'device/execute', params: { command_key: 'ls_skills' } }));
    probe.onEvent(frame(socket, { id: 3, method: 'device/execute', params: { command: 'private value' } }));
    probe.onEvent(frame(socket, { id: 4, method: 'private method', params: { private: 'secret' } }));
  }
  probe.onEvent({ method: 'Network.webSocketClosed', params: { requestId: 'c' } });
  assert.deepEqual(probe.openChannels(), [{ methods: 'device/execute,device/execute/ls_skills,initialize,other', count: 2 }]);
});

test('an idle revisit needs a successful resume and populated read on the same connection', () => {
  const probe = timingProbe(Date.now(), false, [{row:'runtime-local-task-row-kcoder:local:original'}]);
  for (const socket of ['task', 'another']) {
    probe.onEvent(frame(socket, { id:1, method:'initialize' }));
    probe.onEvent(frame(socket, { id:1, result:{ cwd:'home', sessionId:'private' } }, false));
  }
  probe.onEvent(frame('task', { id:2, method:'thread/resume', params:{ threadId:'original' } }));
  probe.onEvent(frame('task', { id:2, result:{} }, false));
  assert.equal(probe.recoveredFirst(0), false);
  for (const [id, socket, threadId, messages] of [
    [3,'another','original',[{},{}]], [4,'task','other',[{},{}]], [5,'task','original',[]],
  ]) {
    probe.onEvent(frame(socket, { id, method:'thread/read/indexed', params:{ threadId } }));
    probe.onEvent(frame(socket, { id, result:{ messages } }, false));
    assert.equal(probe.recoveredFirst(0), false);
  }
  probe.onEvent(frame('task', { id:6, method:'thread/read/indexed', params:{ threadId:'original' } }));
  assert.equal(probe.recoveredFirst(0), false);
  probe.onEvent(frame('task', { id:6, result:{ messages:[{},{}] } }, false));
  assert.equal(probe.recoveredFirst(0), true);
  assert.equal(probe.recoveredFirst(100000), false);
});
