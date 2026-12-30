import { ChevronDown, Info, LogOut, Plus, Server, Trash2, Layers } from 'lucide-react'
import { ActionMenu, type ActionMenuItem } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeHubConnection } from '@/kcoder/knowledgeHubApi'
import { serverHostLabel, sourceLabel } from './knowledgeHubFormat'

export function KnowledgeHubSourceSwitcher({
  connections,
  active,
  disabled,
  onSelectConnection,
  onSelectWorkspace,
  onAddServer,
  onShowDetails,
  onSignOut,
  onRemove,
}: {
  connections: KnowledgeHubConnection[]
  active: KnowledgeHubConnection
  disabled?: boolean
  onSelectConnection: (connectionId: string) => void
  onSelectWorkspace: (workspaceId: string) => void
  onAddServer: () => void
  onShowDetails: () => void
  onSignOut: () => void
  onRemove: () => void
}) {
  const { t } = useTranslation('knowledgeHub')
  const label = sourceLabel(active)
  const items: ActionMenuItem[] = []
  const others = connections.filter(item => item.connectionId !== active.connectionId)
  if (others.length > 0) {
    for (const connection of [active, ...others]) {
      items.push({
        label: `${serverHostLabel(connection.baseUrl)} · ${connection.principal.displayName || connection.principal.login}`,
        icon: Server,
        testId: `knowledge-hub-source-connection-${connection.connectionId}`,
        checked: connection.connectionId === active.connectionId,
        onSelect: () => onSelectConnection(connection.connectionId),
      })
    }
  }
  if (active.state === 'active' && active.workspaces.length > 1) {
    for (const workspace of active.workspaces) {
      items.push({
        label: t('switcher.workspaceItem', { name: workspace.name }),
        icon: Layers,
        testId: `knowledge-hub-source-workspace-${workspace.id}`,
        checked: workspace.id === active.activeWorkspaceId,
        onSelect: () => onSelectWorkspace(workspace.id),
      })
    }
  }
  items.push(
    {
      label: t('switcher.details'),
      icon: Info,
      testId: 'knowledge-hub-source-details',
      onSelect: onShowDetails,
    },
    {
      label: t('switcher.addServer'),
      icon: Plus,
      testId: 'knowledge-hub-source-add',
      onSelect: onAddServer,
    }
  )
  if (active.state !== 'signedOut')
    items.push({
      label: t('switcher.signOut'),
      icon: LogOut,
      testId: 'knowledge-hub-source-sign-out',
      onSelect: onSignOut,
    })
  items.push({
    label: t('switcher.remove'),
    icon: Trash2,
    danger: true,
    testId: 'knowledge-hub-source-remove',
    onSelect: onRemove,
  })
  return (
    <ActionMenu
      ariaLabel={t('switcher.label', { source: label })}
      testId="knowledge-hub-source"
      placement="bottom-end"
      disabled={disabled}
      items={items}
      triggerClassName="flex h-8 min-w-0 max-w-[min(28rem,50vw)] items-center gap-1.5 rounded-lg border border-border/70 bg-background px-2.5 text-sm text-text-primary hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 disabled:opacity-40 max-md:h-11"
      triggerContent={
        <>
          <Server aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-text-muted" />
        </>
      }
    />
  )
}
