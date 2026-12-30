import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
test('streamed capability failures retain the failed gate across output chunk boundaries', () => {
  const observer = createNativeHostPreparationObserver();
  const record = { event: 'native_capability_unavailable', capability: 'groupChatSetupV1',
    stage: 'group_setup', reason: 'GROUP_CHAT_DISABLED', private: 'never-retained' };
  const line = '[gateway] [app-server] ' + JSON.stringify(record) + '\n';
  observer.push(line.slice(0, 55));
  observer.push(line.slice(55));
  observer.push(JSON.stringify({ ...record, reason: 'never-retained' }) + '\n');
  const result = observer.snapshot();
  assert.deepEqual(result.capabilityFailures.map(({ observedAtMs, ...value }) => value),
    [{ event: record.event, capability: record.capability, stage: record.stage, reason: record.reason }]);
  assert.equal(JSON.stringify(result).includes('never-retained'), false);
});
import { createNativeHostPreparationObserver, nativeHostPreparationObservations, observeGroupRpc, observePlanTaskReceipt } from './group-rpc-observation.mjs';

test('admission diagnostics keep bounded fixed failure stages and discard identities and contents', () => {
  const observer = createNativeHostPreparationObserver();
  const record = { event: 'native_group_admission_failed', stage: 'prefix_unconfirmed',
    room: 'never-retained', request: 'never-retained', body: 'never-retained' };
  for (let index = 0; index < 80; index++) observer.push(JSON.stringify(record) + '\n');
  for (const stage of ['never-retained', '__proto__', 'constructor', null, {}, 1])
    observer.push(JSON.stringify({ ...record, stage }) + '\n');
  const snapshot = observer.snapshot();
  assert.equal(snapshot.admissionFailures.length, 64);
  assert.equal(snapshot.droppedRecords.admissionFailures, 16);
  assert.equal(snapshot.admissionFailures[0].stage, 'prefix_unconfirmed');
  assert.deepEqual(Object.keys(snapshot.admissionFailures[0]).sort(), ['observedAtMs', 'stage']);
  assert.equal(JSON.stringify(snapshot).includes('never-retained'), false);
  snapshot.admissionFailures[0].stage = 'never-retained';
  assert.equal(observer.snapshot().admissionFailures[0].stage, 'prefix_unconfirmed');
});

test('admission failure tails accept only known stages without retaining arbitrary error text', () => {
  const stages = ['lifecycle_changed', 'authority_denied', 'stream_current_denied', 'usage_failed', 'finish_failed'];
  const output = stages.map(stage => JSON.stringify({ event: 'native_group_admission_failed', stage,
    error: 'never-retained' })).join('\n');
  const snapshot = nativeHostPreparationObservations(output);
  assert.deepEqual(snapshot.admissionFailures, stages.map(stage => ({ stage })));
  assert.equal(JSON.stringify(snapshot).includes('never-retained'), false);
});

test('group work timings retain only fixed bounded sections, rejecting malformed or private stages', () => {
  const observer = createNativeHostPreparationObserver();
  const record = { event: 'native_group_work_observed', kind: 'driver', elapsedMs: 10,
    sections: { lease: 2, refresh: 1, control: 0, settle: 7 }, room: 'never-retained', body: 'never-retained' };
  for (let index = 0; index < 80; index++) observer.push(JSON.stringify(record) + '\n');
  observer.push(JSON.stringify({ ...record, kind: 'actor', sections: { owner: 2, baseline: 3, driver: 5 } }) + '\n');
  for (const invalid of [{ kind: 'never-retained' }, { kind: { toString: null } }, { kind: '__proto__' },
    { elapsedMs: -1 }, { elapsedMs: 0.5 },
    { elapsedMs: Number.MAX_SAFE_INTEGER + 1 }, { sections: null }, { sections: [] }, { sections: {} },
    { sections: { lease: -1 } }, { sections: { lease: 0.5 } }, { sections: { lease: 11 } },
    { sections: { lease: 6, refresh: 6 } }, { sections: { 'never-retained': 1 } },
    { kind: 'actor', sections: { lease: 1 } }])
    observer.push(JSON.stringify({ ...record, ...invalid }) + '\n');
  const result = observer.snapshot();
  assert.equal(result.driverWork.length, 64);
  assert.equal(result.droppedRecords.driverWork, 16);
  assert.deepEqual(result.driverWork[0].sections, record.sections);
  assert.deepEqual(result.actorWork.map(({ observedAtMs, ...value }) => value),
    [{ elapsedMs: 10, sections: { owner: 2, baseline: 3, driver: 5 } }]);
  assert.ok(!JSON.stringify(result).includes('never-retained'));
  result.driverWork[0].sections.lease = 100;
  assert.equal(observer.snapshot().driverWork[0].sections.lease, 2);
});

