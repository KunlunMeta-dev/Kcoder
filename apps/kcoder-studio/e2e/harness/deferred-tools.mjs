import assert from 'node:assert/strict';
import { modelToolName } from './model-tool-names.mjs';

export const deferredBuiltins = [
  'Workflow', 'WorkflowDraft', 'Config', 'ContextHistory', 'WebBrowser',
  'remember', 'memory_search', 'memory_get', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate',
];
export const deferredModelTools = deferredBuiltins.map(modelToolName);

export function discoveredToolMatches(content) {
  if (typeof content !== 'string') return [];
  let text = content;
  try {
    const wrapped = JSON.parse(content);
    if (typeof wrapped?.text === 'string') text = wrapped.text;
  } catch { /* Plain Markdown is the default receipt format. */ }
  const block = text.match(/```json\s*([\s\S]*?)\s*```/);
  if (!block) return [];
  const tools = JSON.parse(block[1]).tools;
  return Array.isArray(tools) ? tools : [];
}

// The initial RPC catalog uses registered names.
export function assertDefaultToolDiscovery(names) {
  for (const name of deferredBuiltins)
    assert.ok(!names.includes(name), `${name} must be discovered on demand`);
  for (const name of ['tool_search', 'tool_execute'])
    assert.ok(names.includes(name), `Missing discovery route: ${name}`);
  assert.ok(!names.includes('ToolSearch') && !names.includes('ToolExecute'), 'Provider name leaked into the RPC catalog');
}

// Provider requests retain the initial prefix and append discovered built-ins.
export function assertModelToolDiscovery(names, loaded = []) {
  for (const name of ['ToolSearch', 'ToolExecute'])
    assert.ok(names.includes(name), `Missing discovery route: ${name}`);
  assert.ok(names.every(name => modelToolName(name) === name), 'Registered alias in provider request');
  assert.equal(new Set(names).size, names.length, 'Duplicate provider definition');
  const prefixLength = names.length - loaded.length;
  for (const name of names.slice(0, prefixLength))
    assert.ok(!deferredModelTools.includes(name), `${name} must be discovered on demand`);
  assert.deepEqual(names.slice(prefixLength), loaded, 'Expected only discovered built-ins after the original prefix');
}
