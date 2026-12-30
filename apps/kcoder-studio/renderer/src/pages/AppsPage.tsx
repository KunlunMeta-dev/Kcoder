import { BrainCircuit, Loader2, Search, TerminalSquare } from 'lucide-react'
import { usePageSurfaceTransition } from '@/components/layout/pageTransitionAnimation'
import type { ComponentType, Ref, UIEvent } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createDeviceApi } from '@/api/devices'
import { createHttpClient } from '@/api/http'
import { createUserApi } from '@/api/users'
import type { WegentInstalledConnectorApp } from '@/api/cloud/connectorApps'
import type { UserRuntimeConfig, UserProxyConfig } from '@/api/users'
import { getRuntimeConfig } from '@/config/runtime'
import { appsPageSectionExtensions } from '@extensions/apps'
import { useTranslation } from '@/hooks/useTranslation'
import { isKCoderGatewayPage } from '@/kcoder/gatewayRpc'
import { navigateTo } from '@/lib/navigation'
import type { DeviceInfo } from '@/types/devices'
import { useDesktopSidebarCollapsed } from '@/components/layout/useDesktopSidebarCollapsed'
import { cn } from '@/lib/utils'
import { useAppearance } from '@/features/appearance'
import { resolveUiTypographyVariables } from '@/features/appearance/typography'

interface AppsPageState {
  devices: DeviceInfo[]
  codexConfig: UserRuntimeConfig | null
  proxyConfig: UserProxyConfig | null
  installedApps: WegentInstalledConnectorApp[]
  isLoading: boolean
  error: string | null
}

interface AppCardData {
  title: string
  description: string
  icon: ComponentType<{ className?: string }>
  iconClassName: string
  status: string
  statusTone: 'online' | 'warning' | 'neutral'
  meta: string
  action: string
  onClick: () => void
}

const initialState: AppsPageState = {
  devices: [],
  codexConfig: null,
  proxyConfig: null,
  installedApps: [],
  isLoading: true,
  error: null,
}

type AppsSection = 'overview' | 'coding-agent' | 'installed-apps' | string

function getAppsSectionFromLocation(): AppsSection {
  const section = new URLSearchParams(window.location.search).get('section')
  if (!section) return 'overview'

  if (
    section === 'coding-agent' ||
    section === 'installed-apps' ||
    appsPageSectionExtensions.some(extension => extension.key === section)
  ) {
    return section
  }
  return 'overview'
}

const HEADER_COLLAPSE_DISTANCE = 96

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function interpolate(start: number, end: number, progress: number): number {
  return start + (end - start) * progress
}

function createAppsPageApis() {
  const { apiBaseUrl } = getRuntimeConfig()
  const client = createHttpClient({ baseUrl: apiBaseUrl })
  return {
    deviceApi: createDeviceApi(client),
    userApi: createUserApi(client),
    connectorAppsApi: {
      async listInstalled() {
        const response = await client.get<{ apps?: WegentInstalledConnectorApp[] }>(
          '/apps/installed',
          {}
        )
        return Array.isArray(response.apps) ? response.apps : []
      },
    },
  }
}

function countOnlineDevices(devices: DeviceInfo[]): number {
  return devices.filter(device => device.status === 'online').length
}

function getSlotUsage(devices: DeviceInfo[]) {
  return devices.reduce(
    (result, device) => ({
      used: result.used + (device.slot_used ?? 0),
      total: result.total + (device.slot_max ?? 0),
    }),
    { used: 0, total: 0 }
  )
}

function getLatestExecutorVersion(devices: DeviceInfo[]): string {
  const onlineDevice = devices.find(device => device.status !== 'offline')
  return onlineDevice?.executor_version || '--'
}

function percent(value: number, max: number): number {
  if (max <= 0) return 0
  return Math.min(100, Math.round((value / max) * 100))
}