test('reader attachment observations retain bounded timings and never retain request contents', () => {
  const observer = createNativeHostPreparationObserver();
  const record = { event: 'native_group_reader_attachment_observed', retained: true,
    elapsedMs: 0, room: 'never-retained', authority: 'never-retained' };
  for (let elapsedMs = 0; elapsedMs < 100; elapsedMs++)
    observer.push(JSON.stringify({ ...record, elapsedMs, retained: elapsedMs !== 0 }) + '\n');
  for (const invalid of [{ retained: 'true' }, { elapsedMs: -1 }, { elapsedMs: 0.5 },
    { elapsedMs: Number.MAX_SAFE_INTEGER + 1 }])
    observer.push(JSON.stringify({ ...record, ...invalid }) + '\n');
  const result = observer.snapshot();
  assert.equal(result.readerAttachments.length, 64);
  assert.deepEqual(result.readerAttachments.map(({ observedAtMs, ...value }) => value),
    [...Array.from({ length: 32 }, (_, elapsedMs) => ({ retained: elapsedMs !== 0, elapsedMs })),
      ...Array.from({ length: 32 }, (_, index) => ({ retained: true, elapsedMs: index + 68 }))]);
  assert.equal(result.droppedRecords.readerAttachments, 36);
  assert.ok(!JSON.stringify(result).includes('never-retained'));
  assert.deepEqual(nativeHostPreparationObservations(JSON.stringify(record)).readerAttachments,
    [{ retained: true, elapsedMs: 0 }]);
});

test('Gateway transport timings retain fixed stages and reject private or malformed fields', () => {
  const observer = createNativeHostPreparationObserver();
  const record = { event: 'gateway_rpc_observed', broker: 1, request: 3,
    method: 'group/create', stage: 'forwarded', atMs: 1234, elapsedMs: 2,
    params: { apiKey: 'never-retained' }, requestId: 'never-retained' };
  observer.push('[gateway] ' + JSON.stringify(record) + '\n');
  for (const invalid of [{ method: 'never-retained' }, { stage: 'never-retained' },
    { broker: 'never-retained' }, { request: -1 }, { atMs: 0 }, { elapsedMs: -1 }])
    observer.push(JSON.stringify({ ...record, ...invalid }) + '\n');
  const result = observer.snapshot();
  assert.deepEqual(result.gatewayRpc.map(({ observedAtMs, ...value }) => value),
    [{ broker: 1, request: 3, method: 'group/create', stage: 'forwarded', atMs: 1234, elapsedMs: 2 }]);
  assert.ok(!JSON.stringify(result).includes('never-retained'));
});

test('desktop diagnosis retains fixed startup and native window facts without page contents', () => {
  const observer = createNativeHostPreparationObserver();
  observer.push('KCODER_STARTUP_OBSERVE ' + JSON.stringify({ stage: 'renderer_ready', at: 1234, private: 'never-retained' }) + '\n');
  const window = { event: 'native_desktop_window_observed', stage: 'load_complete',
    current: true, quitting: false, destroyed: false, visible: false, minimized: true, hwnd: '0x2b4d0116',
    url: 'never-retained', body: 'never-retained' };
  observer.push(JSON.stringify(window) + '\n');
  observer.push(JSON.stringify({ ...window, hwnd: 'never-retained' }) + '\n');
  observer.push('KCODER_STARTUP_OBSERVE ' + JSON.stringify({ stage: 'never-retained', at: 1234 }) + '\n');
  const result = observer.snapshot();
  assert.equal(result.desktopStartup.length, 1);
  assert.equal(result.desktopStartup[0].stage, 'renderer_ready');
  assert.equal(result.desktopWindows.length, 1);
  assert.equal(result.desktopWindows[0].hwnd, '0x2b4d0116');
  assert.equal(result.desktopWindows[0].minimized, true);
  assert.ok(!JSON.stringify(result).includes('never-retained'));
});

