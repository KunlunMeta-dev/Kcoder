import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Attachment } from '@/types/api'
import { AttachmentImagePreview, AttachmentImagePreviewGroup } from './AttachmentImagePreview'

const runtimeCommandMock = vi.hoisted(() => ({
  clientResourceUrl: vi.fn((path: string) => `asset://localhost/${path.replace(/^\/+/, '')}`),
  invoke: vi.fn(),
  isGateway: vi.fn(() => false),
}))

vi.mock('@/lib/client-resource-url', () => runtimeCommandMock)
vi.mock('@/lib/runtime-environment', async original => ({
  ...(await original<typeof import('@/lib/runtime-environment')>()),
  isGatewayRuntime: runtimeCommandMock.isGateway,
}))
vi.mock('@/lib/runtime-commands', () => ({ invoke: runtimeCommandMock.invoke }))


const previewProps = {
  buttonTestId: 'attachment-preview-button',
  imageTestId: 'attachment-preview-image',
  loadingTestId: 'attachment-preview-loading',
  errorTestId: 'attachment-preview-error',
  imageClassName: 'preview-image',
  placeholderClassName: 'preview-placeholder',
  disableLightbox: true,
}

function createAttachment(id: number, localPreviewUrl: string): Attachment {
  return {
    id,
    filename: `preview-${id}.png`,
    file_size: 1024,
    mime_type: 'image/png',
    status: 'ready',
    file_extension: '.png',
    created_at: '2026-07-29T00:00:00.000Z',
    local_preview_url: localPreviewUrl,
  }
}

