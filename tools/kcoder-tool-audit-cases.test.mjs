import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { modelToolName } from '../apps/kcoder-studio/e2e/harness/model-tool-names.mjs';
import { auditCases, nativeAuditCases } from './kcoder-tool-audit-cases.mjs';

const fixture = { workspace: '/owned/workspace', root: '/owned', gitAvailable: false };

test('controlled provider fixtures match the native built-in spelling table', async () => {
  const source = await readFile(new URL('../crates/kcoder_types/src/model_tool_names.rs', import.meta.url), 'utf8');
  const table = source.match(/const NAMES:[^=]+?=\s*&\[([\s\S]+?)\];/);
  assert.ok(table, 'Missing native tool name table');
  const entries = [...table[1].matchAll(/\("([^"]+)",\s*"([^"]+)"\)/g)];
  assert.ok(entries.length > 0);
  for (const [, registered, exposed] of entries) assert.equal(modelToolName(registered), exposed);
});

test('the latency audit schedules both Agent routes and uses advertised names for built-ins', () => {
  const names = ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob', 'Skill', 'CronList', 'Agent'];
  const catalog = [...names, 'CronCreate', 'CronDelete'].map(name => ({ function: { name } }));
  const { plan, blocked } = auditCases({ ...fixture, catalog, repeats: 1 });
  assert.deepEqual(new Set(plan.map(entry => entry.rawName)), new Set(names));
  assert.deepEqual(blocked.map(entry => entry.name), ['CronCreate', 'CronDelete']);
  const agents = plan.filter(entry => entry.rawName === 'Agent');
  assert.deepEqual(agents.map(entry => entry.category), ['audit:spawn_agent', 'audit:explore_agent']);
  assert.deepEqual(agents.map(entry => entry.rawInput.subagent_type), [undefined, 'explore']);
  assert.ok(agents.every(entry => entry.rawInput.prompt && entry.rawInput.description));
});

test('the native audit preserves registered IDs, MCP names and the tool_execute envelope', () => {
  const mcpToolName = 'mcp__owned__read';
  const { cases } = nativeAuditCases({ ...fixture, mcpToolName });
  const probes = new Map(cases.map(([name, input]) => [name, input]));
  assert.equal(modelToolName('tool_search'), 'ToolSearch');
  assert.equal(modelToolName('tool_execute'), 'ToolExecute');
  assert.equal(probes.get('tool_search').query, mcpToolName);
  assert.equal(probes.get('tool_execute').tool_name, mcpToolName);
  assert.equal(probes.get('explore_agent').subagent_type, 'explore');
  assert.equal(probes.get('SendMessage')({ spawn_agent: { agent_id: 'owned' } }).agent_id, 'owned');
  assert.equal(probes.get('cron_delete')({ cron_create: { id: 'owned' } }).id, 'owned');
  for (const name of [mcpToolName, 'plugin:read', 'read_file', 'READ', 'constructor'])
    assert.equal(modelToolName(name), name);
});