test('streamed Native timings preserve cold and recent records without raw private output', () => {
  const observer = createNativeHostPreparationObserver();
  const line = elapsedMs => JSON.stringify({ event: 'native_provider_catalog_observed',
    stage: 'models_resolved', elapsedMs, private: 'never-retained' })+'\n';
  const first = Buffer.from('[gateway] [app-server] '+line(0));
  observer.push(first.subarray(0, 19));
  observer.push(first.subarray(19));
  observer.push('never-retained'.repeat(4000));
  observer.push(line(999)); // An oversized line cannot contribute its embedded JSON.
  for (let elapsedMs = 1; elapsedMs < 100; elapsedMs++) observer.push(line(elapsedMs));
  const result = observer.snapshot();
  assert.ok(Number.isSafeInteger(result.startedAtMs) && result.startedAtMs > 0);
  assert.equal(result.tailOnly, false);
  assert.equal(result.bounded, true);
  assert.equal(result.catalog.length, 64);
  assert.deepEqual(result.catalog.map(value => value.elapsedMs),
    [...Array.from({ length: 32 }, (_, i) => i), ...Array.from({ length: 32 }, (_, i) => i + 68)]);
  assert.equal(result.droppedRecords.catalog, 36);
  assert.equal(result.oversizedLines, 1);
  assert.ok(result.catalog.every(value => Number.isSafeInteger(value.observedAtMs) && value.observedAtMs >= 0));
  assert.equal(JSON.stringify(result).includes('never-retained'), false);
  result.catalog[0].elapsedMs = 500;
  assert.equal(observer.snapshot().catalog[0].elapsedMs, 0);
});

test('image timing observations discard unrelated output, private fields and malformed records', () => {
  const event = { event: 'native_channel_original_image_capture_observed', currentProcess: true,
    bytes: 207234048, elapsedMs: 42, private: 'never-retained' };
  const output = ['never-retained', '{partial', JSON.stringify(event),
    JSON.stringify({ ...event, currentProcess: 'true' }),
    JSON.stringify({ ...event, elapsedMs: -1 }),
    JSON.stringify({ ...event, bytes: 2 ** 40 })].join('\n');
  assert.deepEqual(nativeHostPreparationObservations(output), { tailOnly: true,
    captures: [{ currentProcess: true, bytes: 207234048, elapsedMs: 42 }], preparation: [] });
  assert.ok(!JSON.stringify(nativeHostPreparationObservations(output)).includes('never-retained'));
  assert.deepEqual(nativeHostPreparationObservations('[app-server] '+JSON.stringify(event)), {
    tailOnly: true, captures: [{ currentProcess: true, bytes: 207234048, elapsedMs: 42 }], preparation: [],
  });
  assert.deepEqual(nativeHostPreparationObservations('[gateway] [app-server] '+JSON.stringify(event)), {
    tailOnly: true, captures: [{ currentProcess: true, bytes: 207234048, elapsedMs: 42 }], preparation: [],
  });
  const chunked = JSON.stringify(event).replace('currentProcess', 'current[gateway] [app-server] Process')
    .replace('207234048', '207[gateway] 234048');
  assert.deepEqual(nativeHostPreparationObservations(chunked), {
    tailOnly: true, captures: [{ currentProcess: true, bytes: 207234048, elapsedMs: 42 }], preparation: [],
  });
});

