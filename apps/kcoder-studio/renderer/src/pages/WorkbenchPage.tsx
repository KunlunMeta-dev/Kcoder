import { DeferredWorkbenchPage } from '@/components/layout/DeferredWorkbenchPage'
import { toBrowserPath } from '@/lib/navigation'
import { useTranslation } from '@/hooks/useTranslation'
import { stripAppBasePath } from '@/config/runtime'
import { useEffect, useMemo, useState } from 'react'
import { DesktopWorkbenchLayout } from '@/components/layout/DesktopWorkbenchLayout'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { EMPTY_RUNTIME_TASK_REMINDERS } from '@/features/workbench/runtimeTaskReminders'
import { buildTrayMenuTaskGroups } from '@/host/trayMenuState'
import { syncTrayMenuState } from '@/host/trayNavigation'
import { useRuntimeTaskRouteRestoration } from '@/features/workbench/useRuntimeTaskRouteRestoration'
import { useRuntimeTaskLifecycleStoreSnapshot } from '@/features/workbench/runtimeTaskLifecycle'
import { desktopHost } from '@/kcoder/desktopHost'
import { useGroupWorkspaceConnection } from '@/features/group-chat/useGroupWorkspaceConnection'
import { setGroupChatReviewAvailable } from '@/features/group-chat/groupChatReview'

export function WorkbenchPage() {
  const [featurePath, setFeaturePath] = useState(() => stripAppBasePath(window.location.pathname))
  useEffect(() => {
    const update = () => {
      const path = stripAppBasePath(window.location.pathname)
      if (path === '/office' || path === '/connections') {
        window.history.replaceState({}, '', toBrowserPath('/'))
        setFeaturePath('/')
      } else setFeaturePath(path)
    }
    update()
    window.addEventListener('popstate', update)
    return () => window.removeEventListener('popstate', update)
  }, [])
  const { state } = useWorkbench()
  const groups = useGroupWorkspaceConnection(state, featurePath === '/group-chat')
  useEffect(() => {
    setGroupChatReviewAvailable(groups.available)
    return () => setGroupChatReviewAvailable(false)
  }, [groups.available])
  useRuntimeTaskRouteRestoration()

  return (
    <>
      {desktopHost() && <WorkbenchTrayMenu />}
      <DeferredWorkbenchPage>
        <DesktopWorkbenchLayout groups={groups} />
      </DeferredWorkbenchPage>
    </>
  )
}

function WorkbenchTrayMenu() {
  const { t } = useTranslation('common')
  const { state, runtimeTaskReminders } = useWorkbench()
  const lifecycle = useRuntimeTaskLifecycleStoreSnapshot()
  const taskReminders = runtimeTaskReminders ?? EMPTY_RUNTIME_TASK_REMINDERS
  const { trayUnreadEnabled, trayRunningEnabled } = taskReminders.preferences
  const trayMenuTaskGroups = useMemo(
    () =>
      buildTrayMenuTaskGroups(state.runtimeWork, {
        reminders: taskReminders,
        lifecycle,
        showUnread: trayUnreadEnabled,
        showRunning: trayRunningEnabled,
      }),
    [lifecycle, state.runtimeWork, taskReminders, trayUnreadEnabled, trayRunningEnabled]
  )
  const trayTooltip = useMemo(() => {
    const parts = []
    if (trayMenuTaskGroups.hasRunningTasks) {
      parts.push(t('workbench.tray_tasks_running'))
    }
    if (trayUnreadEnabled && taskReminders.unreadCount > 0) {
      parts.push(t('workbench.tray_unread_completed', { count: taskReminders.unreadCount }))
    }
    return parts.length > 0 ? parts.join('\n') : null
  }, [t, taskReminders.unreadCount, trayMenuTaskGroups.hasRunningTasks, trayUnreadEnabled])

  useEffect(() => {
    syncTrayMenuState(trayMenuTaskGroups, undefined, {
      title: null,
      tooltip: trayTooltip,
    })
  }, [trayMenuTaskGroups, trayTooltip])

  return null
}
