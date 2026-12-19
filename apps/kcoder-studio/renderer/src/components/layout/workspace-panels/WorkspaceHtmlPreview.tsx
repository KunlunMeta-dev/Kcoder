import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { exceedsHtmlPreviewBudget } from '@/components/chat/assistantMarkdownLinks'
import { createWidgetRateLimiter } from '@/features/widgets/bridge'
import { useTranslation } from '@/hooks/useTranslation'
import { desktopHost } from '@/kcoder/desktopHost'
import { toBrowserPath } from '@/lib/navigation'
import { inlineStaticMedia, loadHtmlMedia, type HtmlMedia, type HtmlMediaReader } from '@/lib/workspace-html-media'
import { createRandomUuid } from '@/lib/random-id'

const frameStyle = 'min-h-0 min-w-0 flex-1 border-0 bg-white'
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

export function WorkspaceHtmlPreview({ readMedia, ...preview }: Preview & { readMedia?: HtmlMediaReader }) {
  const { t } = useTranslation('common')
  const { content } = preview
  const tooLarge = useMemo(() => exceedsHtmlPreviewBudget(content), [content])
  const needsMedia = !tooLarge && !!readMedia && /<(?:img|picture|audio|video)\b|\burl\(/i.test(content)
  const [media, setMedia] = useState<HtmlMedia>()
  useEffect(() => {
    if (!needsMedia || !readMedia) return
    const controller = new AbortController()
    void loadHtmlMedia(content, readMedia, controller.signal).then(result => {
      if (!controller.signal.aborted) setMedia(result)
    }).catch(() => {
      if (!controller.signal.aborted) setMedia({ files: new Map(), unavailable: 1 })
    })
    return () => controller.abort()
  }, [content, needsMedia, readMedia])
  if (tooLarge) return <p role="alert">{t('workbench.browser_html_preview_too_large')}</p>
  if (needsMedia && !media) return <p role="status">{t('workbench.browser_html_media_loading')}</p>
  return <>
    {!!media?.unavailable && <p role="status" className="shrink-0 px-3 py-1 text-sm text-text-secondary">
      {t('workbench.browser_html_media_unavailable')}
    </p>}
    <PreviewFrame {...preview} media={media} />
  </>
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