test('image timing observations have a fixed retained count and do not imply a complete trace', () => {
  const output = Array.from({ length: 80 }, (_, elapsedMs) => JSON.stringify({
    event: elapsedMs % 2 ? 'native_channel_original_image_capture_observed' : 'native_scope_original_image_capture_observed', currentProcess: false,
    bytes: 8192, elapsedMs,
  })).join('\n');
  const observed = nativeHostPreparationObservations(output);
  assert.equal(observed.tailOnly, true);
  assert.equal(observed.captures.length, 64);
  assert.equal(observed.captures[0].elapsedMs, 16);
});

test('Native preparation observations keep only fixed stages and never private fields', () => {
  const output = ['started', 'host_ready', 'producer_ready', 'peer_ready', 'existing_peer_ready', 'never-retained'].map(stage =>
    '[app-server] '+JSON.stringify({ event: 'native_rpc_prepare_observed', stage, elapsedMs: 123,
      private: 'never-retained' })).join('\n');
  const observed = nativeHostPreparationObservations(output);
  assert.deepEqual(observed.preparation.map(value => value.stage),
    ['started', 'host_ready', 'producer_ready', 'peer_ready', 'existing_peer_ready']);
  assert.equal(JSON.stringify(observed).includes('never-retained'), false);
  assert.deepEqual(nativeHostPreparationObservations(JSON.stringify({
    event: 'native_rpc_prepare_observed', stage: '[gateway] [app-server] started', elapsedMs: 0,
  })).preparation, [{ stage: 'started', elapsedMs: 0 }]);
});

test('cold startup timings retain only fixed stages, roles and bounded durations', () => {
  const event = { event: 'native_app_server_startup_observed', role: 'frontend',
    stage: 'skills_ready', elapsedMs: 42, path: 'never-retained' };
  const lines = [JSON.stringify({ ...event, role: 'never-retained' }),
    JSON.stringify({ ...event, stage: 'never-retained' }),
    JSON.stringify({ ...event, elapsedMs: -1 }),
    ...Array.from({ length: 80 }, (_, elapsedMs) => JSON.stringify({ ...event, elapsedMs }))];
  const observed = nativeHostPreparationObservations(lines.join('\n'));
  assert.equal(observed.startup.length, 64);
  assert.deepEqual(observed.startup[0], { role: 'frontend', stage: 'skills_ready', elapsedMs: 16 });
  assert.equal(JSON.stringify(observed).includes('never-retained'), false);
  assert.deepEqual(nativeHostPreparationObservations(JSON.stringify({ ...event, role: 'core' })
    .replace('skills_ready', 'skills_[gateway] [app-server] ready')).startup,
  [{ role: 'core', stage: 'skills_ready', elapsedMs: 42 }]);
});

test('catalog and setup observations retain only bounded fixed metadata', () => {
  const events = [
    { event: 'native_provider_client_built', family: 'openai', elapsedMs: 1 },
    { event: 'native_provider_catalog_observed', stage: 'models_resolved', elapsedMs: 2 },
    { event: 'native_group_setup_observed', operation: 'create', stage: 'baseline_captured', elapsedMs: 3 },
    { event: 'native_rpc_selected_launch_observed', identityMatched: true, profileMatched: true,
      workspaceMatched: true, settingsMatched: false, imageMatched: true },
  ].map(value => ({ ...value, private: 'never-retained' }))
  const valid = events.flatMap(event => Array.from({ length: 80 }, () => JSON.stringify(event)))
  const malformed = [
    { ...events[0], family: 'never-retained' }, { ...events[0], elapsedMs: -1 },
    { ...events[1], stage: 'never-retained' }, { ...events[1], elapsedMs: 1.5 },
    { ...events[2], operation: 'never-retained' }, { ...events[2], stage: 'never-retained' },
    { ...events[3], imageMatched: 'never-retained' },
  ].map(event => JSON.stringify(event))
  const observed = nativeHostPreparationObservations([...valid, ...malformed].join('\n'))
  assert.equal(observed.providerClients.length, 64)
  assert.deepEqual(observed.providerClients[0], { family: 'openai', elapsedMs: 1 })
  assert.equal(observed.catalog.length, 64)
  assert.deepEqual(observed.catalog[0], { stage: 'models_resolved', elapsedMs: 2 })
  assert.equal(observed.setup.length, 64)
  assert.deepEqual(observed.setup[0], { operation: 'create', stage: 'baseline_captured', elapsedMs: 3 })
  assert.equal(observed.selectedLaunch.length, 64)
  assert.deepEqual(observed.selectedLaunch[0], { identityMatched: true, profileMatched: true,
    workspaceMatched: true, settingsMatched: false, imageMatched: true })
  assert.equal(JSON.stringify(observed).includes('never-retained'), false)
})

