import { sha256 } from '@noble/hashes/sha2.js'
import type { TeamGraph, TeamNode } from '@/kcoder/gateway/runtime/teamWork'

const kinds = ['bug', 'resolved', 'missing', 'private', 'idea'] as const
type Kind = (typeof kinds)[number]
export type FeedbackRow = { id: string; issue: string; kind: Kind; title: string }
export type FeedbackGroup = { issue: string; kind: Kind; reports: FeedbackRow[] }

export function sampleRows(title: (i: number) => string): FeedbackRow[] {
  const category: Kind[] = ['bug', 'bug', 'bug', 'bug', 'resolved', 'missing', 'private', 'idea']
  return ['login', 'login', 'save', 'save', 'menu', 'steps', 'sensitive', 'keyboard'].map(
    (issue, i) => ({
      id: 'F0' + (i + 1),
      issue,
      title: title(i),
      kind: category[i],
    })
  )
}

const code = (v: unknown): v is string =>
  typeof v === 'string' && !Object.hasOwn(Object.prototype, v) && /^[a-zA-Z0-9_-]{1,48}$/.test(v)
export function feedbackGroups(rows: unknown): FeedbackGroup[] {
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw Error('size')
  const ids = new Set<string>(),
    groups = new Map<string, FeedbackGroup>()
  for (const raw of rows) {
    if (
      !code(raw?.id) ||
      !code(raw?.issue) ||
      ids.has(raw.id) ||
      !kinds.includes(raw.kind) ||
      typeof raw.title !== 'string' ||
      !raw.title.trim() ||
      raw.title.length > 200 ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(raw.title)
    )
      throw Error('row')
    ids.add(raw.id)
    const kind: Kind = /(?:@|\d{7}|bearer\s|secret\s*=)/i.test(
      [raw.title, raw.issue, raw.id].join(' ')
    )
      ? 'private'
      : raw.kind
    const item: FeedbackRow = {
      id: raw.id,
      issue: raw.issue,
      kind,
      title: kind === 'private' ? '' : raw.title,
    }
    const key = kind === 'private' ? 'private:' + item.id : item.issue
    const group: FeedbackGroup = groups.get(key) ?? { issue: key, kind, reports: [] }
    if (group.kind !== kind) group.kind = 'missing'
    group.reports.push(item)
    groups.set(key, group)
  }
  return [...groups.values()]
}

export function followupId(graph: TeamGraph, item: FeedbackGroup) {
  const key = JSON.stringify([graph.graphId, item.issue])
  return (
    'feedback-' +
    Array.from(sha256(new TextEncoder().encode(key)), n => n.toString(16).padStart(2, '0')).join('')
  )
}

export function followup(
  graph: TeamGraph,
  item: FeedbackGroup,
  implement: TeamNode,
  review: TeamNode
) {
  if (
    item.kind !== 'bug' ||
    implement.workId === review.workId ||
    implement.sourceThreadId === review.sourceThreadId ||
    ![implement, review].every(n => graph.nodes.includes(n) && n.scopeRef !== 'prepare')
  )
    throw Error('bindings')
  const requestId = followupId(graph, item)
  const node = (source: TeamNode, nodeId: string, dependsOn: string[]) => ({
    ...source,
    nodeId,
    dependsOn,
  })
  return {
    requestId,
    title:
      '[' +
      item.issue +
      '] ' +
      item.reports
        .map(r => r.id)
        .sort()
        .join(', ')
        .slice(0, 360),
    nodes: [node(implement, 'implement', []), node(review, 'review', ['implement'])],
  }
}
