/** Legacy ordinary hosts omit this field. Any explicit unclassified scope is restricted. */
export function ordinaryCollection(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true
  const record = value as Record<string, unknown>
  return !Object.hasOwn(record, 'collectionScope') || record.collectionScope === 'ordinary'
}

export function collectablePayload(payload: Record<string, unknown>): boolean {
  return ordinaryCollection(payload) && ordinaryCollection(payload.data)
}
