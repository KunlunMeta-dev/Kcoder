export {
  MAX_SEARCH_TOP_K,
  activeWorkspaceName,
  clampTopK,
  classificationLabel,
  isUnencryptedAddress,
  normalizeServerAddress,
  operationAvailability,
  searchTopKLimit,
  serverHostLabel,
  sourceLabel,
  type OperationAvailability,
} from '../../../../shared/knowledgeHubLogic'

/** Run an effect's asynchronous load after the commit, skipping it if the effect was cleaned up. */
export function deferEffect(run: () => void): () => void {
  let active = true
  queueMicrotask(() => {
    if (active) run()
  })
  return () => {
    active = false
  }
}

export function formatBytes(bytes: number, locale: string): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: unit ? 1 : 0 }).format(value)} ${units[unit]}`
}

export function formatDate(value: string, locale: string): string {
  const time = Date.parse(value)
  return Number.isFinite(time)
    ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(time)
    : value
}
