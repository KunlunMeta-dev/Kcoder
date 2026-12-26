import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';

/** Select either an approved Native profile or an explicitly keyless deployment. */
export function groupScenarioModelSelection(env) {
  const provider = env.KCODER_E2E_GROUP_PROVIDER;
  const configDir = env.KCODER_E2E_GROUP_CONFIG_DIR;
  const endpoint = env.KCODER_E2E_GROUP_PROBE_ENDPOINT;
  const model = env.KCODER_E2E_GROUP_PROBE_MODEL;
  if (provider !== undefined || configDir !== undefined) {
    assert.ok(typeof provider === 'string' && /^[A-Za-z0-9._-]+$/.test(provider),
      'UNMET_PREREQUISITE: an explicit approved group Provider ID is required');
    assert.ok(typeof configDir === 'string' && isAbsolute(configDir),
      'UNMET_PREREQUISITE: an absolute approved group configuration directory is required');
    assert.ok(endpoint === undefined && model === undefined,
      'UNMET_PREREQUISITE: approved profiles cannot be mixed with keyless endpoint/model overrides');
    return { kind: 'configured', provider, configDir };
  }
  assert.ok(endpoint && model, 'UNMET_PREREQUISITE: explicit keyless Chat endpoint and model required');
  return { kind: 'keyless', provider: 'selfhosted-group-scenario', endpoint, model };
}

/** Exercise the limit selected in Settings unless the run explicitly requests a boundary case. */
export function groupScenarioOutputLimit(approved, override) {
  const provider = approved.providerConfig;
  const model = approved.model ?? provider.default_model;
  const value = override === undefined
    ? provider.models?.[model]?.max_output_tokens ?? provider.max_output_tokens
    : Number(override);
  assert.ok(Number.isSafeInteger(value) && value > 0,
    'UNMET_PREREQUISITE: the explicit group run requires a configured positive output limit');
  return value;
}

/** Preserve the approved transport and authentication while observing real wire traffic. */
export function groupScenarioProviderConfig(approved, relayEndpoint, outputTokens) {
  assert.ok(['openai_chat_completions', 'openai_responses'].includes(approved.providerConfig.api_format),
    'UNMET_PREREQUISITE: the non-thinking group scenarios require a Chat-completions or Responses Provider');
  const model = approved.model ?? approved.providerConfig.default_model;
  const selected = approved.providerConfig.models?.[model];
  const effectiveBody = selected?.extra_body ?? approved.providerConfig.extra_body;
  const extraBody = {
    ...effectiveBody,
    max_tokens: null,
    max_completion_tokens: null,
    max_output_tokens: null,
    chat_template_kwargs: {
      ...effectiveBody?.chat_template_kwargs,
      enable_thinking: false,
    },
  };
  // Native owns admission; reject unsupported source options before starting an owned host.
  assert.ok(Object.entries(extraBody).every(([field, value]) =>
    ['max_tokens', 'max_completion_tokens', 'max_output_tokens'].includes(field)
      ? value === null
      : field === 'chat_template_kwargs' && Object.keys(value).length === 1 && value.enable_thinking === false),
  'UNMET_PREREQUISITE: Native group calls do not admit the approved Provider body overrides');
  const limits = {};
  if (outputTokens !== undefined) {
    assert.ok(Number.isSafeInteger(outputTokens) && outputTokens > 0);
    // Let Native serialize its negotiated limit using the selected API's own field.
    for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) delete extraBody[field];
    limits.max_output_tokens = outputTokens;
  }
  return {
    ...approved.providerConfig,
    ...limits,
    endpoint: relayEndpoint,
    extra_body: extraBody,
    ...(selected && { models: { ...approved.providerConfig.models, [model]: { ...selected, ...limits, extra_body: extraBody } } }),
  };
}

/** Forward only credential variables declared by the approved Native configuration. */
export function groupScenarioCredentialEnvironment(approved, env) {
  return Object.fromEntries(approved.credentialEnv
    .filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof env[name] === 'string' && env[name].trim())
    .map(name => [name, env[name]]));
}
