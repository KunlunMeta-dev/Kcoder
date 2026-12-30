import { WebSearchDetails } from '@/components/settings/WebSearchDetails'
import { usePluginTargetScope } from '@/kcoder/usePluginTargetScope'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import { useTaskBackgroundIssues, type BackgroundIssueTarget } from '@/kcoder/backgroundIssues'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { invoke } from '@/lib/runtime-commands'
import { feedbackCapabilities, type FeedbackExportResult } from './feedbackExport'
import { Check, FileArchive, Loader2, ShieldCheck } from 'lucide-react'
import {
  DeviceDetailsIcon,
  IssueReportIcon,
  RuntimeJournalIcon,
  ScreenSampleIcon,
  TaskMetadataIcon,
} from '@/components/ui/answer-tool-icons'
import { ToolbarDialog } from '@/components/ui/toolbar-dialog'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'

interface FeedbackSelection {
  runtimeLogs: boolean
  taskInfo: boolean
  screenshot: boolean
  systemInfo: boolean
}

interface TaskFeedbackDialogProps {
  open: boolean
  target?: BackgroundIssueTarget
  getTaskContext: () => Promise<Record<string, unknown>>
  onClose: () => void
}

const initialSelection: FeedbackSelection = {
  runtimeLogs: true,
  taskInfo: true,
  screenshot: true,
  systemInfo: true,
}

function isUnavailableTranscript(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.message === 'The complete task transcript is unavailable') return true
  if (!(error instanceof GatewayRpcError) || error.code !== -32021) return false
  const message = error.cause instanceof Error ? error.cause.message : error.message
  return /^(?:failed to flush resident thread before reading transcript|history persistence is faulted|history mutation is uncertain)\b/.test(
    message
  )
}

export function TaskFeedbackDialog({
  open,
  target,
  getTaskContext,
  onClose,
}: TaskFeedbackDialogProps) {
  if (!open) return null
  return (
    <TaskFeedbackDialogContent target={target} getTaskContext={getTaskContext} onClose={onClose} />
  )
}

