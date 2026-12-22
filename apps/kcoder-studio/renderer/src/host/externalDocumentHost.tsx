import { createRoot } from 'react-dom/client'
import i18n from '@/i18n'
import '@/styles/globals.css'
import { WorkspaceBinaryFilePreview } from '@/components/layout/workspace-panels/WorkspaceBinaryFilePreview'
import { workspaceExternalFileFormat } from '../../../shared/workspaceFileFormats.mjs'

const node = document.getElementById('external-document-root')
const policy = document.querySelector<HTMLMetaElement>('meta[name="kcoder-external-document-policy"]')
if (node && window.parent !== window && policy?.content === 'v1') {
  node.className = 'flex h-dvh min-w-0 overflow-hidden bg-background'
  const root = createRoot(node)
  const origin = window.location.origin
  const announce = () => window.parent.postMessage('kcoder-external-document-ready', origin)
  const settle = (ready: boolean) =>
    window.parent.postMessage({ type: 'kcoder-external-document-settled', ready }, origin)
  let received = false
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== origin || received) return
    if (event.data === 'kcoder-external-document-probe') announce()
    if (event.data?.type !== 'kcoder-external-document-open') return
    received = true
    const file: unknown = event.data.file
    if (!(file instanceof File) || file.size > 32 * 1024 * 1024 ||
        workspaceExternalFileFormat(file.name)?.preview !== 'document') {
      settle(false)
      return
    }
    if (event.data.language === 'zh-CN' || event.data.language === 'en') {
      document.documentElement.lang = event.data.language
      void i18n.changeLanguage(event.data.language)
    }
    root.render(
      <WorkspaceBinaryFilePreview
        file={{ file, path: file.name, name: file.name, size: file.size }}
        onSettled={settle}
      />
    )
  })
  // All links inside these untrusted documents are display-only.
  for (const eventName of ['click', 'auxclick']) {
    document.addEventListener(eventName, event => {
      if ((event.target as Element | null)?.closest?.('a')) event.preventDefault()
    }, true)
  }
  document.addEventListener('submit', event => event.preventDefault(), true)
  announce()
}
