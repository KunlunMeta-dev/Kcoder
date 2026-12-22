import i18n from '@/i18n'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { captureAccountContextRevision } from '../../accountContextEvents'
import { observeTurnReceipt } from '../../../../../shared/turnReceipt'
import type { TurnSteerReceiptReadResult } from '../../../../../shared/generated/contracts'
import type { RuntimeInputDelivery } from '@/types/api'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import type { GatewayRuntimeCore } from './core'
import { record, text, type GatewayTask } from './contracts'
import { isHistoryOnlyTask, NativeHistoryOnlyError } from './historyOnlyTask'
import { bindSessionAddressExpectation } from './sessionAddressExpectation'
import { guidanceFallbackWasRejected } from './turnSteer'

/** Observe or stop one original submission, never whichever turn is now active. */
export async function inputDelivery(
  core: GatewayRuntimeCore,
  params: Record<string, unknown>
): Promise<RuntimeInputDelivery> {
  const address = { ...record(params.address) }
  const targetId = text(address.deviceId)
  const clientMessageId = text(params.clientMessageId)
  const expectedTurnId = text(params.expectedTurnId)
  if (
    !clientMessageId ||
    clientMessageId.length > 1024 ||
    (params.expectedTurnId !== undefined && (!expectedTurnId || expectedTurnId.length > 1024)) ||
    !targetId ||
    !['read', 'cancel'].includes(String(params.action))
  )
    throw new Error('Invalid input delivery identity')
  const observeOnly = params.action === 'read'
  const account = captureAccountContextRevision()
  const sourceCurrent = core.captureReadSource(targetId)
  const assertSource = () => {
    if (!sourceCurrent() || !account(targetId)) throw new Error('Input delivery owner changed')
  }
  const known = core.tasks.get(core.resolveTaskId(text(address.taskId)) ?? '')
  const expected = known ? { ...known } : undefined
  const scopeParams = { ...params, address }
  const resolved = await core.taskConnection(scopeParams).catch(error => {
    if (observeOnly && error instanceof NativeHistoryOnlyError) return null
    throw error
  }).finally(assertSource)
  if (resolved) return inspect(resolved.taskId, resolved.task, resolved.client, true)

  // A different app-server may own the thread while its durable receipts are
  // already readable. This connection never resumes the thread or cancels a turn.
  const { taskId, task, server } = await core.taskDescriptor(scopeParams).finally(assertSource)
  if (server.id !== targetId || !isHistoryOnlyTask(core, task)) throw new Error('Input delivery owner changed')
  const original = expected ?? { ...task }
  assertTaskOwner(taskId, original)
  await core.assertCommandTarget(server).finally(assertSource)
  return core.withTransientClient(server, async client => {
    const connection = client.diagnosticConnection?.connectionId
    const assertTransientOwner = () => {
      if (!isHistoryOnlyTask(core, assertTaskOwner(taskId, original)) ||
          core.appServerDisconnectedClients.has(client) || client.diagnosticConnection?.connectionId !== connection)
        throw new Error('Input delivery owner changed')
    }
    assertTransientOwner()
    bindSessionAddressExpectation(core, task, client)
    return inspect(taskId, original, client, false)
      .finally(() => core.assertCommandTarget(server).finally(assertTransientOwner))
  }, task.workspacePath, false)

  function assertTaskOwner(taskId: string, owner: GatewayTask) {
    assertSource()
    const current = core.tasks.get(taskId)
    if (
      !current || current.taskId !== taskId || owner.taskId !== taskId ||
      core.resolveTaskId(text(address.taskId)) !== taskId ||
      current.threadId !== owner.threadId ||
      current.serverId !== owner.serverId ||
      address.deviceId !== owner.serverId ||
      (address.threadId != null && address.threadId !== owner.threadId) ||
      !sameWorkspacePath(current.workspacePath, owner.workspacePath) ||
      (address.workspacePath != null &&
        !sameWorkspacePath(String(address.workspacePath), owner.workspacePath))
    )
      throw new Error('Input delivery owner changed')
    return current
  }

  async function inspect(taskId: string, task: GatewayTask, client: GatewayClient, resident: boolean): Promise<RuntimeInputDelivery> {
    const owner = expected ?? { ...task }
    const connection = client.diagnosticConnection?.connectionId
    const assertCurrent = () => {
      const current = assertTaskOwner(taskId, owner)
      if (client.diagnosticConnection?.connectionId !== connection || core.appServerDisconnectedClients.has(client) ||
          (resident ? core.clientByTask.get(taskId) !== client : !isHistoryOnlyTask(core, current)))
        throw new Error('Input delivery owner changed')
    }
    const requestRead = <T,>(method: string, fields: Record<string, unknown>) => {
      assertCurrent()
      return connection && client.requestOnConnection
        ? client.requestOnConnection<T>(connection, method, fields)
        : client.request<T>(method, fields)
    }
    assertCurrent()
    if (params.deliveryMode === 'guidance' && client.supportsExperimental?.('turnSteerReceiptsV1')) {
      try {
        const result = await requestRead<TurnSteerReceiptReadResult>('turn/steer/receipt/read', {
          threadId: owner.threadId, clientMessageId,
        })
        assertCurrent()
        const receipt = result?.receipt
        if (receipt && receipt.threadId === owner.threadId && receipt.clientMessageId === clientMessageId &&
            typeof receipt.turnId === 'string' && receipt.turnId.trim()) {
          if (receipt.status === 'applied') return {
            status: 'applied', turnId: receipt.turnId,
            ...(expectedTurnId && receipt.turnId !== expectedTurnId ? { reconciledFromTurnId: expectedTurnId } : {}),
          }
          if (receipt.status === 'queued' && (!expectedTurnId || receipt.turnId === expectedTurnId))
            return { status: 'accepted' }
          if (receipt.status === 'dropped' && (!expectedTurnId || receipt.turnId === expectedTurnId) &&
              guidanceFallbackWasRejected(core, owner, clientMessageId, receipt.turnId))
            return { status: 'rejected', error: i18n.t('workbench.plan_mode_guidance_unconfirmed') }
        }
      } catch (error) {
        assertCurrent()
        if (!observeOnly) throw error
      }
      // A missing or dropped mailbox receipt may have an in-flight fallback. Observe its original
      // turn receipt below; neither absence nor cancellation authorizes replay.
    }
    const read = async (): Promise<RuntimeInputDelivery> => {
      try {
        const result = await observeTurnReceipt({ request: requestRead, supportsExperimental: client.supportsExperimental?.bind(client) }, {
          threadId: owner.threadId, clientMessageId,
        })
        assertCurrent()
        const turn = result.turn!
        return {
          status: turn.status === 'failed' ? 'execution_failed' : (turn.status as RuntimeInputDelivery['status']),
          turnId: turn.id,
        }
      } catch {
        assertCurrent()
        return { status: 'unknown' }
      }
    }
    const observed = await read()
    if (expectedTurnId && observed.turnId !== expectedTurnId) {
      // The exact submission receipt can settle stale UI state. A different
      // running turn must never inherit the original cancellation intent.
      if (observed.turnId && ['completed', 'execution_failed', 'interrupted'].includes(observed.status))
        return { ...observed, reconciledFromTurnId: expectedTurnId }
      return { status: 'unknown', turnId: expectedTurnId }
    }
    if (observeOnly || observed.status !== 'running' || !observed.turnId)
      return observed
    // The app-server compares this exact turn under its active-turn lock. If a
    // different turn has started, it is left untouched and the old receipt wins.
    assertCurrent()
    const interrupt = { threadId: owner.threadId, turnId: observed.turnId }
    if (connection && client.requestOnConnection) await client.requestOnConnection(connection, 'turn/interrupt', interrupt)
    else await client.request('turn/interrupt', interrupt)
    assertCurrent()
    const settled = await read()
    return settled.status === 'unknown' || settled.turnId !== observed.turnId
      ? { status: 'unknown', turnId: observed.turnId }
      : settled
  }
}
