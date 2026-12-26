export const EXPERIENCE_SIGNAL_EVENT = 'kcoder:experience-signal'
export interface ExperienceSignal {
  name: string
  properties?: Record<string, unknown>
  deviceId?: string
  taskId?: string
  turnId?: string
  attemptId?: string
}

/** Instrumentation must never change task delivery or rendering. No free-form error messages. */
export function emitExperienceSignal(signal: ExperienceSignal) {
  try {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(EXPERIENCE_SIGNAL_EVENT, { detail: signal }))
  } catch { /* Observability cannot fail a business operation. */ }
}

export function reportExperienceRpc(method: string, value: unknown, durationMs: number) {
  try {
    if (/^(?:thread\/read|thread\/compact|turn\/|knowledge\/|workflow\/|cron\/|agent\/|plugin\/|runtime\.models|tools\/)/.test(method))
      emitExperienceSignal({ name: 'rpc.completed', properties: { method, durationMs, phase: 'client_observed' } })
    const result = value && typeof value === 'object' ? value as Record<string, unknown> : {}
    const feature = method.startsWith('knowledge/') ? 'wiki' : method.startsWith('workflow/') ? 'workflow'
      : method.startsWith('cron/') ? 'scheduler' : method.startsWith('plugin/') ? 'plugins' : method.startsWith('agent/') ? 'experts' : undefined
    if (feature && /\/(?:create|start|run|verify|save|import|export|update|delete|publish|add|bind|enable|disable|refresh|execute|resume|stop)$/.test(method))
      emitExperienceSignal({ name: 'feature.action', properties: { feature, action: method.split('/').at(-1),
        phase: 'rpc_result', ...(typeof result.ok === 'boolean' ? { success: result.ok } : {}) } })
    if (method === 'thread/compact') emitExperienceSignal({ name: 'context.compacted', properties: {
      durationMs, beforeTokens: result.beforeTokens, afterTokens: result.afterTokens, phase: 'explicit_rpc' } })
    const thread = result.thread && typeof result.thread === 'object' ? result.thread as Record<string, unknown> : result
    const usage = thread.usage && typeof thread.usage === 'object' ? thread.usage as Record<string, unknown> : null
    if (method.startsWith('thread/read') && usage) emitExperienceSignal({ name: 'context.usage', properties: {
      inputTokens: usage.inputTokens ?? usage.input_tokens, outputTokens: usage.outputTokens ?? usage.output_tokens,
      contextTokens: usage.contextTokens ?? usage.context_tokens, phase: 'runtime_snapshot' } })
  } catch { /* Optional diagnostics cannot reject an accepted RPC result. */ }
}
