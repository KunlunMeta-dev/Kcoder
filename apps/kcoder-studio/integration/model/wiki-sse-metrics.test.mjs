import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { wikiSseMetrics } from './wiki-sse-metrics.mjs';

async function observe(input) {
  const metrics = {};
  const stream = wikiSseMetrics(metrics);
  const body = Buffer.from(input);
  const output = [];
  stream.on('data', bytes => output.push(bytes));
  const finish = once(stream, 'end');
  for (const byte of body) stream.write(Buffer.from([byte]));
  stream.end();
  await finish;
  assert.deepEqual(Buffer.concat(output), body);
  return metrics;
}

test('count no-space and space-separated Anthropic events split across UTF-8 chunks', async () => {
  const result = await observe(
    'event:message_start\r\ndata:{"type":"message_start","message":{"usage":{"input_tokens":9}}}\r\n\r\n'
    + ': heartbeat\r\n'
    + 'event: content_block_delta\r\ndata:{"type":"content_block_delta",\r\ndata: "delta":{"type":"text_delta","text":"中文"}}\r\n\r\n'
    + 'event:message_delta\rdata:{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\r\r'
    + 'event:message_stop\ndata:{"type":"message_stop"}\n\n',
  );
  assert.equal(result.sseStop, true);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.textBytes, 6);
  assert.equal(result.dataFieldsWithoutSpace, 4);
  assert.equal(result.dataFieldsWithSpace, 1);
  assert.equal(result.malformedSseEvents, 0);
  assert.deepEqual(result.usage, { input_tokens: 9, output_tokens: 2 });
});

test('do not turn EOF, a mismatched event or comments into a stop event', async () => {
  for (const body of [
    'event:message_stop\ndata:{"type":"message_stop"}\n',
    'event:message_delta\ndata:{"type":"message_stop"}\n\n',
    ': event:message_stop\n\n',
  ]) {
    const result = await observe(body);
    assert.equal(result.sseStop, false);
  }
});
