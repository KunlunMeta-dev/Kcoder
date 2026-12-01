export interface WidgetDirective {
  widgetId: string
  revision: number
}
export type WidgetMarkdownPart =
  | { kind: 'markdown'; content: string }
  | { kind: 'widget'; reference: WidgetDirective; duplicate: boolean }
const DIRECTIVE_START = /^ {0,3}::kcoder-widget(?=[\s{]|$)/
const DIRECTIVE = /^ {0,3}::kcoder-widget\s*\{([^{}]+)\}\s*[.,;，。；]?\s*$/
const FIELD = String.raw`([^\s=:＝：,;，；]+)\s*[=:＝：]\s*([^\s,;，；]+)`
const FIELDS = new RegExp(String.raw`^\s*${FIELD}(?:\s*[,;，；]\s*|\s+)${FIELD}\s*[,;，；]?\s*$`)
const QUOTES: Readonly<Record<string, string>> = { '"': '"', "'": "'", '“': '”', '‘': '’', '「': '」', '『': '』', '`': '`' }

function unquote(value: string): string {
  const closing = QUOTES[value[0]]
  return closing && value.endsWith(closing) ? value.slice(1, -1) : value
}

function readDirective(lines: string[], start: number) {
  let text = lines[start]
  if (text.length > 512 || !DIRECTIVE_START.test(text)) return
  let end = start
  while (!text.includes('}') && end + 1 < lines.length && end - start < 5) {
    const next = lines[end + 1]
    if (text.length + next.length + 1 > 512) return
    text += `\n${next}`
    end += 1
  }
  const body = DIRECTIVE.exec(text)?.[1]
  const fields = body && FIELDS.exec(body)
  if (!fields) return
  const [firstKey, firstValue, secondKey, secondValue] = fields.slice(1).map(unquote)
  const [idKey, widgetId, revisionKey, revision] = /^revision$/i.test(firstKey)
    ? [secondKey, secondValue, firstKey, firstValue]
    : [firstKey, firstValue, secondKey, secondValue]
  if (!/^widget[-_]?id$/i.test(idKey) || !/^revision$/i.test(revisionKey)) return
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(widgetId) || !/^[1-9]\d{0,14}$/.test(revision)) return
  return { reference: { widgetId, revision: Number(revision) }, end }
}

/** Directives inside code examples remain ordinary text. */
export function splitWidgetDirectives(content: string): WidgetMarkdownPart[] {
  const parts: WidgetMarkdownPart[] = []
  const seen = new Set<string>()
  let markdown: string[] = []
  let fence: { marker: string; length: number } | undefined
  const flush = () => {
    if (markdown.length) {
      parts.push({ kind: 'markdown', content: markdown.join('\n') })
      markdown = []
    }
  }
  const lines = content.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (marker) {
      if (!fence) fence = { marker: marker[1][0], length: marker[1].length }
      else if (
        marker[1][0] === fence.marker &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      )
        fence = undefined
      markdown.push(line)
      continue
    }
    const directive = fence ? undefined : readDirective(lines, index)
    if (!directive) {
      markdown.push(line)
      continue
    }
    index = directive.end
    flush()
    const { reference } = directive
    const key = `${reference.widgetId}:${reference.revision}`
    parts.push({
      kind: 'widget',
      reference,
      duplicate: seen.has(key),
    })
    seen.add(key)
  }
  flush()
  return parts
}
