import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runE2E, requireExecutable } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { writeNativeFixtureSettings } from '../../harness/native-fixture-settings.mjs';
import { realModelPreflight } from '../../harness/real-model.mjs';

await runE2E(import.meta.url, {
  testId: 'group-keyless-model-nonthinking-preflight',
  tier: 'manual-live', modelPolicy: 'real-model-required',
}, async context => {
  assert.equal(process.env.KCODER_E2E_REAL_MODEL, '1', 'explicit live-model consent required');
  const endpoint = process.env.KCODER_E2E_GROUP_PROBE_ENDPOINT;
  const model = process.env.KCODER_E2E_GROUP_PROBE_MODEL;
  assert.ok(endpoint && model, 'explicit keyless Chat endpoint and model required');
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'explicit Native configuration loader');
  const binarySha256 = createHash('sha256').update(await readFile(binary)).digest('hex');
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  const profile = context.pathInState('profile');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await writeFile(resolve(profile, '.env'), '# Owned keyless model preflight.\n', { flag: 'wx', mode: 0o600 });
  const provider = 'selfhosted-group-probe';
  await writeNativeFixtureSettings(context, 'profile/settings.json', {
    active_provider: provider, max_retries: 0,
    providers: { [provider]: { api_format: 'openai_chat_completions',
      authentication: { mode: 'none' }, endpoint, default_model: model,
      context_window_tokens: 262144, output_headroom_tokens: 16384, max_output_tokens: 16384,
      capabilities: { text: true, tools: true, vision: false, reasoning: false, structured_output: false },
      discover_models: false, no_proxy: true } },
  }, { binary, workspace });
  const approved = await realModelPreflight(provider, { cwd: workspace,
    env: context.isolatedEnvironment({ KCODER_E2E_REAL_MODEL: '1', KCODER_E2E_KCODER_BIN: binary,
      KCODER_CONFIG_DIR: profile, KCODER_E2E_ALLOW_INSECURE_REMOTE: process.env.KCODER_E2E_ALLOW_INSECURE_REMOTE }) });
  assert.equal(approved.providerConfig.authentication.mode, 'none');
  const body = { model: approved.model, stream: false,
    chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: 'system', content: 'You are a careful assistant.' },
      { role: 'user', content: 'Call ping with value nonthinking-ok. This is an isolated tool-format probe. Perform no other action.' }],
    tools: [{ type: 'function', function: { name: 'ping', description: 'Return the probe value',
      parameters: { type: 'object', properties: { value: { type: 'string' } },
        required: ['value'], additionalProperties: false } } }],
  };
  const payload = JSON.stringify(body);
  const outputLimitFields = ['max_tokens', 'max_completion_tokens', 'max_output_tokens']
    .filter(field => Object.hasOwn(JSON.parse(payload), field));
  assert.deepEqual(outputLimitFields, []);
  const cancel = new AbortController();
  context.addCleanup('cancel keyless model preflight', () => cancel.abort());
  const started = Date.now();
  const response = await fetch(`${approved.providerConfig.endpoint.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: payload,
    signal: AbortSignal.any([cancel.signal, context.abortSignal, AbortSignal.timeout(60000)]),
  });
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) { cancel.abort(); throw new Error('Model preflight response exceeds its memory bound'); }
    chunks.push(chunk);
  }
  let answer;
  try { answer = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Model preflight returned invalid JSON'); }
  const choice = answer.choices?.[0], message = choice?.message;
  const result = { status: response.status, elapsedMs: Date.now() - started,
    model: approved.model, binarySha256, requestedThinkingDisabled: true, outputLimitFields,
    finishReason: choice?.finish_reason, reasoningCharacters: (message?.reasoning_content ?? '').length,
    tools: message?.tool_calls?.map(tool => tool.function?.name) ?? [],
    nativeGroupPipeline: false, limitation: 'Provider readiness only; group flow and four-scene quality remain separate checks.' };
  await context.writeArtifactJson('probe.json', result);
  assert.equal(response.status, 200);
  assert.equal(result.reasoningCharacters, 0);
  assert.equal(result.finishReason, 'tool_calls');
  assert.equal(message.tool_calls.length, 1);
  assert.equal(message.tool_calls[0].function.name, 'ping');
  assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { value: 'nonthinking-ok' });
  return result;
});
