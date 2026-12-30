import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import '@/i18n'
import { PreviewSaveAs } from './PreviewSaveAs'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const button = () => screen.getByTestId('preview-save-as')

test('desktop uses the trusted download bridge and keeps the binary blob until the dialog settles', async () => {
  const file = new File([new Uint8Array([0, 255, 3, 0])], '原图.png')
  const createObjectURL = vi.fn(() => 'blob:local')
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL })
  let finish!: (value: unknown) => void
  const download = vi.fn(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  vi.stubGlobal('kcoderDesktopHost', { download })
  const picker = vi.fn()
  vi.stubGlobal('showSaveFilePicker', picker)
  render(<PreviewSaveAs name={'C:\\测试\\原图.png'} content={file} />)
  fireEvent.click(button())
  expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(file)
  expect(download).toHaveBeenCalledExactlyOnceWith({ url: 'blob:local', filename: '原图.png' })
  expect(picker).not.toHaveBeenCalled()
  expect(button()).toBeDisabled()
  expect(revokeObjectURL).not.toHaveBeenCalled()
  await act(async () => finish({ status: 'cancelled', filename: '原图.png' }))
  expect(button()).toBeEnabled()
  await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:local'), { timeout: 2500 })
})

test('a browser cancellation never falls through to a second download or starts a large read', async () => {
  const picker = vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError'))
  vi.stubGlobal('showSaveFilePicker', picker)
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const load = vi.fn()
  render(<PreviewSaveAs name="report.html" content={load} />)
  fireEvent.click(button())
  await waitFor(() => expect(button()).toBeEnabled())
  expect(picker).toHaveBeenCalledExactlyOnceWith({ suggestedName: 'report.html' })
  expect(load).not.toHaveBeenCalled()
  expect(click).not.toHaveBeenCalled()
})

test('an incomplete file cannot be saved and closing the preview cancels an unfinished read', async () => {
  const createWritable = vi.fn()
  vi.stubGlobal('showSaveFilePicker', async () => ({ createWritable }))
  const view = render(<PreviewSaveAs name="report.txt" content={null} />)
  expect(button()).toBeDisabled()
  let finish!: (blob: Blob) => void
  const load = vi.fn(
    () =>
      new Promise<Blob>(resolve => {
        finish = resolve
      })
  )
  view.rerender(<PreviewSaveAs name="report.txt" content={load} />)
  fireEvent.click(button())
  await waitFor(() => expect(load).toHaveBeenCalledOnce())
  view.unmount()
  await act(async () => finish(new Blob(['finished'])))
  expect(createWritable).not.toHaveBeenCalled()
})
