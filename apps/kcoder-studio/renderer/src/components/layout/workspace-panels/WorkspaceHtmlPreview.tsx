import { NativeBrowser } from './NativeBrowser'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { exceedsHtmlPreviewBudget } from '@/components/chat/assistantMarkdownLinks'
import { createWidgetRateLimiter } from '@/features/widgets/bridge'
import { useTranslation } from '@/hooks/useTranslation'
import { desktopHost, type WorkspaceBrowserBridge } from '@/kcoder/desktopHost'
import { toBrowserPath } from '@/lib/navigation'
import { inlineStaticMedia, loadHtmlMedia, type HtmlMedia, type HtmlMediaReader } from '@/lib/workspace-html-media'
import { createRandomUuid } from '@/lib/random-id'

const frameStyle = 'min-h-0 min-w-0 flex-1 border-0 bg-white'
const mediaCandidate = /<(?:img|picture|audio|video)\b|\burl\(/i
const staticPolicy = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; media-src data:; base-uri \'none\'; form-action \'none\'">'

function staticDocument(html: string) {
  // A template is inert even before the sandboxed fallback document exists.
  const template = document.createElement('template')
  template.innerHTML = html
  for (const element of template.content.querySelectorAll('base,meta,link,script,noscript,template,iframe,frame,object,embed,portal,fencedframe,animate,animateMotion,animateTransform,set')) element.remove()
  for (const element of template.content.querySelectorAll('*')) {
    for (const attribute of [...element.attributes]) {
      if (/^(on|href$|xlink:href$|ping$|action$|formaction$)/i.test(attribute.name)) element.removeAttributeNode(attribute)
    }
  }
  // Custom script players cannot run in the static fallback.
  for (const player of template.content.querySelectorAll('video,audio')) player.setAttribute('controls', '')
  return template
}

type Preview = { previewId: string; content: string; title: string }

export function WorkspaceHtmlPreview({ readMedia, onAgent, ...preview }: Preview & { onAgent?: () => void; readMedia?: HtmlMediaReader }) {
  const { t } = useTranslation('common')
  const { content } = preview
  const tooLarge = useMemo(() => exceedsHtmlPreviewBudget(content), [content])
  const host = desktopHost()
  const native = host?.workspaceBrowser
  const scripts = !!(native || host?.htmlPreview)
  const prepareAssets = !tooLarge && /<(?:script|link)\b/i.test(content) && /\b(?:src|href)\s*=/i.test(content)
    ? readMedia?.prepareAssets : undefined
  const needsResources = !tooLarge && !!readMedia && (!!prepareAssets || mediaCandidate.test(content))
  const [closed, setClosed] = useState(false)
  const leave = useCallback(() => setClosed(true), [])
  const [loaded, setLoaded] = useState<{ content: string; unavailable: boolean; media?: HtmlMedia }>()
  useEffect(() => {
    if (!needsResources || !readMedia) return
    const controller = new AbortController()
    const { signal } = controller
    const prepare = async () => {
      const assets = prepareAssets ? await prepareAssets(content, signal, scripts) : { content, unavailable: false }
      const media = mediaCandidate.test(assets.content)
        ? await loadHtmlMedia(assets.content, readMedia, signal) : undefined
      if (!signal.aborted) setLoaded({ ...assets, media })
    }
    void prepare().catch(() => {
      if (!signal.aborted) setLoaded({ content, unavailable: true })
    })
    return () => controller.abort()
  }, [content, needsResources, prepareAssets, readMedia, scripts])
  if (tooLarge) return <p role="alert">{t('workbench.browser_html_preview_too_large')}</p>
  if (needsResources && !loaded) return <p role="status">{t(prepareAssets
    ? 'workbench.browser_html_assets_loading' : 'workbench.browser_html_media_loading')}</p>
  const media = loaded?.media
  const page = loaded?.content ?? content
  return <>
    {loaded?.unavailable && <p role="status" className="shrink-0 px-3 py-1 text-sm text-text-secondary">
      {t('workbench.browser_html_assets_unavailable')}
    </p>}
    {!!media?.unavailable && <p role="status" className="shrink-0 px-3 py-1 text-sm text-text-secondary">
      {t('workbench.browser_html_media_unavailable')}
    </p>}
    {closed ? (
      <StaticPreview {...preview} content={page} media={media} />
    ) : native ? (
      <DesktopDocument bridge={native} html={page} media={media} onAgent={onAgent} onExit={leave} />
    ) : (
      <PreviewFrame {...preview} content={page} media={media} />
    )}
  </>
}

function DesktopDocument({bridge, html, media, onAgent, onExit}: {
  bridge: WorkspaceBrowserBridge
  html: string
  media?: HtmlMedia
  onAgent?: () => void
  onExit: () => void
}) {
  const { t } = useTranslation('common')
  const [prepared, setPrepared] = useState<{ source: HtmlMedia; page: string }>()
  const hasMedia = !!media?.files.size
  useEffect(() => {
    if (!media?.files.size) return
    let cancelled = false
    // A detached document preserves body attributes such as onload. Do not
    // evaluate the page, or attach any of its elements to Studio.
    const doc = document.implementation.createHTMLDocument('')
    doc.documentElement.innerHTML = html
    void inlineStaticMedia(doc, media).then(() => {
      if (!cancelled) setPrepared({ source: media, page: '<!doctype html>' + doc.documentElement.outerHTML })
    }).catch(() => { if (!cancelled) onExit() })
    return () => { cancelled = true }
  }, [html, media, onExit])
  const page = hasMedia ? (prepared?.source === media ? prepared?.page : undefined) : html
  if (page === undefined) return <p role="status">{t('workbench.browser_html_media_loading')}</p>
  return <NativeBrowser bridge={bridge} active onAgent={onAgent} documentHtml={page} onExit={onExit} />
}

function StaticPreview({ content, title, media }: Omit<Preview, 'previewId'> & { media?: HtmlMedia }) {
  const { t } = useTranslation('common')
  const template = useMemo(() => staticDocument(content), [content])
  const [source, setSource] = useState<string>()
  useEffect(() => {
    if (!media?.files.size) return
    let current = true
    const copy = template.cloneNode(true) as HTMLTemplateElement
    void inlineStaticMedia(copy, media).then(() => {
      if (current) setSource(staticPolicy + copy.innerHTML)
    }).catch(() => { if (current) setSource(staticPolicy + template.innerHTML) })
    return () => { current = false }
  }, [media, template])
  if (media?.files.size && !source) return <p role="status">{t('workbench.browser_html_media_loading')}</p>
  return <iframe data-testid="workspace-browser-document-frame" title={title} srcDoc={source ?? staticPolicy + template.innerHTML}
    sandbox="" referrerPolicy="no-referrer" className={frameStyle} />
}

function PreviewFrame({ previewId, content, title, media }: Preview & { media?: HtmlMedia }) {
  const { t } = useTranslation('common')
  const [bridge] = useState(() => desktopHost()?.htmlPreview)
  const [token] = useState(createRandomUuid)
  const [interactive, setInteractive] = useState(false)
  const [checking, setChecking] = useState(Boolean(bridge))
  const frame = useRef<HTMLIFrameElement>(null)
  const lease = useRef<string | null>(null)
  const active = useRef(false)
  const authorizing = useRef(false)
  const revoke = useCallback(() => {
    const leaseId = lease.current
    lease.current = null
    if (leaseId) void bridge?.revoke({ leaseId }).catch(() => undefined)
  }, [bridge])
  const fallBack = useCallback(() => {
    revoke()
    if (active.current) { setInteractive(false); setChecking(false) }
  }, [revoke])

  useEffect(() => {
    if (!bridge) return
    let mounted = true
    active.current = true
    let heartbeatPending = false
    const permit = createWidgetRateLimiter()
    const unsubscribe = bridge.onRevoked(value => {
      if (value.leaseId === lease.current && value.previewId === previewId) fallBack()
    })
    const receive = (event: MessageEvent) => {
      const leaseId = lease.current
      const reply = event.data
      if (!leaseId || event.source !== frame.current?.contentWindow || event.origin !== 'null' ||
        reply?.protocol !== 'kcoder-workspace-html-preview' || reply.token !== token) return
      if (!permit() || reply.type === 'failed') { fallBack(); return }
      if (reply.type === 'ready') { setChecking(false); return }
      if (reply.type !== 'heartbeat' || heartbeatPending || typeof reply.ready !== 'boolean' ||
        ![reply.domNodes, reply.canvasPixels].every(value => Number.isSafeInteger(value) && value >= 0)) return
      heartbeatPending = true
      void bridge.heartbeat({ leaseId, previewId, ready: reply.ready, domNodes: reply.domNodes, canvasPixels: reply.canvasPixels })
        .then(result => { if (result?.revoked && lease.current === leaseId) fallBack() })
        .catch(() => { if (lease.current === leaseId) fallBack() })
        .finally(() => { heartbeatPending = false })
    }
    window.addEventListener('message', receive)
    void bridge.getCapabilities().then(result => {
      if (!mounted) return
      if (result?.isolatedHtml) setInteractive(true)
      else setChecking(false)
    }).catch(() => { if (mounted) setChecking(false) })
    return () => {
      mounted = false
      active.current = false
      window.removeEventListener('message', receive)
      unsubscribe()
      revoke()
    }
  }, [bridge, fallBack, previewId, revoke, token])

  const authorizeFrame = async () => {
    const owner = frame.current
    if (!bridge || !owner?.contentWindow || authorizing.current) return
    authorizing.current = true
    try {
      const granted = await bridge.authorize({ previewId })
      if (!granted?.processSeparated || granted.previewId !== previewId || typeof granted.leaseId !== 'string') throw new Error('Owned HTML preview lease unavailable')
      if (!active.current || frame.current !== owner || !owner.isConnected) {
        await bridge.revoke({ leaseId: granted.leaseId }).catch(() => undefined)
        return
      }
      lease.current = granted.leaseId
      owner.contentWindow.postMessage({ protocol: 'kcoder-workspace-html-preview', type: 'init', previewId, token, html: content, media: media?.files }, '*')
    } catch { fallBack() }
  }

  if (interactive) return <iframe
    key="interactive"
    ref={frame}
    name={`kcoder-html-preview-${previewId}`}
    data-testid="workspace-browser-document-frame"
    title={title}
    src={toBrowserPath('/widget-sandbox/workspace-preview-v1.html')}
    sandbox="allow-scripts"
    referrerPolicy="no-referrer"
    className={frameStyle}
    onLoad={() => { void authorizeFrame() }}
  />
  if (checking) return <p role="status">{t('workbench.workspace_file_loading')}</p>
  return <>
    <p role="status" className="shrink-0 border-b border-border px-3 py-1 text-sm text-text-secondary">
      {t('workbench.browser_html_static_preview')}
    </p>
    <StaticPreview title={title} content={content} media={media} />
  </>
}
