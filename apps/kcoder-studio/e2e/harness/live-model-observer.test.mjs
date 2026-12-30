import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { waitFor } from "./run-context.mjs";
import { startLiveModelObserver, liveModelRequestPath, modelEventFromDataLine } from "./live-model-observer.mjs";

test("single-line model events accept both SSE spellings and ignore unrelated data", () => {
  for (const prefix of ["data:", "data: "]) {
    assert.deepEqual(modelEventFromDataLine(prefix + '{"type":"message_stop"}\r'), { type: "message_stop" });
  }
  for (const line of [": comment", "event: message_stop", "data: [DONE]", "data:null", "data: {bad"]) {
    assert.equal(modelEventFromDataLine(line), null);
  }
});

function anthropicEvent(frame) {
  return `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;
}

test('formal plan diagnostics distinguish edited, full and mixed arguments without retaining content', async t => {
  const hidden = 'private-synthetic-passages';
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const edit = { baseVersion: 1, edits: [{ old: hidden, new: hidden }] };
    const full = { markdown: hidden, conclusion: hidden };
    for (const [index, input] of [edit, full, { ...edit, ...full }, { [hidden]: hidden }].entries()) {
      response.write(anthropicEvent({ type: 'content_block_start', index,
        content_block: { type: 'tool_use', id: 'id-' + index, name: 'SubmitPlan', input: {} } }));
      response.write(anthropicEvent({ type: 'content_block_delta', index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }));
      response.write(anthropicEvent({ type: 'content_block_stop', index }));
    }
    response.write(anthropicEvent({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }));
    response.end(anthropicEvent({ type: 'message_stop' }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const context = { registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { cleanups.push(fn); } };
  const observer = await startLiveModelObserver(context, 'http://127.0.0.1:' + upstream.address().port,
    2, { observeGroupPlan: true });
  for (const properties of [{ edits: {}, baseVersion: {} }, { markdown: {}, decisionCoverage: {} }]) {
    const response = await fetch(observer.endpoint + '/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(3000),
      body: JSON.stringify({ tools: [{ name: 'SubmitPlan', input_schema: { properties } }] }),
    });
    await response.text();
  }
  assert.deepEqual(observer.observations.map(r => r.planSchema), ['edits', 'full']);
  for (const r of observer.observations) {
    assert.deepEqual(r.tools.map(tool => tool.planInput), ['edits', 'full', 'mixed', 'unknown']);
    assert.ok(!JSON.stringify(r).includes(hidden));
  }
});

test('the memory probe reports only marker counts and rejects a marker in the question before forwarding', async t => {
  const markers = ['QAMaa11bb22cc33', 'QAPdd44ee55ff66'];
  let sent = 0;
  const upstream = createServer((_request, response) => {
    sent++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ type: 'message', stop_reason: 'end_turn', content: [] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const context = { registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { cleanups.push(fn); } };
  const observer = await startLiveModelObserver(context, 'http://127.0.0.1:' + upstream.address().port, 2, {
    syntheticMemoryMarkers: markers,
    beforeForward({ memoryProbe }) {
      assert.deepEqual(memoryProbe.transcript, [0, 0]);
    },
  });
  const post = async content => {
    const response = await fetch(observer.endpoint + '/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(3000),
      body: JSON.stringify({ system: [{ type: 'text', text: markers[0] }], messages: [{ role: 'user', content }] }),
    });
    await response.text();
    return response.status;
  };
  assert.equal(await post('owned exercise'), 200);
  assert.equal(await post(markers[1]), 502);
  assert.equal(sent, 1);
  assert.deepEqual(observer.observations.map(row => row.memoryProbe), [
    { system: [1, 0], transcript: [0, 0] }, { system: [1, 0], transcript: [0, 1] },
  ]);
  for (const value of [...markers, 'owned exercise']) assert.ok(!JSON.stringify(observer.observations).includes(value));
});

test('a provider tool call stays observable when the client closes after the final SSE event', async () => {
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const frame of [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'Example', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":1}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    ]) response.write(anthropicEvent(frame));
    response.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    // The protocol has finished, but the upstream HTTP connection stays open.
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const cleanups = [];
  const context = { registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { cleanups.push(fn); } };
  try {
    const observer = await startLiveModelObserver(context, 'http://127.0.0.1:' + upstream.address().port, 1, { observeTiming: true });
    const abort = new AbortController();
    const response = await fetch(observer.endpoint + '/v1/messages', { method: 'POST', body: JSON.stringify({ tools: [{ name: 'Example' }] }),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) });
    const reader = response.body.getReader();
    let received = '';
    while (!received.includes('"type":"message_stop"')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      received += Buffer.from(value).toString();
    }
    abort.abort();
    await waitFor(() => observer.observations.length === 1, 5000, 'owned provider stream closed');
    assert.deepEqual(observer.observations[0].tools, [{ name: 'Example', chars: 7, valid: true }]);
    assert.equal(observer.observations[0].anthropicMessageStop, true);
    assert.equal(observer.observations[0].cancelReason, 'downstream_closed');
    assert.ok(observer.observations[0].elapsedMs >= 0);
  } finally {
    for (const close of cleanups.reverse()) await close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test('the observer distinguishes its deadline from an incomplete provider response', async t => {
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(': keepalive\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const context = { registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { t.after(fn); } };
  const observer = await startLiveModelObserver(context, 'http://127.0.0.1:' + upstream.address().port, 1,
    { observeTiming: true, requestTimeoutMs: 500 });
  const response = await fetch(observer.endpoint + '/v1/messages', {
    method: 'POST', body: '{}', signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  await assert.rejects(response.text());
  const [record] = observer.observations;
  assert.equal(record.cancelReason, 'request_timeout');
  assert.equal(record.stopReason, null);
  assert.ok(record.elapsedMs >= 450);
});

test('requires the same event boundary and Anthropic terminal framing as Native', async t => {
  const delta = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n';
  const end = 'event: message_stop\r\ndata: {\r\ndata: "type":"message_stop"\r\ndata: }\r\n';
  const outcomes = {
    '/missing': delta,
    '/wrong-event': delta + 'event: content_block_stop\ndata: {"type":"message_stop"}\n\n',
    '/unterminated': delta + end,
    '/empty-before-valid': ': heartbeat\n\nevent: error\n\n' + delta + end + '\r\n'
      + 'event: error\ndata: {"type":"error","error":{"message":"IGNORED_POST_TERMINAL_DETAIL"}}\n\n',
    '/provider-error': anthropicEvent({ type: 'error', error: { type: 'overloaded_error', message: 'PRIVATE_PROVIDER_DETAIL' } }) + delta + end + '\r\n',
    '/mismatched-prefix': 'event: ping\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PRIVATE_SSE_TEXT"}}\n\n'
      + delta + end + '\r\n',
    '/malformed-prefix': 'event: ping\ndata: {PRIVATE_INVALID_JSON\n\n' + delta + end + '\r\n',
    '/empty-data': 'event: ping\ndata\n\n' + delta + end + '\r\n',
    '/unknown-event': 'event: unsupported\ndata: {"type":"unsupported"}\n\n' + delta + end + '\r\n',
    '/invalid-utf8': Buffer.concat([
      Buffer.from('event: ping\ndata: {"type":"ping","private":"'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('"}\n\n' + delta + end + '\r\n'),
    ]),
  };
  const upstream = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(outcomes[request.url.replace(/\/v1\/messages$/, '')]);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const observer = await startLiveModelObserver({ registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { t.after(fn); } },
    'http://127.0.0.1:' + upstream.address().port, Object.keys(outcomes).length,
    { observeTiming: true, requestTimeoutMs: 5000, anthropicProgressTimeoutMs: 2500 });
  for (const [route, bytes] of Object.entries(outcomes)) {
    const response = await fetch(observer.endpoint + route + '/v1/messages', { method: 'POST', body: '{}' });
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(bytes));
  }
  const [missing, wrongEvent, unterminated, valid, providerError, ...badPrefixes] = observer.observations;
  for (const record of [missing, unterminated]) {
    assert.equal(record.stopReason, 'end_turn');
    assert.equal(record.anthropicMessageStop, undefined);
    assert.equal(record.providerStreamError, undefined);
  }
  assert.equal(valid.anthropicMessageStop, true);
  assert.equal(valid.providerStreamError, undefined);
  assert.equal(providerError.anthropicMessageStop, undefined);
  assert.equal(providerError.providerStreamError, true);
  assert.equal(providerError.providerProtocolError, undefined);
  for (const [index, record] of [wrongEvent, ...badPrefixes].entries()) {
    assert.equal(record.anthropicMessageStop, undefined);
    assert.equal(record.providerStreamError, true);
    assert.equal(record.providerProtocolError, index === badPrefixes.length ? 'invalid_utf8' : 'invalid_event');
    assert.equal(record.progressEvents, undefined);
  }
  assert.ok(!JSON.stringify(observer.observations).includes('PRIVATE_'));
});

test('Responses observations count a finished function call once and redact arguments and undeclared names', async t => {
  const item = { type: 'function_call', name: 'LocalKnowledgeSearch', call_id: 'PRIVATE_ID',
    arguments: '{"query":"PRIVATE_ARGUMENT"}', status: 'completed' };
  const frames = [
    { type: 'response.output_item.added', output_index: 1, item: { ...item, arguments: '', status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 1, item },
    { type: 'response.completed', response: { usage: { input_tokens: 42, output_tokens: 9 }, output: [
      { type: 'message' }, item, { ...item, name: 'PRIVATE_OTHER', arguments: '{', call_id: 'PRIVATE_OTHER_ID' },
    ] } },
  ];
  const body = frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('');
  const upstream = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/event-stream' }).end(body));
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const observer = await startLiveModelObserver({ registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { t.after(fn); } },
    'http://127.0.0.1:' + upstream.address().port, 1);
  const response = await fetch(observer.endpoint + '/v1/responses', { method: 'POST', signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ tools: [{ type: 'function', name: item.name }] }) });
  assert.equal(await response.text(), body);
  const [record] = observer.observations;
  assert.deepEqual(record.tools, [{ name: item.name, chars: item.arguments.length, valid: true }, { name: null, chars: 1, valid: false }]);
  assert.equal(record.inputUsage, 42);
  assert.equal(record.outputUsage, 9);
  assert.doesNotMatch(JSON.stringify(record), /PRIVATE_/);
});

test('records only bounded provider metadata for an undeclared tool and malformed usage', async t => {
  const privateValues = ['UNDECLARED_PRIVATE_NAME', 'PRIVATE_TOKEN_USAGE', 'PRIVATE_STOP_REASON', 'PRIVATE_MODEL_OBJECT'];
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const frame of [
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: privateValues[0] } }] } }] },
      { choices: [{ finish_reason: privateValues[2] }], usage: { completion_tokens: { note: privateValues[1] } } },
    ]) response.write('data: ' + JSON.stringify(frame) + '\n\n');
    response.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const observer = await startLiveModelObserver({ registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { t.after(fn); } },
    'http://127.0.0.1:' + upstream.address().port, 1);
  const response = await fetch(observer.endpoint + '/v1/chat/completions', { method: 'POST',
    body: JSON.stringify({ model: { note: privateValues[3] }, tools: [{ name: 'read' }] }) });
  await response.text();
  const [record] = observer.observations;
  assert.equal(record.model, null);
  assert.equal(record.outputUsage, null);
  assert.equal(record.stopReason, 'other');
  assert.deepEqual(record.tools, [{ name: null, chars: 0, valid: false }]);
  for (const value of privateValues) assert.ok(!JSON.stringify(record).includes(value));
});

test('deadline and stop settle stalled uploads and asynchronous admission before sealing evidence', async t => {
  let dispatched = 0;
  let admitted = Promise.withResolvers();
  const upstream = createServer((_request, response) => { dispatched++; response.end(); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const observer = await startLiveModelObserver({ registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { t.after(fn); } },
    'http://127.0.0.1:' + upstream.address().port, 3, {
      requestTimeoutMs: 500, observeTiming: true,
      beforeForward(_metadata, signal) {
        admitted.resolve(signal);
        return new Promise(() => {});
      },
    });
  const route = observer.endpoint + '/v1/messages';
  await new Promise((resolve, reject) => {
    const partial = httpRequest(route, { method: 'POST', headers: { 'content-length': '25' } });
    partial.once('error', resolve);
    partial.once('response', () => reject(new Error('Stalled upload unexpectedly received a response')));
    partial.setTimeout(4_000, () => { partial.destroy(); reject(new Error('Stalled upload was not closed by the observer')); });
    partial.write('{"model":"partial');
  });
  await waitFor(() => observer.observations.length === 1, 3000, 'upload deadline recorded');

  const post = () => fetch(route, { method: 'POST', body: '{}', signal: AbortSignal.timeout(4000) });
  const waiting = post();
  void waiting.catch(() => {});
  const deadlineAdmission = await admitted.promise;
  const response = await waiting;
  assert.equal(response.status, 504);
  await response.text();
  assert.equal(deadlineAdmission.aborted, true);

  admitted = Promise.withResolvers();
  const cancelled = post().then(() => {}, () => {});
  const shutdownAdmission = await admitted.promise;
  await Promise.all([observer.stop(), observer.stop(), cancelled]);
  assert.equal(shutdownAdmission.aborted, true);
  assert.equal(dispatched, 0);
  assert.deepEqual(observer.observations.map(row => row.cancelReason), ['request_timeout', 'request_timeout', 'observer_shutdown']);
  assert.ok(observer.observations.every(row => Number.isInteger(row.elapsedMs) && row.status === null));
});

test('only meaningful response events renew a bounded group stream', async t => {
  const privateMarker = 'private fixture content';
  const timers = new Set();
  const upstream = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = data => response.write(anthropicEvent(data));
    send({ type: 'message_start', message: { id: 'msg-1', model: 'fixture', role: 'assistant',
      usage: { input_tokens: 9, output_tokens: 0 }, content: [] } });
    let ticks = 0;
    const timer = setInterval(() => {
      ++ticks;
      if (request.url === '/silent/v1/messages') {
        response.write(': keepalive\n\n');
        send({ type: 'ping' });
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } });
      } else {
        const delta = ticks <= 5 ? { type: 'thinking_delta', thinking: privateMarker }
          : { type: 'text_delta', text: privateMarker };
        send({ type: 'content_block_delta', index: 0, delta });
        if (request.url === '/active/v1/messages' && ticks === 10) {
          send({ type: 'message_delta', delta: { stop_reason: 'end_turn' } });
          send({ type: 'message_stop' });
          response.end();
        }
      }
    }, 100);
    timers.add(timer);
    response.once('close', () => { clearInterval(timer); timers.delete(timer); });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const cleanups = [];
  t.after(async () => {
    for (const timer of timers) clearInterval(timer);
    for (const cleanup of cleanups.reverse()) await cleanup();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const context = { registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { cleanups.push(fn); } };
  const endpoint = 'http://127.0.0.1:' + upstream.address().port;
  await assert.rejects(startLiveModelObserver(context, endpoint, 1, { anthropicProgressTimeoutMs: 500 }),
    /explicit request deadline/);
  const observer = await startLiveModelObserver(context, endpoint, 3, {
    requestTimeoutMs: 2000, anthropicProgressTimeoutMs: 500, observeTiming: true,
  });
  const read = async route => {
    const response = await fetch(observer.endpoint + route + '/v1/messages', {
      method: 'POST', body: '{}', signal: AbortSignal.timeout(5000),
    });
    return response.text();
  };
  await Promise.all([read('/active'), assert.rejects(read('/silent')), assert.rejects(read('/endless'))]);
  assert.equal(observer.observations.length, 3);
  const complete = observer.observations.find(row => row.stopReason === 'end_turn');
  assert.equal(complete.anthropicMessageStop, true);
  assert.equal(complete.progressEvents, 10);
  assert.equal(complete.thinkingChars, 5 * privateMarker.length);
  assert.equal(complete.visibleChars, 5 * privateMarker.length);
  assert.ok(complete.elapsedMs > 500 && complete.maxProgressGapMs < 500);
  const idle = observer.observations.find(row => row.cancelReason === 'progress_timeout');
  assert.equal(idle.firstProgressMs, undefined);
  assert.equal(idle.stopReason, null);
  const capped = observer.observations.find(row => row.cancelReason === 'request_timeout');
  assert.ok(capped.progressEvents > 10 && capped.maxProgressGapMs < 500);
  assert.ok(!JSON.stringify(observer.observations).includes(privateMarker));
});

test('recorder observation counts initial and incremental text without storing content', async t => {
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end([
      { type: 'message_start', message: { id: 'msg-1', model: 'fixture', role: 'assistant',
        content: [{ type: 'thinking', thinking: '秘' }, { type: 'text', text: '会' }] } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '隐' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '藏' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'private-signature' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '议结束' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ].map(anthropicEvent).join(''));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const observer = await startLiveModelObserver({ registerSecret() {}, registerPort() {}, addCleanup(_label, fn) { t.after(fn); } },
    'http://127.0.0.1:' + upstream.address().port, 2,
    { requestTimeoutMs: 5000, anthropicProgressTimeoutMs: 2500, observeTiming: true });
  for (const data of [
    { system: [{ type: 'text', text: 'Write the speaker’s chat bubble. Private marker one.' }], thinking: { type: 'disabled' } },
    { system: 'Please keep its minutes for the human. Private marker two.' },
  ]) {
    const response = await fetch(observer.endpoint + '/v1/messages', { method: 'POST', body: JSON.stringify(data) });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.deepEqual(observer.observations.map(({ itemSummary, minutes, thinkingDisabled, thinkingChars, visibleChars }) =>
    [itemSummary, minutes, thinkingDisabled, thinkingChars, visibleChars]), [
    [true, false, true, 3, 4],
    [false, true, false, 3, 4],
  ]);
  assert.doesNotMatch(JSON.stringify(observer.observations), /Private marker|private-signature|秘|隐|藏|会|议结束/);
});

for (const protocol of ["anthropic", "openai"])
  test(`observer forwards ${protocol} SSE unchanged, records shape only and enforces request budget`, async () => {
    const frames =
      protocol === "openai"
        ? [
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        function: { name: "Example", arguments: '{"x":1}' },
                      },
                    ],
                  },
                },
              ],
            },
            {
              choices: [{ delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 12, completion_tokens: 8 },
            },
          ]
        : [
            { type: "content_block_start", index: 1, content_block: { type: "text", text: "前缀<sum" } },
            { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "mary>PRIVATE_OUTPUT</summary>" } },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "tool-1", name: "Example", input: {} },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: '{"x":1}' },
            },
            {
              type: "message_delta",
              delta: { stop_reason: "tool_use" },
              usage: { output_tokens: 8 },
            },
            { type: 'message_stop' },
          ];
    const body = frames
      .map((frame) => protocol === 'anthropic'
        ? anthropicEvent(frame)
        : 'data: ' + JSON.stringify(frame) + "\n\n")
      .join("");
    let upstreamFailure;
    const upstream = createServer((req, res) => {
      void (async () => {
        for await (const _ of req) {}
        assert.ok(req.headers["x-api-key"] === "fixture-only", 'Owned upstream must receive the declared fixture credential');
      })().catch(error => { upstreamFailure = error; }).finally(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(body);
      }).catch(error => { upstreamFailure ??= error; res.destroy(); });
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const cleanup = [];
    const secrets = [];
    const context = {
      addCleanup: (_, fn) => cleanup.push(fn),
      registerPort: () => {},
      registerSecret: (value) => secrets.push(value),
    };
    try {
      const observer = await startLiveModelObserver(
        context,
        `http://127.0.0.1:${upstream.address().port}`,
        1,
        protocol === "anthropic" ? {
          upstreamHeaders: { "x-api-key": "fixture-only" }, allowedPaths: ["/v1/messages"], compactionProbe: true,
        } : {},
      );
      const path = protocol === "anthropic" ? "/v1/messages" : "/v1/chat/completions";
      const response = await fetch(observer.endpoint + path, {
        method: "POST",
        headers: { "x-api-key": observer.forwardToken ?? "fixture-only" },
        body: JSON.stringify({
          tools: [{ name: 'Example' }],
          system: [{ type: "text", text: "You are an isolated conversation summarizer." }],
          messages: [{ role: "user", content: "archive-0642 batch=15 PRIVATE_LEDGER_BODY" }],
        }),
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(await response.text(), body);
      assert.ifError(upstreamFailure);
      const historyShape = observer.observations[0].historyShape;
      if (protocol === "anthropic") {
        for (const [key, value] of Object.entries({ archive: true, summary: true, sessionEnd: false, followUp: false, fileWitness: false })) {
          assert.equal(historyShape[key], value, key);
        }
      } else assert.equal(historyShape, undefined);
      assert.ok(!JSON.stringify(observer.observations).includes("PRIVATE_LEDGER_BODY"));
      assert.ok(!JSON.stringify(observer.observations).includes("PRIVATE_OUTPUT"));
      const metrics = observer.observations[0].summaryStream;
      if (protocol === "anthropic") {
        assert.equal(metrics.beforeTagBytes, Buffer.byteLength("前缀"));
        assert.equal(metrics.visibleBytes, Buffer.byteLength("前缀<summary>PRIVATE_OUTPUT</summary>"));
        assert.ok(Number.isInteger(metrics.terminalMs) && metrics.terminalMs >= metrics.openingTagMs);
      } else assert.equal(metrics, undefined);
      assert.deepEqual(observer.observations[0].tools, [
        { name: "Example", chars: 7, valid: true },
      ]);
      assert.equal(
        observer.observations[0].stopReason,
        protocol === "openai" ? "tool_calls" : "tool_use",
      );
      assert.ok(secrets.includes("fixture-only"));
      assert.ok(
        !JSON.stringify(observer.observations).includes("fixture-only"),
      );
      const limited = await fetch(observer.endpoint + path, {
        method: "POST",
        headers: { "x-api-key": observer.forwardToken ?? "fixture-only" },
        body: "{}",
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(limited.status, 502);
      await limited.text();
    } finally {
      for (const fn of cleanup.reverse()) await fn();
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

test('live observer rejects an office input/output/cost admission before the actual upstream call', async () => {
  let dispatched = 0;
  const upstream = createServer((req,res) => { dispatched++; req.resume(); res.end('must not dispatch'); });
  await new Promise(resolve => upstream.listen(0,'127.0.0.1',resolve));
  const cleanup = [];
  const context = { addCleanup: (_label, fn) => cleanup.push(fn), registerPort() {}, registerSecret() {} };
  let observed;
  try {
    const observer = await startLiveModelObserver(context, `http://127.0.0.1:${upstream.address().port}`, 1, { beforeForward: metadata => { observed = metadata; throw Error('budget rejected'); } });
    const response = await fetch(`${observer.endpoint}/v1/messages`, { method:'POST', body:JSON.stringify({model:'office',max_tokens:4096,tools:[{name:'read'}],messages:[{role:'user',content:'Synthetic private prompt'}]}) });
    assert.equal(response.status,502); await response.text();
    assert.equal(dispatched,0);
    assert.deepEqual(observed.exposedToolNames,['read']); assert.equal(observed.outputTokenLimit,4096);
    assert.ok(!JSON.stringify(observed).includes('Synthetic private prompt'));
    assert.ok(!JSON.stringify(observer.observations).includes('Synthetic private prompt'));
  } finally {
    for (const fn of cleanup.reverse()) await fn();
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
  }
});

test('protected observer only forwards authenticated inference on exact paths and never records credentials or malformed tool contents', async () => {
  let dispatched = 0;
  const upstream = createServer(async (request, response) => {
    dispatched++;
    for await (const _ of request) {}
    assert.equal(request.headers['x-api-key'], 'upstream-fixture-only');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers['proxy-authorization'], undefined);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(anthropicEvent({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'tool-1',name:'read',input:{}}}) +
      anthropicEvent({type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'private-tool-content'}}));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const cleanup = [], secrets = [];
  const context = { addCleanup: (_label, fn) => cleanup.push(fn), registerPort() {}, registerSecret: value => secrets.push(value) };
  const endpoint = `http://127.0.0.1:${upstream.address().port}`;
  const options = { upstreamHeaders:{'x-api-key':'upstream-fixture-only'}, allowedPaths:['/v1/messages'] };
  try {
    await assert.rejects(startLiveModelObserver(context, endpoint, 1, {upstreamHeaders:options.upstreamHeaders}), /exact allowed request paths/);
    await assert.rejects(startLiveModelObserver(context, endpoint, 1, {...options, allowedPaths:['//other.invalid/v1/messages']}), /exact allowed request paths/);
    const observer = await startLiveModelObserver(context, endpoint, 1, options);
    const second = await startLiveModelObserver(context, endpoint, 1, options);
    assert.match(observer.forwardToken, /^[a-f0-9]{64}$/);
    assert.notEqual(observer.forwardToken, second.forwardToken);
    assert.ok(secrets.includes(observer.forwardToken));
    const headers = {authorization:`Bearer ${observer.forwardToken}`};
    for (const auth of [{}, {'x-api-key':'OWNED_FORWARD_AUTH'}, {authorization:`Bearer ${second.forwardToken}`}, {...headers,'x-api-key':'incorrect'}]) {
      const rejected = await fetch(`${observer.endpoint}/v1/messages`, {method:'POST',headers:auth,body:'{}'});
      assert.equal(rejected.status,401); await rejected.text();
    }
    for (const [method,path] of [['GET','/v1/messages'],['DELETE','/v1/messages'],['POST','/v1/admin'],['POST','/v1/messages?forward=admin'],['POST','/v1/%6dessages']]) {
      const rejected = await fetch(observer.endpoint + path, {method,headers,...(method === 'POST' ? {body:'{}'} : {})});
      assert.equal(rejected.status,403); await rejected.text();
    }
    const warmup = await fetch(`${observer.endpoint}/v1/messages`, {method:'HEAD',headers});
    assert.equal(warmup.status,204);
    assert.equal(dispatched,0);
    assert.deepEqual(observer.observations,[]);
    const forwarded = await fetch(`${observer.endpoint}/v1/messages`, {method:'POST',headers:{...headers,'x-api-key':observer.forwardToken,cookie:'local-cookie','proxy-authorization':'local-proxy'},body:JSON.stringify({ tools: [{ name: 'read' }] })});
    assert.equal(forwarded.status,200); await forwarded.text();
    assert.equal(dispatched,1);
    assert.deepEqual(observer.observations[0].tools,[{name:'read',chars:20,valid:false}]);
    for (const secret of [...secrets,'private-tool-content','local-cookie','local-proxy']) assert.ok(!JSON.stringify(observer.observations).includes(secret));
    const limited = await fetch(`${observer.endpoint}/v1/messages`, {method:'POST',headers,body:'{}'});
    assert.equal(limited.status,502); await limited.text();
    assert.equal(dispatched,1);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
  }
});

test('observer waits for asynchronous admission before forwarding the unchanged request', async () => {
  let dispatched = 0, release, admitted;
  const gate = new Promise(resolve => { release = resolve; });
  const admission = new Promise(resolve => { admitted = resolve; });
  const upstream = createServer(async (request, response) => {
    dispatched++;
    let body = '';
    for await (const chunk of request) body += chunk;
    response.end(body);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const cleanup = [];
  const context = { addCleanup: (_label, fn) => cleanup.push(fn), registerPort() {}, registerSecret() {} };
  try {
    const observer = await startLiveModelObserver(context, `http://127.0.0.1:${upstream.address().port}`, 1, {
      beforeForward: async () => { admitted(); await gate; },
    });
    const body = JSON.stringify({ model: 'fixture', messages: [] });
    const response = fetch(`${observer.endpoint}/v1/messages`, { method: 'POST', body, signal: AbortSignal.timeout(5_000) });
    void response.catch(() => {});
    let timer;
    try { await Promise.race([admission, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned observer admission was not reached')), 5_000); })]); }
    finally { clearTimeout(timer); }
    assert.equal(dispatched, 0);
    release();
    assert.equal(await (await response).text(), body);
    assert.equal(dispatched, 1);
  } finally {
    release();
    for (const fn of cleanup.reverse()) await fn();
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
  }
});

test('protected model request paths follow the selected native provider URL rules', () => {
  for (const [endpoint, format, expected] of [
    ['https://example.invalid/anthropic/', 'anthropic_messages', '/anthropic/v1/messages'],
    ['https://example.invalid', 'anthropic_messages', '/v1/messages'],
    ['https://example.invalid/v1/', 'openai_chat_completions', '/v1/chat/completions'],
    ['https://example.invalid/v1/chat/completions', 'openai_chat_completions', '/v1/chat/completions'],
    ['https://example.invalid/v1', 'openai_responses', '/v1/responses'],
    ['https://example.invalid/v1/responses/', 'openai_responses', '/v1/responses'],
  ]) assert.equal(liveModelRequestPath(endpoint,format),expected);
  assert.throws(() => liveModelRequestPath('https://example.invalid','other'), /Unsupported protected model API/);
});
