import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import type { ProjectPlan, ProjectTask } from '@/kcoder/gateway/runtime/teamProjects'
import { createRandomUuid } from '@/lib/random-id'

// The create form references earlier rows. Preserve the original order when possible,
// and rebuild every dependency from fresh row identities before showing the preview.
export function copyProjectPlan(
  graph: TeamGraph,
  titleFor: (title: string) => string
): ProjectPlan | undefined {
  const tasks: ProjectTask[] = []
  const ids = new Map<string, string>()
  while (tasks.length < graph.nodes.length) {
    const node = graph.nodes.find(n => !ids.has(n.nodeId) && n.dependsOn.every(id => ids.has(id)))
    if (!node) return
    const id = createRandomUuid()
    ids.set(node.nodeId, id)
    tasks.push({
      id,
      title: node.title?.trim() ?? '',
      dependsOn: node.dependsOn.map(key => ids.get(key)!),
      ...(node.priority ? { priority: node.priority } : {}),
    })
  }
  const encoder = new TextEncoder()
  const available = 512 - encoder.encode(titleFor('')).length
  const prefix = new Uint8Array(Math.max(0, available))
  const { read } = encoder.encodeInto(graph.title.trim(), prefix)
  return { id: createRandomUuid(), title: titleFor(graph.title.trim().slice(0, read)), tasks }
}
