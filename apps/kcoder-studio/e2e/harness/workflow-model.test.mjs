import assert from 'node:assert/strict';
import test from 'node:test';
import { nextWorkflowCall, startWorkflowModelFixture } from './workflow-model.mjs';
import { assertWorkflowCatalog } from './workflow-tools.mjs';
import { createFixedWorkflowModel } from './fixed-workflow-model.mjs';

const tools = ['ToolSearch', 'ToolExecute', 'TaskOutput'].map(name => ({ type: 'function', function: { name } }));
const loaded = [...tools, { type: 'function', function: { name: 'Workflow' } }];
const offered = messages => messages.some(message => message.content === receipt.content) ? loaded : tools;
const saved = { definition_id: 'owned-workflow', version: 3, args: { rows: [{ count: 0 }], keep: true } };
const prompt = { role: 'user', content: 'Run saved workflow ' + JSON.stringify(saved) };
const discovered = { role: 'user', content: '# Discovered tools\n<!--kcoder:tool-discovery-v2-->\n\n## `Workflow`\n\nCall `tool_execute` with this exact `tool_name`.' };
const receipt = { role: 'tool', content: '## Tool discovery receipt\n\n```json\n{"tools":[{"name":"Workflow","availability":"discovered","call_via":"direct"}]}\n```' };

test('fixed workflow allows two cold lookups, three executions and one matching follow-up per original run', () => {
  const { trace, observedRuns, respond } = createFixedWorkflowModel();
  let messages = [], requestNumber = 0;
  const next = () => {
    const response = respond({ body: { messages, tools: offered(messages) }, requestNumber: ++requestNumber }, saved.definition_id);
    messages.push({ role: 'assistant', ...response[0].delta });
    return response[0].delta;
  };
  for (const [stage, marker] of [[1, 'ONE'], [2, 'TWO'], [3, 'THREE']]) {
    if (stage === 3) messages = [];
    messages.push({ role: 'user', content: 'FIXED_WORKFLOW_READONLY_' + marker });
    if (stage !== 2) {
      const lookup = next().tool_calls[0];
      assert.equal(lookup.function.name, 'ToolSearch');
      messages.push({ ...receipt, tool_call_id: lookup.id });
    }
    const execute = next().tool_calls[0];
    assert.equal(execute.function.name, 'Workflow');
    assert.equal(JSON.parse(execute.function.arguments).version, stage);
    const run = { definition_id: saved.definition_id, version: stage, run_id: `owned-${stage}` };
    messages.push({ role: 'tool', tool_call_id: execute.id, content: JSON.stringify(run) });
    assert.equal(next().content, `FIXED_WORKFLOW_${stage}_ACCEPTED`);
    assert.equal(observedRuns.get(stage), run.run_id);
    const status = stage === 3 ? 'failed' : 'completed';
    messages.push({ role: 'user', content: `<workflow_notification id="${run.run_id}" run_id="activity" status="${status}"/>` });
    if (stage === 2) messages.push({ role: 'user', content: '[system] All tracked background work has finished.' });
    assert.equal(next().content, `FIXED_WORKFLOW_${stage}_${status.toUpperCase()}`);
  }
  assert.deepEqual(trace.map(item => item.action), [
    'ToolSearch', 'Workflow', 'receipt', 'notification',
    'Workflow', 'receipt', 'notification',
    'ToolSearch', 'Workflow', 'receipt', 'notification',
  ]);
  assert.throws(next, /Bounded deterministic workflow protocol/);
});

test('fixed workflow refuses duplicate launches, unbound follow-ups and duplicate notifications within its budget', () => {
  const { respond } = createFixedWorkflowModel();
  const messages = [{ role: 'user', content: 'FIXED_WORKFLOW_READONLY_ONE' }];
  let requestNumber = 0;
  const next = () => respond({ body: { messages, tools: offered(messages) }, requestNumber: ++requestNumber }, saved.definition_id);
  next();
  messages.push(receipt);
  const execute = next()[0].delta.tool_calls[0];
  assert.throws(next, /Unexpected fixed workflow request/);
  messages.push({ role: 'tool', tool_call_id: execute.id,
    content: JSON.stringify({ run_id: 'owned-1', definition_id: saved.definition_id, version: 1 }) });
  next();
  assert.throws(next, /terminal notification/);
  messages.push({ role: 'user', content: '<workflow_notification id="other" status="completed"/>' });
  assert.throws(next, /terminal notification/);
  messages.push({ role: 'user', content: '<workflow_notification id="owned-1" status="failed"/>' });
  assert.throws(next, /terminal notification/);
  messages.push({ role: 'user', content: '<workflow_notification id="owned-1" status="completed"/>' });
  next();
  assert.throws(next, /Unexpected fixed workflow request/);
});

