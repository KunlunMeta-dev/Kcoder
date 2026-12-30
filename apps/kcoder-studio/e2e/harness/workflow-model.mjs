import { createServer } from 'node:http';
import { assertModelToolDiscovery, discoveredToolMatches } from './deferred-tools.mjs';

const toolNames = body => (body.tools || []).map(tool => tool.function?.name || tool.name);
const text = message => typeof message?.content === 'string' ? message.content
  : (message?.content || []).filter(item => item.type === 'text').map(item => item.text).join('\n');
function toolText(message) {
  const content = text(message);
  try {
    const value = JSON.parse(content);
    if (typeof value?.text === 'string') return value.text;
  } catch { /* Discovery receipts are normally plain Markdown. */ }
  return content;
}
const discovery = message => message.role === 'user' && text(message).includes('<!--kcoder:tool-discovery-v2-->');
const latestPrompt = messages => messages.findLastIndex(message => message.role === 'user' && !discovery(message));

// A successful lookup appends the definition to the provider's tools. Later
// turns in this conversation can keep using that definition.
export function nextWorkflowCall(body, input) {
  const messages = body.messages ?? [];
  if (messages.some(message => discovery(message) && text(message).includes('## `Workflow`')))
    throw new Error('Duplicate Workflow definition in model history');
  const receipt = messages.findLast(message => message.role === 'tool' && toolText(message).includes('## Tool discovery receipt'));
  if (!receipt) {
    assertModelToolDiscovery(toolNames(body));
    return { name: 'ToolSearch', input: { query: 'Workflow', limit: 1 } };
  }
  const matches = discoveredToolMatches(toolText(receipt));
  if (!matches.some(tool => tool.name === 'Workflow' && tool.availability === 'discovered' && tool.call_via === 'direct'))
    throw new Error('Expected a direct Workflow discovery receipt');
  assertModelToolDiscovery(toolNames(body), ['Workflow']);
  return { name: 'Workflow', input };
}

