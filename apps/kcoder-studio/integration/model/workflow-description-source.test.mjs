import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { extractWorkflowDescription, readHistoricalWorkflowDescription } from './workflow-description-source.mjs';
test('the historical WorkflowDraft description retains its exact bytes without Git history', async () => {
  const description = await readHistoricalWorkflowDescription();
  assert.equal([...description].length, 13831);
  assert.equal(Buffer.byteLength(description), 13839);
  assert.ok(description.includes('expected_revision'));
});

test('the current WorkflowDraft description can be read from this source snapshot', async () => {
  const source = await readFile(new URL('../../../../crates/kcoder_tools/src/workflow_draft.rs', import.meta.url), 'utf8');
  const description = extractWorkflowDescription(source);
  assert.match(description, /expected_revision/);
  assert.match(description, /published versions/);
});

test('quoted and raw WorkflowDraft descriptions keep their exact escapes and Unicode', () => {
  const quoted = String.raw`fn description(&self) -> String { "line 1\n\"example\"\\revision — 工作流".into() }`;
  const raw = String.raw`fn description(&self) -> String { r#"line 1\n"example"\\revision — 工作流"#.into() }`;
  assert.equal(extractWorkflowDescription(quoted), 'line 1\n"example"\\revision — 工作流');
  assert.equal(extractWorkflowDescription(raw), String.raw`line 1\n"example"\\revision — 工作流`);
});
test('unsupported literal cannot silently become invented old description', () => {
  assert.throws(() => extractWorkflowDescription('fn description(&self) -> String { load_prompt() }'));
});

test('continued Rust strings discard indentation and preserve literal backslashes', () => {
  const source = String.raw`fn description(&self) -> String { "one \
    two\\n \
    three".into() }`.replaceAll('\n', '\r\n');
  assert.equal(extractWorkflowDescription(source), String.raw`one two\n three`);
});

test('actual Anthropic cache fields count toward context while OpenAI input already includes cache', async () => {
  const { contextInputUsage } = await import('./workflow-description-source.mjs');
  assert.equal(contextInputUsage([{ usageEvents: [{ input_tokens: 0 }, { input_tokens: 249, cache_read_input_tokens: 7808 }] }], 'anthropic_messages'), 8057);
  assert.equal(contextInputUsage([{ usageEvents: [{ input_tokens: 8057, cache_read_input_tokens: 7808 }] }], 'openai_chat_completions'), 8057);
  assert.throws(() => contextInputUsage([], 'unknown_format'));
});
