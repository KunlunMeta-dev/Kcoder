import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { RunContext } from '../../../harness/run-context.mjs';
import { inspectRequest, startWireRelay } from './wire-relay.mjs';

test('wire inspection separates actual top-level generation limits from quoted scenario data', () => {
  const inspected = inspectRequest(JSON.stringify({ model: 'qwen3.8-27b', input: [{ role: 'user', content: 'max_output_tokens=123 is an example' }], tools: [{ name: 'SubmitPlan' }] }));
  assert.deepEqual(inspected.outputLimits, {}); assert.deepEqual(inspected.tools, ['SubmitPlan']);
  assert.deepEqual(inspectRequest('{"model":"m","max_output_tokens":16384}').outputLimits, { max_output_tokens: 16384 });
  assert.deepEqual(inspectRequest('{"model":"m","max_tokens":null}').outputLimits, { max_tokens: null });
  assert.equal(inspectRequest('{"model":"m","chat_template_kwargs":{"enable_thinking":false}}').thinkingDisabled, true);
  assert.equal(inspected.thinkingDisabled, false);
});

test('the wire relay preserves authenticated Chat and Responses bytes without retaining credentials', async () => {
  const context = await RunContext.create(import.meta.url, { testId: 'group-authenticated-wire-relay' });
  let outcome = 'failed';
  const authorization = 'Bearer SYNTHETIC_GROUP_RELAY_CREDENTIAL';
  const observed = [];
  const responsesBody = 'data: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n\n';
  try {
    const upstream = http.createServer(async (request, response) => {
      const pieces = [];
      for await (const chunk of request) pieces.push(chunk);
      observed.push({ path: request.url, authorization: request.headers.authorization,
        body: Buffer.concat(pieces).toString('utf8') });
      if (request.url === '/v1/responses') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(responsesBody);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"choices":[{"finish_reason":"stop","message":{"content":"ok"}}]}');
    });
    await new Promise((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', resolve); });
    context.registerPort('approved-authenticated-upstream', upstream.address().port);
    context.addCleanup('close approved authenticated upstream', async () => {
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
    });
    const relay = await startWireRelay(context, {
      upstream: `http://127.0.0.1:${upstream.address().port}/v1`, models: ['approved-model'],
    });
    for (const path of ['chat/completions', 'responses']) {
      const body = JSON.stringify({ model: 'approved-model', chat_template_kwargs: { enable_thinking: false },
        ...(path === 'responses' ? { stream: true, input: [{ role: 'user', content: 'Isolated transport check' }],
          tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }] }
          : { messages: [{ role: 'user', content: 'Isolated transport check' }] }) });
      const response = await fetch(`${relay.endpoint}/${path}`, {
        method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body,
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      if (path === 'responses') assert.equal(await response.text(), responsesBody);
      else assert.equal((await response.json()).choices[0].message.content, 'ok');
      assert.deepEqual(observed.at(-1), { path: `/v1/${path}`, authorization, body });
    }
    assert.equal(relay.records.length, 2);
    assert.ok(relay.records.every(record => record.thinkingDisabled && !Object.keys(record.outputLimits).length));
    assert.equal(relay.records[1].terminal, 'response.completed');
    assert.deepEqual(relay.records[1].usage, { input_tokens: 2, output_tokens: 1, total_tokens: 3 });
    assert.equal(JSON.stringify(relay.records).includes(authorization), false);
    assert.doesNotMatch(context.redactValue(authorization), /SYNTHETIC_GROUP_RELAY_CREDENTIAL/);
    assert.match(context.redactValue(authorization), /\[REDACTED\]/);
    outcome = 'passed';
  } finally {
    await context.finish(outcome, { ok: outcome === 'passed' });
  }
});
