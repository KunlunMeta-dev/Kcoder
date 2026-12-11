export const DEFAULT_PROVIDER_CONTEXT_WINDOW_TOKENS = 262_144;
export const DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS = 32_768;

export const DEFAULT_PROVIDER_MODEL_CAPABILITIES = {
  text: true,
  tools: true,
  vision: true,
  reasoning: true,
  structured_output: true,
} as const;
