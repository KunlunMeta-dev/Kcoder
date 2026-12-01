import {
  loadGroupChatWorkspace,
  loadPluginsPage,
  loadSettingsPage,
} from '@/components/layout/loadWorkbenchPages'
import { loadWorkspaceBrowserPanel } from '@/components/layout/workspace-panels/workspacePanelChunks'

const workbenchPreloads = [
  loadSettingsPage,
  loadGroupChatWorkspace,
  loadWorkspaceBrowserPanel,
  loadPluginsPage,
] as const

/** Give the revealed shell a paint before loading independent secondary panels. */
export function scheduleWorkbenchPreload(loaders: readonly (() => Promise<unknown>)[] = workbenchPreloads) {
  let idle: number | undefined
  let timer: number | undefined
  const load = () => {
    performance.mark?.('kcoder-workbench-preload-start')
    void Promise.allSettled(loaders.map(loader => loader()))
  }
  let frame = window.requestAnimationFrame(() => {
    frame = window.requestAnimationFrame(() => {
      if (typeof window.requestIdleCallback === 'function') idle = window.requestIdleCallback(load, { timeout: 1200 })
      else timer = window.setTimeout(load, 0)
    })
  })
  return () => {
    window.cancelAnimationFrame(frame)
    if (idle !== undefined) window.cancelIdleCallback(idle)
    if (timer !== undefined) window.clearTimeout(timer)
  }
}
