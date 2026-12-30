import { usePageSurfaceTransition } from '@/components/layout/pageTransitionAnimation'
import { RetainedPage } from '@/components/layout/retainedPages'
import { SidebarScrollPositionContext, type SidebarScrollPosition } from '@/components/layout/sidebar/sidebarScrollPosition'
import { emitExperienceSignal } from '@/features/experience-improvement/experienceSignals'
import { PageLoadingState } from '@/components/layout/PageLoadingState'
import {
  Suspense,
  lazy,
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { Check, Copy, Info, Minimize2, PanelLeft } from 'lucide-react'
import { AuthProvider } from '@/features/auth/AuthProvider'
import { useAuth } from '@/features/auth/useAuth'
import { WorkbenchProvider } from '@/features/workbench/WorkbenchProvider'
import { WorkbenchPage } from '@/pages/WorkbenchPage'
import { stripAppBasePath } from '@/config/runtime'
import { AppearanceProvider } from '@/features/appearance'
import { ChromeTitlebar } from '@/components/topnav/ChromeTitlebar'
import { DesktopDownloadStatus } from '@/kcoder/DesktopDownloadStatus'
import { DesktopMenuBar } from '@/kcoder/DesktopMenuBar'
import { listenForKeybindingStorageChanges, readKeybindings } from '@/kcoder/gatewayRuntimeSettings'
import { AppIframe } from '@/components/topnav/AppIframe'
import { useChromeTabs } from '@/components/topnav/useChromeTabs'
import type { AppTab } from '@/config/apps'
import { isGatewayRuntime } from '@/lib/runtime-environment'
import { isAbortError } from '@/lib/async-errors'
import { isImeComposingEvent } from '@/lib/ime'
import { AppUpdateProvider } from '@/features/app-update/AppUpdateProvider'
import { AppUpdateTitlebarButton } from '@/components/topnav/AppUpdateTitlebarButton'
import { TitlebarTooltip } from '@/components/topnav/TitlebarTooltip'
import { LocalRuntimeInitializer } from '@/features/local-runtime/LocalRuntimeInitializer'
import { CodexHomeInitializer } from '@/features/local-runtime/CodexHomeInitializer'
import { CloudConnectionProvider } from '@/features/cloud-connection/CloudConnectionProvider'
import { useCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import {
  requestDesktopSidebarToggle,
  useDesktopSidebarCollapsed,
} from '@/components/layout/useDesktopSidebarCollapsed'
import { DESKTOP_TOP_BAR_BUTTON_CLASS } from '@/components/layout/DesktopTopBar'
import { useTranslation } from '@/hooks/useTranslation'
import { useConfiguredKeybinding } from '@/hooks/useConfiguredKeybinding'
import { cn } from '@/lib/utils'
import { navigateTo } from '@/lib/navigation'
import { createLocalAppServices } from '@/api/local/localServices'
import { defaultAppPreferences, getAppPreferences } from '@/host/appPreferences'
import { ExternalFileOpenPreview } from '@/host/ExternalFileOpenPreview'
import { applyLanguagePreference } from '@/i18n/languagePreference'
import {
  KEYBINDINGS_CHANGED_EVENT,
  GO_BACK_COMMAND,
  GO_FORWARD_COMMAND,
  INCREASE_FONT_SIZE_COMMAND,
  DECREASE_FONT_SIZE_COMMAND,
  RESET_FONT_SIZE_COMMAND,
  OPEN_SETTINGS_COMMAND,
  OPEN_TERMINAL_COMMAND,
  TOGGLE_SIDEBAR_COMMAND,
  TOGGLE_SIDE_PANEL_COMMAND,
  TOGGLE_MODEL_SELECTOR_COMMAND,
  dispatchGoBackShortcut,
  dispatchGoForwardShortcut,
  dispatchOpenSettingsShortcut,
  dispatchOpenTerminalShortcut,
  dispatchToggleSidebarShortcut,
  dispatchToggleSidePanelShortcut,
  dispatchToggleModelSelectorShortcut,
  dispatchStepFontSizeShortcut,
  dispatchResetFontSizeShortcut,
  conflictsWithComposerSubmit,
  hasOpenShortcutModal,
  isKeybindingOverride,
  keybindingFromKeyboardEvent,
  mergeKeybindings,
  setActiveKeybindings,
} from '@/lib/keybindings'
import {
  getKCoderDevInstanceInfo,
  getKCoderDevInstanceRows,
  getKCoderDocumentTitle,
} from '@/lib/kcoder-dev-instance'
import { AppshotBridge } from '@/features/appshots/AppshotBridge'
import { DesktopFileMenuBridge } from '@/kcoder/DesktopFileMenuBridge'
import { desktopHost } from '@/kcoder/desktopHost'
import { loadPluginsPage } from '@/components/layout/loadWorkbenchPages'

const PluginsPage = lazy(loadPluginsPage)
const PluginCreatePage = lazy(() =>
  import('@/pages/PluginCreatePage').then(module => ({ default: module.PluginCreatePage }))
)
const PluginManagementPage = lazy(() =>
  import('@/pages/PluginManagementPage').then(module => ({ default: module.PluginManagementPage }))
)
const AppsPage = lazy(() =>
  import('@/pages/AppsPage').then(module => ({ default: module.AppsPage }))
)
const SitesPage = lazy(() =>
  import('@/pages/SitesPage').then(module => ({ default: module.SitesPage }))
)

const WORKBENCH_STARTUP_REVEAL_TIMEOUT_MS = 6000
const pluginPaths = new Set(['/plugins', '/plugins/manage', '/plugins/create'])

function useCurrentPath() {
  const [path, setPath] = useState(stripAppBasePath(window.location.pathname))

  useEffect(() => {
    const handlePopState = () => {
      const next = stripAppBasePath(window.location.pathname)
      if (pluginPaths.has(next)) {
        // Keep the current surface visible until the lazy plugin route is ready.
        startTransition(() => setPath(next))
      } else {
        setPath(next)
      }
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  return path
}



interface AppRoutesProps {
  onWorkbenchStartupReadyChange?: (ready: boolean) => void
  onOpenKCoderForAppshot?: () => void
}

function AppRoutes({ onWorkbenchStartupReadyChange, onOpenKCoderForAppshot }: AppRoutesProps = {}) {
  const path = useCurrentPath()
  const { user, isLoading } = useAuth()
  const cloudConnection = useCloudConnection()
  const { activeTab, isNativeApp } = useChromeTabs(path)
  const resolvedActiveTab =
    activeTab?.key === 'wegent' && cloudConnection.webUrl
      ? { ...activeTab, url: cloudConnection.webUrl }
      : activeTab
  const activeIframeTab =
    !isNativeApp && resolvedActiveTab?.mode === 'iframe' && resolvedActiveTab.url
      ? resolvedActiveTab
      : null
  const iframeSurface = usePageSurfaceTransition<HTMLDivElement>(activeIframeTab?.key)
  const isAuxiliaryRoute =
    Boolean(activeIframeTab) ||
    pluginPaths.has(path) ||
    path === '/sites' ||
    path === '/apps'
  const [hasMountedWorkbench, setHasMountedWorkbench] = useState(() => !isAuxiliaryRoute)
  const [mountedIframeTabs, setMountedIframeTabs] = useState<AppTab[]>(() =>
    activeIframeTab ? [activeIframeTab] : []
  )
  if (!isAuxiliaryRoute && !hasMountedWorkbench) setHasMountedWorkbench(true)

  const mountedActiveIframeTab = activeIframeTab
    ? mountedIframeTabs.find(tab => tab.key === activeIframeTab.key)
    : null
  if (
    activeIframeTab &&
    (mountedActiveIframeTab?.url !== activeIframeTab.url ||
      mountedActiveIframeTab?.label !== activeIframeTab.label)
  ) {
    setMountedIframeTabs(current => [
      ...current.filter(tab => tab.key !== activeIframeTab.key),
      activeIframeTab,
    ])
  }

  useEffect(() => {
    if (isLoading || !user || isNativeApp || !resolvedActiveTab?.url) return
    onWorkbenchStartupReadyChange?.(true)
  }, [isLoading, isNativeApp, onWorkbenchStartupReadyChange, resolvedActiveTab?.url, user])

  if (isLoading || !user) {
    return null
  }

  const auxiliaryPage =
    path === '/plugins/manage' ? (
      <PluginManagementPage />
    ) : path === '/plugins/create' ? (
      <PluginCreatePage />
    ) : path === '/plugins' ? (
      <PluginsPage />
    ) : path === '/sites' ? (
      <SitesPage />
    ) : path === '/apps' ? (
      <AppsPage />
    ) : null
  // Keep the workbench mounted while another top-level surface is visible. The
  // composer, terminals and in-app browser own live, non-serializable state, so
  // reconstructing them after every route change is both lossy and expensive.
  return (
    <WorkbenchProvider user={user} onStartupReadyChange={onWorkbenchStartupReadyChange}>
      {onOpenKCoderForAppshot ? <AppshotBridge onOpenStudio={onOpenKCoderForAppshot} /> : null}
      {desktopHost()?.onMenuCommand && <DesktopFileMenuBridge />}
      {(!isAuxiliaryRoute || hasMountedWorkbench) && (
        <RetainedPage open={!isAuxiliaryRoute}>
          <div className="h-full">
            <WorkbenchPage />
          </div>
        </RetainedPage>
      )}
      {mountedIframeTabs.map(tab => (
        <div
          key={tab.key}
          ref={activeIframeTab?.key === tab.key ? iframeSurface : undefined}
          className={cn('h-full', activeIframeTab?.key !== tab.key && 'hidden')}
          aria-hidden={activeIframeTab?.key !== tab.key}
        >
          <AppIframe src={tab.url ?? ''} title={tab.label} />
        </div>
      ))}
      <Suspense fallback={<PageLoadingState />}>
        {auxiliaryPage}
      </Suspense>
    </WorkbenchProvider>
  )
}

export default function App() {
  return <MainApp />
}

function MainApp() {
  useEffect(() => {
    document.title = getKCoderDocumentTitle()
  }, [])

  useEffect(() => {
    let cancelled = false

    getAppPreferences()
      .then(preferences => {
        if (!cancelled) {
          return applyLanguagePreference(preferences.language)
        }
        return undefined
      })
      .catch(error => {
        console.error('[KCoder Studio] Failed to initialize language preference:', error)
        if (!cancelled) {
          return applyLanguagePreference(defaultAppPreferences.language)
        }
        return undefined
      })

    return () => {
      cancelled = true
    }
  }, [])

  return (
    <AppearanceProvider>
      <AppUpdateProvider>
        <CloudConnectionProvider>
          <AuthProvider>
            <AppShell />
            <DesktopDownloadStatus />
          </AuthProvider>
        </CloudConnectionProvider>
      </AppUpdateProvider>
      <ExternalFileOpenPreview />
    </AppearanceProvider>
  )
}

function AppShell() {
  const { t } = useTranslation('common')
  const path = useCurrentPath()
  const { user, isLoading } = useAuth()
  const sidebarScrollPosition = useRef<SidebarScrollPosition | null>(null)
  const cloudConnection = useCloudConnection()
  const initialCloudConnection = {
    backendUrl: cloudConnection.backendUrl,
    isConnected: cloudConnection.isConnected,
    token: cloudConnection.token,
  }
  const { activeAppKey, tabs, navigateToApp } = useChromeTabs(path)
  const isGateway = isGatewayRuntime()
  const titlebarOverlaysContent = isGateway && activeAppKey === 'studio'
  const showChromeTitlebar = isGateway && activeAppKey !== 'studio'
  const [workbenchStartupReady, setWorkbenchStartupReady] = useState(false)
  useEffect(() => {
    if (!workbenchStartupReady || performance.getEntriesByName?.('kcoder-workbench-ready')?.length) return
    performance.mark?.('kcoder-workbench-ready')
    emitExperienceSignal({ name: 'startup.ready', properties: { phase: 'workbench_observed_ready', durationMs: performance.now() } })
  }, [workbenchStartupReady])
  const [workbenchStartupRevealTimedOut, setWorkbenchStartupRevealTimedOut] = useState(false)
  const openKCoderForAppshot = useCallback(() => {
    navigateToApp('studio')
  }, [navigateToApp])

  useEffect(() => {
    if (!isGateway) return undefined

    let activeBindings = mergeKeybindings([])
    let loadRevision = 0

    const loadKeybindings = async () => {
      const revision = ++loadRevision
      // Apply the shared local preference before the async runtime read can
      // leave a previously assigned send chord unprotected.
      activeBindings = mergeKeybindings(readKeybindings().filter(isKeybindingOverride))
      try {
        const services = createLocalAppServices()
        const response = await services.runtimeWorkApi?.getKeybindings()
        if (revision === loadRevision) {
          activeBindings = setActiveKeybindings(response?.keybindings ?? [])
        }
      } catch (error) {
        if (revision === loadRevision && !isAbortError(error))
          console.error('[KCoder Studio] Failed to load keybindings:', error)
      }
    }

    const guardComposerSubmit = (event: KeyboardEvent) => {
      // ProseMirror handles Enter in capture before application shortcuts bubble.
      if (!conflictsWithComposerSubmit(event, activeBindings)) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event)) return
      const terminalKey = activeBindings[OPEN_TERMINAL_COMMAND]
      const settingsKey = activeBindings[OPEN_SETTINGS_COMMAND]
      const goBackKey = activeBindings[GO_BACK_COMMAND]
      const goForwardKey = activeBindings[GO_FORWARD_COMMAND]
      const sidebarKey = activeBindings[TOGGLE_SIDEBAR_COMMAND]
      const sidePanelKey = activeBindings[TOGGLE_SIDE_PANEL_COMMAND]
      const modelSelectorKey = activeBindings[TOGGLE_MODEL_SELECTOR_COMMAND]
      const increaseFontSizeKey = activeBindings[INCREASE_FONT_SIZE_COMMAND]
      const decreaseFontSizeKey = activeBindings[DECREASE_FONT_SIZE_COMMAND]
      const resetFontSizeKey = activeBindings[RESET_FONT_SIZE_COMMAND]
      const eventKey = keybindingFromKeyboardEvent(event)
      const matchesFontSizeShortcut =
        eventKey === increaseFontSizeKey ||
        eventKey === decreaseFontSizeKey ||
        eventKey === resetFontSizeKey
      // The page zoom guard prevents WebView zoom before this window-level
      // handler runs. Keep application font-size shortcuts actionable.
      if (event.defaultPrevented && !matchesFontSizeShortcut) return
      const matchesRegisteredShortcut = [
        terminalKey,
        settingsKey,
        goBackKey,
        goForwardKey,
        sidebarKey,
        sidePanelKey,
        modelSelectorKey,
        increaseFontSizeKey,
        decreaseFontSizeKey,
        resetFontSizeKey,
      ].some(key => key && key === eventKey)
      if (!matchesRegisteredShortcut || (!matchesFontSizeShortcut && hasOpenShortcutModal())) return

      if (settingsKey && eventKey === settingsKey) {
        event.preventDefault()
        if (!event.repeat) dispatchOpenSettingsShortcut()
        return
      }
      if (goBackKey && eventKey === goBackKey) {
        event.preventDefault()
        dispatchGoBackShortcut()
        return
      }
      if (goForwardKey && eventKey === goForwardKey) {
        event.preventDefault()
        dispatchGoForwardShortcut()
        return
      }
      if (sidebarKey && eventKey === sidebarKey) {
        event.preventDefault()
        dispatchToggleSidebarShortcut()
        return
      }
      if (sidePanelKey && eventKey === sidePanelKey) {
        event.preventDefault()
        dispatchToggleSidePanelShortcut()
        return
      }
      if (modelSelectorKey && eventKey === modelSelectorKey) {
        event.preventDefault()
        dispatchToggleModelSelectorShortcut(event.target)
        return
      }
      if (increaseFontSizeKey && eventKey === increaseFontSizeKey) {
        event.preventDefault()
        dispatchStepFontSizeShortcut(1)
        return
      }
      if (decreaseFontSizeKey && eventKey === decreaseFontSizeKey) {
        event.preventDefault()
        dispatchStepFontSizeShortcut(-1)
        return
      }
      if (resetFontSizeKey && eventKey === resetFontSizeKey) {
        event.preventDefault()
        dispatchResetFontSizeShortcut()
        return
      }
      if (!terminalKey || eventKey !== terminalKey) return
      event.preventDefault()
      dispatchOpenTerminalShortcut()
    }

    const handleMouseUp = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        (event.button !== 3 && event.button !== 4) ||
        hasOpenShortcutModal()
      ) return
      if (activeBindings[GO_BACK_COMMAND] && event.button === 3) {
        event.preventDefault()
        dispatchGoBackShortcut()
        return
      }
      if (activeBindings[GO_FORWARD_COMMAND] && event.button === 4) {
        event.preventDefault()
        dispatchGoForwardShortcut()
      }
    }

    window.addEventListener('keydown', guardComposerSubmit, true)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('mouseup', handleMouseUp)
    window.addEventListener(KEYBINDINGS_CHANGED_EVENT, loadKeybindings)
    const stopListening = listenForKeybindingStorageChanges(loadKeybindings)
    void loadKeybindings()

    return () => {
      ++loadRevision
      stopListening()
      window.removeEventListener('keydown', guardComposerSubmit, true)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('mouseup', handleMouseUp)
      window.removeEventListener(KEYBINDINGS_CHANGED_EVENT, loadKeybindings)
    }
  }, [isGateway])

  useEffect(() => {
    if (
      isLoading ||
      !user ||
      workbenchStartupReady
    ) {
      return undefined
    }

    const timer = window.setTimeout(() => {
      console.warn(
        `[KCoder Studio] Workbench startup has not completed after ${WORKBENCH_STARTUP_REVEAL_TIMEOUT_MS}ms; revealing shell while requests continue.`
      )
      setWorkbenchStartupRevealTimedOut(true)
    }, WORKBENCH_STARTUP_REVEAL_TIMEOUT_MS)

    return () => window.clearTimeout(timer)
  }, [activeAppKey, isLoading, path, user, workbenchStartupReady])

  if (isLoading) {
    const loading = (
      <LocalRuntimeInitializer
        accountReady={false}
        initialCloudConnection={initialCloudConnection}
        startupReady={false}
        waitForInitialPage={isGateway}
      >
        <PageLoadingState fullScreen />
      </LocalRuntimeInitializer>
    )
    return isGateway ? <CodexHomeInitializer>{loading}</CodexHomeInitializer> : loading
  }

  if (!user) {
    return (
      <main data-kcoder-startup-ready="true" className="flex min-h-dvh items-center justify-center bg-background p-6 text-text-primary">
        <p role="status" data-testid="studio-gateway-required">{t('workbench.studio_gateway_required')}</p>
      </main>
    )
  }

  return (
    <CodexHomeInitializer>
      <LocalRuntimeInitializer
        initialCloudConnection={initialCloudConnection}
        startupReady={workbenchStartupReady || workbenchStartupRevealTimedOut}
        waitForInitialPage
      >
        <div
          className={cn(
            'flex h-dvh flex-col overflow-hidden bg-surface',
            titlebarOverlaysContent && 'relative'
          )}
        >
          <DesktopMenuBar />
          {showChromeTitlebar && (
            <ChromeTitlebar
              tabs={tabs}
              activeKey={activeAppKey}
              onNavigate={appKey =>
                appKey === 'todo' ? navigateTo('/todo') : navigateToApp(appKey)
              }
              beforeTabs={<TitlebarSidebarToggle />}
              afterTabs={<AppUpdateTitlebarButton />}
              iconOnlyTabs={isGateway}
              className={
                titlebarOverlaysContent
                  ? 'absolute inset-x-0 top-0 z-system bg-transparent'
                  : undefined
              }
            />
          )}
          <div className="min-h-0 flex-1 overflow-hidden">
            <SidebarScrollPositionContext.Provider value={sidebarScrollPosition}>
              <AppRoutes
                onWorkbenchStartupReadyChange={setWorkbenchStartupReady}
                onOpenKCoderForAppshot={isGateway ? openKCoderForAppshot : undefined}
              />
            </SidebarScrollPositionContext.Provider>
          </div>
          <KCoderDevInstanceBadge />
        </div>
      </LocalRuntimeInitializer>
    </CodexHomeInitializer>
  )
}

function KCoderDevInstanceBadge() {
  const info = getKCoderDevInstanceInfo()
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(true)
  const [position, setPosition] = useState<CSSProperties>()
  const draggedRef = useRef(false)
  if (!info) return null

  const rows = getKCoderDevInstanceRows(info)
  const popoverAbove = typeof position?.top !== 'number' || position.top > window.innerHeight / 2
  const popoverAlignRight =
    typeof position?.left !== 'number' || position.left > window.innerWidth / 2
  const copyValue = async (key: string, value: string) => {
    await navigator.clipboard?.writeText(value)
    setCopiedKey(key)
    window.setTimeout(() => setCopiedKey(current => (current === key ? null : current)), 1200)
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    const root = event.currentTarget.parentElement
    if (!root) return
    const startX = event.clientX
    const startY = event.clientY
    const startRect = root.getBoundingClientRect()
    draggedRef.current = false

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const deltaX = moveEvent.clientX - startX
      const deltaY = moveEvent.clientY - startY
      if (!draggedRef.current && Math.hypot(deltaX, deltaY) < 4) return
      draggedRef.current = true
      setPosition({
        bottom: 'auto',
        right: 'auto',
        left: Math.min(
          Math.max(0, window.innerWidth - startRect.width),
          Math.max(0, startRect.left + deltaX)
        ),
        top: Math.min(
          Math.max(0, window.innerHeight - startRect.height),
          Math.max(0, startRect.top + deltaY)
        ),
      })
    }
    const stopDragging = () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', stopDragging)
      window.removeEventListener('pointercancel', stopDragging)
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', stopDragging)
    window.addEventListener('pointercancel', stopDragging)
  }

  const handleTriggerClick = () => {
    if (draggedRef.current) {
      draggedRef.current = false
      return
    }
    if (collapsed) setCollapsed(false)
  }

  return (
    <div
      data-testid="kcoder-dev-instance-badge"
      style={position}
      className="group pointer-events-auto fixed bottom-3 right-3 z-critical max-w-[min(460px,calc(100vw-1.5rem))]"
    >
      <button
        type="button"
        data-testid="kcoder-dev-instance-trigger"
        onClick={handleTriggerClick}
        onPointerDown={handlePointerDown}
        aria-label={collapsed ? 'Expand development instance info' : 'Development instance info'}
        className={cn(
          'ml-auto flex cursor-grab items-center justify-center border border-border/80 bg-background/95 text-xs font-medium text-text-secondary shadow-[0_8px_24px_rgba(0,0,0,0.12)] backdrop-blur active:cursor-grabbing',
          collapsed
            ? 'h-8 w-8 rounded-full'
            : 'max-w-[min(240px,calc(100vw-1.5rem))] rounded-md px-2.5 py-1.5'
        )}
      >
        {collapsed ? (
          <Info className="h-4 w-4" />
        ) : (
          <span className="truncate text-text-primary">{info.title}</span>
        )}
      </button>
      <div
        className={cn(
          'pointer-events-none absolute w-[min(460px,calc(100vw-1.5rem))] text-xs opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100',
          popoverAbove ? 'bottom-full pb-2' : 'top-full pt-2',
          popoverAlignRight ? 'right-0' : 'left-0'
        )}
      >
        <div className="rounded-lg border border-border/80 bg-background/98 p-2 shadow-[0_18px_48px_rgba(0,0,0,0.18)] backdrop-blur">
          <div className="mb-1 flex items-center justify-between px-2 py-1">
            <span className="font-medium text-text-primary">Development instance</span>
            {!collapsed && (
              <button
                type="button"
                data-testid="collapse-kcoder-dev-instance-button"
                className="flex h-7 w-7 items-center justify-center rounded-md text-text-secondary hover:bg-black/[0.04] hover:text-text-primary"
                title="Collapse to movable icon"
                aria-label="Collapse development instance info"
                onClick={() => setCollapsed(true)}
              >
                <Minimize2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <div className="space-y-1">
            {rows.map(row => (
              <div
                key={row.key}
                className="grid grid-cols-[7.5rem_minmax(0,1fr)_2rem] items-center gap-2 rounded-md px-2 py-1 hover:bg-surface"
              >
                <div className="text-text-muted">{row.label}</div>
                <div
                  className="min-w-0 truncate font-mono text-xs text-text-primary"
                  title={row.value}
                >
                  {row.value}
                </div>
                <button
                  type="button"
                  data-testid={`copy-kcoder-dev-${row.key}-button`}
                  className="flex h-7 w-7 items-center justify-center rounded-md text-text-secondary hover:bg-black/[0.04] hover:text-text-primary"
                  title={`Copy ${row.label}`}
                  aria-label={`Copy ${row.label}`}
                  onClick={() => void copyValue(row.key, row.value)}
                >
                  {copiedKey === row.key ? (
                    <Check className="h-3.5 w-3.5 text-primary" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function TitlebarSidebarToggle() {
  const { t } = useTranslation('common')
  const sidebarShortcut = useConfiguredKeybinding(TOGGLE_SIDEBAR_COMMAND)
  const { sidebarCollapsed, setSidebarCollapsed } = useDesktopSidebarCollapsed()
  const label = sidebarCollapsed
    ? t('workbench.expand_sidebar', '展开侧边栏')
    : t('workbench.collapse_sidebar', '收起侧边栏')

  return (
    <TitlebarTooltip
      label={t('workbench.toggle_sidebar', '切换边栏')}
      shortcut={sidebarShortcut ?? undefined}
      align="start"
    >
      <button
        type="button"
        data-testid={sidebarCollapsed ? 'expand-sidebar-button' : 'collapse-sidebar-button'}
        onClick={() => {
          if (!requestDesktopSidebarToggle()) {
            setSidebarCollapsed(!sidebarCollapsed)
          }
        }}
        className={DESKTOP_TOP_BAR_BUTTON_CLASS}
        aria-label={label}
        aria-pressed={sidebarCollapsed}
      >
        <PanelLeft />
      </button>
    </TitlebarTooltip>
  )
}
