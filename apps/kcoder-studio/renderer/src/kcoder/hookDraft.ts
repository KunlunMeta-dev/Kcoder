import { jsonLanguage } from '@codemirror/lang-json'

// Match HookEvent::parse aliases and the user-editable subset of hook_configuration::validate.
// The target remains authoritative for configuration, revisions and executable semantics.
const eventNames = new Set(
  [
    'SessionStart',
    'SessionEnd',
    'Setup',
    'UserPromptSubmit',
    'Stop',
    'StopFailure',
    'PreToolUse',
    'PostToolUse',
    'PostToolUseFailure',
    'PermissionRequest',
    'PermissionDenied',
    'SandboxEscalationAttempt',
    'SandboxEscalated',
    'SubagentStart',
    'SubagentStop',
    'PreCompact',
    'PostCompact',
    'TeammateIdle',
    'TaskCreated',
    'TaskCompleted',
    'Elicitation',
    'ElicitationResult',
    'Notification',
    'ConfigChange',
    'CwdChanged',
    'FileChanged',
    'InstructionsLoaded',
    'WorktreeCreate',
    'WorktreeRemove',
  ].map(event => event.toLowerCase())
)

const actionFields = new Map([
  ['command', ['command', 'shell', 'if', 'async_hook']],
  ['prompt', ['prompt', 'model']],
  ['agent', ['instructions', 'model', 'max_turns']],
  ['http', ['url', 'method', 'headers']],
])

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function actionValid(action: Record<string, unknown>) {
  const fields = typeof action.type === 'string' && actionFields.get(action.type)
  if (!fields || Object.keys(action).some(key => !['type', 'timeout', ...fields].includes(key)))
    return false
  const value = action[fields[0]]
  if (typeof value !== 'string' || !value.trim()) return false
  if (
    action.timeout !== undefined &&
    (!Number.isSafeInteger(action.timeout) || Number(action.timeout) < 0)
  )
    return false
  if (
    action.max_turns !== undefined &&
    (!Number.isSafeInteger(action.max_turns) || Number(action.max_turns) < 1)
  )
    return false
  if (action.model != null && typeof action.model !== 'string') return false
  if (action.type === 'command') {
    const shell = action.shell === undefined ? 'bash' : action.shell
    if (typeof shell !== 'string' || !shell.trim() || shell.includes('\0') || value.includes('\0'))
      return false
    if (action.if != null && typeof action.if !== 'string') return false
    if (action.async_hook !== undefined && typeof action.async_hook !== 'boolean') return false
  }
  if (action.type === 'http') {
    try {
      if (!['http:', 'https:'].includes(new URL(value).protocol)) return false
    } catch {
      return false
    }
    const token = /^[!#$%&'*+.^_`|~a-z0-9-]+$/i
    if (
      action.method !== undefined &&
      (typeof action.method !== 'string' || !token.test(action.method))
    )
      return false
    if (
      action.headers !== undefined &&
      (!object(action.headers) ||
        Object.entries(action.headers).some(
          ([key, entry]) => !token.test(key) || typeof entry !== 'string' || /[\r\n\0]/.test(entry)
        ))
    )
      return false
  }
  return true
}

type Draft =
  | { hooks: Record<string, unknown>; error?: undefined }
  | { error: string; params?: Record<string, number> }

export function validateHookDraft(draft: string): Draft {
  if (new TextEncoder().encode(draft).byteLength > 256 * 1024) return { error: 'tooLarge' }
  let hooks: unknown
  try {
    hooks = JSON.parse(draft)
  } catch {
    // The parser supplies offsets even when JSON.parse omits them. Never echo its input excerpt.
    let offset = draft.length
    jsonLanguage.parser.parse(draft).iterate({
      enter(node) {
        if (node.type.isError) offset = Math.min(offset, node.from)
        return node.from <= offset
      },
    })
    const lines = draft.slice(0, offset).split(/\r\n?|\n/)
    return {
      error: 'syntax',
      params: { line: lines.length, column: lines[lines.length - 1].length + 1 },
    }
  }
  if (!object(hooks)) return { error: 'shape' }
  let actionCount = 0
  for (const [event, rules] of Object.entries(hooks)) {
    if (!eventNames.has(event.replace(/[_\s-]/g, '').toLowerCase()))
      return { error: 'unknownEvent' }
    if (!Array.isArray(rules)) return { error: 'shape' }
    for (const rule of rules) {
      if (!object(rule)) return { error: 'shape' }
      if ('source' in rule) return { error: 'managed' }
      if (
        Object.keys(rule).some(key => key !== 'matcher' && key !== 'hooks') ||
        (rule.matcher != null && typeof rule.matcher !== 'string') ||
        !Array.isArray(rule.hooks)
      )
        return { error: 'shape' }
      actionCount += rule.hooks.length
      if (actionCount > 512) return { error: 'tooMany' }
      for (const action of rule.hooks) {
        if (object(action) && 'source' in action) return { error: 'managed' }
        if (!object(action) || !actionValid(action)) return { error: 'badAction' }
      }
    }
  }
  return { hooks }
}
