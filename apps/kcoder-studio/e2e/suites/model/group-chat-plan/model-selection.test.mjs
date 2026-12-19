import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { groupScenarioCredentialEnvironment, groupScenarioModelSelection, groupScenarioOutputLimit, groupScenarioProviderConfig } from './model-selection.mjs';

test('explicit output is set on the selected model and keeps thinking disabled', () => {
  const approved = { model: 'selected', providerConfig: { api_format: 'openai_chat_completions',
    models: { selected: { max_output_tokens: 256000, extra_body: { max_tokens: null } } } } };
  const config = groupScenarioProviderConfig(approved, 'http://localhost/v1', 8192);
  assert.equal(config.models.selected.max_output_tokens, 8192);
  assert.deepEqual(config.models.selected.extra_body, { chat_template_kwargs: { enable_thinking: false } });
  assert.equal(approved.providerConfig.models.selected.max_output_tokens, 256000);
  assert.throws(() => groupScenarioProviderConfig(approved, 'http://localhost/v1', -1));
});

test('explicit runs use the active model limit, provider fallback, or a requested boundary', () => {
  const approved = { model: 'active', providerConfig: { max_output_tokens: 8192, models: { active: { max_output_tokens: 32768 } } } };
  assert.equal(groupScenarioOutputLimit(approved), 32768);
  assert.equal(groupScenarioOutputLimit({ ...approved, model: 'other' }), 8192);
  assert.equal(groupScenarioOutputLimit(approved, '4096'), 4096);
  assert.throws(() => groupScenarioOutputLimit({ providerConfig: {} }));
  assert.throws(() => groupScenarioOutputLimit(approved, '0'));
});

test('configured group scenarios require one explicit approved profile and retain its identity', () => {
  const env = { KCODER_E2E_GROUP_PROVIDER: 'lan-Qwen', KCODER_E2E_GROUP_CONFIG_DIR: resolve('approved-profile') };
  assert.deepEqual(groupScenarioModelSelection(env), {
    kind: 'configured', provider: 'lan-Qwen', configDir: env.KCODER_E2E_GROUP_CONFIG_DIR,
  });
  for (const invalid of [
    { ...env, KCODER_E2E_GROUP_PROVIDER: '../other' },
    { ...env, KCODER_E2E_GROUP_CONFIG_DIR: 'relative-profile' },
    { KCODER_E2E_GROUP_PROVIDER: 'lan-Qwen' },
    { KCODER_E2E_GROUP_CONFIG_DIR: env.KCODER_E2E_GROUP_CONFIG_DIR },
    { ...env, KCODER_E2E_GROUP_PROBE_ENDPOINT: 'http://localhost:1234/v1' },
    { ...env, KCODER_E2E_GROUP_PROBE_MODEL: 'another-model' },
  ]) assert.throws(() => groupScenarioModelSelection(invalid), /UNMET_PREREQUISITE/);
});

test('keyless group scenarios remain explicit and cannot arise from an incomplete profile selection', () => {
  assert.throws(() => groupScenarioModelSelection({}), /explicit keyless/);
  assert.throws(() => groupScenarioModelSelection({ KCODER_E2E_GROUP_PROBE_MODEL: 'local-model' }), /explicit keyless/);
  assert.deepEqual(groupScenarioModelSelection({
    KCODER_E2E_GROUP_PROBE_ENDPOINT: 'http://localhost:1234/v1', KCODER_E2E_GROUP_PROBE_MODEL: 'local-model',
  }), { kind: 'keyless', provider: 'selfhosted-group-scenario', endpoint: 'http://localhost:1234/v1', model: 'local-model' });
});

