import { useTranslation } from '@/hooks/useTranslation'
import type { TeamGraph, TeamNode } from '@/kcoder/gateway/runtime/teamWork'

type Props = {
  before: Pick<TeamGraph, 'title' | 'nodes'>
  title: string
  nodes: TeamNode[]
  label: (node: TeamNode) => string
}

// Compare definitions only. A visual match does not authorize reusing a result.
export function DraftChanges({ before, title, nodes, label }: Props) {
  const { t } = useTranslation('taskWorkspace')
  const prior = new Map(before.nodes.map(node => [node.nodeId, node]))
  const next = new Map(nodes.map(node => [node.nodeId, node]))
  const changedInputs = new Set<string>()
  const changes: string[] = []
  const edges = (node: TeamNode, lookup: Map<string, TeamNode>) =>
    node.dependsOn.map(id => (lookup.has(id) ? label(lookup.get(id)!) : id)).join(', ') ||
    t('team.noDependencies')
  const priority = (node: TeamNode) => t('team.priorities.' + (node.priority ?? 'normal'))
  const expert = (node: TeamNode) =>
    node.expert
      ? t('team.pinned', { name: node.expert.id, version: node.expert.version })
      : t('team.changes.noExpert')
  if (before.title !== title) {
    changes.push(t('team.changes.title', { before: before.title, after: title }))
    nodes.forEach(node => changedInputs.add(node.nodeId))
  }
  for (const old of before.nodes) {
    if (!next.has(old.nodeId)) changes.push(t('team.changes.removed', { name: label(old) }))
  }
  for (const node of nodes) {
    const previous = prior.get(node.nodeId)
    const name = label(node)
    if (!previous) {
      changes.push(t('team.changes.added', { name, parents: edges(node, next) }))
      changedInputs.add(node.nodeId)
      continue
    }
    if (
      previous.title !== node.title ||
      previous.workId !== node.workId ||
      previous.sourceThreadId !== node.sourceThreadId
    ) {
      changes.push(t('team.changes.task', { before: label(previous), after: name }))
      changedInputs.add(node.nodeId)
    }
    if (
      previous.dependsOn.length !== node.dependsOn.length ||
      previous.dependsOn.some(id => !node.dependsOn.includes(id))
    ) {
      changes.push(
        t('team.changes.edges', { name, before: edges(previous, prior), after: edges(node, next) })
      )
      changedInputs.add(node.nodeId)
    }
    if (
      previous.expert?.id !== node.expert?.id ||
      previous.expert?.version !== node.expert?.version ||
      previous.expert?.definitionSha256 !== node.expert?.definitionSha256
    ) {
      changes.push(
        t('team.changes.expert', { name, before: expert(previous), after: expert(node) })
      )
      changedInputs.add(node.nodeId)
    }
    if ((previous.priority ?? 'normal') !== (node.priority ?? 'normal')) {
      changes.push(
        t('team.changes.priority', { name, before: priority(previous), after: priority(node) })
      )
    }
  }
  if (!changes.length) return null
  const affected = new Set(changedInputs)
  for (const id of affected) {
    for (const node of nodes) if (node.dependsOn.includes(id)) affected.add(node.nodeId)
  }
  const downstream = nodes.filter(
    node => affected.has(node.nodeId) && !changedInputs.has(node.nodeId)
  )
  return (
    <section
      data-testid="team-draft-changes"
      className="min-w-0 space-y-2 rounded-lg bg-surface px-4 py-3 text-sm [overflow-wrap:anywhere]"
    >
      <h3 className="font-medium">{t('team.changes.heading')}</h3>
      <ul className="list-disc space-y-1 pl-4 text-text-secondary">
        {changes.map((change, index) => (
          <li key={index}>{change}</li>
        ))}
      </ul>
      {downstream.length > 0 && (
        <p>{t('team.changes.downstream', { names: downstream.map(label).join(', ') })}</p>
      )}
    </section>
  )
}
