import { Check, Inbox, Loader2, MessageCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useMemo, useState } from 'react'
import { ToolbarDialog } from '@/components/ui/toolbar-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { IMPrivateSession } from '@/types/api'

const LAST_CONTINUE_IM_SESSION_KEYS_STORAGE_KEY = 'kcoder.continueInIm.lastSessionKeys'
const LEGACY_LAST_CONTINUE_IM_SESSION_KEYS_STORAGE_KEY = 'wework.continueInIm.lastSessionKeys'

interface ContinueInImDialogProps {
  open: boolean
  loading: boolean
  submitting: boolean
  sessions: IMPrivateSession[]
  title?: string
  emptyGuide?: string
  submitLabel?: string
  allowMultiple?: boolean
  rememberSelection?: boolean
  defaultSelectedSessionKeys?: string[]
  onClose: () => void
  onSubmit: (sessionKeys: string[]) => Promise<void>
}

export function ContinueInImDialog({
  open,
  loading,
  submitting,
  sessions,
  title,
  emptyGuide,
  submitLabel,
  allowMultiple,
  rememberSelection,
  defaultSelectedSessionKeys,
  onClose,
  onSubmit,
}: ContinueInImDialogProps) {
  if (!open) {
    return null
  }

  return (
    <ContinueInImDialogContent
      loading={loading}
      submitting={submitting}
      sessions={sessions}
      title={title}
      emptyGuide={emptyGuide}
      submitLabel={submitLabel}
      allowMultiple={allowMultiple}
      rememberSelection={rememberSelection}
      defaultSelectedSessionKeys={defaultSelectedSessionKeys}
      onClose={onClose}
      onSubmit={onSubmit}
    />
  )
}

type ContinueInImDialogContentProps = Omit<ContinueInImDialogProps, 'open'>

