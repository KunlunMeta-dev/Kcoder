import { useState } from 'react'
import { Folder, Monitor } from 'lucide-react'
import { OctopSurface } from '@/features/octop/OctopSurface'
import { WorkspacePageHeader } from '@/components/layout/WorkspacePageHeader'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useTranslation } from '@/hooks/useTranslation'
import { useRuntimeSettingsTargets } from '@/features/runtime-target/useRuntimeSettingsTargets'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { workbenchModelTarget } from '@/features/workbench/workbenchModelTarget'
import { workspacePathKey } from '@/lib/workspace-path-identity'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { hookTargetScope } from '@/kcoder/gatewayHookConfiguration'
import { usePluginTargetScope } from '@/kcoder/usePluginTargetScope'
import { ExpertWorkspace } from './ExpertWorkspace'
import { ExpertTarget } from './ExpertTarget'
import { ExpertLoading } from './ExpertLoading'
export { ExpertTarget } from './ExpertTarget'

export function ExpertsPage() {
  const { t } = useTranslation('experts')
  const targets = useRuntimeSettingsTargets()
  const { state } = useWorkbench()
  const current = workbenchModelTarget(state)
  const serverId = targets.selectedServerId
  const targetScope = targets.selectedTarget ? hookTargetScope(targets.selectedTarget) : undefined
  const [selectedWorkspace, setSelectedWorkspace] = useState<{
    targetScope: string
    path: string
    accountCurrent: (targetId: string) => boolean
  }>()
  const automaticWorkspace =
    (serverId === current.deviceId ? current.workspacePath : undefined) ??
    targets.selectedTarget?.workspacePath
  const explicitWorkspace = selectedWorkspace && selectedWorkspace.targetScope === targetScope &&
    selectedWorkspace.accountCurrent(serverId) ? selectedWorkspace.path : undefined
  const workspacePath = explicitWorkspace ?? automaticWorkspace
  const workspaces = new Map<string, string>()
  const addWorkspace = (path?: string | null) => {
    const key = workspacePathKey(path)
    if (path && key && !workspaces.has(key)) workspaces.set(key, path)
  }
  addWorkspace(explicitWorkspace)
  addWorkspace(automaticWorkspace)
  addWorkspace(targets.selectedTarget?.workspacePath)
  if (serverId === state.standaloneDeviceId) addWorkspace(state.standaloneWorkspacePath)
  for (const workspace of [
    ...(state.runtimeWork?.projects.flatMap(project => project.deviceWorkspaces) ?? []),
    ...(state.runtimeWork?.chats ?? []),
  ]) {
    if (workspace.deviceId === serverId) addWorkspace(workspace.workspacePath)
  }
  const scope = usePluginTargetScope(targets.selectedTarget?.id, workspacePath, targets.selectedTarget)
  const [revision, setRevision] = useState(0)
  return (
    <OctopSurface variant="workbench">
      <WorkspacePageHeader
        testId="experts-page-header"
        title={t('title')}
        actions={
          <SettingsSelect
            density="compact"
            icon={<Monitor />}
            aria-label={t('target')}
            value={serverId}
            onChange={event => {
              targets.selectTarget(event.target.value)
              setSelectedWorkspace(undefined)
              setRevision(0)
            }}
          >
            <option value="">{t('noTarget')}</option>
            {targets.targets.map(target => (
              <option key={target.id} value={target.id}>
                {target.label || target.id}
              </option>
            ))}
          </SettingsSelect>
        }
      />
      <div className="expert-page-content" data-testid="experts-page">
        {targets.selectedTarget && (
          <div className="mb-4 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <p role="status" className="min-w-0 break-all text-sm text-text-secondary">
              {workspacePath ? t('workspaceScope', { path: workspacePath }) : t('workspaceScopeDefault')}
            </p>
            {workspaces.size > 0 && (
              <SettingsSelect
                density="compact"
                icon={<Folder aria-hidden="true" />}
                aria-label={t('chooseWorkspace')}
                value={workspacePathKey(explicitWorkspace)}
                onChange={event => {
                  const path = workspaces.get(event.target.value)
                  setSelectedWorkspace(path && targetScope
                    ? { targetScope, path, accountCurrent: captureAccountContextRevision() }
                    : undefined)
                }}
              >
                <option value="">{t('followWorkspace')}</option>
                {[...workspaces].map(([key, path]) => (
                  <option key={key} value={key}>{path}</option>
                ))}
              </SettingsSelect>
            )}
          </div>
        )}
        {targets.selectedTarget ? (
          <ExpertTarget
            key={`${scope.key}:${revision}`}
            serverId={serverId}
            targetScope={targetScope}
            workspacePath={workspacePath}
            isCurrent={scope.isCurrent}
            onReconnect={() => setRevision(value => value + 1)}
            loadingFallback={<ExpertLoading testId="expert-target-loading" />}
          >
            {client => <ExpertWorkspace client={client} />}
          </ExpertTarget>
        ) : targets.loading ? (
          <ExpertLoading testId="expert-target-loading" />
        ) : (
          <p role="status" className="p-5">
            {t('noTarget')}
          </p>
        )}
      </div>
    </OctopSurface>
  )
}
