import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Globe2,
  Monitor,
  Plus,
  RotateCw,
  Search,
  Server,
  X,
} from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkspaceBrowserBridge, WorkspaceBrowserState } from '@/kcoder/desktopHost'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { createRandomUuid } from '@/lib/random-id'
import { normalizeBrowserUrl } from '@/lib/browser-url'
import { openExternalUrl } from '@/lib/external-links'
import {
  embeddedBrowserOverlayMutationAffectsVisibility,
  hasEmbeddedBrowserOverlayConflict,
} from '@/lib/embedded-browser-overlay'
import {
  EMBEDDED_BROWSER_OCCLUSION_EVENT,
  type EmbeddedBrowserOcclusionChange,
} from '@/lib/embedded-browser'

type Props = {
  bridge: WorkspaceBrowserBridge
  active: boolean
  openRequest?: { id: number; url: string } | null
  onTitleChange?: (title: string | null) => void
  onAgent?: () => void
  onTarget?: () => void
  documentHtml?: string
  onExit?: () => void
}

type Command = Parameters<WorkspaceBrowserBridge['command']>[0]
type Payload<T> = T extends unknown ? Omit<T, 'id'> : never

export function NativeBrowser({
  bridge,
  active,
  openRequest,
  onTitleChange,
  onAgent,
  onTarget,
  documentHtml,
  onExit,
}: Props) {
  const { t } = useTranslation('common')
  const [id] = useState(createRandomUuid)
  const [state, setState] = useState<WorkspaceBrowserState>({ id, selected: null, tabs: [] })
  const [draft, setDraft] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [creating, setCreating] = useState(false)
  const [find, setFind] = useState<{ tab: string; query: string } | null>(null)
  const activeTab = state.tabs.find(item => item.id === state.selected)
  const box = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const findInput = useRef<HTMLInputElement>(null)
  const observed = useRef<number | string | undefined>(undefined)
  const local = documentHtml !== undefined
  const send = useCallback(
    (command: Payload<Command>) => {
      void bridge.command({ id, ...command }).catch(() => setNotice('failed'))
    },
    [bridge, id]
  )
  const address = useCallback((create: boolean) => {
    setCreating(create)
    setDraft(create ? '' : null)
    requestAnimationFrame(() => {
      input.current?.focus()
      input.current?.select()
    })
  }, [])
  const showFind = useCallback((tab: string) => {
    setFind(previous => previous?.tab === tab ? previous : { tab, query: '' })
    findInput.current?.focus()
    findInput.current?.select()
  }, [])
  useLayoutEffect(() => {
    if (find?.tab) findInput.current?.focus()
  }, [find?.tab])

  useLayoutEffect(() => {
    const unsubscribe = bridge.subscribe(next => {
      if (next.id !== id) return
      setState(next)
      setFind(previous => previous?.tab === next.selected ? previous : null)
      if (next.command === 'cleared') {
        setCreating(false)
        setDraft(null)
        setNotice('')
        onExit?.()
      } else if (next.command === 'find' && next.selected) showFind(next.selected)
      else if (next.command === 'endFind') setFind(null)
      else if (next.command === 'address' || next.command === 'new')
        address(next.command === 'new')
      else if (next.command) setNotice(next.command)
    })
    const stop = listenAccountContextChanges(() => {
      send({ action: 'dispose' })
      setState({ id, selected: null, tabs: [] })
      setFind(null)
      setDraft(null)
      setNotice('')
      onExit?.()
    })
    return () => {
      unsubscribe()
      stop()
      void bridge.command({ id, action: 'dispose' }).catch(() => {})
    }
  }, [bridge, id, send, address, onExit, showFind])

  useEffect(() => {
    // Defer creation until after StrictMode's mount probe. Never replay a
    // navigation on tab changes or after the account context has changed.
    if (!active) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      if (documentHtml !== undefined && observed.current !== documentHtml) {
        observed.current = documentHtml
        send({ action: 'document', html: documentHtml })
      } else if (openRequest && observed.current !== openRequest.id) {
        observed.current = openRequest.id
        setDraft(null)
        setCreating(false)
        setNotice('')
        send({ action: 'open', url: openRequest.url })
      }
    })
    return () => {
      cancelled = true
    }
  }, [active, openRequest, documentHtml, send])

  const visible = active && !creating && !!activeTab && !activeTab.failed
  useLayoutEffect(() => {
    const el = box.current
    if (!el || !visible) return
    const blocked = new Set<string>()
    let frame = 0
    let last = ''
    function sync() {
      frame = 0
      if (!el) return
      const { x, y, width, height } = el.getBoundingClientRect()
      const hidden =
        document.hidden ||
        blocked.size ||
        width < 8 ||
        height < 8 ||
        hasEmbeddedBrowserOverlayConflict(el)
      const next = hidden ? 'hidden' : [x, y, width, height].join('/')
      if (next === last) return
      last = next
      send(hidden ? { action: 'hide' } : { action: 'bounds', x, y, width, height })
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(sync)
    }
    const occluded = (event: Event) => {
      const value = (event as CustomEvent<EmbeddedBrowserOcclusionChange>).detail
      if (value.occluded) blocked.add(value.id)
      else blocked.delete(value.id)
      schedule()
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(el)
    const mutation = new MutationObserver(changes => {
      if (embeddedBrowserOverlayMutationAffectsVisibility(changes)) schedule()
    })
    mutation.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'aria-hidden', 'open', 'style'],
    })
    window.addEventListener(EMBEDDED_BROWSER_OCCLUSION_EVENT, occluded)
    window.addEventListener('resize', schedule)
    document.addEventListener('visibilitychange', schedule)
    document.addEventListener('scroll', schedule, true)
    document.addEventListener('transitionend', schedule, true)
    schedule()
    return () => {
      resize.disconnect()
      mutation.disconnect()
      cancelAnimationFrame(frame)
      window.removeEventListener(EMBEDDED_BROWSER_OCCLUSION_EVENT, occluded)
      window.removeEventListener('resize', schedule)
      document.removeEventListener('visibilitychange', schedule)
      document.removeEventListener('scroll', schedule, true)
      document.removeEventListener('transitionend', schedule, true)
      send({ action: 'hide' })
    }
  }, [visible, send])

  useEffect(() => {
    onTitleChange?.(activeTab?.title || null)
  }, [activeTab?.title, onTitleChange])
  const submit = () => {
    const url = normalizeBrowserUrl(draft ?? activeTab?.url ?? '')
    if (!url || new URL(url).username || new URL(url).password) {
      setNotice('invalid')
      return
    }
    setNotice('')
    send(
      !activeTab || creating
        ? { action: 'open', url }
        : { action: 'navigate', url, tab: activeTab.id }
    )
    setCreating(false)
    setDraft(null)
  }
  const icon =
    'inline-flex size-8 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-hover disabled:opacity-40'
  const endFind = () => {
    if (find) send({ action: 'endFind', tab: find.tab })
    setFind(null)
  }
  const findMatch = (direction: 'previous' | 'next') => {
    if (find?.query) send({ action: 'find', ...find, direction })
  }
  const pageTools = activeTab && !creating && (
    <>
      {!!activeTab.zoom && activeTab.zoom !== 100 && (
        <button
          type="button"
          className="shrink-0 rounded-md px-1 py-1 text-xs text-text-secondary hover:bg-hover"
          aria-label={t('workbench.native_browser.resetZoom')}
          title={t('workbench.native_browser.resetZoom')}
          onClick={() => send({ action: 'resetZoom', tab: activeTab.id })}
        >
          {activeTab.zoom}%
        </button>
      )}
      <button
        type="button"
        className={icon}
        aria-label={t('workbench.native_browser.find')}
        title={t('workbench.native_browser.find')}
        aria-expanded={!!find}
        disabled={activeTab.failed}
        onClick={() => find ? endFind() : showFind(activeTab.id)}
      >
        <Search size={16} />
      </button>
    </>
  )
  const agentButton = onAgent && visible && (
    <button
      type="button"
      className={icon + ' ml-auto'}
      aria-label={t('workbench.native_browser.agent')}
      title={t('workbench.native_browser.agent')}
      onClick={onAgent}
    >
      <Monitor size={16} />
    </button>
  )
  return (
    <section
      data-testid="native-browser"
      className={active ? 'flex min-h-0 min-w-0 flex-1 flex-col bg-background' : 'hidden'}
    >
      {local ? (
        <div className="flex items-center border-b border-border px-3 py-1 text-xs text-text-muted">
          <span className="mr-auto truncate">{t('workbench.native_browser.isolated')}</span>
          {pageTools}
          <button
            type="button"
            className={icon}
            aria-label={t('workbench.browser_reload')}
            title={t('workbench.browser_reload')}
            disabled={!activeTab}
            onClick={() => activeTab && send({ action: 'reload', tab: activeTab.id })}
          >
            <RotateCw size={16} />
          </button>
          {agentButton}
        </div>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto border-b border-border p-1">
            {state.tabs.map(tab => (
              <div
                key={tab.id}
                onAuxClick={event => {
                  if (event.button === 1) send({ action: 'close', tab: tab.id })
                }}
                className={`flex min-w-20 max-w-48 items-center rounded-md ${tab.id === state.selected ? 'bg-muted text-text-primary' : 'text-text-muted'}`}
              >
                <button
                  type="button"
                  title={tab.url}
                  aria-pressed={tab.id === state.selected}
                  className="truncate px-2 py-1.5 text-xs"
                  onClick={() => {
                    setDraft(null)
                    setCreating(false)
                    setNotice('')
                    send({ action: 'select', tab: tab.id })
                  }}
                >
                  {tab.title || tab.url}
                </button>
                <button
                  type="button"
                  className={icon}
                  aria-label={t('workbench.native_browser.close')}
                  onClick={() => {
                    setDraft(null)
                    setCreating(false)
                    send({ action: 'close', tab: tab.id })
                  }}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className={icon}
              aria-label={t('workbench.native_browser.new')}
              title={t('workbench.native_browser.new')}
              onClick={() => address(true)}
            >
              <Plus size={17} />
            </button>
            {agentButton}
            <button
              type="button"
              className={icon}
              aria-label={t('workbench.native_browser.target')}
              title={t('workbench.native_browser.target')}
              onClick={onTarget}
            >
              <Server size={16} />
            </button>
          </div>
          <form
            className="flex items-center gap-1 border-b border-border px-2 py-1"
            onSubmit={event => {
              event.preventDefault()
              submit()
            }}
          >
            {(['back', 'forward', 'reload'] as const).map(key => {
              const action = key === 'reload' && activeTab?.loading ? 'stop' : key
              const label = t(
                action === 'stop' ? 'workbench.native_browser.stop' : `workbench.browser_${key}`
              )
              const Icon =
                action === 'back'
                  ? ArrowLeft
                  : action === 'forward'
                    ? ArrowRight
                    : action === 'stop'
                      ? X
                      : RotateCw
              return (
                <button
                  key={key}
                  type="button"
                  data-testid={`workspace-browser-${key}-button`}
                  title={label}
                  aria-label={label}
                  className={icon}
                  disabled={creating || !activeTab || (key !== 'reload' && !activeTab[key])}
                  onClick={() => activeTab && send({ action, tab: activeTab.id })}
                >
                  <Icon size={16} />
                </button>
              )
            })}
            <input
              ref={input}
              data-testid="workspace-browser-url-input"
              className="h-8 min-w-0 flex-1 rounded-md bg-muted px-2 text-sm text-text-primary"
              value={draft ?? activeTab?.url ?? ''}
              onChange={event => setDraft(event.target.value)}
              onFocus={event => event.currentTarget.select()}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  setDraft(null)
                  setCreating(false)
                  input.current?.blur()
                }
              }}
              aria-label={t('workbench.native_browser.address')}
              placeholder={t(
                creating ? 'workbench.native_browser.new' : 'workbench.native_browser.address'
              )}
            />
            {pageTools}
            <button
              type="button"
              className={icon}
              title={t('workbench.browser_open_external')}
              aria-label={t('workbench.browser_open_external')}
              disabled={creating || !activeTab}
              onClick={() => activeTab && void openExternalUrl(activeTab.url, { target: 'system' })}
            >
              <ExternalLink size={16} />
            </button>
          </form>
        </>
      )}
      {visible && find && find.tab === activeTab?.id && (
        <div
          role="search"
          className="flex items-center gap-1 border-b border-border px-2 py-1"
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape') endFind()
            else if (event.key === 'Enter' && event.target === findInput.current)
              findMatch(event.shiftKey ? 'previous' : 'next')
            else return
            event.preventDefault()
            event.stopPropagation()
          }}
        >
          <input
            ref={findInput}
            className="h-8 min-w-0 flex-1 rounded-md bg-muted px-2 text-sm text-text-primary"
            aria-label={t('workbench.native_browser.find')}
            placeholder={t('workbench.native_browser.find')}
            value={find.query}
            maxLength={1024}
            onChange={event => {
              const query = event.target.value
              setFind({ tab: find.tab, query })
              send({ action: 'find', tab: find.tab, query })
            }}
          />
          <span role="status" className="shrink-0 text-xs tabular-nums text-text-secondary">
            {find.query && activeTab.match && `${activeTab.match.active}/${activeTab.match.count}`}
          </span>
          {(['previous', 'next', 'endFind'] as const).map(action => {
            const Icon = action === 'previous' ? ChevronUp : action === 'next' ? ChevronDown : X
            const label = t(`workbench.native_browser.${action}`)
            return (
              <button
                key={action}
                type="button"
                className={icon}
                aria-label={label}
                title={label}
                disabled={action !== 'endFind' && !find.query}
                onClick={() => action === 'endFind' ? endFind() : findMatch(action)}
              >
                <Icon size={16} />
              </button>
            )
          })}
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="flex items-center justify-between px-3 text-xs text-text-secondary"
        >
          {t(`workbench.native_browser.${notice}`)}
          <button
            type="button"
            className={icon}
            aria-label={t('workbench.native_browser.close')}
            onClick={() => setNotice('')}
          >
            <X size={14} />
          </button>
        </div>
      )}
      <div
        ref={box}
        data-testid="native-browser-surface"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-sm text-text-muted"
      >
        {(creating || !activeTab || activeTab.failed) && (
          <>
            <Globe2 size={28} />
            <p>
              {t(
                creating
                  ? 'workbench.native_browser.new'
                  : activeTab?.failed
                    ? 'workbench.native_browser.failed'
                    : local
                      ? 'workbench.native_browser.loading'
                      : 'workbench.native_browser.address'
              )}
            </p>
          </>
        )}
      </div>
    </section>
  )
}