test('a pending creation is reconciled by request identity instead of starting another task', async () => {
  const methods = [];
  const result = await observePlanTaskReceipt({ request: async (method, params) => {
    methods.push(method);
    if (method === 'thread/creation/read') {
      assert.equal(params.clientRequestId, 'private-creation');
      return { receipt: { status: 'ready', threadId: 'private-thread', thread: { id: 'private-thread' } } };
    }
    assert.equal(params.threadId, 'private-thread');
    if (method === 'thread/read') return { thread: { id: 'private-thread' } };
    assert.equal(method, 'turn/receipt/read');
    return { receipt: null };
  } }, { clientRequestId: 'private-creation', clientMessageId: 'private-message' });
  assert.deepEqual(methods, ['thread/creation/read', 'thread/read', 'turn/receipt/read']);
  assert.equal(result.threadMatched, true);
  assert.equal(result.receiptMatched, false);
  assert.equal(result.status, null);
  assert.equal(JSON.stringify(result).includes('private-'), false);
});

test('a cleared local identity is diagnosed from the one durable room conversion', async () => {
  const methods = [];
  const result = await observePlanTaskReceipt({ request: async (method, params) => {
    methods.push(method);
    if (method === 'group/read') {
      assert.equal(params.afterSequence, 100);
      return { events: [{ kind: 'PlanConverted', payload: {
        clientRequestId: 'private-creation', taskThreadId: 'private-thread',
      } }], nextAfterSequence: 105, observedThrough: 105 };
    }
    assert.equal(params.threadId, 'private-thread');
    if (method === 'thread/read') return { thread: { id: 'private-thread', turns: [{ status: 'running' }] } };
    assert.equal(method, 'turn/receipt/read');
    assert.equal(params.clientMessageId, 'private-creation-plan');
    return { receipt: { threadId: 'private-thread', status: 'running' } };
  } }, { roomId: 'private-room', afterSequence: 100 });
  assert.deepEqual(methods, ['group/read', 'thread/read', 'turn/receipt/read']);
  assert.equal(result.receiptMatched, true);
  assert.equal(result.status, 'running');
  assert.equal(JSON.stringify(result).includes('private-'), false);
});

test('handoff diagnosis does not select another task when the room has several conversions', async () => {
  let calls = 0;
  const result = await observePlanTaskReceipt({ request: async method => {
    calls++;
    assert.equal(method, 'group/read');
    return { events: [{ kind: 'PlanConverted', payload: {} }, { kind: 'PlanConverted', payload: {} }],
      nextAfterSequence: 105, observedThrough: 105 };
  } }, { roomId: 'private-room', afterSequence: 100 });
  assert.equal(calls, 1);
  assert.deepEqual(result, { creationIdentityAvailable: false, ambiguous: true });
});

test('handoff diagnosis reads the original task and receipt without writing or retaining contents', async () => {
  const methods = [];
  const result = await observePlanTaskReceipt({ request: async (method, params, timeout) => {
    methods.push(method);
    assert.equal(params.threadId, 'private-thread');
    assert.equal(timeout, 15000);
    if (method === 'thread/read') return { thread: { id: 'private-thread', selectedModel: 'fixture/group-fixture',
      turns: [{ status: 'failed', input: 'never-retained' }], private: 'never-retained' } };
    assert.equal(method, 'turn/receipt/read');
    assert.equal(params.clientMessageId, 'private-message');
    return { receipt: { threadId: 'private-thread', status: 'failed', error: 'never-retained' } };
  } }, { threadId: 'private-thread', clientMessageId: 'private-message' });
  assert.deepEqual(methods, ['thread/read', 'turn/receipt/read']);
  assert.deepEqual(result, { threadMatched: true, modelIsFixture: true, receiptMatched: true,
    status: 'failed', turnStatuses: ['failed'] });
  assert.equal(JSON.stringify(result).includes('private-'), false);
  assert.equal(JSON.stringify(result).includes('never-retained'), false);
});

