import { clientResourceUrl } from '@/lib/client-resource-url'
import { getAttachmentImageUrl } from '@/lib/attachments'
import { MAX_HTML_PREVIEW_BYTES, workspaceExternalFileFormat } from '../../../../shared/workspaceFileFormats.mjs'

const ATTACHMENT_DOWNLOAD_PATH_PATTERN = /\/(?:api\/)?attachments\/(\d+)\/download(?:[?#].*)?$/
export const WORKSPACE_MARKDOWN_HOST = 'kcoder.invalid'
const LEGACY_WORKSPACE_MARKDOWN_HOST = 'wework.local'
const WORKSPACE_MARKDOWN_IMAGE_PATH = '/markdown-workspace-image'

export function isWorkspaceMarkdownHost(hostname: string): boolean {
  return hostname === WORKSPACE_MARKDOWN_HOST || hostname === LEGACY_WORKSPACE_MARKDOWN_HOST
}

export type MarkdownLinkTarget =
  | { kind: 'external' }
  | { kind: 'none' }
  | {
      kind: 'file'
      path: string
      lineStart?: number
      lineEnd?: number
      isDirectory?: boolean
    }

const HTML_FILE_PATTERN = /\.(?:html?|xhtml)$/i

export function exceedsHtmlPreviewBudget(content: string) {
  return content.length > MAX_HTML_PREVIEW_BYTES ||
    (content.length * 3 > MAX_HTML_PREVIEW_BYTES && new TextEncoder().encode(content).length > MAX_HTML_PREVIEW_BYTES)
}

// Assistant responses frequently reference repository files with relative or
// absolute filesystem paths. Rendering those as plain anchors makes the browser
// navigate the SPA to a broken `http://localhost/...` URL, so file links are
// routed to the caller instead.
export function classifyMarkdownLink(href?: string): MarkdownLinkTarget {
  const trimmedHref = href?.trim()
  const value =
    trimmedHref?.startsWith('<') && trimmedHref.endsWith('>')
      ? trimmedHref.slice(1, -1).trim()
      : trimmedHref
  if (!value) return { kind: 'none' }
  if (/^(https?|mailto|tel):/i.test(value)) return { kind: 'external' }
  if (value.startsWith('#')) return { kind: 'none' }
  if (value.startsWith('folder://')) {
    try {
      return {
        kind: 'file',
        path: decodeURIComponent(value.slice('folder://'.length)),
        isDirectory: true,
      }
    } catch {
      return { kind: 'none' }
    }
  }
  if (value.startsWith('file://')) {
    return { kind: 'file', ...splitMarkdownFileLineSuffix(localPathFromMarkdownImageSrc(value)) }
  }
  if (/^[a-z]:[\\/]/i.test(value)) return { kind: 'file', ...splitMarkdownFileLineSuffix(value) }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return { kind: 'external' }
  return { kind: 'file', ...splitMarkdownFileLineSuffix(value) }
}

export function isHtmlFilePath(path: string): boolean {
  return HTML_FILE_PATTERN.test(path.split(/[?#]/, 1)[0])
}

/** A code span is a file action only when its entire text is one local path. */
export function inlineWorkspaceFilePath(value: string): string | undefined {
  if (!value || value.length > 4096 || value !== value.trim() || /[\p{Cc}<>"|?*]/u.test(value)) return
  const absolute = /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(value)
  if (!absolute && !/^\.\.?[\\/]/.test(value) && /[\s`$;&=]/u.test(value)) return
  if (/^[\\/]{2}/.test(value) || value.replace(/^[a-z]:[\\/]/i, '').includes(':')) return
  const parts = value.split(/[\\/]/)
  if (parts.includes('..') || !parts.at(-1)?.match(/^[^.].*\.[a-z0-9]+$/i)) return
  if (!workspaceExternalFileFormat(value) && !isHtmlFilePath(value)) return
  return value
}

export function localHtmlBrowserUrl(path: string): string | null {
  if (!isHtmlFilePath(path) || typeof clientResourceUrl !== 'function') return null

  try {
    return clientResourceUrl(path)
  } catch {
    return null
  }
}

export function splitMarkdownFileLineSuffix(path: string): {
  path: string
  lineStart?: number
  lineEnd?: number
} {
  const match = path.match(/^(.*?):(\d+)(?:-(\d+))?$/)
  if (!match) return { path }

  const basePath = match[1]
  if (!basePath || /^[a-zA-Z]$/.test(basePath)) return { path }

  const lineStart = Number(match[2])
  const lineEnd = match[3] ? Number(match[3]) : undefined
  return {
    path: basePath,
    lineStart: Number.isFinite(lineStart) ? lineStart : undefined,
    lineEnd: lineEnd && Number.isFinite(lineEnd) ? lineEnd : undefined,
  }
}

export function resolveDirectMarkdownImageSrc(src: string): string | null {
  if (!isLocalMarkdownImagePath(src)) return src

  const localPath = localPathFromMarkdownImageSrc(src)
  if (typeof clientResourceUrl !== 'function') return null

  try {
    return clientResourceUrl(localPath)
  } catch {
    return null
  }
}

export function localPathFromMarkdownImageSrc(src: string): string {
  const workspacePath = decodeWorkspaceMarkdownImageSrc(src)
  if (workspacePath !== null) return workspacePath
  if (!src.startsWith('file://')) return src

  try {
    const pathname = decodeURIComponent(new URL(src).pathname)
    return pathname.match(/^\/[a-zA-Z]:\//) ? pathname.slice(1) : pathname
  } catch {
    return src
  }
}

export function encodeWorkspaceMarkdownImageSrc(src: string): string {
  if (decodeWorkspaceMarkdownImageSrc(src) !== null) return src
  return `https://${WORKSPACE_MARKDOWN_HOST}${WORKSPACE_MARKDOWN_IMAGE_PATH}?path=${encodeURIComponent(src)}`
}

function decodeWorkspaceMarkdownImageSrc(src: string): string | null {
  try {
    const url = new URL(src)
    if (
      url.protocol !== 'https:' ||
      !isWorkspaceMarkdownHost(url.hostname) ||
      url.pathname !== WORKSPACE_MARKDOWN_IMAGE_PATH
    ) {
      return null
    }
    return url.searchParams.get('path')
  } catch {
    return null
  }
}

function getAttachmentDownloadId(src: string): number | null {
  try {
    const pageOrigin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin
    const url = new URL(src, pageOrigin)
    if (/^https?:\/\//i.test(src)) {
      const trustedOrigins = new Set([pageOrigin])
      try {
        trustedOrigins.add(new URL(getAttachmentImageUrl(0), pageOrigin).origin)
      } catch {
        // When the runtime API address is invalid, trust only same-origin addresses from the current page.
      }
      if (!trustedOrigins.has(url.origin)) return null
    }
    const match = url.pathname.match(ATTACHMENT_DOWNLOAD_PATH_PATTERN)
    return match ? Number(match[1]) : null
  } catch {
    const match = src.match(ATTACHMENT_DOWNLOAD_PATH_PATTERN)
    return match ? Number(match[1]) : null
  }
}

export function isAuthenticatedAttachmentImageSrc(src: string): boolean {
  return getAttachmentDownloadId(src) !== null
}

export function getAuthenticatedImageFetchUrl(src: string): string {
  if (src.startsWith('/api/')) return src
  if (/^https?:\/\//i.test(src)) return src

  const attachmentId = getAttachmentDownloadId(src)
  return attachmentId === null ? src : getAttachmentImageUrl(attachmentId)
}

export function isLocalMarkdownImagePath(src: string): boolean {
  if (src.startsWith('file://')) return true
  if (/^[a-zA-Z]:[\\/]/.test(src)) return true

  return src.startsWith('/') && !isAuthenticatedAttachmentImageSrc(src)
}

export function isWorkspaceMarkdownImagePath(src: string): boolean {
  if (decodeWorkspaceMarkdownImageSrc(src) !== null) return true
  if (isLocalMarkdownImagePath(src)) return true
  if (!src || src.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(src)) return false
  return !isAuthenticatedAttachmentImageSrc(src)
}
