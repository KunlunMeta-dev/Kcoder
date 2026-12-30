import { useEffect, useRef, useState } from 'react'
import { useRetainedPageVisible } from '@/components/layout/retainedPageState'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { desktopHost, type GroupWorkspaceTrustResult } from '@/kcoder/desktopHost'
import { getKeyboardPlatform } from '@/lib/keyboard-platform'
import type { useGroupWorkspaceConnection } from './useGroupWorkspaceConnection'

const BUSY_RETRY_LIMIT = 10
const BUSY_RETRY_MS = 3000
const messages = {
  ready: 'workspaceStillUnavailable',
  busy: 'workspaceTrustBusy',
  timeout: 'workspaceTrustStillBusy',
  never: 'workspaceTrustDenied',
  cancelled: 'workspaceTrustCancelled',
  error: 'workspaceTrustFailed',
  unsupported: 'workspaceTrustUnsupported',
} as const

// Remain mounted through reconnects in this scope. A refreshed connection may
// still lack group capabilities for reasons unrelated to directory trust.
export function GroupWorkspaceRecovery({ connection, workspacePath }: {
  connection: ReturnType<typeof useGroupWorkspaceConnection>
  workspacePath?: string
}) {
  const { t, i18n } = useTranslation('groupChat')
  const { status, isCurrent, reconnect, settling, target: { deviceId } } = connection
  const visible = useRetainedPageVisible()
  const language = i18n.resolvedLanguage ?? 'zh-CN'
  const confirm = connection.canCheckWorkspaceTrust && getKeyboardPlatform() === 'windows'
    ? desktopHost()?.confirmGroupWorkspaceTrust : undefined
  const eligible = !!confirm && !!deviceId && !!workspacePath && status === 'unavailable'
  const [result, setResult] = useState<GroupWorkspaceTrustResult | 'error' | 'timeout' | null>(null)
  const request = useRef<Promise<GroupWorkspaceTrustResult> | null>(null)
  const retries = useRef(0)
  const checking = eligible && visible && !settling && (result === null || result === 'busy')

  useEffect(() => {
    if (!checking || !confirm || !deviceId || !workspacePath) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const live = () => current && isCurrent() && !document.hidden &&
      desktopHost()?.confirmGroupWorkspaceTrust === confirm
    const check = async () => {
      if (!live()) return
      try {
        // Strict Mode and visibility changes can reattach to the same native dialog.
        request.current ??= confirm({ serverId: deviceId, path: workspacePath, language })
        const value = await request.current
        if (!live()) return
        if (value === 'busy') {
          if (retries.current >= BUSY_RETRY_LIMIT) {
            setResult('timeout')
            return
          }
          timer = setTimeout(() => {
            retries.current++
            request.current = null
            void check()
          }, BUSY_RETRY_MS)
        }
        setResult(value)
        if (value === 'ready') reconnect()
      } catch {
        if (live()) setResult('error')
      }
    }
    void check()
    return () => { current = false; clearTimeout(timer) }
  }, [checking, confirm, deviceId, workspacePath, language, isCurrent, reconnect])

  if (status === 'loading' || (eligible && settling)) return t('connecting')
  const message = status === 'error' ? 'workspaceConnectionFailed'
    : !eligible ? 'workspaceUnavailable'
    : result ? messages[result] : 'workspaceTrustChecking'
  const retryTrust = eligible && (result === 'cancelled' || result === 'error' || result === 'timeout')
  const retryConnection = connection.canOpen && (!eligible || result === 'never' ||
    result === 'unsupported' || result === 'ready')

  function retry() {
    if (!isCurrent()) return
    if (!retryTrust) return reconnect()
    request.current = null
    retries.current = 0
    setResult(null)
  }

  return <>
    <p>{t(message)}</p>
    {(retryTrust || retryConnection) && (
      <Button type="button" size="sm" variant="outline" className="mt-2 max-md:min-h-11" onClick={retry}>
        {t(retryTrust ? 'retry' : 'reconnectWorkspace')}
      </Button>
    )}
  </>
}
