import { MAX_HTML_PREVIEW_BYTES } from '../../../shared/workspaceFileFormats.mjs'

type ReadSibling = (name: string, reserve: (size: number) => void) => Promise<Uint8Array[]>
export type PreparedHtml = { content: string; unavailable: boolean }
const encoder = new TextEncoder()

// Accept a single filename, never a URL, a device, or a path from a running page.
function siblingName(source: string, script: boolean) {
  if (!source || source.length > 2048) return null
  const raw = source.trim().split(/[?#]/, 1)[0].replace(/^\.\//, '')
  let name: string
  try { name = decodeURIComponent(raw) } catch { return null }
  if (!name || name.startsWith('.') || name.trim() !== name || /[\p{Cc}\ufffd<>:"|?*\\/%]/u.test(name) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *\./iu.test(name)) return null
  return (script ? /\.m?js$/i : /\.css$/i).test(name) ? name : null
}

async function readText(name: string, read: ReadSibling, reserve: (size: number) => void, script: boolean) {
  const chunks = await read(name, reserve)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const text = chunks.map(chunk => decoder.decode(chunk, { stream: true })).join('') + decoder.decode()
  if (/[^\P{Cc}\t\r\n\f]/u.test(text)) throw new Error('Invalid HTML resource')
  // HTML raw-text end tags still terminate a script/style inside a string.
  const inline = script ? text.replace(/<(?=\/script|!--)/gi, '\\x3c') : text.replace(/<(?=\/style)/gi, '\\3c ')
  return { inline, size: encoder.encode(inline).length }
}

// Parse in a detached document with no browsing context. Only this initial
// declaration list can trigger reads. The isolated document gets no reader.
export async function prepareHtmlAssets(
  html: string, read: ReadSibling, signal: AbortSignal, scripts: boolean,
): Promise<PreparedHtml> {
  signal.throwIfAborted()
  const doc = document.implementation.createHTMLDocument('')
  doc.documentElement.innerHTML = html
  let remaining = MAX_HTML_PREVIEW_BYTES - encoder.encode(html).length
  let readBudget = remaining
  const reserve = (size: number) => {
    if (!Number.isSafeInteger(size) || size <= 0 || size > Math.min(readBudget, remaining))
      throw new Error('HTML resource exceeds preview limit')
    readBudget -= size
  }
  const cache = new Map<string, ReturnType<typeof readText>>()
  const hasBase = !!doc.querySelector('base[href]')
  let declarations = 0
  let unavailable = false
  for (const node of doc.querySelectorAll('script[src],link[href]')) {
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue
    const script = node.localName === 'script'
    if (!script && node.getAttribute('rel')?.trim().toLowerCase() !== 'stylesheet') continue
    if (script && !scripts) { node.remove(); continue }
    const type = node.getAttribute('type')?.trim().toLowerCase()
    const source = node.getAttribute(script ? 'src' : 'href')!
    const name = siblingName(source, script)
    if (++declarations > 32 || hasBase || !name || node.hasAttribute('integrity') ||
        (type && !(script ? ['module', 'text/javascript', 'application/javascript'] : ['text/css']).includes(type))) {
      unavailable = true
      node.remove()
      continue
    }
    try {
      if (!cache.has(name)) cache.set(name, readText(name, read, reserve, script))
      const { inline, size } = await cache.get(name)!
      signal.throwIfAborted()
      if (size > remaining) throw new Error('Expanded HTML exceeds preview limit')
      remaining -= size
      if (script) {
        node.removeAttribute('src')
        node.textContent = inline
        // Inline classic scripts ignore defer. Run them after parsing the body.
        if (node.hasAttribute('defer') && type !== 'module' && !node.hasAttribute('async')) {
          node.removeAttribute('defer')
          doc.body.append(node)
        }
      } else {
        const style = doc.createElement('style')
        for (const key of ['media', 'id', 'title']) {
          if (node.hasAttribute(key)) style.setAttribute(key, node.getAttribute(key)!)
        }
        style.textContent = inline
        node.replaceWith(style)
      }
    } catch {
      signal.throwIfAborted()
      node.remove()
      unavailable = true
    }
  }
  if (!declarations) return { content: html, unavailable }
  const content = '<!doctype html>' + doc.documentElement.outerHTML
  return encoder.encode(content).length <= MAX_HTML_PREVIEW_BYTES
    ? { content, unavailable } : { content: html, unavailable: true }
}
