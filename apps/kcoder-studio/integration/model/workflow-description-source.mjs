import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const historicalWorkflowDescriptionSource = 'e6bc92645:crates/kcoder_tools/src/workflow_draft.rs::WorkflowDraftTool::description';

export async function readHistoricalWorkflowDescription() {
  const fixture = new URL('./fixtures/workflow-draft-description-e6bc92645.txt', import.meta.url);
  const bytes = await readFile(fixture);
  const expectedSha256 = 'e2a0be2f3fd9fcf23df1db0a07c6b9caa7ccf1a162bb42bd2d40d7acafa83282';
  if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
    throw new Error('historical WorkflowDraft description identity changed');
  }
  return bytes.toString('utf8');
}

/** Decode the actual Rust description literal; never synthesize a historical prompt. */
export function extractWorkflowDescription(source) {
  const body = source.split('fn description(&self) -> String {')[1];
  if (!body) throw new Error('historical WorkflowDraft description method missing');
  const raw = body.match(/^\s*r#"([\s\S]*?)"#\s*\.into\(\)/);
  if (raw) return raw[1];
  const quoted = body.match(/^\s*("(?:\\[\s\S]|[^"\\])*")\s*\.into\(\)/);
  if (!quoted) throw new Error('unsupported historical Rust description literal; do not invent a replacement');
  const joined = quoted[1].replace(/\\\\|\\\r?\n[ \t\r\n]*/g, escape => escape === '\\\\' ? escape : '');
  return JSON.parse(joined);
}

/** Streaming usage is cumulative; Anthropic cached context is separate from input. */
export function contextInputUsage(rows, apiFormat) {
  if (!['anthropic_messages', 'openai_chat_completions', 'openai_responses'].includes(apiFormat)) throw new Error('unsupported actual usage semantics');
  return rows.reduce((total, row) => total + Math.max(0, ...row.usageEvents.map(usage => usage.input_tokens +
    (apiFormat === 'anthropic_messages' ? (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0) : 0))), 0);
}
