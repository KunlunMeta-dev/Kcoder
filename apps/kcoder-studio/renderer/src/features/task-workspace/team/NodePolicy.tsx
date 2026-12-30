import { isAgentTaskBinding } from '../../../../../shared/generated/contractGuards.mjs'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { TeamNode } from '@/kcoder/gateway/runtime/teamWork'
import type { TaskWorkspaceThreadChoice } from '../NativeTaskWorkspace'
import styles from './TeamWorkbench.module.css'

export function NodePolicy({
  node,
  title,
  source,
  native,
  change,
}: {
  node: TeamNode
  title: string
  source?: TaskWorkspaceThreadChoice
  native: boolean
  change: (value: TeamNode) => void
}) {
  const { t } = useTranslation('taskWorkspace')
  const binding = source?.board?.task.runtimeHandle?.agentDefinition
  const available =
    native && isAgentTaskBinding(binding) && binding.source === 'expert' ? binding : undefined
  const pinned = node.expert
  const match =
    !!available &&
    pinned?.id === available.definition.id &&
    pinned.version === available.definition.version &&
    pinned.definitionSha256 === available.definition.definitionSha256
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-xs text-text-secondary">
      <div
        className="flex min-w-0 flex-wrap items-center gap-2"
        role="group"
        aria-label={t('team.priorityFor', { title })}
      >
        <span>{t('team.priority')}</span>
        <div className="inline-flex min-w-0 flex-wrap gap-0.5 rounded-lg bg-surface p-0.5">
          {(['low', 'normal', 'high'] as const).map(priority => {
            const active = (node.priority ?? 'normal') === priority
            return (
              <button
                type="button"
                key={priority}
                aria-pressed={active}
                className={cn(
                  'min-h-7 rounded-md px-2.5 font-medium hover:text-text-primary',
                  active && 'bg-background text-text-primary shadow-control'
                )}
                onClick={() => {
                  if (active) return
                  const next = { ...node }
                  if (priority === 'normal') delete next.priority
                  else next.priority = priority
                  change(next)
                }}
              >
                {t('team.priorities.' + priority)}
              </button>
            )
          })}
        </div>
      </div>
      {(available || pinned) && (
        <div className="min-w-0 space-y-1">
          <label
            className={styles.checkbox}
            title={pinned?.definitionSha256 ?? available?.definition.definitionSha256}
          >
            <input
              type="checkbox"
              checked={!!pinned}
              onChange={event => {
                const next = { ...node }
                if (event.target.checked && available) next.expert = { ...available.definition }
                else delete next.expert
                change(next)
              }}
            />
            {t('team.pinExpert', {
              name: pinned && !match ? pinned.id : available?.title,
              version: pinned?.version ?? available?.definition.version,
            })}
          </label>
          {pinned && !match && <p className="text-text-secondary">{t('team.pinChanged')}</p>}
        </div>
      )}
    </div>
  )
}

export function PolicyLabel({
  node,
  source,
}: {
  node: TeamNode
  source?: TaskWorkspaceThreadChoice
}) {
  const binding = source?.board?.task.runtimeHandle?.agentDefinition
  const name =
    node.expert &&
    isAgentTaskBinding(binding) &&
    binding.source === 'expert' &&
    binding.definition.id === node.expert.id &&
    binding.definition.version === node.expert.version &&
    binding.definition.definitionSha256 === node.expert.definitionSha256
      ? binding.title
      : node.expert?.id
  const { t } = useTranslation('taskWorkspace')
  return (
    <>
      {node.priority && node.priority !== 'normal' && (
        <span className="rounded-md bg-surface px-2 py-0.5 text-xs text-text-secondary">
          {t('team.priorityLabel.' + node.priority)}
        </span>
      )}
      {node.expert && (
        <span className="min-w-0 text-xs text-text-secondary" title={node.expert.definitionSha256}>
          {t('team.pinned', { name, version: node.expert.version })}
        </span>
      )}
    </>
  )
}
