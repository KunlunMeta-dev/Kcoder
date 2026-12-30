import i18n from '@/i18n'
import { resizeImageUpload } from './resizeImageUpload'
import { MAX_SOURCE_IMAGE_BYTES, MAX_SOURCE_IMAGE_EDGE, MAX_SOURCE_IMAGE_PIXELS, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS, imageSizeIssue } from '../../../shared/attachmentImagePolicy'
export { MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS, SMALL_IMAGE_EDGE, imageSizeIssue } from '../../../shared/attachmentImagePolicy'

export function imageSourceLimitError(bytes: number, width = 0, height = 0): string | undefined {
  if (bytes > MAX_SOURCE_IMAGE_BYTES) {
    return i18n.t('common:imageFeedback.fileLarge', {
      size: (Math.ceil(bytes * 10 / 1024 / 1024) / 10).toFixed(1),
      max: MAX_SOURCE_IMAGE_BYTES / 1024 / 1024,
    })
  }
  if (Math.max(width, height) > MAX_SOURCE_IMAGE_EDGE || width * height > MAX_SOURCE_IMAGE_PIXELS) {
    return i18n.t('common:imageFeedback.large', {
      width, height, maxEdge: MAX_SOURCE_IMAGE_EDGE, maxPixels: MAX_SOURCE_IMAGE_PIXELS,
    })
  }
}

// On success the caller owns the object URL along with the validated dimensions.
export async function inspectImageFile(
  file: File,
  signal?: AbortSignal,
  onPreview?: (url: string) => void
): Promise<{ image_width: number; image_height: number; previewUrl: string; uploadFile?: File } | null> {
  if (
    !file.type.startsWith('image/') &&
    !/\.(png|jpe?g|gif|webp|bmp|avif|apng|svg)$/i.test(file.name)
  )
    return null
  const sizeError = imageSourceLimitError(file.size)
  if (sizeError) throw new Error(sizeError)
  if (signal?.aborted) throw new Error('Upload cancelled')
  let url = URL.createObjectURL(file)
  try {
    if (file.size <= MAX_IMAGE_BYTES) onPreview?.(url)
    const image = new Image()
    const dimensions = await new Promise<{ image_width: number; image_height: number }>(
      (resolve, reject) => {
        const done = (error?: Error) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          image.onload = null
          image.onerror = null
          if (error) {
            image.src = ''
            reject(error)
          } else resolve({ image_width: image.naturalWidth, image_height: image.naturalHeight })
        }
        const abort = () => done(new Error('Upload cancelled'))
        const timer = setTimeout(
          () => done(new Error(i18n.t('common:imageFeedback.invalid'))),
          10000
        )
        image.onload = () =>
          image.naturalWidth > 0 && image.naturalHeight > 0
            ? done()
            : done(new Error(i18n.t('common:imageFeedback.invalid')))
        image.onerror = () => done(new Error(i18n.t('common:imageFeedback.invalid')))
        signal?.addEventListener('abort', abort, { once: true })
        image.src = url
      }
    )
    const sourceError = imageSourceLimitError(file.size, dimensions.image_width, dimensions.image_height)
    if (sourceError) throw new Error(sourceError)
    const large = imageSizeIssue(dimensions.image_width, dimensions.image_height) === 'large'
    if (large || file.size > MAX_IMAGE_BYTES) {
      const resized = await resizeImageUpload(file, image, signal)
      if (resized) {
        URL.revokeObjectURL(url)
        url = URL.createObjectURL(resized.uploadFile)
        onPreview?.(url)
        return { ...resized, previewUrl: url }
      }
      if (!large) throw new Error(i18n.t('common:imageFeedback.fileLarge', {
        size: (file.size / 1024 / 1024).toFixed(1), max: MAX_IMAGE_BYTES / 1024 / 1024,
      }))
      throw new Error(
        i18n.t('common:imageFeedback.large', {
          width: dimensions.image_width,
          height: dimensions.image_height,
          maxEdge: MAX_IMAGE_EDGE,
          maxPixels: MAX_IMAGE_PIXELS,
        })
      )
    }
    return { ...dimensions, previewUrl: url }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
}