test('startup queue observations keep only fixed workspace methods and bounded body-free timings', async () => {
  const channel = new EventEmitter(); channel.send = async () => {}; channel.detach = async () => {};
  let cleanup, saved;
  await observeGroupRpc({ addCleanup: (_name, action) => { cleanup = action; },
    writeArtifactJsonInternal: async (_name, value) => { saved = value; } },
  { context: () => ({ newCDPSession: async () => channel }) });
  const frame = value => ({ requestId: 'owned-socket', response: { payloadData: JSON.stringify(value) } });
  for (let id = 0; id < 80; id++) {
    channel.emit('Network.webSocketFrameSent', frame({ id, method: 'thread/list', params: { secret: 'never-retained' } }));
    channel.emit('Network.webSocketFrameReceived', frame({ id, result: { secret: 'never-retained' } }));
  }
  channel.emit('Network.webSocketFrameSent', frame({ id: 81, method: 'private/never-retained' }));
  await cleanup();
  assert.equal(saved.workspaceCalls.length, 64);
  assert.ok(saved.workspaceCalls.every(call => call.method === 'thread/list' && call.elapsedMs >= 0));
  assert.equal(saved.calls.length, 0);
  assert.equal(saved.taskCalls.length, 0);
  assert.equal(saved.pending.length, 0);
  assert.ok(!JSON.stringify(saved).includes('never-retained'));
});

test('owned RPC diagnostics retain bounded method timing but no request or response bodies', async () => {
  const channel = new EventEmitter(); channel.send = async () => {}; channel.detach = async () => {};
  let cleanup, saved;
  await observeGroupRpc({ addCleanup: (_name, action) => { cleanup = action; },
    writeArtifactJsonInternal: async (_name, value) => { saved = value; } },
  { context: () => ({ newCDPSession: async () => channel }) });
  const frame = value => ({ requestId: 'owned-socket', response: { payloadData: JSON.stringify(value) } });
  for (let id = 0; id < 80; id++) {
    channel.emit('Network.webSocketFrameSent', frame({ id, method: 'thread/start', params: { sensitive: 'never-retained' } }));
    channel.emit('Network.webSocketFrameReceived', frame({ id, result: { private: 'never-retained' } }));
  }
  await cleanup();
  assert.equal(saved.taskCalls.length, 64);
  assert.equal(saved.calls.length, 0);
  assert.equal(JSON.stringify(saved).includes('never-retained'), false);
  assert.ok(saved.taskCalls.every(call => call.method === 'thread/start' && call.elapsedMs >= 0));
});

test('task terminal diagnostics keep bounded statuses and numeric codes without turn contents or identities', async () => {
  const channel = new EventEmitter(); channel.send = async () => {}; channel.detach = async () => {};
  let cleanup, saved;
  await observeGroupRpc({ addCleanup: (_name, action) => { cleanup = action; },
    writeArtifactJsonInternal: async (_name, value) => { saved = value; } },
  { context: () => ({ newCDPSession: async () => channel }) });
  for (let i = 0; i < 140; i++) channel.emit('Network.webSocketFrameReceived', {
    requestId: 'private-socket', response: { payloadData: JSON.stringify({ method: 'turn/completed', params: {
      threadId: 'never-retained', turn: { id: 'never-retained', status: i === 0 ? 'never-retained' : 'failed',
        error: { code: -32000, message: 'never-retained' }, items: [{ text: 'never-retained' }] },
    } }) },
  });
  await cleanup();
  assert.equal(saved.taskNotifications.length, 128);
  assert.equal(saved.taskNotifications[0].status, null);
  assert.equal(saved.taskNotifications[1].status, 'failed');
  assert.equal(saved.taskNotifications[1].errorCode, -32000);
  assert.equal(JSON.stringify(saved).includes('never-retained'), false);
  assert.equal(JSON.stringify(saved).includes('private-socket'), false);
});
