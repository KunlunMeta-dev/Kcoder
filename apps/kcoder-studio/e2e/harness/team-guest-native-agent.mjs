// This local provider is confined to the synthetic suite.
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { originalGuestWork } from './team-guest-work-client.mjs';

export async function nativeTrial(agent, program, hash, version, model, mode) {
  assert.ok(['success', 'rejected', 'tool', 'cut', 'cancel', 'unmetered'].includes(mode));
  const summary = {
    agent,
    stage: 'configure',
    calls: 0,
    goals: 0,
    leaks: 0,
    toolDeclarations: 0,
    events: 0,
    unexpected: 0,
    received: 0,
  };
  summary.mode = mode;
  const server = createServer(async (req, res) => {
    summary.received++;
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const raw = Buffer.concat(buffers).toString('utf8');
    const body = JSON.parse(raw);
    const last = body.messages?.at(-1);
    let delta,
      reason = 'stop',
      meter = false;
    if (last?.role === 'tool' && last.tool_call_id?.startsWith('goal-')) {
      delta = { role: 'assistant', content: 'Private acknowledgement in the original history' };
    } else if (raw.includes('priorReports') && last?.role === 'user') {
      summary.calls++;
      if (
        /Private acknowledgement|PRIVATE_FILE|PRIVATE_ENV|client_metadata|prompt_cache_key|exec_command|multi_agent_v1/.test(
          raw
        )
      )
        summary.leaks++;
      summary.toolDeclarations += body.tools?.length ?? 0;
      if (mode === 'rejected') {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"message":"test denial"}}');
        return;
      }
      if (mode === 'tool') {
        delta = {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'not-authorized',
              type: 'function',
              function: { name: 'synthetic_tool', arguments: '{}' },
            },
          ],
        };
        reason = 'tool_calls';
      } else if (mode === 'cancel') {
        return;
      } else {
        delta = { role: 'assistant', content: 'Verified synthetic result' };
        meter = mode !== 'unmetered';
      }
    } else if (last?.role === 'user' && /owned-source-(root|leaf)/.test(raw)) {
      const label = raw.includes('owned-source-root') ? 'root' : 'leaf';
      delta = {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'goal-' + label,
            type: 'function',
            function: { name: 'CreateGoal', arguments: JSON.stringify({ objective: 'Inspect ' + label }) },
          },
        ],
      };
      reason = 'tool_calls';
      summary.goals++;
    } else {
      summary.unexpected++;
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (data) => res.write('data: ' + JSON.stringify(data) + '\n\n');
    emit({ choices: [{ index: 0, delta, finish_reason: null }] });
    if (mode === 'cut' && meter) {
      res.end();
      return;
    }
    emit({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
    if (meter) emit({ choices: [], usage: { prompt_tokens: 101, completion_tokens: 9, total_tokens: 110 } });
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
  try {
    return await originalGuestWork({
      agent,
      program,
      hash,
      version,
      model,
      endpoint,
      summary,
      provider: 'fixture',
      objective: (name) => 'Inspect ' + name,
      instruction: (name) => 'owned-source-' + name,
      match: (text) => text === 'Verified synthetic result',
      cancelRequested: () => mode === 'cancel' && summary.calls === 1,
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
