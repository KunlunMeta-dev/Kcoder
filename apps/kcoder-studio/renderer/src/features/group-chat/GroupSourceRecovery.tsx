import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { desktopHost, type GroupWorkspaceTrustResult } from '@/kcoder/desktopHost'
import type { GroupChatSource } from './groupChatReview'

// The pending source is retained across connection attempts until the wizard consumes it.
export function GroupSourceRecovery({ source, workspacePath, reconnect }: { source: GroupChatSource; workspacePath?: string; reconnect: () => void }) {
  const { t, i18n } = useTranslation('groupChat')
  const [result, setResult] = useState<GroupWorkspaceTrustResult | 'error' | null>(null)
  const [attempt, setAttempt] = useState(0)
  const request = useRef<Promise<GroupWorkspaceTrustResult> | null>(null)
  const language = i18n.resolvedLanguage ?? 'zh-CN'
  const confirm = desktopHost()?.confirmGroupWorkspaceTrust
  const available = !!confirm && !!workspacePath
  useEffect(() => {
    let current = true
    let retry: ReturnType<typeof setTimeout> | undefined
    if (!confirm || !workspacePath) return
    request.current ??= confirm({ serverId: source.deviceId, path: workspacePath, language })
    void request.current.then(value => {
      if (!current) return
      setResult(value)
      if (value === 'ready') reconnect()
      if (value === 'busy') retry = setTimeout(() => {
        request.current = null
        setAttempt(index => index + 1)
      }, 3000)
    }, () => { if (current) setResult('error') })
    return () => { current = false; clearTimeout(retry) }
  }, [attempt, confirm, language, reconnect, source, workspacePath])
  const key = !available ? 'workspaceUnavailable' : result === 'busy' ? 'workspaceTrustBusy' : result === 'never' ? 'workspaceTrustDenied' : result === 'cancelled' ? 'workspaceTrustCancelled'
    : result === 'error' ? 'workspaceTrustFailed' : result === 'unsupported' ? 'workspaceUnavailable' : 'connecting'
  return <div>
    <p>{t(key)}</p>
    {(result === 'cancelled' || result === 'error') && <Button variant="outline" onClick={() => {
      request.current = null
      setResult(null)
      setAttempt(index => index + 1)
    }}>{t('retry')}</Button>}
  </div>
}
