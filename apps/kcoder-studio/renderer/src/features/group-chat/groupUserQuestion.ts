/** New chair prompts put the question first and each choice on its own line.
 * Older rooms may quote the question or put all its choices on the same line. */
export function readUserQuestion(text: string) {
  const lines = text.split(/\r?\n/u).map(line => line.trim().replace(/^(?:>\s*)+/u, '').replaceAll('**', ''))
  const at = lines.findIndex(line => !line.includes('://') && (/[?？]/u.test(line) ||
    /(?:请(?:你)?(?:选|提供|确认)|please (?:choose|provide|confirm)\b)/iu.test(line)))
  if (at < 0) return null
  const end = lines[at].search(/[?？]/u)
  const question = end < 0 ? lines[at] : lines[at].slice(0, end + 1)
  const before: string[] = []
  for (let i = at - 1; i >= 0; i--) {
    if (!lines[i]) continue
    if (!/^(?:选项\s*)?[A-H1-8][.、:：)）．]\s*\S/iu.test(lines[i])) break
    before.unshift(lines[i])
  }
  const tail = [...before, lines[at].slice(question.length), ...lines.slice(at + 1)]
  const options: {label:string}[] = []
  for (const line of tail) {
    if (!line.trim()) continue
    const choices = line.trim().split(/\s+(?=(?:选项\s*)?[A-H1-8][.、:：)）．]\s*)/iu)
    if (!choices.every(choice => /^(?:(?:选项\s*)?[A-H1-8][.、:：)）．]|[-*]\s)\s*\S/iu.test(choice))) break
    for (const choice of choices) {
      const label = choice.replace(/^(?:(?:选项\s*)?[A-H1-8][.、:：)）．]|[-*]\s)\s*/iu, '').trim()
      if (!options.some(option => option.label === label)) options.push({label})
    }
  }
  return {question, options}
}
