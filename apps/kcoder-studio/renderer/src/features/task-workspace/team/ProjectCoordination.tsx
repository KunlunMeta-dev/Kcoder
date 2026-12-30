import { useEffect, useEffectEvent, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { createRandomUuid } from '@/lib/random-id'
import type { ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import type { TeamGraph, TeamNode } from '@/kcoder/gateway/runtime/teamWork'
import { reserveMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import { actionClass } from './TeamUi'
import { handoffAdvice, prioritySuggestion, selectedProposal, type Proposal } from './coordination'
import { CoordinationContext, useCoordination } from './useCoordination'

export function CoordinationSession({ children }: { children: ReactNode }) {
  const session = useCoordination()
  return <CoordinationContext.Provider value={session}>{children}</CoordinationContext.Provider>
}

type Session = ReturnType<typeof useCoordination>

export function CoordinationControls({
  session,
  saved,
  onChange,
  allowPriority = true,
}: {
  session: Session
  saved?: TeamGraph
  onChange?: () => void
  allowPriority?: boolean
}) {
  const { t } = useTranslation('taskWorkspace')
  const { mode, setMode, records } = session
  return (
    <div className="min-w-0 space-y-2 text-sm [overflow-wrap:anywhere]">
      <div
        className="flex min-w-0 flex-wrap items-center gap-2"
        role="group"
        aria-label={t('team.coordination.label')}
      >
        <span className="font-medium">{t('team.coordination.label')}</span>
        {(['off', 'suggest', 'limited'] as const).map(value => (
          <Button
            type="button"
            size="sm"
            key={value}
            variant={value === mode ? 'secondary' : 'ghost'}
            className={actionClass}
            aria-pressed={value === mode}
            disabled={value === 'limited' && !allowPriority}
            onClick={() => {
              if (value !== mode) {
                setMode(value)
                onChange?.()
              }
            }}
          >
            {t('team.coordination.' + value)}
          </Button>
        ))}
      </div>
      <p className="text-xs text-text-secondary">{t('team.coordination.' + mode + 'Hint')}</p>
      {records.length > 0 && (
        <details className="text-xs text-text-secondary" data-testid="team-coordination-history">
          <summary className="cursor-pointer py-2">
            {t('team.coordination.history', { count: records.length })}
          </summary>
          <ol className="list-decimal space-y-2 pl-4">
            {records.map((row, i) => (
              <li key={i}>
                <p className="font-medium text-text-primary">
                  {t('team.coordination.source.' + row.source)} ·{' '}
                  {t(
                    'team.coordination.choice.' +
                      (saved ? selectedProposal(row, saved) : row.choice)
                  )}
                </p>
                <p>{row.objective}</p>
                {row.changes.map((change, index) => (
                  <p key={index}>{change}</p>
                ))}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  )
}

type DraftProps = {
  session: Session
  title: string
  nodes: TeamNode[]
  label: (node: TeamNode) => string
  change: (next: TeamNode[]) => void
  canSplit?: boolean
  allowPriority: boolean
  valid: boolean
  disabled: boolean
  onModeChange?: () => void
}

export function DraftCoordination({
  session,
  title,
  nodes,
  label,
  change,
  canSplit,
  allowPriority,
  valid,
  disabled,
  onModeChange,
}: DraftProps) {
  const { t } = useTranslation('taskWorkspace')
  const { mode, records, record, undo } = session
  const [preview, setPreview] = useState<{ key: string; next: TeamNode[]; proposal: Proposal }>()
  const [previous, setPrevious] = useState<{ key: string; nodes: TeamNode[]; proposal: Proposal }>()
  const objective = title.trim()
  const keyFor = (items: TeamNode[]) => JSON.stringify([objective, items])
  const key = keyFor(nodes)
  const priority = valid && allowPriority && mode !== 'off' ? prioritySuggestion(nodes) : undefined
  const proposed = preview?.key === key ? preview : undefined
  const reversible = previous?.key === key ? previous : undefined
  const local = records.filter(row => row.source !== 'model')
  const limit = local.length >= 3
  const promote = priority && {
    objective,
    source: 'priority' as const,
    expected: [{ nodeId: priority.node.nodeId, priority: 'high' as const }],
    choice: mode === 'limited' ? ('automatic' as const) : ('draft' as const),
    changes: [
      t('team.coordination.boost', {
        name: label(priority.node),
        names: priority.dependents.map(label).join(', '),
      }),
    ],
  }
  const alreadyOffered =
    promote &&
    local.some(
      row =>
        row.source === 'priority' &&
        row.objective === objective &&
        row.expected?.some(
          change => change.nodeId === priority.node.nodeId && change.priority === 'high'
        )
    )
  const apply = (next: TeamNode[], proposal: Proposal) => {
    setPreview(undefined)
    setPrevious({ key: keyFor(next), nodes, proposal })
    record(proposal)
    change(next)
  }
  const reorder = () => {
    if (!priority || !promote || disabled || alreadyOffered || limit) return
    const next = nodes.map(n => (n === priority.node ? { ...n, priority: 'high' as const } : n))
    if (mode === 'limited') apply(next, promote)
    else setPreview({ key, next, proposal: promote })
  }
  // Wait for typing and link edits to settle before changing a draft priority.
  // A new edit, confirmation or mode change retires the scheduled proposal.
  const automatic = useEffectEvent(reorder)
  const auto = mode === 'limited' && !disabled && !!priority && !alreadyOffered && !limit
  useEffect(() => {
    if (!auto) return
    const timeout = window.setTimeout(() => automatic(), 300)
    return () => window.clearTimeout(timeout)
  }, [auto, key])
  const titles = [t('team.coordination.scope'), objective, t('team.coordination.verify')]
  const split = () => {
    const ids = titles.map((_, i) => nodes[i]?.nodeId ?? createRandomUuid())
    const next = titles.map((text, i) => reserveMember(ids[i], text, i ? [ids[i - 1]] : []))
    setPreview({
      key,
      next,
      proposal: {
        source: 'split',
        objective,
        changes: titles,
        choice: 'draft',
        expected: next.map(({ nodeId, title, dependsOn }) => ({ nodeId, title, dependsOn })),
      },
    })
  }
  const offerSplit =
    canSplit &&
    nodes.length <= 3 &&
    nodes.every(n => !n.title?.trim() && !n.dependsOn.length && !n.priority && !n.expert) &&
    new Set(titles).size === titles.length &&
    !local.some(row => row.source === 'split' && row.objective === objective)
  return (
    <div className="min-w-0 space-y-2 text-sm [overflow-wrap:anywhere]">
      <CoordinationControls
        session={session}
        allowPriority={allowPriority}
        onChange={() => {
          setPreview(undefined)
          onModeChange?.()
        }}
      />
      {mode !== 'off' && !proposed && !limit && offerSplit && (
        <Button
          type="button"
          size="sm"
          className={actionClass}
          variant="outline"
          disabled={disabled}
          onClick={split}
        >
          {t('team.coordination.split')}
        </Button>
      )}
      {mode === 'suggest' && !proposed && !limit && promote && !alreadyOffered && (
        <Button
          type="button"
          size="sm"
          className={actionClass}
          variant="outline"
          disabled={disabled}
          onClick={reorder}
        >
          {t('team.coordination.reorder')}
        </Button>
      )}
      {mode !== 'off' && limit && (
        <p className="text-xs text-text-secondary">{t('team.coordination.limit')}</p>
      )}
      {mode !== 'off' && proposed && (
        <div
          className="space-y-2 rounded-lg bg-surface p-3"
          data-testid="team-coordination-preview"
        >
          <p className="font-medium">{t('team.coordination.source.' + proposed.proposal.source)}</p>
          <p>
            {t(
              proposed.proposal.source === 'split'
                ? 'team.coordination.splitReason'
                : 'team.coordination.orderReason'
            )}
          </p>
          <ol className="list-decimal space-y-1 pl-4">
            {proposed.proposal.changes.map((text, i) => (
              <li key={i}>{text}</li>
            ))}
          </ol>
          {proposed.proposal.source === 'split' && (
            <p className="text-text-secondary">{t('team.coordination.splitCost')}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className={actionClass}
              variant="outline"
              disabled={disabled}
              onClick={() => apply(proposed.next, proposed.proposal)}
            >
              {t('team.coordination.accept')}
            </Button>
            <Button
              type="button"
              size="sm"
              className={actionClass}
              variant="ghost"
              disabled={disabled}
              onClick={() => {
                record({ ...proposed.proposal, choice: 'declined' })
                setPreview(undefined)
              }}
            >
              {t('team.coordination.decline')}
            </Button>
          </div>
        </div>
      )}
      {reversible && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-xs text-text-secondary">
            {reversible.proposal.source === 'priority'
              ? reversible.proposal.changes[0]
              : t('team.coordination.splitCost')}
          </p>
          <Button
            type="button"
            size="sm"
            className={actionClass}
            variant="outline"
            disabled={disabled}
            onClick={() => {
              undo(reversible.proposal)
              setPrevious(undefined)
              change(reversible.nodes)
            }}
          >
            {t('team.coordination.undo')}
          </Button>
        </div>
      )}
    </div>
  )
}

export function CoordinationAdvice({
  graph,
  execution,
  labels,
}: {
  graph: TeamGraph
  execution?: ProjectTurn
  labels?: Map<string, string>
}) {
  const { t } = useTranslation('taskWorkspace')
  const { mode } = useCoordination()
  if (mode === 'off') return null
  const advice = handoffAdvice(graph, execution)
  const names = new Map(
    graph.nodes.map(n => [n.nodeId, labels?.get(n.nodeId) || n.title || n.nodeId])
  )
  const issues = advice.unknown.length + advice.failed.length + advice.awaiting.length
  const lines = (['unknown', 'failed', 'awaiting', 'held', 'alternatives'] as const).filter(
    key => advice[key].length && (key !== 'alternatives' || issues > 0)
  )
  return (
    <details
      className="min-w-0 space-y-2 text-sm [overflow-wrap:anywhere]"
      data-testid="team-handoff-advice"
    >
      <summary className="min-h-11 cursor-pointer py-2 font-medium md:min-h-8">
        {t(execution ? 'team.coordination.members' : 'team.coordination.reports')}
      </summary>
      <p className="text-xs text-text-secondary">
        {t('team.coordination.localOnly', { revision: graph.graphRevision })}
      </p>
      {lines.map(key => (
        <p key={key}>
          {t('team.coordination.' + key, {
            names: advice[key].map(n => names.get(n.nodeId)).join(', '),
          })}
        </p>
      ))}
      {advice.handoffs.map(n => (
        <p key={n.nodeId}>
          {t('team.coordination.handoff', {
            name: names.get(n.nodeId),
            names: n.dependsOn.map(id => names.get(id)).join(', '),
          })}
        </p>
      ))}
      <p className="font-medium">{t('team.coordination.checklist')}</p>
      <ul
        className="list-disc space-y-1 pl-4 text-text-secondary"
        data-testid="team-acceptance-checklist"
      >
        {advice.checks.map(({ node, check }) => (
          <li key={node.nodeId}>
            <span className="font-medium text-text-primary">{names.get(node.nodeId)}</span>
            {' · '}
            {t('team.coordination.reviewStep.' + check.status)}
            {check.file && (
              <p>
                {t('team.deliveryChecks.file')} ·{' '}
                <span className="select-text font-mono">{check.file}</span>
              </p>
            )}
            {check.command && (
              <p>
                {check.exitCode == null
                  ? t('team.coordination.checkOriginalCommand')
                  : t('team.coordination.checkExit', { code: check.exitCode })}
              </p>
            )}
          </li>
        ))}
        {advice.reports.map(({ node, generation }) => (
          <li key={node.nodeId}>
            {t('team.coordination.checkReport', { name: names.get(node.nodeId), generation })}
          </li>
        ))}
        {!advice.checks.length && !advice.reports.length && (
          <li>{t(execution ? 'team.coordination.files' : 'team.coordination.results')}</li>
        )}
        <li>{t('team.coordination.review')}</li>
        <li>{t('team.coordination.permissions')}</li>
      </ul>
    </details>
  )
}
