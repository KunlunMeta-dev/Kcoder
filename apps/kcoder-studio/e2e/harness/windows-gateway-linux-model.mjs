import assert from 'node:assert/strict';
import { createServer } from 'node:http';

export const ownedWindowsFile = '跨端验证-中文.txt';
export const ownedWindowsContent = 'KC-WIN-LINUX-已持久化';
export const ownedModel = 'cross-host-transport-fixture';

export function createWindowsGatewayLinuxModel() {
  const steps = [];
  let failure;
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'HEAD' && req.url === '/v1/chat/completions') return res.writeHead(204).end();
      if (req.method === 'GET' && req.url === '/v1/models') {
        return res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ object: 'list', data: [{ id: ownedModel, object: 'model' }] }));
      }
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        assert.ok(bytes <= 2 * 1024 * 1024);
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(data.model, ownedModel);
      const user = data.messages.findLastIndex(message => message.role === 'user');
      assert.ok(user >= 0);
      const input = JSON.stringify(data.messages[user].content);
      const result = data.messages.slice(user + 1).findLast(message => message.role === 'tool');
      const read = input.includes('CROSS_HOST_READ');
      assert.ok(read || input.includes('CROSS_HOST_WRITE'));
      let delta;
      if (result) {
        if (read) assert.ok(JSON.stringify(result.content).includes(ownedWindowsContent));
        else assert.equal(result.tool_call_id, 'cross-host-write');
        steps.push(read ? 'read-result' : 'write-result');
        delta = { content: read ? 'CROSS_HOST_READ_CONFIRMED' : 'CROSS_HOST_WRITE_CONFIRMED' };
      } else {
        const step = read ? 'read' : 'write';
        const name = read ? 'Read' : 'Write';
        assert.ok(data.tools.some(tool => tool.function?.name === name));
        const args = { file_path: ownedWindowsFile, ...(read ? {} : { content: ownedWindowsContent }) };
        steps.push(step);
        delta = { tool_calls: [{ index: 0, id: `cross-host-${step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
      }
      assert.deepEqual(steps, ['write', 'write-result', 'read', 'read-result'].slice(0, steps.length));
      const frame = (item, reason) => ({ id: `cross-host-${steps.length}`, object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: item, finish_reason: reason }] });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write(`data: ${JSON.stringify(frame({ role: 'assistant', ...delta }, null))}\n\n`);
      res.write(`data: ${JSON.stringify(frame({}, result ? 'stop' : 'tool_calls'))}\n\n`);
      res.end('data: [DONE]\n\n');
    } catch {
      failure = 'controlled-provider-request-mismatch';
      res.writeHead(400).end(failure);
    }
  });
  return { server, steps, get failure() { return failure; } };
}
