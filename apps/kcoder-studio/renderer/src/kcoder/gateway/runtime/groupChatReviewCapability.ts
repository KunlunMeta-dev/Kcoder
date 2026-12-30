import { abortable } from '@/lib/abortable'
import { normalizeAbsoluteWorkspacePath } from '@/lib/workspace-file-path'
import { sameWorkspacePath, workspacePathKey } from '@/lib/workspace-path-identity'
import { captureAccountContextRevision } from '../../accountContextEvents'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import type { GatewayServer } from '../../gatewayRpc'
import type { GatewayRuntimeCore } from './core'

const required = ['groupChatSetupV1', 'groupChatListV1', 'groupChatRuntimeV1']
const unavailable = 'GROUP_CHAT_REVIEW_SCOPE_UNAVAILABLE'

function checkedWorkspace(value: unknown): string {
  if (typeof value !== 'string' || !value || value !== value.trim() || /\p{Cc}/u.test(value) ||
      !sameWorkspacePath(value, normalizeAbsoluteWorkspacePath(value, unavailable))) {
    throw new Error(unavailable)
  }
  return value
}

/** Inspect negotiated flags only. An actual group session still owns its own connection. */
export async function readGroupChatReviewCapability(
  runtime: GatewayRuntimeCore,
  params: Record<string, unknown>,
  signal?: AbortSignal
): Promise<boolean> {
  const { deviceId, configurationScope } = params
  if (typeof deviceId !== 'string' || !deviceId || deviceId.trim() !== deviceId ||
      typeof configurationScope !== 'string' || !configurationScope) throw new Error(unavailable)
  const workspace = params.workspacePath === undefined ? undefined : checkedWorkspace(params.workspacePath)
  const current = runtime.captureReadSource(deviceId)
  const account = captureAccountContextRevision()
  const check = (target?: GatewayServer) => {
    signal?.throwIfAborted()
    if (!current() || !account(deviceId) || runtime.isRestartingServer(deviceId)) throw new Error(unavailable)
    if (target && (target.id !== deviceId || target.runtime !== 'kcoder' ||
        target.transport !== 'local' || target.security ||
        hookTargetScope({ ...target, workspacePath: workspacePathKey(target.workspacePath) || undefined }) !== configurationScope)) {
      throw new Error(unavailable)
    }
  }
  check()
  const target = await abortable(runtime.serverForParams({ deviceId }), signal)
  check(target)
  const expected = workspace ?? (target.workspacePath ? checkedWorkspace(target.workspacePath) : undefined)
  const override = sameWorkspacePath(workspace, target.workspacePath) ? undefined : workspace
  await abortable(runtime.assertCommandTarget(target), signal)
  check(target)
  const supported = await abortable(runtime.withWorkspaceReadClient(target, async client => {
    check(target)
    const actual = checkedWorkspace(client.initializedWorkspacePath)
    if (expected && !sameWorkspacePath(actual, expected)) throw new Error(unavailable)
    return required.every(name => client.supportsExperimental?.(name) === true)
  }, override, false), signal)
  check(target)
  const latest = await abortable(runtime.serverForParams({ deviceId }), signal)
  check(latest)
  await abortable(runtime.assertCommandTarget(latest), signal)
  check(latest)
  return supported
}
