import { htmlMediaReference, MAX_HTML_PREVIEW_BYTES, rewriteHtmlMedia } from '../../../shared/workspaceFileFormats.mjs'
import type { WorkspaceFileApi } from '@/types/workspace-files'
import { relativeWorkspaceFilePath, splitAbsoluteWorkspaceFilePath } from './workspace-file-path'
import { prepareHtmlAssets, type PreparedHtml } from './workspace-html-assets'

export type HtmlMediaReader = {
  (source: string, signal: AbortSignal, reserve: (bytes: number) => void): Promise<Blob>
  // External file deliveries grant media access only.
  prepareAssets?: (html: string, signal: AbortSignal, scripts: boolean) => Promise<PreparedHtml>
}
export type HtmlMedia = { files: Map<string, Blob>; unavailable: number }
const maxMediaBytes = 64 * 1024 * 1024

export function workspaceMediaReader(
  read: WorkspaceFileApi['readWorkspaceFileChunk'], deviceId: string, htmlPath: string, workspace?: string
): HtmlMediaReader | undefined {
  if (!read) return undefined
  const readFile = async (relative: string, signal: AbortSignal, reserve: (bytes: number) => void, text = false) => {
    const { parentPath } = splitAbsoluteWorkspaceFilePath(htmlPath)
    const path = parentPath.replace(/\/$/, '') + '/' + relative
    if (text && (parentPath.startsWith('//') || (workspace && !relativeWorkspaceFilePath(workspace, path))))
      throw new Error('Invalid HTML resource location')
    const name = relative.split('/').at(-1)
    const parts: Uint8Array<ArrayBuffer>[] = []
    let offset = 0
    let snapshot: { size: number; revision?: string; modifiedAt?: string | null } | undefined
    for (;;) {
      signal.throwIfAborted()
      const chunk = await read(deviceId, path, offset, snapshot?.revision, workspace)
      signal.throwIfAborted()
      if (!snapshot) {
        reserve(chunk.size)
        snapshot = { size: chunk.size, revision: chunk.revision, modifiedAt: chunk.modifiedAt }
      }
      if (chunk.path !== path || (chunk.resolvedPath && chunk.resolvedPath !== path) ||
          chunk.name !== name || chunk.offset !== offset ||
          chunk.size !== snapshot.size || chunk.revision !== snapshot.revision ||
          chunk.modifiedAt !== snapshot.modifiedAt ||
          chunk.contentBase64.length > Math.ceil((chunk.size - offset) / 3) * 4)
        throw new Error('Media changed during read')
      const raw = atob(chunk.contentBase64)
      const bytes = new Uint8Array(raw.length)
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
      offset += bytes.length
      if (!bytes.length || offset > chunk.size || chunk.eof !== (offset === chunk.size))
        throw new Error('Invalid HTML media chunk')
      parts.push(bytes)
      if (chunk.eof) return parts
      if (text && !chunk.revision) throw new Error('Missing HTML resource revision')
    }
  }
  const reader: HtmlMediaReader = async (source, signal, reserve) => {
    const ref = htmlMediaReference(source)
    if (!ref) throw new Error('Invalid HTML media source')
    return new Blob(await readFile(ref.relative, signal, reserve), { type: ref.mimeType })
  }
  reader.prepareAssets = (html, signal, scripts) => prepareHtmlAssets(html,
    (name, reserve) => readFile(name, signal, reserve, true), signal, scripts)
  return reader
}

// Extract only declarative references in an inert document. Never accept a path
// from a message sent by the sandbox or from scripts in the document.
export async function loadHtmlMedia(html: string, read: HtmlMediaReader, signal: AbortSignal): Promise<HtmlMedia> {
  const template = document.createElement('template')
  template.innerHTML = html
  const files = new Map<string, Blob>()
  const requests = new Map<string, Set<string>>()
  let unavailable = 0
  let remaining = maxMediaBytes
  rewriteHtmlMedia(template.content, (src, image) => {
    if (/^\s*blob:/i.test(src)) return src
    const ref = htmlMediaReference(src)
    if (!ref) { unavailable++; return src }
    if (image !== ref.mimeType.startsWith('image/')) return src
    const existing = requests.get(ref.relative)
    if (existing) existing.add(src)
    else if (requests.size < 128) requests.set(ref.relative, new Set([src]))
    else unavailable++
    return src
  })
  const queue = requests.values()
  async function worker() {
    while (!signal.aborted) {
      const sources = queue.next().value
      if (!sources) return
      if (!remaining) { unavailable++; return }
      const source = [...sources][0]
      let reserved = 0
      try {
        const file = await read(source, signal, size => {
          if (reserved || !Number.isSafeInteger(size) || size <= 0 || size > MAX_HTML_PREVIEW_BYTES || size > remaining)
            throw new Error('HTML media exceeds preview limit')
          remaining -= size
          reserved = size
        })
        if (file.size !== reserved || !reserved) throw new Error('Invalid HTML media size')
        for (const src of sources) files.set(src, file)
      } catch {
        unavailable++
      }
    }
  }
  await Promise.all([worker(), worker(), worker()])
  signal.throwIfAborted()
  return { files, unavailable }
}

// A sandboxed srcdoc cannot load a Blob URL minted by the parent origin.
export async function inlineStaticMedia(template: HTMLTemplateElement | Document, media: HtmlMedia) {
  const encoded = new Map<Blob, string>()
  for (const file of new Set(media.files.values())) {
    encoded.set(file, await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(file)
    }))
  }
  // Each use expands the serialized srcdoc, even for a cached file.
  let remaining = maxMediaBytes
  rewriteHtmlMedia('content' in template ? template.content : template, (src, image) => {
    const file = media.files.get(src)
    if (!file || file.size > remaining || image !== file.type.startsWith('image/')) return ''
    remaining -= file.size
    return encoded.get(file) ?? ''
  })
}