test('scenario relay configuration preserves credentials, model and public options without mutating approval', () => {
  const approved = { provider: 'lan-Qwen', providerConfig: {
    api_format: 'openai_chat_completions', authentication: { mode: 'api_key' },
    credential_env: ['APPROVED_TEST_KEY'], endpoint: 'https://example.invalid/v1', default_model: 'qwen-27b',
    context_window_tokens: 262144, max_output_tokens: 16384,
    extra_body: { max_tokens: 8192, chat_template_kwargs: { enable_thinking: true } },
  } };
  const before = structuredClone(approved);
  const config = groupScenarioProviderConfig(approved, 'http://127.0.0.1:1234/v1');
  assert.deepEqual(approved, before);
  assert.deepEqual(config.authentication, before.providerConfig.authentication);
  assert.deepEqual(config.credential_env, ['APPROVED_TEST_KEY']);
  assert.equal(config.default_model, 'qwen-27b');
  assert.equal(config.context_window_tokens, 262144);
  assert.equal(config.endpoint, 'http://127.0.0.1:1234/v1');
  assert.deepEqual(config.extra_body, {
    max_tokens: null, max_completion_tokens: null, max_output_tokens: null,
    chat_template_kwargs: { enable_thinking: false },
  });
  assert.equal(groupScenarioProviderConfig({ providerConfig: {
    ...before.providerConfig, authentication: undefined,
  } }, config.endpoint).authentication, undefined);
  assert.equal(groupScenarioProviderConfig({ providerConfig: {
    ...before.providerConfig, authentication: { mode: 'none' },
  } }, config.endpoint).authentication.mode, 'none');
  assert.throws(() => groupScenarioProviderConfig({ providerConfig: {
    ...before.providerConfig, api_format: 'anthropic_messages',
  } }, config.endpoint), /UNMET_PREREQUISITE/);
});

test('isolated model processes receive only available declared credential variables', () => {
  const env = { APPROVED_KEY: 'SYNTHETIC_APPROVED_VALUE', OTHER_SECRET: 'SYNTHETIC_UNRELATED_VALUE', EMPTY_KEY: ' ', 'INVALID-NAME': 'invalid' };
  const before = { ...env };
  assert.deepEqual(groupScenarioCredentialEnvironment({
    credentialEnv: ['APPROVED_KEY', 'EMPTY_KEY', 'MISSING_KEY', 'INVALID-NAME'],
  }, env), { APPROVED_KEY: 'SYNTHETIC_APPROVED_VALUE' });
  assert.deepEqual(env, before);
  assert.deepEqual(groupScenarioCredentialEnvironment({ credentialEnv: [] }, env), {});
});

test('Responses scenarios keep the approved transport and remove every wire output limit', () => {
  const approved = { providerConfig: {
    api_format: 'openai_responses', authentication: { mode: 'api_key' },
    credential_env: ['APPROVED_TEST_KEY'], default_model: 'qwen3.8-27b',
    endpoint: 'https://example.invalid/v1', max_output_tokens: 16384,
    extra_body: { max_output_tokens: 2048, max_completion_tokens: 1024,
      chat_template_kwargs: { enable_thinking: true } },
  } };
  const before = structuredClone(approved);
  const config = groupScenarioProviderConfig(approved, 'http://127.0.0.1:1234/v1');
  assert.deepEqual(approved, before);
  assert.equal(config.api_format, 'openai_responses');
  assert.deepEqual(config.authentication, before.providerConfig.authentication);
  assert.deepEqual(config.credential_env, ['APPROVED_TEST_KEY']);
  assert.equal(config.default_model, 'qwen3.8-27b');
  assert.deepEqual(config.extra_body, {
    max_tokens: null, max_completion_tokens: null, max_output_tokens: null,
    chat_template_kwargs: { enable_thinking: false },
  });
});

test('the isolated relay applies its wire settings to the selected model override', () => {
  const sibling = { extra_body: { max_tokens: 128 } };
  const approved = { model: 'selected', providerConfig: { api_format: 'openai_chat_completions',
    default_model: 'other', models: { selected: { extra_body: {}, context_window_tokens: 32768 }, other: sibling } } };
  const config = groupScenarioProviderConfig(approved, 'http://127.0.0.1:1234/v1');
  assert.deepEqual(config.models.selected.extra_body, config.extra_body);
  assert.equal(config.models.selected.context_window_tokens, 32768);
  assert.deepEqual(approved.providerConfig.models.selected.extra_body, {});
  assert.deepEqual(config.models.other, sibling);
});

test('unsupported public body overrides fail preflight instead of starting a Native meeting that rejects them', () => {
  for (const api_format of ['openai_chat_completions', 'openai_responses']) {
    for (const extra_body of [{ vendor_option: true }, { temperature: 0.2 },
      { chat_template_kwargs: { enable_thinking: true, other_option: 1 } },
      { chat_template_kwargs: { custom_template: 'not-allowed' } }]) {
      const approved = { providerConfig: { api_format, extra_body } };
      const before = structuredClone(approved);
      assert.throws(() => groupScenarioProviderConfig(approved, 'http://127.0.0.1:1234/v1'),
        /UNMET_PREREQUISITE:.*overrides/);
      assert.deepEqual(approved, before);
    }
  }
});