describe('AttachmentImagePreview', () => {
  beforeEach(() => {
    runtimeCommandMock.clientResourceUrl.mockImplementation(
      (path: string) => `asset://localhost/${path.replace(/^\/+/, '')}`
    )
    runtimeCommandMock.invoke.mockResolvedValue(true)
    runtimeCommandMock.isGateway.mockReturnValue(false)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    runtimeCommandMock.clientResourceUrl.mockReset()
    runtimeCommandMock.invoke.mockReset()
    runtimeCommandMock.isGateway.mockReset()
  })

  test('does not retry an invoke failure when the attachment object is rebuilt with the same preview identity', async () => {
    runtimeCommandMock.isGateway.mockReturnValue(true)
    runtimeCommandMock.invoke.mockResolvedValue(false)
    const attachment = createAttachment(901, '/tmp/attachment-preview-invoke-failure.png')
    const { rerender } = render(
      <AttachmentImagePreview attachment={attachment} {...previewProps} />
    )

    expect(await screen.findByTestId('attachment-preview-error')).toBeInTheDocument()
    expect(runtimeCommandMock.invoke).toHaveBeenCalledTimes(1)
    expect(runtimeCommandMock.invoke).toHaveBeenCalledWith(
      'local_path_exists',
      { path: attachment.local_preview_url },
      { signal: expect.any(AbortSignal) }
    )

    rerender(<AttachmentImagePreview attachment={{ ...attachment }} {...previewProps} />)

    expect(runtimeCommandMock.invoke).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('attachment-preview-error')).toBeInTheDocument()
    expect(runtimeCommandMock.clientResourceUrl).not.toHaveBeenCalled()
  })

  test('retries after a conversion failure when the preview identity changes', async () => {
    const firstAttachment = createAttachment(902, '/tmp/attachment-preview-conversion-failure.png')
    const secondAttachment = createAttachment(902, '/tmp/attachment-preview-conversion-retry.png')
    runtimeCommandMock.clientResourceUrl
      .mockImplementationOnce(() => {
        throw new Error('clientResourceUrl unavailable')
      })
      .mockImplementation((path: string) => `asset://localhost/${path.replace(/^\/+/, '')}`)
    const { rerender } = render(
      <AttachmentImagePreview attachment={firstAttachment} {...previewProps} />
    )

    expect(await screen.findByTestId('attachment-preview-error')).toBeInTheDocument()

    rerender(<AttachmentImagePreview attachment={secondAttachment} {...previewProps} />)

    expect(await screen.findByTestId('attachment-preview-image')).toHaveAttribute(
      'src',
      'asset://localhost/tmp/attachment-preview-conversion-retry.png'
    )
    expect(runtimeCommandMock.clientResourceUrl).toHaveBeenNthCalledWith(
      1,
      firstAttachment.local_preview_url
    )
    expect(runtimeCommandMock.clientResourceUrl).toHaveBeenNthCalledWith(
      2,
      secondAttachment.local_preview_url
    )
  })

  test('allows the same preview path to load again after an image error and remount', async () => {
    const attachment = createAttachment(903, '/tmp/attachment-preview-image-error.png')
    const firstRender = render(<AttachmentImagePreview attachment={attachment} {...previewProps} />)
    const firstImage = await screen.findByTestId('attachment-preview-image')

    fireEvent.error(firstImage)

    expect(await screen.findByTestId('attachment-preview-error')).toBeInTheDocument()
    firstRender.rerender(
      <AttachmentImagePreview attachment={{ ...attachment }} {...previewProps} />
    )
    expect(screen.queryByTestId('attachment-preview-image')).not.toBeInTheDocument()

    firstRender.unmount()
    render(<AttachmentImagePreview attachment={{ ...attachment }} {...previewProps} />)

    expect(await screen.findByTestId('attachment-preview-image')).toHaveAttribute(
      'src',
      'asset://localhost/tmp/attachment-preview-image-error.png'
    )
  })

  test('a failed image offers explicit retry and checks the path again on each read', async () => {
    runtimeCommandMock.isGateway.mockReturnValue(true)
    runtimeCommandMock.invoke.mockResolvedValueOnce(false).mockResolvedValue(true)
    const attachment = createAttachment(904, '/tmp/attachment-retry.png')
    render(<AttachmentImagePreview attachment={attachment} {...previewProps} />)
    const retry = await screen.findByTestId('attachment-preview-error')
    expect(retry.tagName).toBe('BUTTON')
    fireEvent.click(retry)
    expect(await screen.findByTestId('attachment-preview-image')).toBeInTheDocument()
    expect(runtimeCommandMock.invoke).toHaveBeenCalledTimes(2)
    fireEvent.error(screen.getByTestId('attachment-preview-image'))
    runtimeCommandMock.invoke.mockResolvedValue(false)
    fireEvent.click(await screen.findByTestId('attachment-preview-error'))
    expect(await screen.findByTestId('attachment-preview-error')).toBeInTheDocument()
    expect(runtimeCommandMock.invoke).toHaveBeenCalledTimes(3)
  })

  test.each([
    { sameGroup: true, decoded: true, reads: 2 },
    { sameGroup: true, decoded: false, reads: 3 },
    { sameGroup: false, decoded: true, reads: 3 },
  ])('gallery peer reuse checks its message and decode state ($sameGroup, $decoded)', async ({ sameGroup, decoded, reads }) => {
    runtimeCommandMock.isGateway.mockReturnValue(true)
    const first = createAttachment(906, '/tmp/gallery-first.png')
    const second = createAttachment(907, '/tmp/gallery-second.png')
    const gallery = [first, second]
    const common = { ...previewProps, disableLightbox: false, galleryAttachments: gallery }
    const secondThumbnail = <AttachmentImagePreview {...common} attachment={second} galleryIndex={1} />
    render(
      <>
        <AttachmentImagePreviewGroup>
          <AttachmentImagePreview {...common} attachment={first} />
          {sameGroup && secondThumbnail}
        </AttachmentImagePreviewGroup>
        {!sameGroup && <AttachmentImagePreviewGroup>{secondThumbnail}</AttachmentImagePreviewGroup>}
      </>
    )

    const thumbnail = await screen.findByAltText(second.filename)
    Object.defineProperties(thumbnail, {
      complete: { value: decoded },
      currentSrc: { value: 'asset://localhost/tmp/gallery-second.png' },
      naturalWidth: { value: decoded ? 640 : 0 },
    })
    expect(runtimeCommandMock.invoke).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: first.filename }))
    expect(await screen.findByTestId('attachment-image-lightbox-image')).toHaveAttribute(
      'src',
      'asset://localhost/tmp/gallery-first.png'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Next image' }))
    await waitFor(() => expect(screen.getByTestId('attachment-image-lightbox-image')).toHaveAttribute(
      'src',
      'asset://localhost/tmp/gallery-second.png'
    ))
    expect(runtimeCommandMock.invoke).toHaveBeenCalledTimes(reads)
  })

  test('reads a Windows history path through the owning Gateway and cancels when removed', async () => {
    const token = document.createElement('meta')
    token.name = 'kcoder-rpc-token'
    token.content = 'test-fixture'
    document.head.append(token)
    const path = String.raw`\\?\D:\profile\history\attachments\clipboard.png`
    const attachment = {
      ...createAttachment(905, path),
      runtime_device_id: 'windows-target',
      runtime_thread_id: 'original-thread',
    }
    runtimeCommandMock.invoke.mockImplementation((_command, _params, { signal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    )
    try {
      const { unmount } = render(<AttachmentImagePreview attachment={attachment} {...previewProps} />)
      await waitFor(() => expect(runtimeCommandMock.invoke).toHaveBeenCalledTimes(1))
      expect(runtimeCommandMock.invoke).toHaveBeenCalledWith(
        'read_local_attachment_file',
        expect.objectContaining({ path, deviceId: 'windows-target', threadId: 'original-thread' }),
        { signal: expect.any(AbortSignal) }
      )
      const signal: AbortSignal = runtimeCommandMock.invoke.mock.calls[0][2].signal
      expect(signal.aborted).toBe(false)
      unmount()
      expect(signal.aborted).toBe(true)
    } finally {
      token.remove()
    }
  })
})