test('ordinary workflow turns look up the definition, execute once and follow the original run', async t => {
  const fixture = await startWorkflowModelFixture({ registerPort() {}, addCleanup(_label, action) { t.after(action); } });
  const messages = [prompt];
  const request = async () => {
    const response = await fetch(`${fixture.baseUrl}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages, tools: offered(messages) }), signal: AbortSignal.timeout(5000),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const delta = JSON.parse(body.split('\n')[0].slice(6)).choices[0].delta;
    messages.push({ role: 'assistant', ...delta });
    const call = delta.tool_calls?.[0];
    return call ? { id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) } : delta.content;
  };
  const search = await request();
  assert.equal(search.name, 'ToolSearch');
  assert.deepEqual(search.input, { query: 'Workflow', limit: 1 });
  messages.push({ ...receipt, tool_call_id: search.id });
  const execute = await request();
  assert.equal(execute.name, 'Workflow');
  assert.deepEqual(execute.input, saved);
  messages.push({ role: 'tool', tool_call_id: execute.id, content: '{"run_id":"owned-run","status":"running"}' });
  const wait = await request();
  assert.equal(wait.name, 'TaskOutput');
  assert.equal(wait.input.task_id, 'owned-run');
  messages.push({ role: 'tool', tool_call_id: wait.id, content: '{"task":{"status":"completed"}}' });
  assert.equal(await request(), 'WORKFLOW_REUSE_DONE');
  const resume = { resume: 'owned-run', args: { retry: true } };
  messages.push({ role: 'user', content: 'Resume ' + JSON.stringify(resume) });
  const next = await request();
  assert.equal(next.name, 'Workflow');
  assert.deepEqual(next.input, resume);
});

test('workflow fixture refuses a partial discovery or an ordinary request with a direct on-demand tool', () => {
  assert.throws(() => nextWorkflowCall({ tools, messages: [prompt, receipt] }, saved), /after the original prefix/);
  assert.throws(() => nextWorkflowCall({ tools: loaded, messages: [prompt, receipt, discovered] }, saved), /Duplicate Workflow/);
  const invalid = { ...receipt, content: receipt.content.replace('direct', 'ToolExecute') };
  assert.throws(() => nextWorkflowCall({ tools: loaded, messages: [prompt, invalid] }, saved), /direct Workflow discovery receipt/);
  const wrapped = { ...receipt, content: JSON.stringify({ text: receipt.content }) };
  assert.equal(nextWorkflowCall({ tools: loaded, messages: [prompt, wrapped] }, saved).name, 'Workflow');
  for (const name of ['Workflow', 'WorkflowDraft', 'Config', 'ContextHistory', 'WebBrowser', 'MemorySearch', 'TaskList'])
    assert.throws(() => nextWorkflowCall({ tools: [...tools, { name }], messages: [prompt] }, saved), /must be discovered/);
  assert.throws(() => nextWorkflowCall({ tools: [{ name: 'tool_search' }, ...tools.slice(1)], messages: [prompt] }, saved), /ToolSearch/);
});

test('the original thread catalog distinguishes ordinary Full and dedicated authoring', async () => {
  const rpc = { async request(method, { threadId }) {
    assert.equal(method, 'tools/catalog');
    return { truncated: false, tools: threadId === 'draft' ? [{ name: 'WorkflowDraft' }] : [{ name: 'tool_search' }, { name: 'tool_execute' }] };
  } };
  await assertWorkflowCatalog(rpc, 'draft', 'workflow_draft');
  await assertWorkflowCatalog(rpc, 'ordinary', 'default');
  await assert.rejects(assertWorkflowCatalog(rpc, 'draft', 'default'));
  await assert.rejects(assertWorkflowCatalog(rpc, 'ordinary', 'workflow_draft'));
});

test('workflow fixture gates the second mutation and rejects execution tools during generation', async () => {
  const cleanup = [];
  const fixture = await startWorkflowModelFixture({ registerPort() {}, addCleanup(_label, action) { cleanup.push(action); } });
  const user = { role: 'user', content: 'Use WorkflowDraft to build draft "fixture-id". Read its current revision first.' };
  const post = (messages, names = ['WorkflowDraft']) => fetch(`${fixture.baseUrl}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages, tools: names.map(name => ({ type: 'function', function: { name } })) }),
    signal: AbortSignal.timeout(5000),
  });
  try {
    const initial = await post([user]);
    assert.match(await initial.text(), /WorkflowDraft/);
    const first = await post([user, { role: 'tool', content: JSON.stringify({ revision: 1, nodes: [] }) }]);
    assert.match(await first.text(), /upsert_node/);
    let completed = false;
    const waiting = post([user, { role: 'tool', content: JSON.stringify({ revision: 2, nodes: [{ id: 'A' }] }) }]).then(async response => { completed = true; return response.text(); });
    await fixture.firstNode;
    assert.equal(completed, false);
    fixture.releaseSecondNode();
    const second = await waiting;
    assert.match(second, /dependsOn/);
    const invalid = await post([user], ['WorkflowDraft', 'bash']);
    assert.equal(invalid.status, 500);
    await invalid.text();
    assert.equal(fixture.observations.at(-1).message, 'Generation exposed execution tools');
  } finally { for (const action of cleanup.reverse()) await action(); }
});
