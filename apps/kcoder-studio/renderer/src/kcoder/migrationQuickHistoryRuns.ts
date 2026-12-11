import { getRuntimeConfig } from '@/config/runtime'
import { captureAccountContextRevision, listenAccountContextChanges } from './accountContextEvents'
import { createMigrationApi } from './gatewayMigration'
import { QuickHistoryMigration, type QuickSource } from './migrationQuickHistory'
import { migrationSourceRecoveryScope } from './migrationSourceTransferScope'
import { notifyRuntimeWorkChanged } from './runtimeWorkEvents'
import type { GatewayServer } from './gatewayRpc'
import type { StudioWorkMode } from '../../../shared/generated/contracts'

type Run = { model: QuickHistoryMigration; sources: readonly QuickSource[]; retire: () => void }

// In-flight orchestration belongs to the running Studio document. Native receipts
// remain authoritative if the entire document closes or loses its connection.
const runs = new Map<string, Run>()
const listeners = new Set<() => void>()
const RETAINED_RESULTS = 8

const notify = () => { for (const listener of listeners) listener() }
export const readQuickHistoryRun = (namespace: string) => runs.get(namespace)
export function subscribeQuickHistoryRuns(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function startQuickHistoryRun(
  target: GatewayServer,
  workspacePath: string | undefined,
  sources: readonly QuickSource[],
  mode: StudioWorkMode
) {
  if (!sources.length) return
  const namespace = migrationSourceRecoveryScope({ ...target, workspacePath })
  let run = runs.get(namespace)
  if (run?.model.getSnapshot().busy) return
  if (!run) {
    const basePath = getRuntimeConfig().appBasePath
    const account = captureAccountContextRevision()
    const model = new QuickHistoryMigration({
      api: createMigrationApi(target.id, workspacePath),
      namespace,
      isCurrent: () => account(target.id) && getRuntimeConfig().appBasePath === basePath,
    })
    const retire = () => {
      if (runs.get(namespace)?.model !== model) return
      runs.delete(namespace)
      stopAccount()
      window.removeEventListener('kcoder:servers-changed', targetChanged)
      model.dispose()
      notify()
    }
    const targetChanged = (event: Event) => {
      const changed = (event as CustomEvent<{ targetId?: string }>).detail?.targetId
      if (!changed || changed === target.id) retire()
    }
    const stopAccount = listenAccountContextChanges(changed => { if (changed === target.id) retire() })
    window.addEventListener('kcoder:servers-changed', targetChanged)
    run = { model, sources, retire }
    runs.set(namespace, run)
  }
  const started = run
  started.sources = [...sources]
  void started.model.start(started.sources, mode).finally(() => {
    if (runs.get(namespace) !== started) return
    const { busy, rows } = started.model.getSnapshot()
    if (busy) {
      // An invalidated runtime cannot publish the final busy-state update.
      started.retire()
      return
    }
    // Keep recent completed results available when the dialog is reopened.
    runs.delete(namespace)
    runs.set(namespace, started)
    const settled = [...runs.values()].filter(item => !item.model.getSnapshot().busy)
    for (const item of settled.slice(0, Math.max(0, settled.length - RETAINED_RESULTS))) item.retire()
    if (rows.some(row => row.status === 'imported')) notifyRuntimeWorkChanged()
  })
  notify()
}