function StatusPill({ label, tone }: { label: string; tone: 'online' | 'warning' | 'neutral' }) {
  const classNameByTone = {
    online: 'bg-primary/10 text-primary',
    warning: 'bg-orange-500/10 text-orange-600',
    neutral: 'bg-muted text-text-muted',
  }

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${classNameByTone[tone]}`}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {label}
    </span>
  )
}

function MetricRow({
  label,
  value,
  max,
  display,
}: {
  label: string
  value: number
  max: number
  display: string
}) {
  return (
    <div className="grid grid-cols-[76px_minmax(0,1fr)_46px] items-center gap-3 text-xs text-text-secondary">
      <span>{label}</span>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <span
          className="block h-full rounded-full bg-gradient-to-r from-primary to-sky-400"
          style={{ width: `${percent(value, max)}%` }}
        />
      </div>
      <strong className="text-right text-text-primary">{display}</strong>
    </div>
  )
}

type Translate = (key: string) => string
const navItems = (t: Translate) => [
  { key: 'overview', label: t('workbench.apps_overview') },
  ...appsPageSectionExtensions.map(extension => ({
    key: extension.key,
    label: extension.label,
  })),
  { key: 'coding-agent', label: t('workbench.apps_agents') },
  { key: 'installed-apps', label: t('workbench.apps_installed') },
]

function SidebarNav({
  activeSection,
  onSelect,
}: {
  activeSection: AppsSection
  onSelect: (section: AppsSection) => void
}) {
  const { t } = useTranslation('common')
  return (
    <aside
      data-testid="apps-sidebar-nav"
      className="hidden min-h-0 flex-col rounded-xl border border-border/60 bg-background p-3 shadow-[0_3px_16px_rgba(0,0,0,0.04)] md:flex"
    >
      <div className="flex items-center gap-3 px-2 pb-4 pt-2">
        <div className="grid h-9 w-9 place-items-center rounded-xl bg-gradient-to-br from-primary to-sky-500 text-sm font-bold text-white">
          A
        </div>
        <div>
          <div className="text-sm font-semibold text-text-primary">
            {t('workbench.apps_center')}
          </div>
          <div className="text-xs text-text-muted">{t('workbench.apps_caption')}</div>
        </div>
      </div>

      <div className="mt-1 text-xs font-bold uppercase tracking-[0.12em] text-text-muted">
        {t('workbench.apps_manage')}
      </div>
      <div className="mt-2 space-y-1">
        {navItems(t).map(item => (
          <button
            key={item.key}
            type="button"
            data-testid={`apps-nav-${item.key}`}
            onClick={() => onSelect(item.key)}
            className={`flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm font-medium ${
              activeSection === item.key
                ? 'bg-primary/10 text-primary'
                : 'text-text-secondary hover:bg-muted hover:text-text-primary'
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-current" />
            {item.label}
          </button>
        ))}
      </div>

      <div className="mt-auto" />
    </aside>
  )
}

