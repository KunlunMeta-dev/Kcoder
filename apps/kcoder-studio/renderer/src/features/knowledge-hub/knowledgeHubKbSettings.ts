import type { KnowledgeHubKbUpdateParams } from '@/kcoder/knowledgeHubApi'

export type KbSettings = NonNullable<KnowledgeHubKbUpdateParams['settings']>

/** Compare only the fields the user can edit. Preserve explicit null resets and empty arrays. */
export function changedSettings<T extends object>(initial: T | undefined, draft: T): T | undefined {
  const changed: Partial<T> = {}
  for (const key of Object.keys(draft) as Array<keyof T>) {
    const next = draft[key]
    const before = initial?.[key]
    if (Object.is(next, before)) continue
    if (Array.isArray(next) && Array.isArray(before)) {
      if (next.length === before.length && next.every((value, index) => value === before[index])) continue
    } else if (typeof next === 'object' && next !== null && typeof before === 'object' && before !== null) {
      const nested = changedSettings(before, next)
      if (!nested) continue
      changed[key] = nested
      continue
    }
    changed[key] = next
  }
  return Object.keys(changed).length ? changed as T : undefined
}

function inRange(value: number | null | undefined, min: number, max: number, integer = false) {
  return value == null || (Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value)))
}

export function invalidSettingsSection(value: KbSettings, patch: KbSettings | undefined) {
  const chunking = value.chunking
  const parentChild = chunking?.parentChild
  if (patch?.chunking && chunking && (
    !inRange(chunking.chunkSize, 100, 10000, true) ||
    !inRange(chunking.chunkOverlap, 0, Math.floor((chunking.chunkSize ?? 10000) / 2), true) ||
    (parentChild && patch.chunking.parentChild && (
      !inRange(parentChild.parentChunkSize, 200, 20000, true) ||
      !inRange(parentChild.childChunkSize, 50, (parentChild.parentChunkSize ?? 20000) - 1, true)
    )) ||
    (chunking.separators && (
      chunking.separators.length > 20 ||
      chunking.separators.some(separator => !separator || new TextEncoder().encode(separator).length > 16)
    ))
  )) return 'chunking'

  const retrieval = value.retrieval
  if (patch?.retrieval && retrieval && (
    !inRange(retrieval.topK, 1, 30, true) ||
    !inRange(retrieval.rerank?.topK, 1, 30, true) ||
    !inRange(retrieval.keywordThreshold, 0, Infinity) ||
    (retrieval.mode === 'hybrid' && retrieval.vectorWeight === 0 && retrieval.keywordWeight === 0) ||
    ![retrieval.vectorThreshold, retrieval.vectorWeight, retrieval.keywordWeight, retrieval.rerank?.threshold, retrieval.mmr?.lambda]
      .every(number => inRange(number, 0, 1))
  )) return 'retrieval'

  const qa = value.qa
  if (patch?.qa && qa && (
    !inRange(qa.temperature, 0, 2) ||
    !inRange(qa.maxContextChunks, 1, 30, true)
  )) return 'qa'
  return null
}

const separatorEscapes: Record<string, string> = { '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t' }
const separatorCharacters: Record<string, string> = { '\\': '\\', n: '\n', r: '\r', t: '\t' }

export function formatSeparators(values: string[]) {
  return values.map(value => value.replace(/[\\\n\r\t]/g, char => separatorEscapes[char])).join('\n')
}

export function parseSeparators(value: string) {
  return value.split('\n').filter(line => line !== '').map(line => (
    line.replace(/\\([\\nrt])/g, (_, char: string) => separatorCharacters[char])
  ))
}
