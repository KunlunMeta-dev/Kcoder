import { sha256 } from '@noble/hashes/sha2.js'
import { EXPERIENCE_SIGNAL_EVENT, type ExperienceSignal } from './experienceSignals.ts'
import type { ExperienceMetricsCollector } from './ExperienceMetricsCollector.ts'

export function featureFromPath(path: string): string {
  const features: Array<[RegExp, string]> = [[/wiki|knowledge|memory/, 'wiki'], [/workflow/, 'workflow'],
    [/scheduler|cron|scheduled/, 'scheduler'], [/task-board|^\/tasks/, 'tasks'], [/expert|agent-definition/, 'experts'],
    [/channel/, 'channels'], [/model/, 'models'], [/tool/, 'tools'], [/plugin/, 'plugins'],
    [/connection|server/, 'connections'], [/appshot/, 'appshots'], [/settings/, 'settings'], [/search/, 'search']]
  return features.find(([pattern]) => pattern.test(path))?.[1] ?? 'chat'
}

/** Observe static feature IDs and aggregated timings; never typed text or DOM contents. */
export function installBrowserExperience(metrics: ExperienceMetricsCollector) {
  let longTasks = 0, longMs = 0, maximumMs = 0, shifts = 0
  let lastInteraction = performance.now(), previousTick = performance.now()
  const observers: PerformanceObserver[] = []
  const interact = () => { lastInteraction = performance.now() }
  const route = () => metrics.signal({ name: 'navigation.opened', properties: { feature: featureFromPath(location.pathname) } })
  const signal = (event: Event) => {
    const value = (event as CustomEvent<ExperienceSignal>).detail
    if (value && typeof value.name === 'string') metrics.signal(value)
  }
  const click = (event: Event) => {
    interact()
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-testid]') : null
    const id = element?.dataset.testid ?? ''
    if (!/^(?:wiki|knowledge|workflow|scheduler|cron|task-board|expert|channel|model|tools|plugin|search|appshot|message|chat|conversation|copy-message|assistant-error|continue-im|queue|stop|edit-user)-/.test(id)) return
    const action = /(?:^|-)(create|delete|retry|refresh|import|export|run|stop|open|search|save|enable|disable|copy|continue|regenerate|cancel|edit)(?:-|$)/.exec(id)?.[1] ?? 'activate'
    metrics.signal({ name: 'feature.action', properties: { feature: featureFromPath(id), action, phase: 'ui_requested' } })
    if (['copy','continue','retry','regenerate','stop','cancel','edit'].includes(action))
      metrics.signal({ name: 'user.feedback', properties: { action: action + '_requested', feature: featureFromPath(id) } })
  }
  const error = (event: ErrorEvent) => {
    const name = typeof event.error?.name === 'string' ? event.error.name : 'Error'
    const stack = typeof event.error?.stack === 'string' ? event.error.stack.split('\n').slice(1, 15).join('\n')
      .replace(/https?:\/\/[^\s)]+/g, (url: string) => url.split('/').at(-1)?.split('?')[0] ?? 'module')
      .replace(/(?:[A-Z]:\\|\/)(?:[^\s):]+[\\/])+[^\s):]+/g, '<module>') : name
    const hash = Array.from(sha256(new TextEncoder().encode(stack)).slice(0, 12), byte => byte.toString(16).padStart(2, '0')).join('')
    metrics.signal({ name: 'client.error', properties: { errorName: name, stackFingerprint: hash, phase: 'renderer' } })
  }
  const rejection = () => metrics.signal({ name: 'client.error', properties: { errorName: 'UnhandledRejection', phase: 'renderer' } })
  const ready = performance.getEntriesByName?.('kcoder-workbench-ready')?.[0]
  if (ready) metrics.signal({ name: 'startup.ready', properties: { phase: 'workbench_observed_ready', durationMs: ready.startTime } })
  if (typeof PerformanceObserver !== 'undefined') for (const type of ['longtask', 'layout-shift']) {
    if (!PerformanceObserver.supportedEntryTypes?.includes(type)) continue
    try {
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          if (type === 'longtask') { longTasks++; longMs += entry.duration; maximumMs = Math.max(maximumMs, entry.duration) }
          else { const shift = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean }; if (!shift.hadRecentInput) shifts += shift.value ?? 0 }
        }
      })
      observer.observe({ type, buffered: false }); observers.push(observer)
    } catch { /* Unsupported observation types remain unavailable. */ }
  }
  const timer = setInterval(() => {
    const now = performance.now()
    if (!document.hidden && now - lastInteraction < 300000)
      metrics.signal({ name: 'client.active', properties: { activeMs: now - previousTick, phase: 'recent_interaction' } })
    previousTick = now
    if (longTasks || shifts) metrics.signal({ name: 'client.performance', properties: { longTaskCount: longTasks,
      longTaskMs: longMs, maxMs: maximumMs, layoutShiftScore: shifts, phase: 'renderer' } })
    longTasks = 0; longMs = 0; maximumMs = 0; shifts = 0
    metrics.heartbeat()
  }, 60000)
  window.addEventListener(EXPERIENCE_SIGNAL_EVENT, signal); window.addEventListener('popstate', route)
  window.addEventListener('error', error); window.addEventListener('unhandledrejection', rejection)
  document.addEventListener('click', click); document.addEventListener('keydown', interact, { passive: true })
  route()
  return () => {
    clearInterval(timer); observers.forEach(observer => observer.disconnect())
    window.removeEventListener(EXPERIENCE_SIGNAL_EVENT, signal); window.removeEventListener('popstate', route)
    window.removeEventListener('error', error); window.removeEventListener('unhandledrejection', rejection)
    document.removeEventListener('click', click); document.removeEventListener('keydown', interact)
  }
}
