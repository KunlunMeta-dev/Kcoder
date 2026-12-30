// Embedded only in an explicitly approved local Node check. The reporter
// emits bounded counts and failure locations, never test output or names.
import { resolve } from 'node:path'

const marker = 'KCODER_TEST_RECEIPT_V1:'
const selected = resolve(process.argv[1])

export default async function* report(stream) {
  let observed = 0
  let foreign = false
  let summary
  const failedLines = new Set()
  const events = []
  for await (const { type, data } of stream) {
    if ((type === 'test:pass' || type === 'test:fail') && data.details?.type !== 'suite') {
      if (!data.file || resolve(data.file) !== selected || !Number.isSafeInteger(data.line) || data.line < 1) {
        foreign = true
        continue
      }
      observed++
      if (events.length < 32) events.push({ kind: type, line: data.line })
      if (type === 'test:fail' && !data.todo && !data.skip && data.details?.error?.failureType !== 'cancelledByParent'
        && failedLines.size < 32) failedLines.add(data.line)
    }
    if (type === 'test:summary') {
      if (summary || !data.file || resolve(data.file) !== selected) foreign = true
      summary = data
    }
  }
  if (summary?.counts) {
    const { tests, passed, failed, cancelled, skipped, todo } = summary.counts
    const facts = {
      tests, passed, failed, cancelled, skipped, todo,
      observed, foreign, success: summary.success === true, failedLines: [...failedLines], events
    }
    yield '\n' + marker + JSON.stringify(facts) + '\n'
  }
}
