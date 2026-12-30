import { isWorkspaceImageFile } from '@/lib/workspace-path-transfer'
import { MAX_IMAGE_BYTES } from '../../../../../shared/attachmentImagePolicy'

const MAX_EMBEDDED_IMAGE_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4
const EMBEDDED_IMAGE_HEADER = /^data:image\/(png|jpeg|gif|webp|bmp|avif);base64,/i

function readEmbeddedClipboardImage(html: string): File | null {
  if (html.length > MAX_EMBEDDED_IMAGE_CHARS + 16 * 1024 || !/<img[\s/>]/i.test(html)) return null

  // Template contents are inert. Only embedded image bytes enter the upload path.
  const template = document.createElement('template')
  template.innerHTML = html
  const images = template.content.querySelectorAll('img')
  if (images.length !== 1 || template.content.textContent?.trim()) return null
  const source = images[0].getAttribute('src') ?? ''
  const header = EMBEDDED_IMAGE_HEADER.exec(source)
  if (!header || source.length - header[0].length > MAX_EMBEDDED_IMAGE_CHARS) return null

  try {
    const data = atob(source.slice(header[0].length))
    if (data.length === 0 || data.length > MAX_IMAGE_BYTES) return null
    const bytes = new Uint8Array(data.length)
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = data.charCodeAt(index)
    const format = header[1].toLowerCase()
    return new File([bytes], `clipboard.${format === 'jpeg' ? 'jpg' : format}`, {
      type: `image/${format}`,
    })
  } catch {
    return null
  }
}

export function readComposerClipboardFiles(clipboard: DataTransfer): File[] {
  const files = Array.from(clipboard.files).filter(file => file.size > 0 || !isWorkspaceImageFile(file))
  if (files.length > 0) return files

  for (const item of Array.from(clipboard.items ?? [])) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file && (file.size > 0 || !isWorkspaceImageFile(file))) files.push(file)
  }
  if (files.length > 0) return files

  const embeddedImage = readEmbeddedClipboardImage(clipboard.getData?.('text/html') ?? '')
  return embeddedImage ? [embeddedImage] : Array.from(clipboard.files)
}
