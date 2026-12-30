import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { useWorkbenchAttachments } from '@/features/workbench/useWorkbenchAttachments'
import * as imageValidation from '@/lib/imageValidation'
import type { Attachment } from '@/types/api'
import { AttachmentBadges } from './AttachmentBadges'

afterEach(() => vi.restoreAllMocks())

test('shows a clipboard image during upload and reuses its preview after the receipt', async () => {
  const file = new File(['fixture'], 'clipboard.png', { type: 'image/png' })
  const previewUrl = 'blob:clipboard-preview'
  const preview = { image_width: 100, image_height: 100, previewUrl }
  let finishInspection!: () => void
  vi.spyOn(imageValidation, 'inspectImageFile').mockImplementation((_file, _signal, onPreview) => {
    onPreview?.(previewUrl)
    return new Promise(resolve => { finishInspection = () => resolve(preview) })
  })
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  let finish!: (attachment: Attachment) => void
  const upload = vi.fn(() => new Promise<Attachment>(resolve => { finish = resolve }))

  function Composer() {
    const attachments = useWorkbenchAttachments({ uploadAttachment: upload })
    return (
      <>
        <button onClick={() => void attachments.handleFileSelect(file)}>Paste</button>
        <AttachmentBadges {...attachments} onRemoveAttachment={attachments.removeAttachment} />
        <button disabled={!attachments.isAttachmentReadyToSend}>Send</button>
      </>
    )
  }

  render(<Composer />)
  fireEvent.click(screen.getByText('Paste'))
  const pending = await screen.findByTestId('uploading-attachment-image-preview')
  expect(pending).toHaveAttribute('src', previewUrl)
  expect(upload).not.toHaveBeenCalled()
  expect(screen.getByText('Send')).toBeDisabled()
  await act(async () => finishInspection())
  await waitFor(() => expect(upload).toHaveBeenCalledOnce())

  await act(async () => finish({
    id: -1,
    filename: file.name,
    file_size: file.size,
    mime_type: file.type,
    status: 'ready',
    file_extension: '.png',
    created_at: '2026-11-29T00:00:00Z',
    local_path: '/target/clipboard.png',
    local_preview_url: '/target/clipboard.png',
  }))
  expect(await screen.findByTestId('attachment-image-preview')).toHaveAttribute('src', previewUrl)
  expect(screen.getByText('Send')).toBeEnabled()
  expect(revoke).not.toHaveBeenCalledWith(previewUrl)

  fireEvent.click(screen.getByTestId('remove-attachment-button'))
  expect(revoke).toHaveBeenCalledExactlyOnceWith(previewUrl)
})

test('an oversized composer attachment can be dismissed and no longer blocks sending', async () => {
  const upload = vi.fn()
  const file = new File(['fixture'], 'large.csv', { type: 'text/csv' })
  Object.defineProperty(file, 'size', { value: 101 * 1024 * 1024 })
  const read = vi.spyOn(file, 'arrayBuffer')
  function Composer() {
    const attachments = useWorkbenchAttachments({ uploadAttachment: upload })
    return (
      <>
        <button onClick={() => void attachments.handleFileSelect(file)}>Select</button>
        <AttachmentBadges
          {...attachments}
          onRemoveAttachment={attachments.removeAttachment}
          onCancelUpload={attachments.cancelUpload}
        />
        <button disabled={!attachments.isAttachmentReadyToSend}>Send</button>
      </>
    )
  }
  render(<Composer />)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  fireEvent.click(screen.getByText('Select'))
  const error = await screen.findByRole('alert')
  expect(error).toHaveAttribute('data-testid', 'attachment-error-message')
  expect(error).toHaveTextContent('large.csv')
  expect(screen.getByTestId('attachment-error-badge')).toBeInTheDocument()
  expect(screen.getByText('Send')).toBeDisabled()
  expect(upload).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('dismiss-attachment-error'))
  expect(screen.queryByTestId('attachment-error-badge')).not.toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByText('Send')).toBeEnabled()
})

test('a ready attachment does not create an alert', () => {
  const attachment: Attachment = {
    id: 1,
    filename: 'ready.txt',
    file_size: 7,
    mime_type: 'text/plain',
    status: 'ready',
    file_extension: 'txt',
    created_at: '2026-11-13T00:00:00Z',
  }
  render(
    <AttachmentBadges
      attachments={[attachment]}
      uploadingFiles={new Map()}
      errors={new Map()}
      onRemoveAttachment={vi.fn()}
    />
  )

  expect(screen.getByTestId('attachment-badge')).toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

test('cancelling an unresponsive upload releases the composer and ignores its late reply', async () => {
  let resolve!: (attachment: Attachment) => void
  let pending!: Promise<void>
  const upload = vi.fn(
    () =>
      new Promise<Attachment>(done => {
        resolve = done
      })
  )
  function Composer() {
    const attachments = useWorkbenchAttachments({ uploadAttachment: upload })
    return (
      <>
        <button
          onClick={() => {
            pending = attachments.handleFileSelect(new File(['fixture'], 'notes.txt'))
          }}
        >
          Select
        </button>
        <AttachmentBadges
          {...attachments}
          onRemoveAttachment={attachments.removeAttachment}
          onCancelUpload={attachments.cancelUpload}
        />
        <button disabled={!attachments.isAttachmentReadyToSend}>Send</button>
      </>
    )
  }
  render(<Composer />)
  fireEvent.click(screen.getByText('Select'))
  await waitFor(() => expect(upload).toHaveBeenCalledOnce())
  fireEvent.click(screen.getByTestId('cancel-upload-button'))
  await act(async () => {
    await pending
  })
  expect(screen.getByText('Send')).toBeEnabled()
  expect(screen.queryByTestId('uploading-attachment-badge')).not.toBeInTheDocument()
  await act(async () => {
    resolve({ id: -1, filename: 'notes.txt', status: 'ready' } as Attachment)
  })
  expect(screen.queryByTestId('attachment-badge')).not.toBeInTheDocument()
})
