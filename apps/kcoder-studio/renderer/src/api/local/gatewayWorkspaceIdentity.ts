import type { RuntimeDeviceWorkspace } from '@/types/api'

export function stableLocalId(value: string): number {
  let hash = 0
  for (const char of value) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  }
  return (hash % 1_000_000_000) + 1
}

export function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

// A path may exist on several targets. Preserve the identity on this row.
export function preserveGatewayChatTarget(
  row: Record<string, unknown>,
  workspace: RuntimeDeviceWorkspace
): RuntimeDeviceWorkspace {
  const deviceId = stringValue(row.deviceId) ?? stringValue(row.device_id)
  if (!deviceId) return workspace

  return {
    ...workspace,
    id: stableLocalId(`${deviceId}\0${workspace.workspacePath}`),
    deviceId,
    deviceName:
      stringValue(row.deviceName) ?? stringValue(row.device_name) ?? stringValue(row.label) ?? deviceId,
    deviceStatus:
      stringValue(row.deviceStatus) ?? stringValue(row.device_status) ?? workspace.deviceStatus,
    available: typeof row.available === 'boolean' ? row.available : workspace.available,
    workspaceSource: 'local',
    remoteHostId: undefined,
  }
}
