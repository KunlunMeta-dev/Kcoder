import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import type {
  DesktopDownloadRequest,
  DesktopDownloadResult,
} from '../../../../desktop/download-contract'
import { WikiArchiveTransfer } from './WikiArchiveTransfer'
import type { ArchiveStatus } from './wikiArchiveTransport'

const archiveTransfer = vi.hoisted(() => vi.fn())
vi.mock('@/kcoder/knowledgeApi', () => ({
  knowledgeApi: { archiveTransfer, exportArchive: async () => new Blob(['wiki']) },
}))

const ready: ArchiveStatus = {
  transferId: 'owned-transfer',
  phase: 'ready',
  completedBytes: 4,
  totalBytes: 4,
  manifest: {
    format: 'kcoder-wiki-collection',
    version: 1,
    collectionId: 'a0000000-0000-4000-8000-000000000001',
    size: 4,
    sha256: 'a'.repeat(64),
    segments: [{ index: 0, name: 'part-00001.kwiki', size: 4, sha256: 'b'.repeat(64) }],
  },
}
const releases: string[] = []
beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
  releases.length = 0
  archiveTransfer.mockImplementation(async (_server, method, params) => {
    switch (method) {
      case 'knowledge/archiveTransfer/capabilities':
        return { supported: true }
      case 'knowledge/archiveTransfer/exportStart':
        return ready
      case 'knowledge/archiveTransfer/read':
        return { contentBase64: btoa('data'), nextOffset: 4, size: 4, eof: true }
      case 'knowledge/archiveTransfer/cancel':
        releases.push(params.transferId)
        return { ...ready, phase: 'cancelled' }
      default:
        throw new Error(`Unexpected request ${method}`)
    }
  })
  let nextId = 0
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL: () => `blob:archive-${++nextId}`,
      revokeObjectURL: vi.fn(),
    })
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function desktopSaveDialog() {
  let finish!: (status: DesktopDownloadResult['status']) => void
  const download = ({ filename }: DesktopDownloadRequest) =>
    new Promise<DesktopDownloadResult>(resolve => {
      finish = status => resolve({ status, filename })
    })
  vi.stubGlobal('kcoderDesktopHost', { download })
  return async (status: DesktopDownloadResult['status']) => {
    await act(async () => finish(status))
  }
}

const part = () => screen.getByTestId('wiki-archive-part-0')
const manifest = () => screen.getByTestId('wiki-archive-manifest')
const start = () => screen.getByTestId('wiki-archive-export-start')
const notice = () => screen.getByTestId('wiki-archive-download-status')
const complete = () => screen.queryByTestId('wiki-archive-complete')

async function click(button: HTMLElement) {
  await act(async () => {
    fireEvent.click(button)
  })
}

async function openExport(isCurrent = () => true) {
  const view = render(
    <WikiArchiveTransfer
      mode="export"
      serverId="target"
      libraryId="library"
      isCurrent={isCurrent}
      onClose={vi.fn()}
      onImported={vi.fn()}
    />
  )
  await waitFor(() => expect(start()).toBeEnabled())
  return view
}

test('keeps the blob and blocks the manifest until the desktop actually saves the part', async () => {
  const settle = desktopSaveDialog()
  await openExport()
  await click(start())
  vi.useFakeTimers()
  await click(part())
  await vi.advanceTimersByTimeAsync(60_000)
  expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  expect(part()).toBeDisabled()
  expect(manifest()).toBeDisabled()

  await settle('cancelled')
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:archive-1')
  expect(notice()).toHaveTextContent(/取消/)
  expect(part()).toBeEnabled()
  expect(manifest()).toBeDisabled()
  await click(part())
  await settle('interrupted')
  expect(notice()).toHaveTextContent(/中断/)
  expect(manifest()).toBeDisabled()
  expect(releases).toEqual([])
  await click(part())
  await settle('completed')
  expect(manifest()).toBeEnabled()
})

