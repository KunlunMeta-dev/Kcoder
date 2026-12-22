/** Earlier rooms can have only Markdown. Read the execution and verification sections
 * at their original depth, retaining code blocks and nested steps verbatim. */
export function executionMarkdown(markdown: string) {
  const steps: string[] = []
  let depth = 0
  let fence = ''
  for (const line of markdown.split(/\r?\n/u)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1]
    const heading = !fence && /^ {0,3}(#{1,6})\s+(.+)$/u.exec(line)
    if (heading && (!depth || heading[1].length <= depth)) {
      depth = /^(?:(?:具体|最终|唯一)?(?:执行计划|执行步骤|执行方案|操作步骤|操作|验收条件|验收标准|验收步骤)|(?:implementation plan|execution plan|action plan|actions|steps|verification|acceptance criteria)\b)/iu.test(heading[2].trim())
        ? heading[1].length : 0
    }
    if (depth) steps.push(line)
    if (delimiter) {
      if (!fence) fence = delimiter
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length && line.trim() === delimiter) fence = ''
    }
  }
  return steps.join('\n').trim() || markdown
}
