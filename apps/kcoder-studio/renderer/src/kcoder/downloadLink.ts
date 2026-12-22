import type { DesktopDownloadResult } from '../../../desktop/download-contract'
import { desktopHost } from './desktopHost'

// Keep the browser download behavior; Electron uses a main-frame IPC permit and
// returns the actual DownloadItem outcome, including a cancelled save dialog.
export function downloadLink(link: HTMLAnchorElement): void | Promise<DesktopDownloadResult> {
  const host = desktopHost()
  if (!host?.download) {
    link.click()
    return
  }
  return host
    .download({ url: link.href, filename: link.download })
    .catch((error): DesktopDownloadResult => {
      console.error('[KCoder download]', error instanceof Error ? error.message : String(error))
      return { status: 'interrupted', filename: link.download }
    })
    .then(result => {
      window.dispatchEvent(new CustomEvent('kcoder:download-result', { detail: result }))
      return result
    })
}
