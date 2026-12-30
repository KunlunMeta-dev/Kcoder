import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { icons, type LucideIcon } from 'lucide-react'
import { expect, test } from 'vitest'
import * as answerTools from '@/components/ui/answer-tool-icons'
import * as projectTools from './TeamIcons'

// Ignore the generated class and component name. Two different exports can
// still draw the same paths, even when child elements are ordered differently.
function geometry(icon: LucideIcon) {
  const svg = renderToStaticMarkup(createElement(icon, { 'aria-hidden': true }))
  return (svg.match(/<(?:path|rect|line|polyline|polygon|circle|ellipse)\b[^>]*>/g) ?? [])
    .sort()
    .join('|')
}

test('project and answer tools have distinct geometry across both surfaces and the shared library', () => {
  const seen = new Map<string, string>()
  for (const [name, icon] of Object.entries(icons)) seen.set(geometry(icon), name)
  for (const catalog of [answerTools, projectTools]) {
    for (const [name, icon] of Object.entries(catalog)) {
      const shape = geometry(icon)
      expect(shape, name).not.toBe('')
      expect(seen.get(shape), name).toBeUndefined()
      seen.set(shape, name)
    }
  }
})