// Deterministic HTTP provider for graph/tool protocol coverage, not model quality.
export async function startWorkflowModelFixture(context, { beforeAgentReply } = {}) {
  const observations = [];
  let releaseSecond;
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  let reportFirst;
  const firstNode = new Promise(resolve => { reportFirst = resolve; });
  const active = new Set();
  let sequence = 0;
  const result = message => { try { return JSON.parse(toolText(message)); } catch { return null; } };
  const node = (id, dependsOn = []) => ({ id, title: `Node ${id}`, prompt: `WF_NODE_${id}_WORK: return the requested result`,
    agentType: 'general', maxTurns: 4, dependsOn, position: { x: id === 'A' ? 40 : 380, y: 80 },
    allowedWritePaths: [], acceptanceCriteria: [], expectedArtifacts: [] });
  const server = createServer((request, response) => {
    const handler = (async () => {
      if (request.method === 'HEAD') { response.writeHead(200); response.end(); return; }
      if (request.method !== 'POST') { response.writeHead(404); response.end(); return; }
      const chunks = []; let bytes = 0;
      for await (const chunk of request) { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) throw new Error('Workflow fixture request too large'); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (++sequence > 40) throw new Error('Workflow fixture request budget exceeded');
      const names = toolNames(body);
      const messages = body.messages || [];
      const users = messages.filter(message => message.role === 'user').map(text).join('\n');
      const system = messages.filter(message => message.role === 'system').map(text).join('\n');
      const binding = system.match(/Workflow draft binding:\s*(\{[^\n]*\})/)?.[1];
      const boundId = binding ? JSON.parse(binding).id : null;
      const lastUser = latestPrompt(messages);
      const last = messages.slice(lastUser + 1).reverse().find(message => message.role === 'tool');
      const output = result(last);
      const reply = (content, name, input) => {
        const delta = name ? { tool_calls: [{ index: 0, id: `wf-fixture-${sequence}`, type: 'function', function: { name, arguments: JSON.stringify(input) } }] } : { content };
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        for (const frame of [
          { id: `wf-${sequence}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] },
          { id: `wf-${sequence}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        ]) response.write(`data: ${JSON.stringify(frame)}\n\n`);
        response.end('data: [DONE]\n\n');
      };
      if ((boundId || users.includes('Use WorkflowDraft to build draft')) && !(names.length === 1 && names[0] === 'WorkflowDraft')) throw new Error('Generation exposed execution tools');
      if (names.length === 1 && names[0] === 'WorkflowDraft') {
        const id = boundId || users.match(/Use WorkflowDraft to build draft "([a-zA-Z0-9_-]+)"/)?.[1];
        if (!id) throw new Error('Workflow generation draft ID missing');
        observations.push({ kind: 'generation', names, id, nodeCount: output?.nodes?.length ?? null });
        if (!output?.nodes) return reply(null, 'WorkflowDraft', { action: 'read', id });
        if (!output.nodes.some(item => item.id === 'A')) return reply(null, 'WorkflowDraft', { action: 'upsert_node', id, expected_revision: output.revision, node: node('A') });
        if (!output.nodes.some(item => item.id === 'B')) {
          reportFirst();
          await Promise.race([secondGate, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Second node gate timed out')), 45000); timer.unref(); secondGate.then(() => clearTimeout(timer)); })]);
          return reply(null, 'WorkflowDraft', { action: 'upsert_node', id, expected_revision: output.revision, node: node('B', ['A']) });
        }
        return reply('WORKFLOW_GENERATION_DONE');
      }
      if (users.includes('WF_NODE_B_WORK')) {
        if (!users.includes('WF_NODE_A_RESULT')) throw new Error('Dependent node did not receive upstream output');
        observations.push({ kind: 'agent', node: 'B', modelId: body.model, exposedToolCount: names.length }); await beforeAgentReply?.('B'); return reply('WF_NODE_B_RESULT');
      }
      if (users.includes('WF_NODE_A_WORK')) {
        observations.push({ kind: 'agent', node: 'A', modelId: body.model, exposedToolCount: names.length }); await beforeAgentReply?.('A'); return reply('WF_NODE_A_RESULT');
      }
      const input = savedInvocation(lastUser >= 0 ? text(messages[lastUser]) : '');
      if (input) {
        observations.push({ kind: 'saved-run', id: input.definition_id, version: input.version });
        if (!last || toolText(last).includes('## Tool discovery receipt')) {
          const call = nextWorkflowCall(body, input);
          return reply(null, call.name, call.input);
        }
        if (output?.run_id && output?.status === 'running') { observations.push({kind:'run-reference',runId:output.run_id}); return reply(null, 'TaskOutput', { task_id: output.run_id, block: true, timeout: 30000 }); }
        return reply('WORKFLOW_REUSE_DONE');
      }
      // Thin background completion may cause an additional aggregation request.
      observations.push({ kind: 'summary' });
      return reply('WORKFLOW_REUSE_DONE');
    })().catch(error => {
      observations.push({ kind: 'error', message: error.message });
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Workflow protocol fixture rejected the request' } }));
    });
    active.add(handler); void handler.finally(() => active.delete(handler));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  context.registerPort('workflow-model', port);
  context.addCleanup('close workflow HTTP fixture', async () => {
    releaseSecond(); const closed = new Promise(resolve => server.close(resolve)); server.closeAllConnections();
    await Promise.allSettled([...active]); await closed;
  });
  return { baseUrl: `http://127.0.0.1:${port}/v1`, firstNode, releaseSecondNode: () => releaseSecond(), observations,
    get requestCount() { return sequence; } };
}

// Parse only a balanced JSON object supplied by the run-reference composer.
function savedInvocation(text) {
  for (const match of text.matchAll(/\{\s*"(?:definition_id|resume)"\s*:/g)) {
    let depth = 0, quoted = false, escaped = false;
    for (let index = match.index; index < Math.min(text.length, match.index + 32768); index++) {
      const ch = text[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          const value = JSON.parse(text.slice(match.index, index + 1));
          if ((typeof value.definition_id === 'string' && Number.isInteger(value.version)) || typeof value.resume === 'string') return value;
        } catch { /* Continue to another candidate, never evaluate text. */ }
        break;
      }
    }
  }
  return null;
}
