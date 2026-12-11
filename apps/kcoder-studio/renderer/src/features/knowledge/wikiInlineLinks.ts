const PAGE_ID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const WIKI_LINK = new RegExp(`(?<!\\[)\\[\\[(${PAGE_ID})\\|([^\\[\\]\\r\\n]+)\\]\\](?!\\])`, 'gi')
const WIKI_HREF = new RegExp(`^#kcoder-wiki-page-(${PAGE_ID})$`, 'i')

interface MarkdownNode {
  type: string
  value?: string
  url?: string
  children?: MarkdownNode[]
  position?: { start: { offset?: number }; end: { offset?: number } }
}

export function wikiPageIdFromHref(href?: string): string | undefined {
  return href && WIKI_HREF.exec(href)?.[1] || undefined
}

/** Convert only prose nodes, leaving existing links, code and source lines intact. */
export function remarkWikiPageLinks() {
  return (tree: MarkdownNode, file: { value: string | Uint8Array }) => {
    if (typeof file.value === 'string') transformWikiLinks(tree, file.value)
  }
}

function transformWikiLinks(node: MarkdownNode, source: string) {
  if (!node.children || node.type === 'link' || node.type === 'linkReference') return
  node.children = node.children.flatMap(child => {
    if (child.type === 'text') return splitWikiLinks(child, source)
    transformWikiLinks(child, source)
    return [child]
  })
}

function splitWikiLinks(node: MarkdownNode, source: string): MarkdownNode[] {
  const content = node.value
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (!content?.includes('[[') || start === undefined || end === undefined) return [node]
  const raw = source.slice(start, end)
  const matches = [...content.matchAll(WIKI_LINK)]
  const original = [...raw.matchAll(WIKI_LINK)]
  // Entity decoding may create bracket text that did not occur literally in the Markdown.
  if (!matches.length || matches.length !== original.length ||
    matches.some((match, index) => match[0] !== original[index][0])) return [node]

  const parts: MarkdownNode[] = []
  let offset = 0
  for (const [index, match] of matches.entries()) {
    const label = match[2].trim()
    let rawStart = start + original[index].index
    while (rawStart > 0 && source[rawStart - 1] === '\\') rawStart--
    if (!label || (start + original[index].index - rawStart) % 2 !== 0) continue
    if (match.index > offset) parts.push({ type: 'text', value: content.slice(offset, match.index) })
    parts.push({ type: 'link', url: `#kcoder-wiki-page-${match[1]}`, children: [{ type: 'text', value: label }] })
    offset = match.index + match[0].length
  }
  if (!parts.length) return [node]
  if (offset < content.length) parts.push({ type: 'text', value: content.slice(offset) })
  return parts
}
