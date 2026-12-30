import type { WorkbenchMessage } from '@/types/workbench'
export interface WorkflowReference {
  id: string
  title: string
  version?: number
  runId?: string
  needsInput?: boolean
  activity?: string
  revision?: number
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
function output(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    if (value.length > 262144) return null
    try {
      return output(JSON.parse(value))
    } catch {
      return null
    }
  }
  if (!object(value)) return null
  if (Array.isArray(value.content)) {
    const text = value.content
      .filter(item => object(item) && item.type === 'text')
      .map(item => String((item as Record<string, unknown>).text ?? ''))
      .join('\n')
    return text.length <= 262144 ? output(text) : null
  }
  return value
}
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const versionNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
export function workflowReferences(messages: WorkbenchMessage[]): WorkflowReference[] {
  const refs = new Map<string, WorkflowReference>()
  const runs = new Map<string, WorkflowReference>()
  const put = (ref: WorkflowReference) => {
    const key = ref.id
    refs.delete(key)
    refs.set(key, ref)
    if (ref.runId) runs.set(ref.runId, ref)
  }
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.blocks ?? []) {
      if (block.type !== 'tool' || block.status !== 'done') continue
      // A deferred result carries the original tool's output, but its arguments
      // are nested one level inside the discovery envelope.
      const deferred = block.toolName === 'tool_execute'
      const name = deferred ? block.toolInput?.tool_name : block.toolName
      if (name !== 'Workflow' && name !== 'WorkflowDraft') continue
      const input = deferred ? block.toolInput?.arguments : (block.toolInput ?? {})
      if (!object(input)) continue
      const result = output(block.toolOutput)
      if (!result) continue
      if (name === 'WorkflowDraft') {
        // Browsing the library must not pin unrelated definitions above the composer.
        if (['list', 'read', 'export', 'validate'].includes(String(input.action))) continue
        const items = Array.isArray(result.items) ? result.items : [result]
        for (const item of items)
          if (object(item) && identifier(item.id) && typeof item.title === 'string') {
            put({
              id: item.id,
              title: item.title.slice(0, 200),
              ...(versionNumber(item.savedVersion) &&
              (item.status === 'saved' || input.action === 'list')
                ? { version: item.savedVersion }
                : {}),
              ...(typeof item.revision === 'number' ? { revision: item.revision } : {}),
            })
          }
      } else if (
        name === 'Workflow' &&
        identifier(input.definition_id) &&
        versionNumber(input.version)
      ) {
        const id = input.definition_id,
          version = input.version
        if (result.status === 'needs_input') put({ id, version, title: id, needsInput: true })
        else if (identifier(result.run_id))
          put({ id, version, title: id, runId: result.run_id, activity: block.id })
      } else if (name === 'Workflow' && identifier(input.resume) && identifier(result.run_id)) {
        const previous = runs.get(input.resume)
        if (result.run_id !== input.resume) continue
        if (identifier(result.definition_id) && versionNumber(result.version))
          put({
            id: result.definition_id,
            version: result.version,
            title:
              typeof result.title === 'string' ? result.title.slice(0, 200) : result.definition_id,
            runId: result.run_id,
            activity: block.id,
          })
        else if (previous && previous.runId === result.run_id)
          put({ ...previous, activity: block.id })
      }
    }
  }
  return [...refs.values()].slice(-6)
}
export function workflowReferenceKey(ref: WorkflowReference) {
  return `${ref.id}:${ref.version ?? 'draft'}:${ref.runId ?? ''}:${ref.activity ?? ''}`
}

/** Keep an open canvas attached to the latest execution of its pinned definition/version. */
export function refreshedWorkflowReference(
  requested: WorkflowReference,
  references: WorkflowReference[]
): WorkflowReference {
  return (
    references.find(
      ref => ref.id === requested.id && ref.version === requested.version && Boolean(ref.runId)
    ) ?? requested
  )
}
