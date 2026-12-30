import { workspacePathKey } from '@/lib/workspace-path-identity'

function legacyTarget(scope: string) {
  try {
    const value: unknown = JSON.parse(scope)
    if (Array.isArray(value) && value.length === 3 && typeof value[0] === 'string' &&
        (value[1] === null || typeof value[1] === 'string') &&
        Number.isSafeInteger(value[2]) && value[2] >= 0)
      return { device: value[0], workspace: workspacePathKey(value[1] ?? undefined) }
  } catch { /* Non-legacy namespaces have no UI generation to migrate. */ }
  return null
}

/** Old UI epochs may hold an unknown request. Keep them available for reconciliation. */
export function groupStorageKeys(prefix: string, scopeKey: string, suffix = '', legacyScopeKey?: string) {
  const primary = `${prefix}${scopeKey}${suffix}`
  const selected = legacyScopeKey ? legacyTarget(legacyScopeKey) : null
  if (!selected) return [primary]
  const legacy: string[] = []
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index)
    if (!key || key === primary || !key.startsWith(prefix) || !key.endsWith(suffix)) continue
    const scope = key.slice(prefix.length, suffix ? -suffix.length : undefined)
    const target = legacyTarget(scope)
    if (target?.device === selected.device && target.workspace === selected.workspace) legacy.push(key)
  }
  return [primary, ...legacy.sort()]
}