test('retries a cancelled or interrupted manifest and releases the export only after saving it', async () => {
  const settle = desktopSaveDialog()
  const view = await openExport()
  await click(start())
  await click(part())
  await settle('completed')
  await click(manifest())
  expect(manifest()).toBeDisabled()
  expect(notice()).toHaveTextContent(/正在保存 collection\.kwiki\.json/)
  expect(complete()).toBeNull()
  expect(releases).toEqual([])
  await settle('cancelled')
  expect(notice()).toHaveTextContent(/取消/)
  expect(part()).toBeEnabled()
  expect(manifest()).toBeEnabled()
  await click(manifest())
  await settle('interrupted')
  expect(notice()).toHaveTextContent(/中断/)
  expect(manifest()).toBeEnabled()
  expect(complete()).toBeNull()
  expect(releases).toEqual([])
  await click(manifest())
  await settle('completed')
  expect(complete()).toBeVisible()
  expect(screen.queryByTestId('wiki-archive-manifest')).toBeNull()
  expect(releases).toEqual(['owned-transfer'])
  view.unmount()
  expect(releases).toEqual(['owned-transfer'])
})

test('browser requests keep part and manifest retries available until the user closes the export', async () => {
  const names: string[] = []
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
    function (this: HTMLAnchorElement) {
      names.push(this.download)
    }
  )
  const view = await openExport()
  vi.useFakeTimers()
  await click(start())
  await click(part())
  expect(manifest()).toBeEnabled()
  await click(manifest())
  expect(complete()).toBeNull()
  expect(part()).toBeEnabled()
  expect(manifest()).toBeEnabled()
  expect(notice()).toHaveTextContent(/浏览器/)
  expect(screen.getByTestId('wiki-archive-close')).toHaveAccessibleName('关闭')
  expect(releases).toEqual([])
  await click(manifest())
  expect(names).toEqual(['part-00001.kwiki', 'collection.kwiki.json', 'collection.kwiki.json'])
  expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  view.unmount()
  expect(releases).toEqual(['owned-transfer'])
  await vi.runAllTimersAsync()
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3)
})

test('a late manifest receipt cannot release an unmounted transfer twice', async () => {
  const settle = desktopSaveDialog()
  const view = await openExport()
  await click(start())
  await click(part())
  await settle('completed')
  await click(manifest())
  view.unmount()
  expect(releases).toEqual(['owned-transfer'])
  await settle('completed')
  expect(releases).toEqual(['owned-transfer'])
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:archive-2')
})

test('a cancelled legacy single-file save is retryable and a completed retry finishes', async () => {
  archiveTransfer.mockResolvedValueOnce({ supported: false })
  const settle = desktopSaveDialog()
  await openExport()
  await click(start())
  expect(start()).toBeDisabled()
  await settle('cancelled')
  expect(start()).toBeEnabled()
  expect(complete()).toBeNull()
  await click(start())
  await settle('completed')
  expect(complete()).toBeVisible()
  expect(releases).toEqual([])
})

test('a late save receipt after a target change cannot finalize or release through the new target', async () => {
  let current = true
  const settle = desktopSaveDialog()
  const view = await openExport(() => current)
  await click(start())
  await click(part())
  await settle('completed')
  await click(manifest())
  current = false
  await settle('completed')
  expect(complete()).toBeNull()
  view.unmount()
  expect(releases).toEqual([])
})

test('a browser request for a legacy file leaves the export available for retry', async () => {
  await i18n.changeLanguage('en')
  archiveTransfer.mockResolvedValueOnce({ supported: false })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  await openExport()
  vi.useFakeTimers()
  await click(start())
  expect(notice()).toHaveTextContent(/wiki\.kwiki.*browser/)
  expect(start()).toBeEnabled()
  expect(complete()).toBeNull()
  await vi.runAllTimersAsync()
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce()
})

test('folder export closes the part before writing the manifest and releases its staging once', async () => {
  const saved = new Map<string, unknown>()
  vi.stubGlobal('showDirectoryPicker', async () => ({
    getDirectoryHandle: async () => ({
      getFileHandle: async (name: string) => ({
        createWritable: async () => {
          let data: unknown
          return {
            write: async (content: unknown) => {
              data = content
            },
            close: async () => {
              saved.set(name, data)
            },
            abort: async () => {},
          }
        },
      }),
    }),
  }))
  const view = await openExport()
  await click(screen.getByTestId('wiki-archive-save-folder'))
  expect([...saved.keys()]).toEqual(['part-00001.kwiki', 'collection.kwiki.json'])
  expect(saved.get('part-00001.kwiki')).toEqual(new Uint8Array([100, 97, 116, 97]))
  expect(JSON.parse(saved.get('collection.kwiki.json') as string)).toEqual(ready.manifest)
  expect(complete()).toBeVisible()
  expect(releases).toEqual(['owned-transfer'])
  view.unmount()
  expect(releases).toEqual(['owned-transfer'])
})