function readRememberedSessionKeys(): string[] {
  if (typeof window === 'undefined') return []

  try {
    const raw =
      window.localStorage.getItem(LAST_CONTINUE_IM_SESSION_KEYS_STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_LAST_CONTINUE_IM_SESSION_KEYS_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string')
      : []
  } catch {
    return []
  }
}

function writeRememberedSessionKeys(sessionKeys: string[]) {
  if (typeof window === 'undefined' || sessionKeys.length === 0) return

  try {
    window.localStorage.setItem(
      LAST_CONTINUE_IM_SESSION_KEYS_STORAGE_KEY,
      JSON.stringify(sessionKeys)
    )
  } catch {
    // Ignore storage failures; the dialog still works without persisted selection.
  }
}

function getDefaultSelectedSessionKeys(
  sessions: IMPrivateSession[],
  rememberedSessionKeys: string[],
  providedSessionKeys: string[]
): Set<string> {
  const validSessionKeys = new Set(sessions.map(session => session.session_key))
  const providedValidSessionKeys = providedSessionKeys.filter(sessionKey =>
    validSessionKeys.has(sessionKey)
  )
  if (providedValidSessionKeys.length > 0) {
    return new Set(providedValidSessionKeys)
  }

  const rememberedValidSessionKeys = rememberedSessionKeys.filter(sessionKey =>
    validSessionKeys.has(sessionKey)
  )
  if (rememberedValidSessionKeys.length > 0) {
    return new Set(rememberedValidSessionKeys)
  }

  const firstSessionKey = sessions[0]?.session_key
  return firstSessionKey ? new Set([firstSessionKey]) : new Set()
}

function filterValidSessionKeys(
  sessionKeys: Set<string>,
  validSessionKeys: Set<string>
): Set<string> {
  return new Set(Array.from(sessionKeys).filter(sessionKey => validSessionKeys.has(sessionKey)))
}

function ContinueInImDialogContent({
  loading,
  submitting,
  sessions,
  title,
  emptyGuide,
  submitLabel,
  allowMultiple = true,
  rememberSelection = true,
  defaultSelectedSessionKeys: providedDefaultSelectedSessionKeys = [],
  onClose,
  onSubmit,
}: ContinueInImDialogContentProps) {
  const { t } = useTranslation('common')
  const [rememberedSessionKeys] = useState(readRememberedSessionKeys)
  const [manualSelectedSessionKeys, setManualSelectedSessionKeys] = useState<Set<string> | null>(
    null
  )
  const validSessionKeys = useMemo(
    () => new Set(sessions.map(session => session.session_key)),
    [sessions]
  )
  const defaultSelectedSessionKeys = useMemo(
    () =>
      getDefaultSelectedSessionKeys(
        sessions,
        rememberSelection ? rememberedSessionKeys : [],
        providedDefaultSelectedSessionKeys
      ),
    [providedDefaultSelectedSessionKeys, rememberSelection, rememberedSessionKeys, sessions]
  )
  const selectedSessionKeys = useMemo(() => {
    if (!manualSelectedSessionKeys) {
      return defaultSelectedSessionKeys
    }

    const validManualSessionKeys = filterValidSessionKeys(
      manualSelectedSessionKeys,
      validSessionKeys
    )
    if (validManualSessionKeys.size > 0 || manualSelectedSessionKeys.size === 0) {
      return validManualSessionKeys
    }

    return defaultSelectedSessionKeys
  }, [defaultSelectedSessionKeys, manualSelectedSessionKeys, validSessionKeys])
  const selectedKeys = useMemo(() => Array.from(selectedSessionKeys), [selectedSessionKeys])

  const toggleSession = (sessionKey: string) => {
    setManualSelectedSessionKeys(current => {
      if (!allowMultiple) {
        return new Set([sessionKey])
      }

      const baseSelection = current
        ? filterValidSessionKeys(current, validSessionKeys)
        : selectedSessionKeys
      const next = new Set(baseSelection)
      if (next.has(sessionKey)) {
        next.delete(sessionKey)
      } else {
        next.add(sessionKey)
      }
      return next
    })
  }

  const handleSubmit = () => {
    if (rememberSelection) {
      writeRememberedSessionKeys(selectedKeys)
    }
    void onSubmit(selectedKeys)
  }

  return (
    <ToolbarDialog
      title={title ?? t('workbench.continue_im_title')}
      testId="continue-im-dialog"
      overlayTestId="continue-im-dialog-overlay"
      closeTestId="continue-im-close-button"
      icon={MessageCircle}
      pending={submitting}
      closeLabel={t('workbench.continue_im_close')}
      onClose={onClose}
      dismissOnBackdrop
      footer={
        <div className="ml-auto flex min-w-0 flex-wrap justify-end gap-2">
          <Button
            size="sm"
            type="button"
            data-testid="continue-im-cancel-button"
            variant="ghost"
            className="max-md:min-h-11"
            onClick={onClose}
            disabled={submitting}
          >
            {t('workbench.continue_im_cancel')}
          </Button>
          <Button
            size="sm"
            type="button"
            data-testid="continue-im-submit-button"
            className="h-auto min-h-9 max-w-full whitespace-normal py-1.5 max-md:min-h-11"
            onClick={handleSubmit}
            disabled={loading || submitting || selectedKeys.length === 0}
          >
            {submitting
              ? t('workbench.continue_im_submitting')
              : (submitLabel ?? t('workbench.continue_im_submit'))}
          </Button>
        </div>
      }
    >
      {loading ? (
        <div
          data-testid="continue-im-loading"
          role="status"
          className="flex min-h-28 items-center justify-center gap-2 text-sm text-text-secondary"
        >
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          {t('workbench.continue_im_loading')}
        </div>
      ) : sessions.length === 0 ? (
        <div
          data-testid="continue-im-empty-guide"
          role="status"
          className="flex flex-col items-center gap-3 rounded-xl bg-surface px-4 py-7 text-center text-sm leading-relaxed text-text-secondary"
        >
          <Inbox className="size-5 text-text-muted" aria-hidden="true" />
          {emptyGuide ?? t('workbench.continue_im_empty_guide')}
        </div>
      ) : (
        <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70">
          {sessions.map(session => {
            const selected = selectedSessionKeys.has(session.session_key)
            return (
              <button
                key={session.session_key}
                type="button"
                data-testid={`continue-im-session-${session.session_key}`}
                className={cn(
                  'flex min-h-11 w-full items-center gap-3 px-3 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                  selected ? 'bg-surface' : 'hover:bg-surface/50'
                )}
                aria-pressed={selected}
                onClick={() => toggleSession(session.session_key)}
                disabled={submitting}
              >
                <span
                  className={cn(
                    'flex size-4 shrink-0 items-center justify-center border',
                    allowMultiple ? 'rounded' : 'rounded-full',
                    selected ? 'border-text-primary bg-text-primary' : 'border-border bg-background'
                  )}
                  aria-hidden="true"
                >
                  {selected && <Check className="size-3 text-background" strokeWidth={3} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-text-primary">
                      {session.display_name}
                    </span>
                    {session.channel_label && (
                      <span className="max-w-[45%] shrink-0 truncate rounded border border-border/70 bg-background px-1.5 py-0.5 text-xs font-medium leading-none text-text-muted">
                        {session.channel_label}
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block truncate text-sm text-text-secondary">
                    {session.mode === 'task'
                      ? t('workbench.continue_im_session_task_mode')
                      : t('workbench.continue_im_session_chat_mode')}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      )}
    </ToolbarDialog>
  )
}
