import { jsonLanguage } from '@codemirror/lang-json'

export function jsonWriteWarning(text: string) {
  const names: Map<string, number>[] = []
  let result: 'invalid' | { first: number; line: number; key: string } | undefined
  jsonLanguage.parser.parse(text).iterate({
    enter(node) {
      if (result) return false
      if (node.type.isError) {
        result = 'invalid'
        return false
      }
      if (node.name === 'Object') names.push(new Map())
      if (node.name !== 'PropertyName') return
      const scope = names.at(-1)
      if (!scope) return
      let key: string
      try {
        key = JSON.parse(text.slice(node.from, node.to))
      } catch {
        result = 'invalid'
        return false
      }
      const previous = scope.get(key)
      if (previous === undefined) {
        scope.set(key, node.from)
        return
      }
      const lineAt = (offset: number) => text.slice(0, offset).split('\n').length
      result = { key: key.slice(0, 80), line: lineAt(node.from), first: lineAt(previous) }
    },
    leave(node) {
      if (node.name === 'Object') names.pop()
    },
  })
  return result
}
