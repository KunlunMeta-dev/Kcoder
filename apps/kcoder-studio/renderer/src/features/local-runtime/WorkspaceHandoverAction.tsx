import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { getRuntimeConfig, joinAppPath } from '@/config/runtime'
import { useTranslation } from '@/hooks/useTranslation'
import { SELECTED_SERVER_KEY } from '@/kcoder/gateway/runtime/contracts'

type Stage = 'idle' | 'pending' | 'ready' | 'busy' | 'unavailable' | 'unknown' | 'selection_failed'

export function WorkspaceHandoverAction({
  destinationId, sourceId, onReady,
}: { destinationId: string; sourceId?: string; onReady(): void }) {
  const { t } = useTranslation('localRuntime')
  const [stage, setStage] = useState<Stage>('idle')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  const handover = async () => {
    if (request.current || stage === 'ready' || stage === 'unknown' || stage === 'selection_failed') return
    const controller = new AbortController()
    request.current = controller
    setStage('pending')
    try {
      const url = joinAppPath(getRuntimeConfig().appBasePath, '/api/startup/local-workspace-handover')
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          destinationTargetId: destinationId,
          ...(sourceId ? { sourceTargetId: sourceId } : {}),
        }),
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (response.status === 403 || response.status === 404) {
        setStage('unavailable')
        return
      }
      const result: unknown = await response.json()
      if (controller.signal.aborted) return
      if (!result || typeof result !== 'object' || !('status' in result)) {
        setStage('unknown')
      } else if (response.ok && result.status === 'ready' &&
        'destinationTargetId' in result && result.destinationTargetId === destinationId) {
        setStage('ready')
        try {
          localStorage.setItem(SELECTED_SERVER_KEY, destinationId)
          window.dispatchEvent(new CustomEvent('kcoder:servers-changed'))
          onReady()
        } catch { setStage('selection_failed') }
      } else {
        setStage(result.status === 'busy' || result.status === 'unavailable' ? result.status : 'unknown')
      }
    } catch {
      if (!controller.signal.aborted) setStage('unknown')
    } finally {
      if (request.current === controller) request.current = null
    }
  }

  return <div className="space-y-2">
    <Button variant="outline" onClick={() => void handover()} data-testid="workspace-runtime-handover"
      disabled={stage === 'pending' || stage === 'ready' || stage === 'unknown' || stage === 'selection_failed'}>
      {t(stage === 'pending' ? 'workspace_handover_pending' : 'workspace_handover_action')}
    </Button>
    {stage !== 'idle' && stage !== 'pending' && (
      <p role="status" className="text-sm text-text-secondary">{t(`workspace_handover_${stage}`)}</p>
    )}
  </div>
}
