import { MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS } from '../../../shared/attachmentImagePolicy'

// Never silently flatten animated GIF, APNG or WebP input to one frame.
async function staticFormat(file: File) {
  const bytes = new Uint8Array(await file.slice(0, 65536).arrayBuffer())
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4))
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (tag(0) === 'RIFF' && tag(8) === 'WEBP') {
    if (tag(12) === 'VP8X' && (bytes[20] & 2)) return null
    return 'image/webp'
  }
  if (tag(0) !== '\x89PNG' || tag(12) !== 'IHDR') return null
  const view = new DataView(bytes.buffer)
  for (let offset = 8; offset + 8 <= bytes.length; offset += 12 + view.getUint32(offset)) {
    if (tag(offset + 4) === 'acTL') return null
    if (tag(offset + 4) === 'IDAT') return 'image/png'
  }
  return null
}

// Avoid allocating several full-size canvases at once for a multi-file paste.
let pending = Promise.resolve()
export async function resizeImageUpload(file: File, image: HTMLImageElement, signal?: AbortSignal) {
  const width = image.naturalWidth
  const height = image.naturalHeight
  const previous = pending
  let release!: () => void
  pending = new Promise<void>(resolve => { release = resolve })
  await previous
  try {
    signal?.throwIfAborted()
    const format = await staticFormat(file)
    if (!format) return null
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    let scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(width, height), Math.sqrt(MAX_IMAGE_PIXELS / (width * height)))
    try {
      for (let attempt = 0; attempt < 5; attempt++, scale *= 0.75) {
        signal?.throwIfAborted()
        canvas.width = Math.max(1, Math.floor(width * scale))
        canvas.height = Math.max(1, Math.floor(height * scale))
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
        const encode = (type: string) => new Promise<Blob | null>(resolve =>
          canvas.toBlob(resolve, type, 0.92))
        let blob = await encode(format)
        signal?.throwIfAborted()
        if (format === 'image/png' && blob && blob.size > MAX_IMAGE_BYTES) {
          blob = await encode('image/webp')
          signal?.throwIfAborted()
        }
        if (!blob?.size || blob.size > MAX_IMAGE_BYTES) continue
        const ext = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png'
        const name = file.name.replace(/\.[^.]+$/, '') + '.' + ext
        return {
          image_width: canvas.width,
          image_height: canvas.height,
          uploadFile: new File([blob], name, { type: blob.type, lastModified: file.lastModified }),
        }
      }
      return null
    } finally {
      canvas.width = canvas.height = 0
    }
  } catch {
    signal?.throwIfAborted()
    return null
  } finally {
    release()
  }
}
