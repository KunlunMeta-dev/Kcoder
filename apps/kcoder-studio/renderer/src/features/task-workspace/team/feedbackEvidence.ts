import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { feedbackSourcePath } from '../../../../../shared/teamFeedback.mjs'
import type { TeamGraph, TeamReply } from '@/kcoder/gateway/runtime/teamWork'
import { feedbackGroups, followup, type FeedbackGroup } from './feedback'

export type Evidence = { name: string; lines: string[]; digest: string }
export type Link = { graph: TeamGraph; view: NonNullable<TeamReply['feedback']> }
export type Level = 'P0' | 'P1' | 'P2' | 'P3'
export const grades: Level[] = ['P0', 'P1', 'P2', 'P3']
export type Selection = {
  grade: Level | ''
  implement: string
  review: string
  path: string
  line: string
  file?: Evidence
}
export const emptySelection: Selection = {
  grade: '',
  implement: '',
  review: '',
  path: '',
  line: '1',
}

async function bytes(file: File, limit: number) {
  if (file.size <= 0 || file.size > limit) throw Error('FEEDBACK_FILE_SIZE')
  const data = new Uint8Array(await file.arrayBuffer())
  if (data.byteLength !== file.size) throw Error('FEEDBACK_FILE_SIZE')
  return data
}
const decode = (data: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(data)
export async function importReports(file: File) {
  if (!/\.json$/i.test(file.name)) throw Error('FEEDBACK_FILE')
  const rows = JSON.parse(decode(await bytes(file, 65536)))
  if (!Array.isArray(rows) || rows.some(row => !row || Object.keys(row).length !== 4))
    throw Error('FEEDBACK_FORMAT')
  return feedbackGroups(rows)
}
export async function sourceSelection(file: File): Promise<Evidence> {
  if (!feedbackSourcePath(file.name) || file.name.includes('/')) throw Error('FEEDBACK_FILE_NAME')
  const data = await bytes(file, 262144)
  const content = decode(data)
  if (!content.trim() || content.includes('\0') || /\p{Bidi_Control}/u.test(content))
    throw Error('FEEDBACK_FILE_CONTENT')
  const lines = content.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return { name: file.name, lines, digest: bytesToHex(sha256(data)) }
}

export async function readSignature(file: File) {
  const data = await bytes(file, 64)
  if (data.length !== 64 || !file.name.endsWith('.sig')) throw Error('FEEDBACK_SIGNATURE')
  return bytesToHex(data)
}

export function feedbackFingerprint(group: FeedbackGroup) {
  if (group.kind !== 'bug' || !group.reports.length) throw Error('FEEDBACK_NOT_VERIFIABLE')
  const rows = group.reports
    .map(r => [r.id, r.issue, r.kind, r.title])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(rows))))
}

export function matchesIssue(link: Link, graph: TeamGraph, item: FeedbackGroup) {
  const a = link.view.record.assignment
  return (
    a.parentId === graph.graphId &&
    a.spec.issue === item.issue &&
    item.kind === 'bug' &&
    a.spec.sourceDigest === feedbackFingerprint(item) &&
    JSON.stringify(a.spec.sources) === JSON.stringify(item.reports.map(row => row.id).sort())
  )
}

export function feedbackAssignment(graph: TeamGraph, item: FeedbackGroup, s: Selection) {
  const implement = graph.nodes.find(n => n.nodeId === s.implement)
  const review = graph.nodes.find(n => n.nodeId === s.review)
  const line = Number(s.line)
  if (
    !s.file ||
    !s.grade ||
    !grades.includes(s.grade) ||
    !feedbackSourcePath(s.path) ||
    s.path.split('/').at(-1) !== s.file.name ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    !s.file.lines[line - 1]?.trim() ||
    !implement ||
    !review ||
    implement.workId === review.workId ||
    implement.sourceThreadId === review.sourceThreadId ||
    implement.scopeRef === 'prepare' ||
    review.scopeRef === 'prepare' ||
    item.kind !== 'bug'
  )
    return
  const { requestId } = followup(graph, item, implement, review)
  return {
    graphId: graph.graphId,
    graphRevision: graph.graphRevision,
    requestId,
    spec: {
      issue: item.issue,
      sources: item.reports.map(row => row.id).sort(),
      sourceDigest: feedbackFingerprint(item),
      grade: s.grade,
      implement: s.implement,
      review: s.review,
      path: s.path,
      line,
      fileDigest: s.file.digest,
    },
  }
}

export function stateOf(link: Link) {
  if (!link.view.current) return 'stale'
  const decision = link.view.record.receipt?.decision
  if (decision === 'approve') return 'approved'
  if (decision === 'return') return 'returned'
  switch (link.graph.state) {
    case 'draft':
      return 'linked'
    case 'waiting_review':
      return 'awaiting'
    case 'running':
      return 'working'
    default:
      return 'pending'
  }
}
export function isFollowup(graph: TeamGraph) {
  return (
    /^\[P[0-3]\]\[/.test(graph.title) &&
    graph.nodes.length === 2 &&
    graph.nodes[0].nodeId === 'implement' &&
    graph.nodes[1].nodeId === 'review'
  )
}

// A visual hint only. Native still checks the actual assignment and signer.
export function projectHeading(graph: TeamGraph) {
  return isFollowup(graph)
    ? graph.title.replace(/^\[(P[0-3])\]\[([a-zA-Z0-9_-]+)\] /, '$1 · $2 · ')
    : graph.title
}