function TaskFeedbackDialogContent({
  target,
  getTaskContext,
  onClose,
}: Omit<TaskFeedbackDialogProps, 'open'>) {
  const { t } = useTranslation('common')
  const issues = useTaskBackgroundIssues(target)
  const searchScope = usePluginTargetScope(target?.deviceId ?? '')
  const capabilities = feedbackCapabilities()
  const [selection, setSelection] = useState(() => ({
    ...initialSelection,
    runtimeLogs: capabilities.runtimeLogs,
    screenshot: capabilities.screenshot,
  }))
  const [note, setNote] = useState('')
  const [exporting, setExporting] = useState(false)
  const [capturingScreenshot, setCapturingScreenshot] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<FeedbackExportResult | null>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const exportScope = useRef<object | null>(null)
  useLayoutEffect(() => {
    exportScope.current = {}
    return () => {
      exportScope.current = null
    }
  }, [target?.deviceId, target?.workspacePath, target?.taskId, target?.threadId, searchScope.key])
  const hasSelection = Object.values(selection).some(Boolean)

  const optionIcons = {
    runtimeLogs: RuntimeJournalIcon,
    taskInfo: TaskMetadataIcon,
    screenshot: ScreenSampleIcon,
    systemInfo: DeviceDetailsIcon,
  }

  const exportBundle = async () => {
    setExporting(true)
    setError(null)
    const scope = exportScope.current
    const isCurrentAccount = captureAccountContextRevision()
    const stillOwnsExport = () =>
      exportScope.current === scope && Boolean(scope) && isCurrentAccount(target?.deviceId ?? '')
    try {
      const context = selection.taskInfo
        ? await getTaskContext().catch((error: unknown) => {
            if (!isUnavailableTranscript(error)) throw error
            return null
          })
        : null
      if (!stillOwnsExport()) return
      if (
        selection.taskInfo &&
        context === null &&
        !selection.runtimeLogs &&
        !selection.screenshot &&
        !selection.systemInfo
      ) {
        setError(t('workbench.feedback_task_context_unavailable'))
        return
      }
      const taskContext =
        context && issues.length
          ? {
              ...context,
              backgroundIssues: issues
                .filter(issue => issue.isCurrent())
                .map(({ kind, code }) => ({ kind, code })),
            }
          : context
      let screenshotDataUrl: string | null = null
      if (selection.screenshot) {
        const overlay = overlayRef.current
        overlay?.style.setProperty('visibility', 'hidden')
        setCapturingScreenshot(true)
        await waitForScreenshotPaint()
        try {
          if (stillOwnsExport()) screenshotDataUrl = await invoke<string>('capture_main_webview')
        } catch {
          screenshotDataUrl = null
        } finally {
          overlay?.style.removeProperty('visibility')
          setCapturingScreenshot(false)
        }
      }
      if (!stillOwnsExport()) return
      const exported = await invoke<FeedbackExportResult | null>('export_feedback_bundle', {
        request: {
          destination: null,
          includeRuntimeLogs: selection.runtimeLogs,
          includeTaskInfo: selection.taskInfo,
          includeScreenshot: selection.screenshot,
          includeSystemInfo: selection.systemInfo,
          note,
          taskContext,
          screenshotDataUrl,
        },
      })
      if (exported && stillOwnsExport()) setResult(exported)
    } catch (caughtError) {
      if (stillOwnsExport()) {
        setError(
          caughtError instanceof Error
            ? caughtError.message
            : String(caughtError || t('workbench.feedback_export_failed'))
        )
      }
    } finally {
      setExporting(false)
    }
  }

  return (
    <ToolbarDialog
      testId="task-feedback-dialog"
      title={t('workbench.feedback_title')}
      icon={IssueReportIcon}
      pending={exporting}
      capturing={capturingScreenshot}
      overlayTestId="task-feedback-dialog-overlay"
      overlayRef={overlayRef}
      closeTestId="task-feedback-close-button"
      closeLabel={t('workbench.close_dialog')}
      onClose={onClose}
      className="max-w-[40rem]"
      footer={
        <>
          {!result && (
            <span className="flex min-w-0 items-center gap-2 text-xs text-text-secondary">
              <ShieldCheck aria-hidden="true" className="size-4" />
              {t('workbench.feedback_selected', {
                count: Object.values(selection).filter(Boolean).length,
              })}
            </span>
          )}
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 md:min-h-9"
              data-testid="task-feedback-cancel-button"
              onClick={onClose}
              disabled={exporting}
            >
              {result ? t('workbench.feedback_close') : t('workbench.cancel')}
            </Button>
            {!result && (
              <Button
                type="button"
                size="sm"
                className="min-h-11 md:min-h-9"
                data-testid="task-feedback-export-button"
                disabled={!hasSelection || exporting}
                onClick={() => void exportBundle()}
              >
                {exporting ? (
                  <Loader2 className="animate-spin" aria-hidden="true" />
                ) : (
                  <FileArchive aria-hidden="true" />
                )}
                {t('workbench.feedback_export')}
              </Button>
            )}
          </div>
        </>
      }
    >
      {!result && (
        <p className="text-sm leading-relaxed text-text-secondary">
          {t('workbench.feedback_description')}
        </p>
      )}
      {target?.deviceId && (
        <WebSearchDetails
          key={`${searchScope.key}:${target.taskId ?? ''}`}
          serverId={target.deviceId}
          mode="kcoder"
          threadId={target.threadId ?? undefined}
          taskId={target.taskId}
          isCurrent={searchScope.isCurrent}
        />
      )}

      {issues.length > 0 && (
        <section className="mt-4 space-y-3" aria-label={t('workbench.feedback_background_issues')}>
          <h3 className="text-sm font-medium">{t('workbench.feedback_background_issues')}</h3>
          {issues.map((issue, index) => (
            <div
              key={index}
              data-testid="feedback-background-issue"
              className="studio-card-spacing rounded-lg border border-border p-3 text-sm"
            >
              <p>{t('workbench.imported_history_read_failed')}</p>
              <div className="mt-2 flex gap-2">
                <Button variant="outline" onClick={issue.retry}>
                  {t('workbench.imported_history_retry')}
                </Button>
                <Button variant="ghost" onClick={issue.dismiss}>
                  {t('workbench.feedback_dismiss_issue')}
                </Button>
              </div>
            </div>
          ))}
        </section>
      )}

      {result ? (
        <div role="status" className="space-y-2 rounded-xl bg-surface p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Check className="h-4 w-4 text-success" />
            {t(
              result.downloadStatus === 'requested'
                ? 'workbench.feedback_download_requested'
                : 'workbench.feedback_exported'
            )}
          </div>
          <p className="mt-2 break-all text-xs text-text-secondary">{result.path}</p>
          <p className="mt-1 text-xs text-text-secondary">
            {t('workbench.feedback_report_id')}: {result.reportId}
          </p>
          {result.warnings?.length > 0 && (
            <p className="mt-2 text-sm text-text-secondary">
              {t('workbench.feedback_export_partial')}
            </p>
          )}
          {result.warnings?.includes('TASK_CONTEXT_UNAVAILABLE') && (
            <p className="mt-2 text-sm text-text-secondary">
              {t('workbench.feedback_task_context_unavailable')}
            </p>
          )}
          {result.warnings?.includes('TASK_CONTEXT_TOO_LARGE') && (
            <p className="mt-2 text-sm text-text-secondary">
              {t('workbench.feedback_task_context_too_large')}
            </p>
          )}
        </div>
      ) : (
        <>
          <div className="grid min-w-0 auto-rows-fr gap-3 sm:grid-cols-2">
            {(
              [
                ['runtimeLogs', 'feedback_runtime_logs', 'feedback_runtime_logs_description'],
                ['taskInfo', 'feedback_task_info', 'feedback_task_info_description'],
                ['screenshot', 'feedback_screenshot', 'feedback_screenshot_description'],
                ['systemInfo', 'feedback_system_info', 'feedback_system_info_description'],
              ] as const
            ).map(([key, label, description]) => {
              const Icon = optionIcons[key]
              const unavailable =
                (key === 'runtimeLogs' && !capabilities.runtimeLogs) ||
                (key === 'screenshot' && !capabilities.screenshot)
              return (
                <label
                  key={key}
                  className={cn(
                    'grid min-w-0 grid-cols-[1fr_auto] content-start items-center gap-x-2 gap-y-1.5 rounded-xl border p-3 transition-colors focus-within:border-focus',
                    unavailable
                      ? 'cursor-not-allowed border-text-primary/5 bg-surface text-text-secondary'
                      : 'cursor-pointer hover:border-text-primary/25',
                    !unavailable &&
                      (selection[key]
                        ? 'border-text-primary/20 bg-text-primary/[0.025]'
                        : 'border-text-primary/10')
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2 text-base font-medium">
                    <Icon className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
                    {t(`workbench.${label}`)}
                  </span>
                  <Checkbox
                    data-testid={`task-feedback-${key}-checkbox`}
                    checked={selection[key]}
                    disabled={unavailable || exporting}
                    onChange={event =>
                      setSelection(current => ({ ...current, [key]: event.target.checked }))
                    }
                    className="mt-0.5 h-4 w-4 accent-current"
                  />
                  <span className="col-span-2 text-xs leading-relaxed text-text-secondary">
                    {t(`workbench.${description}`)}
                  </span>
                </label>
              )
            })}
          </div>
          {(!capabilities.runtimeLogs || !capabilities.screenshot) && (
            <p className="mt-2 text-xs text-text-secondary">
              {t('workbench.feedback_desktop_only_options')}
            </p>
          )}
          <label className="block text-sm font-medium">
            {t('workbench.feedback_note')}
            <textarea
              data-testid="task-feedback-note"
              value={note}
              onChange={event => setNote(event.target.value)}
              placeholder={t('workbench.feedback_note_placeholder')}
              rows={3}
              maxLength={16384}
              disabled={exporting}
              className="mt-2 w-full resize-none rounded-lg border border-text-primary/10 bg-background px-3 py-2 text-sm font-normal leading-relaxed placeholder:text-text-muted focus-visible:border-focus"
            />
          </label>
        </>
      )}

      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-text-primary">
          {error}
        </p>
      )}
    </ToolbarDialog>
  )
}

function waitForScreenshotPaint(): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, 500))
}
