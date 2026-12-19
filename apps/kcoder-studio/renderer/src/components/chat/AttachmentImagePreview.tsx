import { getToken } from '@/api/auth'
import { downloadLink } from '@/kcoder/downloadLink'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { invoke } from '@/lib/runtime-commands'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  ImageOff,
  Loader2,
  Minus,
  Plus,
  X,
} from 'lucide-react'
import type { Attachment } from '@/types/api'
import { useTranslation } from '@/hooks/useTranslation'
import { getAttachmentImageUrl } from '@/lib/attachments'
import { isGatewayRuntime } from '@/lib/runtime-environment'
import { isKCoderGatewayPage } from '@/kcoder/gatewayRpc'
import { stripWindowsNamespacePrefix } from '@/lib/workspace-file-path'
import {
  localPathFromMarkdownImageSrc,
  resolveDirectMarkdownImageSrc,
} from './assistantMarkdownLinks'

interface AttachmentImagePreviewProps {
  attachment: Attachment
  previewFile?: File
  buttonTestId: string
  imageTestId: string
  loadingTestId: string
  errorTestId: string
  imageClassName: string
  placeholderClassName: string
  buttonClassName?: string
  disableLightbox?: boolean
  galleryAttachments?: Attachment[]
  galleryIndex?: number
  hideOnError?: boolean
}

const MIN_ZOOM = 0.5
const MAX_ZOOM = 4
const ZOOM_STEP = 0.25
const GalleryPreviewImages = createContext<Map<string, HTMLImageElement> | null>(null)

export function AttachmentImagePreviewGroup({ children }: { children: ReactNode }) {
  const [images] = useState(() => new Map<string, HTMLImageElement>())
  return <GalleryPreviewImages.Provider value={images}>{children}</GalleryPreviewImages.Provider>
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))
}

function clampIndex(value: number, length: number): number {
  if (length <= 0) return 0
  return Math.min(length - 1, Math.max(0, value))
}

function attachmentPreviewIdentity(attachment: Attachment): string {
  return JSON.stringify([
    attachment.id,
    attachment.local_preview_url ?? attachment.local_path ?? '',
    attachment.runtime_device_id ?? '',
    attachment.runtime_thread_id ?? '',
    attachment.runtime_workspace_path ?? '',
    attachment.mime_type ?? '',
  ])
}

async function loadAttachmentImageUrl(
  attachment: Attachment,
  signal: AbortSignal
): Promise<{ url: string; objectUrl: string | null }> {
  const localPreviewUrl = attachment.local_preview_url ?? attachment.local_path
  if (localPreviewUrl) {
    const localPath = getDownloadableLocalPath(localPreviewUrl)
    if (localPath && isKCoderGatewayPage()) {
      const result = await invoke<{
        contentBase64: string
        mimeType: string
        size: number
      }>('read_local_attachment_file', {
        path: localPath,
        deviceId: attachment.runtime_device_id,
        threadId: attachment.runtime_thread_id,
        workspacePath: attachment.runtime_workspace_path,
        mimeType: attachment.mime_type,
      }, { signal })
      signal.throwIfAborted()
      const binary = atob(result.contentBase64)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index)
      }
      const objectUrl = URL.createObjectURL(
        new Blob([bytes], { type: result.mimeType || attachment.mime_type })
      )
      return { url: objectUrl, objectUrl }
    }
    if (localPath && isGatewayRuntime()) {
      const exists = await invoke<boolean>('local_path_exists', { path: localPath }, { signal }).catch(
        () => null
      )
      signal.throwIfAborted()
      if (exists === false) {
        throw new Error('Local attachment preview no longer exists')
      }
    }

    const resolvedLocalPreviewUrl = resolveDirectMarkdownImageSrc(localPreviewUrl)
    if (!resolvedLocalPreviewUrl) {
      throw new Error('Failed to resolve local attachment preview')
    }
    return { url: resolvedLocalPreviewUrl, objectUrl: null }
  }

  const token = getToken()
  const response = await fetch(getAttachmentImageUrl(attachment.id), {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    signal,
  })

  if (!response.ok) {
    throw new Error(`Failed to load attachment preview: ${response.status}`)
  }

  const blob = await response.blob()
  signal.throwIfAborted()
  if (!blob.type.startsWith('image/')) {
    throw new Error(`Attachment preview is not an image: ${blob.type || 'unknown'}`)
  }

  const objectUrl = URL.createObjectURL(blob)
  return { url: objectUrl, objectUrl }
}

