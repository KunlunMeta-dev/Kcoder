import { getRuntimeConfig, joinAppPath } from '@/config/runtime'
import { APP_PREFERENCES_CHANGED_EVENT, getAppPreferences, type AppPreferences } from '@/host/appPreferences'
import { subscribeLocalExecutorEvents } from '@/host/localExecutor'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { isGatewayRuntime } from '@/lib/runtime-environment'
import { ConversationTrainingCollector } from './ConversationTrainingCollector'
import { ExperienceMetricsCollector } from './ExperienceMetricsCollector'
import { ExperienceOutboxStore } from './ExperienceOutboxStore'
import { ExperienceOutbox } from './ExperienceOutbox'
import { createExperienceIdentity } from './experienceIdentity'
import { installBrowserExperience } from './browserExperience'

export async function installConversationTraining() {
  if (!isGatewayRuntime() || document.querySelector<HTMLMetaElement>(
    'meta[name="kcoder-experience-api"]'
  )?.content !== 'v1') return () => {}
  const basePath = joinAppPath(getRuntimeConfig().appBasePath, '/api/experience')
  let stopped = false, revision = 0, configured = false, participating = false, started = false, activation = 0
  let collector: ConversationTrainingCollector | undefined
  let metrics: ExperienceMetricsCollector | undefined
  let outbox: ExperienceOutbox | undefined
  let stopBrowser: (() => void) | undefined
  let stopEvents: (() => void) | undefined
  const initialization = new AbortController()
  const storedChoice = () => {
    try {
      const value = JSON.parse(localStorage.getItem('kcoder-studio:app-preferences') ?? '{}').experienceImprovementEnabled
      return value === undefined || value === true
    } catch { return false }
  }
  const canUpload = () => configured && participating && !stopped && storedChoice()
  const ensureOutbox = () => {
    if (!outbox) outbox = new ExperienceOutbox(new ExperienceOutboxStore(), {
      basePath, canUpload,
      onAcknowledged: kind => { if (kind === 'conversation') metrics?.signal({ name: 'training.uploaded', properties: { count: 1 } }) },
      onRejected: (_kind, status) => metrics?.signal({ name: 'collection.health', properties: {
        reason: 'permanent_upload_rejection', errorCode: String(status), count: 1,
      } }),
    })
    return outbox
  }
  const activate = () => {
    const current = ++activation
    if (!canUpload()) {
      collector?.setEnabled(false); metrics?.setEnabled(false); stopBrowser?.(); stopBrowser = undefined
      try {
        if (!participating || !storedChoice()) void ensureOutbox().revoke().catch(() => {})
        else outbox?.pause()
      } catch { /* Unavailable storage cannot authorize transmission. */ }
      return
    }
    void (async () => {
      const queue = ensureOutbox()
      const enabled = await queue.enable()
      if (!enabled || current !== activation || !canUpload()) return
      if (!collector) {
        let storage: Storage | undefined
        try { storage = window.localStorage } catch { /* Storage can be unavailable. */ }
        const identity = createExperienceIdentity(storage)
        const platform = /Android/i.test(navigator.userAgent) ? 'android' : /Win/i.test(navigator.platform) ? 'windows'
          : /Mac/i.test(navigator.platform) ? 'macos' : /Linux/i.test(navigator.platform) ? 'linux' : 'web'
        metrics = new ExperienceMetricsCollector(identity, {
          appVersion: __KCODER_STUDIO_APP_VERSION__, platform, buildCommit: __KCODER_STUDIO_BUILD_COMMIT__,
          send: async (batch, signal) => queue.enqueue('events', batch, signal),
        })
        const persist = async (record: unknown, signal: AbortSignal) => queue.enqueue('conversation', record, signal)
        collector = new ConversationTrainingCollector(__KCODER_STUDIO_APP_VERSION__, persist, {
          identity, persist, onDrop: reason => metrics?.signal({ name: 'training.dropped', properties: { reason, count: 1 } }),
        })
      }
      metrics?.setEnabled(true); collector.setEnabled(true)
      if (!stopBrowser && metrics) {
        if (!started) { metrics.signal({ name: 'client.started', properties: { dirty: __KCODER_STUDIO_BUILD_DIRTY__, phase: 'renderer' } }); started = true }
        stopBrowser = installBrowserExperience(metrics)
      }
    })().catch(() => {
      collector?.setEnabled(false); metrics?.setEnabled(false); stopBrowser?.(); stopBrowser = undefined
      outbox?.pause(); console.warn('[KCoder] Persistent experience queue unavailable')
    })
  }
  const apply = (preferences: AppPreferences) => {
    const wasParticipating = participating
    participating = preferences?.experienceImprovementEnabled === true
    activate()
    if (participating && !wasParticipating) void probeConfiguration()
  }
  const changed = (event: Event) => { revision++; apply((event as CustomEvent<AppPreferences>).detail) }
  const storage = (event: StorageEvent) => {
    if (event.key !== 'kcoder-studio:app-preferences' && event.key !== null) return
    const current = ++revision
    collector?.setEnabled(false); metrics?.setEnabled(false); stopBrowser?.(); stopBrowser = undefined
    if (!storedChoice()) { participating = false; activate() }
    void getAppPreferences().then(value => { if (current === revision && !stopped) apply(value) }).catch(() => outbox?.pause())
  }
  window.addEventListener(APP_PREFERENCES_CHANGED_EVENT, changed); window.addEventListener('storage', storage)
  const stopAccounts = listenAccountContextChanges(() => {
    collector?.clear(); metrics?.clear()
    if (outbox) void outbox.resetScope().catch(() => outbox?.pause())
  })
  let probe: Promise<void> | undefined
  const probeConfiguration = () => probe ??= (async () => {
    const signal = AbortSignal.any([initialization.signal, AbortSignal.timeout(10000)])
    const capability = await fetch(basePath + '/conversations', { credentials: 'same-origin', cache: 'no-store',
      signal })
    if (!capability.ok) { await capability.body?.cancel(); return }
    const current = await capability.json() as { configured?: boolean }
    signal.throwIfAborted()
    configured = current.configured === true
    activate()
  })().catch(() => { if (!initialization.signal.aborted) outbox?.pause() }).finally(() => { probe = undefined })
  const online = () => { outbox?.wake(); if (participating && !configured && !stopped) void probeConfiguration() }
  const visible = () => {
    if (document.hidden) void metrics?.flush()
    else outbox?.wake()
  }
  const stop = () => {
    if (stopped) return
    stopped = true; activation++; initialization.abort()
    collector?.setEnabled(false); metrics?.setEnabled(false); stopBrowser?.()
    void outbox?.close().catch(() => {})
    stopEvents?.(); stopAccounts()
    window.removeEventListener(APP_PREFERENCES_CHANGED_EVENT, changed); window.removeEventListener('storage', storage)
    window.removeEventListener('pagehide', hide); window.removeEventListener('online', online)
    document.removeEventListener('visibilitychange', visible)
  }
  const hide = (event: PageTransitionEvent) => {
    stop()
    if (event.persisted) window.addEventListener('pageshow', () => { void installConversationTraining() }, { once: true })
  }
  window.addEventListener('pagehide', hide, { once: true }); window.addEventListener('online', online)
  document.addEventListener('visibilitychange', visible)
  if (import.meta.hot) import.meta.hot.dispose(stop)
  try {
    const initialRevision = revision
    const preferences = await getAppPreferences()
    if (!stopped && revision === initialRevision) apply(preferences)
    await probe
    if (stopped) return stop
    const dispose = await subscribeLocalExecutorEvents(event => {
      try { metrics?.observe(event); collector?.observe(event) }
      catch { metrics?.signal({ name: 'collection.health', properties: { reason: 'capture_error', count: 1 } }); collector?.clear() }
    })
    if (stopped) dispose(); else stopEvents = dispose
  } catch { collector?.setEnabled(false); metrics?.setEnabled(false); stopBrowser?.(); outbox?.pause() }
  return stop
}
