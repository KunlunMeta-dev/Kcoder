import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import type { ExternalFilePreview } from './externalFileOpen'

export function ExternalDocumentFrame({
  file,
  onSettled,
}: {
  file: Extract<ExternalFilePreview, { kind: 'document' }>
  onSettled: (ready: boolean) => void
}) {
  const { i18n, t } = useTranslation('common')
  const [unavailable, setUnavailable] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  const origin = window.location.origin
  const mount = document.querySelector<HTMLMetaElement>('meta[name="kcoder-app-base-path"]')?.content ?? ''
  const src = `${mount}/external-file-preview.html`

  useLayoutEffect(() => {
    const frameWindow = frame.current?.contentWindow
    if (!frameWindow) return
    let delivered = false
    const timeout = window.setTimeout(() => {
      setUnavailable(true)
      onSettled(false)
    }, 45_000)
    const receive = (event: MessageEvent) => {
      if (event.source !== frameWindow || event.origin !== origin) return
      if (event.data === 'kcoder-external-document-ready' && !delivered) {
        delivered = true
        frameWindow.postMessage({
          type: 'kcoder-external-document-open',
          file: file.file,
          language: i18n.resolvedLanguage,
        }, origin)
      }
      if (delivered && event.data?.type === 'kcoder-external-document-settled' &&
          typeof event.data.ready === 'boolean') {
        window.clearTimeout(timeout)
        onSettled(event.data.ready)
      }
    }
    window.addEventListener('message', receive)
    // Probe the frame in case its ready message preceded React's effect.
    frameWindow.postMessage('kcoder-external-document-probe', origin)
    return () => {
      window.clearTimeout(timeout)
      window.removeEventListener('message', receive)
    }
  }, [file, i18n.resolvedLanguage, onSettled, origin])

  if (unavailable) return <p role="alert" className="py-2 text-sm text-destructive">{t('workbench.external_file_unavailable')}</p>
  return (
    <iframe
      ref={frame}
      title={file.name}
      className="min-h-0 w-full flex-1 rounded-md border border-border bg-surface"
      sandbox="allow-same-origin allow-scripts"
      referrerPolicy="no-referrer"
      src={src}
    />
  )
}