function triggerDownload(url: string, filename: string) {
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.appendChild(link)
  downloadLink(link)
  document.body.removeChild(link)
}

async function downloadImage(url: string, filename: string) {
  try {
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`Failed to download image: ${response.status}`)
    }

    const blob = await response.blob()
    const objectUrl = URL.createObjectURL(blob)
    triggerDownload(objectUrl, filename)
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0)
  } catch {
    triggerDownload(url, filename)
  }
}

function getDownloadableLocalPath(value?: string): string | null {
  if (!value) return null
  if (/^(asset|blob|data|https?):/i.test(value)) return null

  const localPath = localPathFromMarkdownImageSrc(value)
  const pathShape = stripWindowsNamespacePrefix(localPath) ?? localPath
  if (pathShape.startsWith('/') || /^[a-z]:[\\/]/i.test(pathShape) || /^\\\\[^?\\.][^\\]*\\[^\\]+/.test(pathShape)) {
    return localPath
  }

  return null
}

async function downloadAttachmentImage(attachment: Attachment, imageUrl: string) {
  const sourcePath = getDownloadableLocalPath(attachment.local_preview_url ?? attachment.local_path)
  if (sourcePath && isGatewayRuntime() && !isKCoderGatewayPage()) {
    await invoke<string>('download_local_file_to_downloads', {
      sourcePath,
      filename: attachment.filename,
    })
    return
  }

  await downloadImage(imageUrl, attachment.filename)
}

