import { currentHostDeviceId } from '@/features/runtime-target/currentHostTarget'
import { workbenchModelTarget } from '@/features/workbench/workbenchModelTarget'
import { gatewayToken } from '@/kcoder/gatewayRpc'
import type { WorkbenchState } from '@/types/workbench'

export function groupWorkspaceTarget(state: WorkbenchState) {
  const hasGatewayDevice = state.devices.some(device => device.capabilities?.includes('kcoder-gateway'))
  const selection = hasGatewayDevice ? workbenchModelTarget(state) : {}
  const deviceId =
    selection.deviceId ?? (!state.currentProject ? currentHostDeviceId(state.devices) : undefined)
  const device = state.devices.find(item => item.device_id === deviceId)
  return {
    deviceId,
    workspacePath: selection.workspacePath,
    token: device?.capabilities?.includes('kcoder-gateway') ? gatewayToken() : null,
  }
}
