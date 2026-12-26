import { usePageSurfaceTransition } from '@/components/layout/pageTransitionAnimation'
import { ToolSelectionsSettingsPage } from './ToolSelectionsSettingsPage'
import { isSettingsRoute, navigateTo } from '@/lib/navigation'
import { ArrowLeft } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { stripAppBasePath } from '@/config/runtime'
import { useSettingsFieldFocus } from './useSettingsFieldFocus'
import { SettingsDirectory } from './SettingsDirectory'
import {
  availableSettings,
  settingsFromPath,
  settingsPath,
  useSettingsPathname,
  type SettingsItem,
} from './settingsNavigation'
import { AppearanceSettingsPage } from '@/features/appearance/AppearanceSettingsPage'
import { SHOW_PLUGINS_NAVIGATION } from '@/features/plugins/visibility'
import { useTranslation } from '@/hooks/useTranslation'
import { GeneralSettingsPage } from './GeneralSettingsPage'
import { ContextSettingsPage } from './ContextSettingsPage'
import { SelfEvolutionSettingsPage } from './SelfEvolutionSettingsPage'
import { ModelSettingsPage } from './ModelSettingsPage'
import { KCoderProviderSettingsPage } from './KCoderProviderSettingsPage'
import { UsageSettingsPage } from './UsageSettingsPage'
import { PluginSettingsPage } from './PluginSettingsPage'
import { ArchivedConversationsSettingsPage } from './ArchivedConversationsSettingsPage'
import { AboutSettingsPage } from './AboutSettingsPage'
import { WorktreesSettingsPage } from './WorktreesSettingsPage'
import { QuickPhrasesSettingsPage } from './QuickPhrasesSettingsPage'
import { MobileConnectionSettingsPage } from './MobileConnectionSettingsPage'
import { ChannelConnectionsWorkspace } from '@/features/connectivity/ChannelConnectionsWorkspace'
import { ReturnToConversationButton } from './ReturnToConversationButton'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { DeviceInfo, RuntimeTaskAddress } from '@/types/api'
import { isKCoderGatewayPage } from '@/kcoder/gatewayRpc'

interface MobileSettingsPageProps {
  onBack: () => void
  backLabel?: string
  onLeaveToRuntimeTask?: () => void
  onOpenPlugins?: () => void
  services?: WorkbenchServices
  devices?: DeviceInfo[]
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => Promise<void>
  onRefreshWorkLists?: () => Promise<void>
}

export function MobileSettingsPage({
  onBack,
  backLabel,
  onLeaveToRuntimeTask,
  onOpenPlugins,
  services,
  devices = [],
  onOpenRuntimeTask,
  onRefreshWorkLists,
}: MobileSettingsPageProps) {
  const { t } = useTranslation('common')
  const kcoderGatewayPage = isKCoderGatewayPage()
  const entries = availableSettings('mobile', kcoderGatewayPage, false).filter(
    item => item.key !== 'plugin-library' || (SHOW_PLUGINS_NAVIGATION && onOpenPlugins)
  )
  const path = useSettingsPathname()
  const embedded = !isSettingsRoute(stripAppBasePath(path))
  const [embeddedKey, setEmbeddedKey] = useState<SettingsItem['key']>()
  const active = embedded
    ? entries.find(item => item.key === embeddedKey)
    : settingsFromPath(path, entries)
  const activeKey = active?.key
  const pageSurface = usePageSurfaceTransition<HTMLElement>(activeKey)
  const back = useRef<HTMLButtonElement>(null)
  const lastEntry = useRef<HTMLButtonElement | null>(null)
  const focusField = useSettingsFieldFocus(activeKey, pageSurface)
  const onChoose = (item: SettingsItem, field?: string) => {
    focusField(item.key, field)
    if (item.key === 'plugin-library') {
      onOpenPlugins?.()
      return
    }
    lastEntry.current =
      document.activeElement instanceof HTMLButtonElement ? document.activeElement : null
    if (embedded) setEmbeddedKey(item.key)
    else navigateTo(settingsPath(item))
  }
  useLayoutEffect(() => {
    if (activeKey) back.current?.focus({ preventScroll: true })
    else if (lastEntry.current?.isConnected) lastEntry.current.focus({ preventScroll: true })
  }, [activeKey])
  const pages: Partial<Record<SettingsItem['key'], ReactNode>> = {
    general: <GeneralSettingsPage />,
    appearance: <AppearanceSettingsPage />,
    context: <ContextSettingsPage devices={devices} />,
    'self-evolution': <SelfEvolutionSettingsPage />,
    about: <AboutSettingsPage />,
    'model-settings': kcoderGatewayPage ? <KCoderProviderSettingsPage /> : <ModelSettingsPage />,
    'access-links': <MobileConnectionSettingsPage embedded />,
    channels: <ChannelConnectionsWorkspace />,
    usage: <UsageSettingsPage />,
    'quick-phrases': <QuickPhrasesSettingsPage />,
    plugins: <PluginSettingsPage />,
    tools: <ToolSelectionsSettingsPage />,
    worktrees: (
      <WorktreesSettingsPage
        api={services?.runtimeWorkApi}
        devices={devices}
        onOpenRuntimeTask={onOpenRuntimeTask}
        onRefreshWorkLists={onRefreshWorkLists}
        onLeaveSettings={onLeaveToRuntimeTask ?? onBack}
      />
    ),
    'archived-conversations': (
      <ArchivedConversationsSettingsPage
        api={services?.runtimeWorkApi}
        onOpenRuntimeTask={onOpenRuntimeTask}
        onRefreshWorkLists={onRefreshWorkLists}
        onLeaveSettings={onLeaveToRuntimeTask ?? onBack}
      />
    ),
  }
  const content = active && pages[active.key]
  const pageName = active?.key === 'access-links' ? 'settings-connection' : active?.key
  const pageId =
    active?.key === 'access-links'
      ? 'mobile-settings-connection-page'
      : active?.key === 'model-settings'
        ? 'mobile-model-settings-page'
        : `mobile-${pageName}-settings-page`
  return (
    <main
      ref={pageSurface}
      data-testid={content ? pageId : 'mobile-settings-page'}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background px-5 pb-[max(18px,env(safe-area-inset-bottom))] pt-[max(18px,env(safe-area-inset-top))] text-text-primary"
    >
      <header className="mb-3 flex shrink-0 items-center justify-between gap-2">
        <button
          ref={back}
          type="button"
          data-testid={content ? `mobile-${pageName}-back-button` : 'mobile-settings-back-button'}
          onClick={
            content
              ? () => {
                  if (embedded) setEmbeddedKey(undefined)
                  else navigateTo('/settings')
                }
              : onBack
          }
          className="flex h-11 min-w-11 items-center justify-center rounded-lg text-text-secondary hover:bg-muted focus-visible:ring-2 focus-visible:ring-focus"
          aria-label={
            content
              ? t('workbench.settings_back_to_settings')
              : (backLabel ?? t('workbench.settings_back_to_app'))
          }
        >
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <h1 className="min-w-0 text-center text-base font-semibold">
          {t(content && active ? active.label : 'workbench.settings')}
        </h1>
        <ReturnToConversationButton compact />
      </header>
      <div hidden={Boolean(content)} className="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden">
        <SettingsDirectory entries={entries} onChoose={onChoose} mobile />
      </div>
      {content && (
        <div key={active?.key} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
          {content}
        </div>
      )}
    </main>
  )
}