export function AttachmentImagePreview({
  attachment,
  previewFile,
  buttonTestId,
  imageTestId,
  loadingTestId,
  errorTestId,
  imageClassName,
  placeholderClassName,
  buttonClassName = 'block max-w-full cursor-zoom-in p-0 text-left',
  disableLightbox = false,
  galleryAttachments,
  galleryIndex = 0,
  hideOnError = false,
}: AttachmentImagePreviewProps) {
  const { t } = useTranslation('common')
  const galleryPreviewImages = useContext(GalleryPreviewImages)
  const [loadedPreview, setLoadedPreview] = useState<{ identity: string; url: string } | null>(null)
  const [hasError, setHasError] = useState(false)
  const [isLightboxOpen, setIsLightboxOpen] = useState(false)
  const [lightboxIndex, setLightboxIndex] = useState(galleryIndex)
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null)
  const [isLightboxLoading, setIsLightboxLoading] = useState(false)
  const [hasLightboxError, setHasLightboxError] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [requestedPreview, setRequestedPreview] = useState<string | null>(null)
  const [previewRetry, setPreviewRetry] = useState(0)
  const previewContainerRef = useRef<HTMLElement | null>(null)
  const thumbnailRef = useRef<HTMLImageElement | null>(null)
  const failedPreviewIdentityRef = useRef<string | null>(null)
  const attachmentRef = useRef(attachment)
  const previewIdentity = attachmentPreviewIdentity(attachment)
  const previewUrl = loadedPreview?.identity === previewIdentity ? loadedPreview.url : null
  const shouldLoadPreview = !!previewFile || requestedPreview === previewIdentity
  const setPreviewContainerRef = useCallback((element: HTMLElement | null) => {
    previewContainerRef.current = element
  }, [])
  const gallery = useMemo(
    () => (galleryAttachments?.length ? galleryAttachments : [attachment]),
    [attachment, galleryAttachments]
  )
  const currentLightboxAttachment = gallery[clampIndex(lightboxIndex, gallery.length)] ?? attachment
  const currentLightboxAttachmentIdentity = attachmentPreviewIdentity(currentLightboxAttachment)
  const canNavigateLightbox = gallery.length > 1

  useEffect(() => {
    attachmentRef.current = attachment
  }, [attachment])

  /* eslint-disable react-hooks/set-state-in-effect -- Attachment identity changes must clear stale preview UI before loading the next image. */
  useEffect(() => {
    failedPreviewIdentityRef.current = null
    setLoadedPreview(null)
    setHasError(false)
    setIsLightboxOpen(false)
    setLightboxUrl(null)
    setZoom(1)
  }, [previewIdentity])
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    if (shouldLoadPreview) return undefined

    const element = previewContainerRef.current
    if (!element || typeof IntersectionObserver === 'undefined') {
      setRequestedPreview(previewIdentity)
      return undefined
    }

    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting || entry.intersectionRatio > 0)) {
          setRequestedPreview(previewIdentity)
          observer.disconnect()
        }
      },
      { root: null, rootMargin: '320px 0px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [previewIdentity, shouldLoadPreview])

  useEffect(() => {
    if (!shouldLoadPreview) return undefined
    if (failedPreviewIdentityRef.current === previewIdentity) return undefined

    const controller = new AbortController()
    let objectUrl: string | null = null

    async function loadPreview() {
      setLoadedPreview(null)
      setHasError(false)
      setIsLightboxOpen(false)
      setLightboxUrl(null)
      setZoom(1)

      try {
        if (previewFile) {
          objectUrl = URL.createObjectURL(previewFile)
          setLoadedPreview({ identity: previewIdentity, url: objectUrl })
          return
        }
        const loaded = await loadAttachmentImageUrl(attachmentRef.current, controller.signal)
        objectUrl = loaded.objectUrl
        if (!controller.signal.aborted) {
          setLoadedPreview({ identity: previewIdentity, url: loaded.url })
        } else if (objectUrl) {
          URL.revokeObjectURL(objectUrl)
        }
      } catch {
        if (!controller.signal.aborted) {
          failedPreviewIdentityRef.current = previewIdentity
          setHasError(true)
        }
      }
    }

    void loadPreview()

    return () => {
      controller.abort()
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl)
      }
    }
  }, [previewFile, previewIdentity, previewRetry, shouldLoadPreview])

  useEffect(() => {
    const image = thumbnailRef.current
    if (!galleryPreviewImages || !previewUrl || !image) return
    galleryPreviewImages.set(previewIdentity, image)
    return () => {
      if (galleryPreviewImages.get(previewIdentity) === image) galleryPreviewImages.delete(previewIdentity)
    }
  }, [galleryPreviewImages, previewIdentity, previewUrl])

  useEffect(() => {
    if (!isLightboxOpen || disableLightbox) return

    const controller = new AbortController()
    let objectUrl: string | null = null
    const nextIndex = clampIndex(lightboxIndex, gallery.length)
    const selectedAttachment = gallery[nextIndex] ?? attachment
    // Borrow only an already decoded image from this mounted message. The
    // thumbnail still owns its object URL and releases it on unmount.
    const peer = galleryPreviewImages?.get(currentLightboxAttachmentIdentity)
    const reusablePreviewUrl =
      currentLightboxAttachmentIdentity === previewIdentity
        ? previewUrl
        : peer?.isConnected && peer.complete && peer.naturalWidth > 0
          ? peer.currentSrc
          : null

    async function loadLightboxImage() {
      setZoom(1)
      setHasLightboxError(false)

      if (reusablePreviewUrl) {
        setIsLightboxLoading(false)
        setLightboxUrl(reusablePreviewUrl)
        return
      }

      setIsLightboxLoading(true)
      setLightboxUrl(null)

      try {
        const loaded = await loadAttachmentImageUrl(selectedAttachment, controller.signal)
        objectUrl = loaded.objectUrl
        if (!controller.signal.aborted) {
          setLightboxUrl(loaded.url)
          setIsLightboxLoading(false)
        } else if (objectUrl) {
          URL.revokeObjectURL(objectUrl)
        }
      } catch {
        if (!controller.signal.aborted) {
          setIsLightboxLoading(false)
          setHasLightboxError(true)
        }
      }
    }

    void loadLightboxImage()

    return () => {
      controller.abort()
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl)
      }
    }
  }, [
    attachment,
    currentLightboxAttachmentIdentity,
    disableLightbox,
    gallery,
    galleryPreviewImages,
    isLightboxOpen,
    lightboxIndex,
    previewIdentity,
    previewUrl,
  ])

  useEffect(() => {
    if (!isLightboxOpen || disableLightbox) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsLightboxOpen(false)
        return
      }

      if (event.key === 'ArrowLeft' && canNavigateLightbox) {
        event.preventDefault()
        setLightboxIndex(current => (current <= 0 ? gallery.length - 1 : current - 1))
        return
      }

      if (event.key === 'ArrowRight' && canNavigateLightbox) {
        event.preventDefault()
        setLightboxIndex(current => (current >= gallery.length - 1 ? 0 : current + 1))
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [canNavigateLightbox, disableLightbox, gallery.length, isLightboxOpen])

  const openLightbox = () => {
    setLightboxIndex(clampIndex(galleryIndex, gallery.length))
    setLightboxUrl(null)
    setHasLightboxError(false)
    setIsLightboxOpen(true)
  }

  const goToPreviousImage = () => {
    setLightboxIndex(current => (current <= 0 ? gallery.length - 1 : current - 1))
  }

  const goToNextImage = () => {
    setLightboxIndex(current => (current >= gallery.length - 1 ? 0 : current + 1))
  }

  if (previewUrl) {
    const lightbox =
      !disableLightbox && isLightboxOpen && typeof document !== 'undefined'
        ? createPortal(
            <div
              data-testid="attachment-image-lightbox"
              role="dialog"
              aria-modal="true"
              aria-label={currentLightboxAttachment.filename}
              className="fixed inset-0 z-modal flex h-dvh w-dvw items-center justify-center overflow-hidden bg-black/90 p-0"
              onClick={() => setIsLightboxOpen(false)}
              onWheel={event => {
                event.stopPropagation()
                setZoom(current => clampZoom(current + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP)))
              }}
            >
              <div className="absolute right-4 top-4 z-20 flex items-center gap-2.5">
                <button
                  type="button"
                  data-testid="attachment-image-download"
                  className="flex h-12 w-12 items-center justify-center rounded-full bg-white/15 text-white transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={event => {
                    event.stopPropagation()
                    if (lightboxUrl) {
                      void downloadAttachmentImage(currentLightboxAttachment, lightboxUrl)
                    }
                  }}
                  disabled={!lightboxUrl}
                  aria-label="Download image"
                >
                  <Download className="h-5 w-5" />
                </button>
                <button
                  type="button"
                  data-testid="attachment-image-lightbox-close"
                  className="flex h-12 w-12 items-center justify-center rounded-full bg-white/15 text-white transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                  onClick={event => {
                    event.stopPropagation()
                    setIsLightboxOpen(false)
                  }}
                  aria-label="Close image preview"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
              {canNavigateLightbox && (
                <>
                  <button
                    type="button"
                    data-testid="attachment-image-previous"
                    className="absolute left-5 top-1/2 z-20 flex h-12 w-12 -translate-y-1/2 items-center justify-center rounded-full bg-white/15 text-white transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                    onClick={event => {
                      event.stopPropagation()
                      goToPreviousImage()
                    }}
                    aria-label="Previous image"
                  >
                    <ChevronLeft className="h-7 w-7" />
                  </button>
                  <button
                    type="button"
                    data-testid="attachment-image-next"
                    className="absolute right-5 top-1/2 z-20 flex h-12 w-12 -translate-y-1/2 items-center justify-center rounded-full bg-white/15 text-white transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                    onClick={event => {
                      event.stopPropagation()
                      goToNextImage()
                    }}
                    aria-label="Next image"
                  >
                    <ChevronRight className="h-7 w-7" />
                  </button>
                </>
              )}
              <div
                data-testid="attachment-image-zoom-controls"
                className="absolute bottom-6 left-1/2 z-20 flex h-11 -translate-x-1/2 items-center gap-2.5 rounded-full bg-white/15 px-1.5 text-white shadow-[0_12px_36px_rgba(0,0,0,0.35)]"
                onClick={event => event.stopPropagation()}
              >
                <button
                  type="button"
                  data-testid="attachment-image-zoom-out"
                  className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
                  onClick={() => setZoom(current => clampZoom(current - ZOOM_STEP))}
                  disabled={zoom <= MIN_ZOOM}
                  aria-label="Zoom out"
                >
                  <Minus className="h-[18px] w-[18px]" />
                </button>
                <span
                  data-testid="attachment-image-zoom-value"
                  className="min-w-14 select-none text-center text-base font-medium tabular-nums text-white"
                >
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  data-testid="attachment-image-zoom-in"
                  className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
                  onClick={() => setZoom(current => clampZoom(current + ZOOM_STEP))}
                  disabled={zoom >= MAX_ZOOM}
                  aria-label="Zoom in"
                >
                  <Plus className="h-[18px] w-[18px]" />
                </button>
              </div>
              {lightboxUrl ? (
                <img
                  data-testid="attachment-image-lightbox-image"
                  src={lightboxUrl}
                  alt={currentLightboxAttachment.filename}
                  className="max-h-[calc(100dvh-9rem)] max-w-[calc(100dvw-8rem)] rounded-2xl object-contain transition-transform duration-150 ease-out"
                  style={{ transform: `scale(${zoom})` }}
                  onClick={event => event.stopPropagation()}
                  onError={() => {
                    setLightboxUrl(null)
                    setHasLightboxError(true)
                  }}
                />
              ) : (
                <div
                  data-testid={
                    hasLightboxError
                      ? 'attachment-image-lightbox-error'
                      : 'attachment-image-lightbox-loading'
                  }
                  className="flex h-36 w-36 items-center justify-center rounded-2xl bg-white/10 text-white"
                  onClick={event => event.stopPropagation()}
                >
                  {isLightboxLoading ? (
                    <Loader2 className="h-7 w-7 animate-spin" />
                  ) : (
                    <FileText className="h-7 w-7" />
                  )}
                </div>
              )}
            </div>,
            document.body
          )
        : null

    if (disableLightbox) {
      return (
        <div
          ref={setPreviewContainerRef}
          data-testid={buttonTestId}
          className={buttonClassName}
          aria-label={attachment.filename}
        >
          <img
            data-testid={imageTestId}
            src={previewUrl}
            alt={attachment.filename}
            loading="lazy"
            className={imageClassName}
            onError={() => {
              failedPreviewIdentityRef.current = previewIdentity
              setLoadedPreview(null)
              setHasError(true)
            }}
          />
        </div>
      )
    }

    return (
      <>
        <button
          ref={setPreviewContainerRef}
          type="button"
          data-testid={buttonTestId}
          className={buttonClassName}
          onClick={openLightbox}
          aria-label={attachment.filename}
        >
          <img
            ref={thumbnailRef}
            data-testid={imageTestId}
            src={previewUrl}
            alt={attachment.filename}
            loading="lazy"
            className={imageClassName}
            onError={() => {
              failedPreviewIdentityRef.current = previewIdentity
              setLoadedPreview(null)
              setHasError(true)
            }}
          />
        </button>
        {lightbox}
      </>
    )
  }

  if (hasError && hideOnError) {
    return null
  }

  if (hasError) {
    return (
      <button
        ref={setPreviewContainerRef}
        type="button"
        data-testid={errorTestId}
        className={`${placeholderClassName} cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus`}
        title={t('attachment_preview_retry', { name: attachment.filename })}
        aria-label={t('attachment_preview_retry', { name: attachment.filename })}
        onClick={() => {
          failedPreviewIdentityRef.current = null
          setHasError(false)
          setPreviewRetry(current => current + 1)
        }}
      >
        <ImageOff className="h-5 w-5" />
      </button>
    )
  }

  return (
    <div
      ref={setPreviewContainerRef}
      data-testid={loadingTestId}
      className={placeholderClassName}
      aria-label={attachment.filename}
    >
      <Loader2 className="h-5 w-5 animate-spin" />
    </div>
  )
}
