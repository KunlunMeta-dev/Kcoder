import { computerUseConsent, useComputerUseConsent } from '@/kcoder/computerUseConsent'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { Monitor } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { captureLocalExecutorReadSource, requestLocalExecutor } from '@/host/localExecutor'
import { abortable } from '@/lib/abortable'

type ComputerUseSubmitProps = {
  serverId: string
  taskId?: string
  onRevoke?: () => void
  prompt: string
  disabled: boolean
  onConfirm: () => void
  modelSupportsImages?: boolean
  approvalRef?: Ref<ComputerUseApprovalHandle>
}

export type ComputerUseApprovalHandle = { request: () => boolean }

type DesktopStatus = { canControl: boolean; reason?: string }
type Approval = { prompt: string } & (
  | { phase: 'checking' | 'failed' }
  | { phase: 'checked'; status: DesktopStatus; sourceCurrent: () => boolean }
)

export function ComputerUseSubmit(props: ComputerUseSubmitProps) {
  return <ComputerUseApproval key={JSON.stringify([props.serverId, props.taskId])} {...props} />
}

function ComputerUseApproval({
  serverId,
  taskId,
  onRevoke,
  prompt,
  disabled,
  onConfirm,
  modelSupportsImages,
  approvalRef,
}: ComputerUseSubmitProps) {
  const { t } = useTranslation('common')
  const allowed = useComputerUseConsent(serverId, taskId)
  const [approval, setApproval] = useState<Approval | null>(null)
  const pendingCheck = useRef<AbortController | null>(null)
  const releaseCheck = useCallback(() => {
    const check = pendingCheck.current
    pendingCheck.current = null
    check?.abort()
  }, [])
  const close = useCallback(() => {
    releaseCheck()
    setApproval(null)
  }, [releaseCheck])
  useLayoutEffect(() => {
    const stop = listenAccountContextChanges(targetId => {
      if (targetId === serverId) close()
    })
    return () => {
      stop()
      releaseCheck()
    }
  }, [serverId, close, releaseCheck])

  const show = useCallback(async () => {
    releaseCheck()
    const check = new AbortController()
    pendingCheck.current = check
    setApproval({ prompt, phase: 'checking' })
    const timer = setTimeout(() => check.abort(), 10000)
    let sourceCurrent: (() => boolean) | undefined
    try {
      const executorCurrent = captureLocalExecutorReadSource(serverId)
      sourceCurrent = () => pendingCheck.current === check && executorCurrent()
      const status = await abortable(
        requestLocalExecutor<DesktopStatus>(
          'runtime.computerUse.status',
          { serverId, ...(taskId ? { taskId } : {}) },
          { signal: check.signal }
        ),
        check.signal
      )
      if (pendingCheck.current !== check) return
      if (sourceCurrent()) setApproval({ prompt, phase: 'checked', status, sourceCurrent })
      else close()
    } catch {
      if (pendingCheck.current !== check) return
      if (sourceCurrent?.() === false) close()
      else setApproval({ prompt, phase: 'failed' })
    } finally {
      clearTimeout(timer)
    }
  }, [close, prompt, releaseCheck, serverId, taskId])
  useImperativeHandle(approvalRef, () => ({
    request() {
      if (allowed || disabled || !prompt.trim()) return false
      void show()
      return true
    },
  }), [allowed, disabled, prompt, show])
  const status = approval?.phase === 'checked' ? approval.status : null
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={allowed ? false : disabled || !prompt.trim()}
        data-testid="computer-use-submit"
        data-composer-action
        aria-haspopup="dialog"
        aria-pressed={allowed}
        aria-label={t(allowed ? 'computerUse.sessionEnabled' : 'computerUse.title')}
        title={t(allowed ? 'computerUse.sessionEnabled' : 'computerUse.title')}
        onClick={() => {
          if (allowed && taskId) {
            computerUseConsent.revoke(serverId, taskId)
            onRevoke?.()
          } else void show()
        }}
      >
        <Monitor />
        <span data-composer-label>{t(allowed ? 'computerUse.sessionEnabled' : 'computerUse.title')}</span>
      </Button>
      {approval && (
        <ModalDialog title={t('computerUse.title')} testId="computer-use-approval" onClose={close}>
          <p className="my-3 text-sm text-text-secondary">{t('computerUse.approvalDescription')}</p>
          <p className="text-sm">{t('computerUse.target', { target: serverId })}</p>
          {modelSupportsImages === false && (
            <p
              className="mt-2 text-sm text-text-secondary"
              data-testid="computer-use-accessibility-only"
            >
              {t('computerUse.accessibilityOnly')}
            </p>
          )}
          <pre className="my-3 max-h-40 overflow-auto whitespace-pre-wrap break-words text-sm">
            {approval.prompt}
          </pre>
          {approval.phase === 'checking' && (
            <p role="status" data-testid="computer-use-checking" className="text-sm">
              {t('computerUse.checking')}
            </p>
          )}
          {approval.phase === 'failed' && (
            <p role="alert" className="text-sm">
              {t('computerUse.checkFailed')}
            </p>
          )}
          {status && status.canControl !== true && (
            <p role="status" className="text-sm text-text-secondary">
              {t(
                status.reason === 'bundled_component_missing'
                  ? 'computerUse.componentMissing'
                  : status.reason === 'bundled_component_verification_failed'
                    ? 'computerUse.componentInvalid'
                    : status.reason === 'interactive_desktop_required'
                      ? 'computerUse.desktopUnavailable'
                      : status.reason === 'existing_windows_mcp_requires_choice'
                        ? 'computerUse.existingMcp'
                        : 'computerUse.unavailable'
              )}
            </p>
          )}
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" data-testid="computer-use-cancel" onClick={close}>
              {t('computerUse.cancel')}
            </Button>
            {approval.phase === 'failed' && (
              <Button
                type="button"
                variant="outline"
                data-testid="computer-use-retry-check"
                disabled={disabled || prompt !== approval.prompt}
                onClick={() => void show()}
              >
                {t('common.retry')}
              </Button>
            )}
            <Button
              type="button"
              data-testid="computer-use-confirm"
              disabled={disabled || status?.canControl !== true || prompt !== approval.prompt}
              onClick={() => {
                if (disabled || approval.phase !== 'checked' ||
                  approval.status.canControl !== true || prompt !== approval.prompt) return
                const valid = approval.sourceCurrent()
                close()
                if (valid) onConfirm()
              }}
            >
              {t('computerUse.approveSend')}
            </Button>
          </div>
        </ModalDialog>
      )}
    </>
  )
}
