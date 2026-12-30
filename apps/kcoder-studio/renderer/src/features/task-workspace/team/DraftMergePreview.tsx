import { useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { TeamGraph, TeamNode } from '@/kcoder/gateway/runtime/teamWork'
import { DraftChanges } from './DraftChanges'
import { actionClass, Notice } from './TeamUi'
import type { PausedEdit } from './draftEdit'
import { mergeDraft, type DraftConflict, type DraftPlan, type MergeChoice } from './draftMerge'

export function DraftMergePreview({
  base,
  mine,
  latest,
  paused,
  label,
  onApply,
}: {
  base: DraftPlan
  mine: DraftPlan
  latest: TeamGraph
  paused?: PausedEdit
  label: (node: TeamNode) => string
  onApply: (draft: DraftPlan) => void
}) {
  const { t } = useTranslation('taskWorkspace')
  const description = useId()
  const [choices, setChoices] = useState(new Map<string, MergeChoice>())
  const result = mergeDraft(base, mine, latest, choices, paused)
  const describe = (conflict: DraftConflict, side: 'base' | MergeChoice) => {
    const value = conflict[side]
    if (!value) return t(side === 'base' ? 'team.draftMerge.absent' : 'team.draftMerge.deleted')
    if (typeof value === 'string')
      return conflict.field === 'priority' ? t('team.priorities.' + value) : value
    const plan = { base, mine, latest }[side]
    const parents = plan.nodes.filter(n => value.dependsOn.includes(n.nodeId)).map(label)
    return [
      label(value),
      t('team.priorities.' + (value.priority ?? 'normal')),
      parents.length ? t('team.depends') + ' ' + parents.join(', ') : t('team.noDependencies'),
    ].join(' · ')
  }
  return (
    <section
      data-testid="team-draft-merge"
      className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]"
    >
      <h3 className="text-base font-medium">
        {t('team.draftMerge.heading', { revision: latest.graphRevision })}
      </h3>
      <p className="text-text-secondary">{t('team.draftMerge.hint')}</p>
      <details>
        <summary data-testid="team-draft-merge-remote" className="cursor-pointer py-2">
          {t('team.draftMerge.remote')}
        </summary>
        <DraftChanges before={base} title={latest.title} nodes={latest.nodes} label={label} />
      </details>
      {result.conflicts.map(conflict => (
        <fieldset key={conflict.id} className="min-w-0 space-y-2 border-t border-border pt-2">
          <legend className="font-medium">
            {t('team.draftMerge.field.' + conflict.field, { name: conflict.name })}
          </legend>
          <p className="text-text-secondary">
            {t('team.draftMerge.original')} · {describe(conflict, 'base')}
          </p>
          {(['mine', 'latest'] as const).map(side => (
            <div key={side} className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant={choices.get(conflict.id) === side ? 'secondary' : 'outline'}
                data-testid={'team-merge-' + side + '-' + conflict.id}
                aria-describedby={description + conflict.id + side}
                className={actionClass}
                aria-pressed={choices.get(conflict.id) === side}
                onClick={() => setChoices(current => new Map(current).set(conflict.id, side))}
              >
                {t('team.draftMerge.' + side)}
              </Button>
              <span id={description + conflict.id + side} className="min-w-0 flex-1 basis-36">
                {describe(conflict, side)}
              </span>
            </div>
          ))}
        </fieldset>
      ))}
      {result.unresolved > 0 && (
        <Notice>{t('team.draftMerge.choose', { count: result.unresolved })}</Notice>
      )}
      {result.issue ? (
        <Notice alert>{t('team.draftMerge.issue.' + result.issue)}</Notice>
      ) : (
        <DraftChanges
          before={latest}
          title={result.draft.title}
          nodes={result.draft.nodes}
          label={label}
        />
      )}
      <Button
        size="sm"
        data-testid="team-use-merged-draft"
        className={actionClass}
        disabled={!!result.issue || result.unresolved > 0}
        onClick={() => onApply(result.draft)}
      >
        {t('team.draftMerge.apply')}
      </Button>
    </section>
  )
}