function SectionTabs({
  activeSection,
  onSelect,
}: {
  activeSection: AppsSection
  onSelect: (section: AppsSection) => void
}) {
  const { t } = useTranslation('common')
  return (
    <div
      data-testid="apps-section-tabs"
      className="border-b border-border/70 bg-background px-4 py-3 md:hidden"
    >
      <div className="flex gap-2 overflow-x-auto">
        {navItems(t).map(item => (
          <button
            key={item.key}
            type="button"
            data-testid={`apps-mobile-nav-${item.key}`}
            onClick={() => onSelect(item.key)}
            className={`h-10 shrink-0 rounded-full px-4 text-sm font-semibold ${
              activeSection === item.key
                ? 'bg-primary text-white'
                : 'border border-border bg-background text-text-secondary'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  )
}

function ExecutorStatusCard({ devices }: { devices: DeviceInfo[] }) {
  const { t } = useTranslation('common')
  const slotUsage = getSlotUsage(devices)
  const onlineCount = countOnlineDevices(devices)
  const version = getLatestExecutorVersion(devices)

  return (
    <article className="studio-card-spacing rounded-3xl border border-border bg-background">
      <div className="flex items-center justify-between gap-3">
        <div className="text-sm font-bold text-text-primary">{t('workbench.apps_executor')}</div>
        <StatusPill
          label={onlineCount > 0 ? t('workbench.apps_running') : t('workbench.apps_offline')}
          tone={onlineCount > 0 ? 'online' : 'neutral'}
        />
      </div>
      <div className="mt-5 space-y-3">
        <MetricRow
          label={t('workbench.apps_slots')}
          value={slotUsage.used}
          max={slotUsage.total}
          display={`${slotUsage.used}/${slotUsage.total || 0}`}
        />
        <MetricRow
          label={t('workbench.apps_online')}
          value={onlineCount}
          max={Math.max(devices.length, 1)}
          display={`${onlineCount}`}
        />
        <MetricRow
          label={t('workbench.apps_version')}
          value={version === '--' ? 0 : 1}
          max={1}
          display={version}
        />
      </div>
    </article>
  )
}

function HeroSection() {
  const { t } = useTranslation('common')
  return (
    <article className="studio-card-spacing relative overflow-hidden rounded-3xl border border-border bg-background">
      <div className="pointer-events-none absolute -right-16 -top-16 h-56 w-56 rounded-full bg-primary/10 blur-2xl" />
      <div className="relative max-w-2xl text-heading-lg font-medium leading-tight tracking-[-0.04em] text-text-primary">
        {t('workbench.apps_tab', '应用')}
      </div>
      <p className="relative mt-3 max-w-3xl text-sm leading-7 text-text-secondary">
        {t('workbench.apps_hero')}
      </p>
      <div className="relative mt-5 flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="apps-open-codex-button"
          onClick={() => navigateTo('/settings/personal/models')}
          className="inline-flex h-9 items-center rounded-full bg-text-primary px-4 text-sm font-semibold text-background hover:opacity-90"
        >
          {t('workbench.apps_open_models')}
        </button>
        <button
          type="button"
          onClick={() => navigateTo('/settings/personal/proxy')}
          className="inline-flex h-9 items-center rounded-full border border-border bg-background px-4 text-sm font-semibold text-text-primary hover:bg-muted"
        >
          {t('workbench.apps_open_proxy')}
        </button>
      </div>
    </article>
  )
}

function AppsPageHeader({
  collapseProgress,
  query,
  onQueryChange,
  headerRef,
}: {
  collapseProgress: number
  query: string
  onQueryChange: (query: string) => void
  headerRef?: Ref<HTMLDivElement>
}) {
  const { t } = useTranslation('common')
  const { appearance } = useAppearance()
  const typography = resolveUiTypographyVariables(appearance.uiFontSize)
  const detailOpacity = 1 - collapseProgress
  const headerPadding = interpolate(20, 8, collapseProgress)
  const titleFontSize = interpolate(
    Number.parseFloat(typography['--text-heading-lg']),
    Number.parseFloat(typography['--text-heading-md']),
    collapseProgress
  )
  const titleLineHeight = titleFontSize * 1.33
  const eyebrowHeight = interpolate(18, 0, collapseProgress)
  const descriptionHeight = interpolate(24, 0, collapseProgress)
  const titleMarginTop = interpolate(4, 0, collapseProgress)
  const searchHeight = interpolate(44, 40, collapseProgress)

  return (
    <div
      ref={headerRef}
      data-testid="apps-page-header"
      data-collapse-progress={collapseProgress.toFixed(2)}
      className="sticky top-0 z-10 flex flex-col gap-3 border-b border-border/70 bg-background/90 backdrop-blur-xl lg:flex-row lg:items-center lg:justify-between"
      style={{
        padding: `${headerPadding}px`,
      }}
    >
      <div className="min-w-0 flex-1">
        <div
          className="overflow-hidden text-xs font-bold uppercase tracking-[0.12em] text-primary"
          style={{
            height: `${eyebrowHeight}px`,
            opacity: detailOpacity,
          }}
          aria-hidden={collapseProgress >= 0.98}
        >
          App Center
        </div>
        <h1
          className="truncate font-bold text-text-primary"
          style={{
            fontSize: `${titleFontSize}px`,
            lineHeight: `${titleLineHeight}px`,
            marginTop: `${titleMarginTop}px`,
          }}
        >
          {t('workbench.apps_headline')}
        </h1>
        <p
          className="max-w-2xl overflow-hidden text-sm leading-6 text-text-secondary"
          style={{
            height: `${descriptionHeight}px`,
            marginTop: `${interpolate(8, 0, collapseProgress)}px`,
            opacity: detailOpacity,
          }}
          aria-hidden={collapseProgress >= 0.98}
        >
          {t('workbench.apps_subline')}
        </p>
      </div>
      <label className="relative min-w-0 lg:w-80">
        <Search
          className="absolute left-3 h-4 w-4 text-text-muted"
          style={{ top: `${(searchHeight - 16) / 2}px` }}
        />
        <input
          data-testid="apps-search-input"
          type="search"
          value={query}
          onChange={event => onQueryChange(event.target.value)}
          className="w-full rounded-full border border-border bg-background pl-9 pr-4 text-sm text-text-primary outline-none placeholder:text-text-muted"
          style={{ height: `${searchHeight}px` }}
          placeholder={t('workbench.apps_search_hint')}
          aria-label={t('workbench.apps_search')}
        />
      </label>
    </div>
  )
}

function AppCard({ app }: { app: AppCardData }) {
  const Icon = app.icon

  return (
    <article className="studio-card-spacing flex min-h-44 flex-col rounded-2xl border border-border bg-background transition-[border-color,box-shadow] hover:border-primary/40 hover:shadow-[0_12px_28px_rgba(15,23,42,0.07)]">
      <div className="flex items-start justify-between gap-3">
        <div className={`grid h-11 w-11 place-items-center rounded-2xl ${app.iconClassName}`}>
          <Icon className="h-5 w-5" />
        </div>
        <StatusPill label={app.status} tone={app.statusTone} />
      </div>
      <div className="mt-4 text-sm font-bold text-text-primary">{app.title}</div>
      <p className="mt-2 text-sm leading-6 text-text-secondary">{app.description}</p>
      <div className="mt-auto flex items-center justify-between gap-3 pt-4">
        <button
          type="button"
          onClick={app.onClick}
          className="text-sm font-bold text-primary hover:underline"
        >
          {app.action}
        </button>
        <span className="truncate text-xs text-text-muted">{app.meta}</span>
      </div>
    </article>
  )
}

function SummaryCard({ value, label }: { value: string; label: string }) {
  return (
    <article className="studio-card-spacing rounded-2xl border border-border bg-background">
      <div className="text-heading-lg font-medium tracking-[-0.04em] text-text-primary">
        {value}
      </div>
      <div className="mt-1 text-xs text-text-muted">{label}</div>
    </article>
  )
}

function InstalledAppsSection({ apps }: { apps: WegentInstalledConnectorApp[] }) {
  const { t } = useTranslation('common')
  if (apps.length === 0) {
    return (
      <section
        data-testid="installed-apps-empty"
        className="studio-card-spacing rounded-2xl border border-border bg-background"
      >
        <div className="max-w-xl">
          <h2 className="heading-base text-text-primary">{t('workbench.apps_installed')}</h2>
          <p className="mt-2 text-sm leading-6 text-text-secondary">{t('workbench.apps_empty')}</p>
        </div>
      </section>
    )
  }

  return (
    <section data-testid="installed-apps-section">
      <div className="mb-4 flex items-end justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold tracking-[-0.02em] text-text-primary">
            {t('workbench.apps_installed')}
          </h2>
          <p className="mt-1 text-sm text-text-muted">{t('workbench.apps_connected')}</p>
        </div>
      </div>
      <div className="grid gap-3 xl:grid-cols-2">
        {apps.map(app => (
          <article
            key={app.id}
            data-testid={`installed-app-${app.slug}`}
            className="studio-card-spacing rounded-2xl border border-border bg-background"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-bold text-text-primary">
                  {app.name || app.runtime_name || app.slug}
                </h3>
                <p className="mt-1 line-clamp-2 text-sm leading-6 text-text-secondary">
                  {app.description || t('workbench.apps_managed')}
                </p>
              </div>
              <StatusPill
                label={
                  app.callable ? t('workbench.apps_callable') : t('workbench.apps_unavailable')
                }
                tone={app.callable ? 'online' : 'neutral'}
              />
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {(app.tool_summaries ?? []).slice(0, 6).map(tool => (
                <span
                  key={tool.name}
                  className="rounded-full border border-border bg-surface px-2.5 py-1 text-xs text-text-secondary"
                >
                  {tool.raw_tool_name || tool.name}
                </span>
              ))}
            </div>
            <div className="mt-4 flex items-center justify-between gap-3 border-t border-border pt-3">
              <span className="truncate text-xs text-text-muted">
                {app.runtime_name || app.slug}
              </span>
              {app.slug === 'wegent-sites' && (
                <button
                  type="button"
                  data-testid="installed-app-open-sites"
                  onClick={() => navigateTo('/sites')}
                  className="h-8 rounded-lg border border-border px-3 text-sm font-semibold text-text-primary hover:bg-muted"
                >
                  {t('workbench.apps_sites')}
                </button>
              )}
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}

function buildRecommendedApps(state: AppsPageState, t: Translate): AppCardData[] {
  const proxyConfigured = state.proxyConfig?.configured ?? false
  const codexConfigured = state.codexConfig?.configured ?? false

  return [
    {
      title: 'Claude Code',
      description: t('workbench.apps_claude'),
      icon: TerminalSquare,
      iconClassName: 'bg-gradient-to-br from-orange-400 to-red-500 text-white',
      status: proxyConfigured ? t('workbench.apps_proxied') : t('workbench.apps_pending'),
      statusTone: proxyConfigured ? 'online' : 'warning',
      meta: proxyConfigured ? t('workbench.apps_proxy_ready') : t('workbench.apps_no_proxy'),
      action: proxyConfigured ? t('workbench.apps_open') : t('workbench.apps_setup'),
      onClick: () => navigateTo('/settings/personal/proxy'),
    },
    {
      title: t('workbench.apps_models'),
      description: t('workbench.apps_model_intro'),
      icon: BrainCircuit,
      iconClassName: 'bg-gradient-to-br from-slate-900 to-slate-500 text-white',
      status: codexConfigured ? t('workbench.apps_authed') : t('workbench.apps_needs_auth'),
      statusTone: codexConfigured ? 'online' : 'warning',
      meta: codexConfigured ? t('workbench.apps_saved') : t('workbench.apps_missing'),
      action: codexConfigured ? t('workbench.apps_open') : t('workbench.apps_setup'),
      onClick: () => navigateTo('/settings/personal/models'),
    },
  ]
}

export function AppsPage() {
  return isKCoderGatewayPage() ? <GatewayAppsPage /> : <LegacyAppsPage />
}

function GatewayAppsPage() {
  const { t } = useTranslation('common')
  const pageSurface = usePageSurfaceTransition<HTMLElement>('apps')
  return (
    <main
      ref={pageSurface}
      data-studio-page-content="true"
      data-testid="apps-page"
      className="flex-1 overflow-auto p-5 text-text-primary"
    >
      <h1 className="heading-base">{t('workbench.apps_tab', '应用')}</h1>
      <p data-testid="gateway-apps-unavailable" className="mt-2 text-sm text-text-secondary">
        {t('workbench.gateway_apps_unavailable', '当前 Gateway 未提供云端应用中心。')}
      </p>
    </main>
  )
}

function LegacyAppsPage() {
  const { t } = useTranslation('common')
  const { sidebarCollapsed } = useDesktopSidebarCollapsed()
  const [query, setQuery] = useState('')
  const [state, setState] = useState<AppsPageState>(initialState)
  const [activeSection, setActiveSection] = useState<AppsSection>(() =>
    getAppsSectionFromLocation()
  )
  const pageSurface = usePageSurfaceTransition<HTMLDivElement>(activeSection)
  const [headerCollapseProgress, setHeaderCollapseProgress] = useState(0)
  const scrollFrameRef = useRef<number | null>(null)
  // The sticky header shrinks while scrolling. Give the lost height back at
  // the end of the scroll content so the scroll range stays constant;
  // otherwise near the bottom the browser clamps scrollTop, the header
  // re-expands and the page oscillates.
  const headerRef = useRef<HTMLDivElement>(null)
  const expandedHeaderHeightRef = useRef(0)
  const [headerCollapsedBy, setHeaderCollapsedBy] = useState(0)
  useLayoutEffect(() => {
    const height = headerRef.current?.offsetHeight ?? 0
    if (headerCollapseProgress === 0) expandedHeaderHeightRef.current = height
    setHeaderCollapsedBy(Math.max(0, expandedHeaderHeightRef.current - height))
  }, [headerCollapseProgress])

  useEffect(() => {
    let cancelled = false
    const { deviceApi, userApi, connectorAppsApi } = createAppsPageApis()

    Promise.all([
      deviceApi.getAllDevices(),
      userApi.getRuntimeConfig('codex'),
      userApi.getProxyConfig(),
      connectorAppsApi.listInstalled(),
    ])
      .then(([devices, codexConfig, proxyConfig, installedApps]) => {
        if (cancelled) return
        setState({
          devices,
          codexConfig,
          proxyConfig,
          installedApps,
          isLoading: false,
          error: null,
        })
      })
      .catch(error => {
        if (cancelled) return
        setState(prev => ({
          ...prev,
          isLoading: false,
          error: error instanceof Error ? error.message : '',
        }))
      })

    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const syncSectionFromLocation = () => {
      setActiveSection(getAppsSectionFromLocation())
    }
    window.addEventListener('popstate', syncSectionFromLocation)
    return () => window.removeEventListener('popstate', syncSectionFromLocation)
  }, [])

  useEffect(() => {
    return () => {
      if (scrollFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollFrameRef.current)
      }
    }
  }, [])

  const handleScroll = useCallback((event: UIEvent<HTMLElement>) => {
    const scrollTop = event.currentTarget.scrollTop

    if (scrollFrameRef.current !== null) {
      window.cancelAnimationFrame(scrollFrameRef.current)
    }

    scrollFrameRef.current = window.requestAnimationFrame(() => {
      const nextProgress = clamp(scrollTop / HEADER_COLLAPSE_DISTANCE, 0, 1)
      setHeaderCollapseProgress(nextProgress)
      scrollFrameRef.current = null
    })
  }, [])

  const onlineCount = countOnlineDevices(state.devices)
  const slotUsage = getSlotUsage(state.devices)
  const recommendedApps = buildRecommendedApps(state, t)
  const search = query.trim().toLocaleLowerCase()
  const matches = (...fields: (string | null | undefined)[]) =>
    fields.some(value => value?.toLocaleLowerCase().includes(search))
  const matchingCards = recommendedApps.filter(app =>
    matches(app.title, app.description, app.meta, app.status)
  )
  const matchingApps = state.installedApps.filter(app =>
    matches(app.name, app.slug, app.runtime_name, app.description)
  )
  const selectSection = (section: AppsSection) => {
    setQuery('')
    setActiveSection(section)
  }
  const extensionSection = appsPageSectionExtensions.find(
    extension => extension.key === activeSection
  )

  return (
    <div
      ref={pageSurface}
      data-studio-page-content="true"
      data-testid="apps-page"
      data-sidebar-collapsed={sidebarCollapsed}
      className={cn(
        'grid h-full min-h-0 grid-cols-1 gap-1.5 overflow-hidden bg-transparent p-1.5',
        sidebarCollapsed ? 'md:grid-cols-1' : 'md:grid-cols-[220px_minmax(0,1fr)]'
      )}
    >
      {!sidebarCollapsed && <SidebarNav activeSection={activeSection} onSelect={selectSection} />}

      <section
        data-testid="apps-scroll-container"
        className="min-w-0 overflow-auto rounded-xl border border-border/60 bg-background shadow-[0_3px_16px_rgba(0,0,0,0.04)]"
        onScroll={handleScroll}
      >
        <AppsPageHeader
          collapseProgress={headerCollapseProgress}
          headerRef={headerRef}
          query={query}
          onQueryChange={setQuery}
        />
        <SectionTabs activeSection={activeSection} onSelect={selectSection} />

        <div className="p-5">
          {state.error !== null && (
            <div className="studio-card-spacing mb-4 rounded-2xl border border-red-500/20 bg-red-500/10 text-sm text-red-500">
              {state.error || t('workbench.apps_load_failed')}
            </div>
          )}

          {state.isLoading ? (
            <div className="flex h-80 items-center justify-center gap-3 text-sm text-text-secondary">
              <Loader2 className="h-5 w-5 animate-spin" />
              {t('common.loading', '加载中...')}
            </div>
          ) : search ? (
            <section className="space-y-4" aria-live="polite">
              {matchingCards.map(app => (
                <AppCard key={app.title} app={app} />
              ))}
              {matchingApps.length > 0 && <InstalledAppsSection apps={matchingApps} />}
              {!matchingCards.length && !matchingApps.length && (
                <p>{t('workbench.apps_no_results')}</p>
              )}
            </section>
          ) : extensionSection ? (
            extensionSection.render({ devices: state.devices })
          ) : activeSection === 'coding-agent' ? (
            <section className="grid gap-4 lg:grid-cols-2">
              {recommendedApps.map(app => (
                <AppCard key={app.title} app={app} />
              ))}
            </section>
          ) : activeSection === 'installed-apps' ? (
            <InstalledAppsSection apps={state.installedApps} />
          ) : (
            <>
              <div className="grid gap-4 lg:grid-cols-[minmax(0,1.45fr)_minmax(280px,0.75fr)]">
                <HeroSection />
                <ExecutorStatusCard devices={state.devices} />
              </div>

              <section className="mt-6">
                <div className="mb-4 flex items-end justify-between gap-4">
                  <div>
                    <h2 className="text-lg font-bold tracking-[-0.02em] text-text-primary">
                      {t('workbench.apps_recommended')}
                    </h2>
                    <p className="mt-1 text-sm text-text-muted">{t('workbench.apps_available')}</p>
                  </div>
                </div>
                <div className="grid gap-3 lg:grid-cols-3">
                  {recommendedApps.map(app => (
                    <AppCard key={app.title} app={app} />
                  ))}
                </div>
              </section>

              <section className="mt-6">
                <h2 className="text-lg font-bold tracking-[-0.02em] text-text-primary">
                  {t('workbench.apps_status')}
                </h2>
                <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                  <SummaryCard value={`${onlineCount}`} label={t('workbench.apps_online')} />
                  <SummaryCard
                    value={`${recommendedApps.length}`}
                    label={t('workbench.apps_builtin')}
                  />
                  <SummaryCard
                    value={`${slotUsage.total || 0}`}
                    label={t('workbench.apps_total')}
                  />
                  <SummaryCard
                    value={
                      state.proxyConfig?.configured
                        ? t('workbench.apps_configured')
                        : t('workbench.apps_unset')
                    }
                    label={t('workbench.apps_proxy')}
                  />
                </div>
              </section>
            </>
          )}
        </div>
        <div aria-hidden="true" style={{ height: headerCollapsedBy }} />
      </section>
    </div>
  )
}
