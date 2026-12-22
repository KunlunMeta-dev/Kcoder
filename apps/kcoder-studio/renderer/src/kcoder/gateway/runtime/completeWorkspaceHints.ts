import { normalizeAbsoluteWorkspacePath } from '@/lib/workspace-file-path'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { captureAccountContextRevision } from '../../accountContextEvents'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import type { GatewayServer } from '../../gatewayRpc'
import type { GatewayRuntimeCore } from './core'

const unavailable = 'ORIGINAL_TASK_INDEX_UNAVAILABLE'

function checkedPaths(hints: GatewayServer['workspaceHints'], limit: number): string[] {
  if (hints?.version !== 1 || !Array.isArray(hints.paths) || hints.paths.length > limit ||
      (hints.truncated !== undefined && typeof hints.truncated !== 'boolean')) throw new Error(unavailable)
  const paths: string[] = []
  const encoder = new TextEncoder()
  for (const path of hints.paths) {
    if (typeof path !== 'string' || !path || path.length > 4096 || path !== path.trim() ||
        /\p{Cc}/u.test(path) || encoder.encode(path).byteLength > 4096 ||
        !sameWorkspacePath(path, normalizeAbsoluteWorkspacePath(path, unavailable))) throw new Error(unavailable)
    paths.push(path)
  }
  return paths
}

function targetIdentity(server: GatewayServer) {
  if (server.security && (server.security.identity?.mode !== 'kcoder-account' || !server.accountIdentity?.principalId))
    throw new Error(unavailable)
  return JSON.stringify([hookTargetScope(server), server.runtime, server.remotePlatform,
    server.observationTargetIdentity, server.accountIdentity?.username, server.accountIdentity?.role])
}

/** Only the current cold lookup may consume these paths. Each remains a candidate for Native verification. */
export async function completeWorkspaceHints(
  runtime: GatewayRuntimeCore,
  server: GatewayServer,
  assertCurrent: () => Promise<void>,
): Promise<string[]> {
  const hints = server.workspaceHints
  if (hints === undefined) return []
  const initial = checkedPaths(hints, 64)
  if (!hints.truncated) return initial

  const { id } = server
  const load = runtime.loadWorkspaceHints
  if (!load) throw new Error(unavailable)
  const identity = targetIdentity(server)
  const sourceCurrent = runtime.captureReadSource(id)
  const account = captureAccountContextRevision()
  const checkOwner = async () => {
    await assertCurrent()
    if (!sourceCurrent() || !account(id) || runtime.isRestartingServer(id) || targetIdentity(server) !== identity)
      throw new Error(unavailable)
  }
  await checkOwner()
  let targets: GatewayServer[]
  try { targets = await load(id) }
  catch { throw new Error(unavailable) }
  await checkOwner()
  if (!Array.isArray(targets) || targets.length !== 1 || targets[0]?.id !== id ||
      targetIdentity(targets[0]) !== identity || targets[0].workspaceHints?.truncated) throw new Error(unavailable)
  return checkedPaths(targets[0].workspaceHints, 256)
}
