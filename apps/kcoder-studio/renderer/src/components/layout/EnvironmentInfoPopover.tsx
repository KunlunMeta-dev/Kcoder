import { getKeyboardPlatform } from '@/lib/keyboard-platform'
import {
  Check,
  PackageCheck,
  CloudUpload,
  Files,
  GitFork,
  FileDiff,
  Cloud,
  Copy,
  FolderOpen,
  GitCommit,
  GitBranch,
  GitPullRequest,
  Link2,
  Laptop,
  LoaderCircle,
  Square,
  Upload,
  CornerDownLeft,
} from 'lucide-react'
import { WorkspaceInfoIcon } from '@/components/ui/answer-tool-icons'
import {
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { ToolbarDialog } from '@/components/ui/toolbar-dialog'
import { Button } from '@/components/ui/button'
import { observeFloatingMenuLayout } from '@/lib/floating-menu'
import { BranchSelector } from '@/components/common/BranchSelector'
import type { BranchMenuTarget } from '@/components/common/useBranchMenuScope'
import { useTranslation } from '@/hooks/useTranslation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { openExternalUrl } from '@/lib/external-links'
import { cn } from '@/lib/utils'
import {
  findWorkbenchDevice,
  getExecutorOfflineDeviceId,
  getWorkbenchDeviceUnavailableDisplayName,
} from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { EnvironmentInfo } from '@/types/environment'
import { DESKTOP_TOP_BAR_BUTTON_CLASS } from './DesktopTopBar'
import { useRetainedPageActive } from './retainedPageState'
import { EnvironmentChangesTooltip } from './EnvironmentChangesTooltip'

interface EnvironmentInfoPopoverProps {
  info: EnvironmentInfo
  target?: BranchMenuTarget | null
  popoverContainer: HTMLElement | null
  docked?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  floatingFooter?: ReactNode
  devices?: DeviceInfo[]
  onRefresh?: () => Promise<void>
  onCommitChanges?: (message: string) => Promise<void>
  onCommitAndPushChanges?: (message: string) => Promise<void>
  onPushChanges?: () => Promise<void>
  onListBranches?: () => Promise<string[]>
  onCheckoutBranch?: (branchName: string) => Promise<void>
  onCreateBranch?: (branchName: string) => Promise<void>
  onOpenChangesReview?: () => void
  onDeliver?: () => void
  todoLabel?: string
  onManageTodo?: () => void
}

type CommitPanelAction = 'commit' | 'commit-and-push' | 'push'

const FLOATING_POPOVER_WIDTH = 300
const FLOATING_POPOVER_GAP = 8
const FLOATING_POPOVER_MARGIN = 16

function getWorkspacePathDisplayName(path: string): string {
  const normalizedPath = path.replace(/[\\/]+$/, '')
  return normalizedPath.split(/[\\/]/).filter(Boolean).at(-1) || path
}

export function EnvironmentInfoPopover({
  info,
  target,
  popoverContainer,
  docked = true,
  open,
  onOpenChange,
  floatingFooter,
  devices = [],
  onRefresh,
  onCommitChanges,
  onCommitAndPushChanges,
  onPushChanges,
  onListBranches,
  onCheckoutBranch,
  onCreateBranch,
  onOpenChangesReview,
  onDeliver,
  todoLabel,
  onManageTodo,
}: EnvironmentInfoPopoverProps) {
  const { t } = useTranslation('common')
  const [copiedWorkspacePath, setCopiedWorkspacePath] = useState<string | null>(null)
  const [commitFormOpen, setCommitFormOpen] = useState(false)
  const [commitMessage, setCommitMessage] = useState('')
  const [commitStatus, setCommitStatus] = useState<'idle' | 'committing' | 'success'>('idle')
  const [commitProgressLabel, setCommitProgressLabel] = useState('')
  const [commitError, setCommitError] = useState<string | null>(null)
  const [floatingPopoverStyle, setFloatingPopoverStyle] = useState<CSSProperties>()
  const pageActive = useRetainedPageActive()
  const rootRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const commitFormId = useId()
  const popoverId = useId()
  const copiedWorkspacePathTimeoutRef = useRef<number | null>(null)
  const changesDescriptionId = useId()
  const device = info.deviceId ? findWorkbenchDevice(devices, info.deviceId) : undefined
  const deviceName = device?.name?.trim() || ''
  const executionLabel =
    info.executionTarget === 'cloud'
      ? t('workbench.environment_cloud_device')
      : t('workbench.environment_local', '本地')
  const executionTargetLabel = t('workbench.environment_execution_target')
  const deviceLabel = t('workbench.environment_device')
  const deviceDisplayName = deviceName || t('workbench.environment_device_unknown')
  const executorDisplayName =
    info.executionTarget === 'cloud'
      ? getWorkbenchDeviceUnavailableDisplayName(device ?? null) || deviceDisplayName
      : deviceDisplayName
  const ExecutorIcon = info.executionTarget === 'cloud' ? Cloud : Laptop
  const deviceTitle = [deviceLabel, deviceDisplayName].filter(Boolean).join(' · ')
  const offlineDeviceId = getExecutorOfflineDeviceId(info.error)
  const offlineDevice = offlineDeviceId ? findWorkbenchDevice(devices, offlineDeviceId) : null
  const displayError = offlineDeviceId
    ? t('workbench.conversation_device_offline_notice', {
        device:
          getWorkbenchDeviceUnavailableDisplayName(offlineDevice) ||
          t('workbench.current_device', '当前设备'),
      })
    : info.error
  const gitRepositoryAvailable = info.isGitRepository !== false
  const hasGitInfo = gitRepositoryAvailable && Boolean(info.branchName?.trim())
  const canShowBranchSelector = Boolean(
    gitRepositoryAvailable && onListBranches && onCheckoutBranch
  )
  const hasDiffStats = gitRepositoryAvailable && Boolean(info.additions || info.deletions)
  const additions = info.additions || '+0'
  const deletions = info.deletions || '-0'
  const taskSummaryToggleLabel = t('workbench.task_summary_toggle', '切换摘要')
  // The current task may run in a managed worktree outside the project root. The
  // primary path must reflect the actual execution workspace; project roots are supplementary and cannot replace the task path.
  const workspacePaths = Array.from(
    new Set(
      [info.workspacePath, ...(info.workspaceRoots ?? [])].filter(
        (workspacePath): workspacePath is string => Boolean(workspacePath?.trim())
      )
    )
  )
  function handleCreatePullRequest() {
    if (!info.createPullRequestUrl) {
      return
    }
    void openExternalUrl(info.createPullRequestUrl)
  }

  function handleOpenChangesReview() {
    onOpenChangesReview?.()
    if (!docked) {
      onOpenChange(false)
    }
  }

  async function handleCopyWorkspacePath(workspacePath: string) {
    await copyTextToClipboard(workspacePath)
    if (copiedWorkspacePathTimeoutRef.current !== null) {
      window.clearTimeout(copiedWorkspacePathTimeoutRef.current)
    }
    setCopiedWorkspacePath(workspacePath)
    copiedWorkspacePathTimeoutRef.current = window.setTimeout(() => {
      setCopiedWorkspacePath(current => (current === workspacePath ? null : current))
      copiedWorkspacePathTimeoutRef.current = null
    }, 2000)
  }

  useEffect(
    () => () => {
      if (copiedWorkspacePathTimeoutRef.current !== null) {
        window.clearTimeout(copiedWorkspacePathTimeoutRef.current)
      }
    },
    []
  )

  function getCommitErrorMessage(error: unknown) {
    const fallback = t('workbench.environment_commit_failed', '提交失败')
    if (!(error instanceof Error) || !error.message) {
      return fallback
    }
    if (
      error.message === 'No changes to commit' ||
      error.message === 'No staged changes to summarize'
    ) {
      return t('workbench.environment_no_changes_to_commit', '没有可提交的更改')
    }
    return error.message
  }

  function getCommitProgressLabel(action: CommitPanelAction, message: string) {
    if (action === 'push') {
      return t('workbench.environment_pushing_changes', '正在推送...')
    }
    if (!message) {
      return t('workbench.environment_generating_commit_message', '正在生成消息...')
    }
    if (action === 'commit-and-push') {
      return t('workbench.environment_commit_and_pushing_changes', '正在提交并推送...')
    }
    return t('workbench.environment_committing_changes', '正在提交...')
  }

  async function handleCommitPanelAction(action: CommitPanelAction) {
    const trimmedMessage = commitMessage.trim()
    if (action === 'commit' && !onCommitChanges) return
    if (action === 'commit-and-push' && !onCommitAndPushChanges) return
    if (action === 'push' && !onPushChanges) return

    setCommitError(null)
    setCommitProgressLabel(getCommitProgressLabel(action, trimmedMessage))
    setCommitStatus('committing')
    if (action === 'push') {
      setCommitFormOpen(false)
    }
    try {
      if (action === 'push') {
        await onPushChanges?.()
      } else if (action === 'commit-and-push') {
        await onCommitAndPushChanges?.(trimmedMessage)
      } else {
        await onCommitChanges?.(trimmedMessage)
      }
      setCommitStatus('success')
      setCommitFormOpen(false)
      if (action !== 'push') {
        setCommitMessage('')
      }
      window.setTimeout(() => {
        setCommitStatus('idle')
        setCommitProgressLabel('')
      }, 1600)
    } catch (error) {
      setCommitStatus('idle')
      setCommitProgressLabel('')
      setCommitError(getCommitErrorMessage(error))
      if (action !== 'push') {
        setCommitFormOpen(true)
      }
    }
  }

  async function handleSubmitCommit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await handleCommitPanelAction('commit')
  }

  function handleToggleOpen() {
    const nextOpen = !open
    onOpenChange(nextOpen)
    if (nextOpen) {
      void onRefresh?.()
    }
  }

  // Switching between floating and docked replaces both the button and the
  // portal. Focus can land on the document before the next keyboard event.
  useEffect(() => {
    if (!open || !pageActive || commitFormOpen) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      const panel = popoverRef.current
      const target = event.target
      if (!panel || panel.querySelector('[data-testid="environment-branch-menu"]')) return
      if (
        target instanceof Node &&
        target !== document &&
        target !== document.body &&
        !rootRef.current?.contains(target) &&
        !panel.contains(target)
      )
        return
      if (document.querySelector('[aria-modal="true"]:not([hidden]):not([inert] *)')) return
      event.preventDefault()
      event.stopPropagation()
      onOpenChange(false)
      rootRef.current?.querySelector('button')?.focus({ preventScroll: true })
    }
    // A workbench fallback consumes Escape at document bubble time.
    // Only claim keys from this visible panel or its unfocused replacement.
    document.addEventListener('keydown', dismiss, true)
    return () => document.removeEventListener('keydown', dismiss, true)
  }, [open, pageActive, commitFormOpen, onOpenChange])

  useEffect(() => {
    if (!open || docked || commitFormOpen) return

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        onOpenChange(false)
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
  }, [docked, onOpenChange, open, commitFormOpen])

  useLayoutEffect(() => {
    if (!open || docked) return
    const update = () => {
      const anchor = rootRef.current?.getBoundingClientRect()
      if (!anchor) return
      const maxLeft = window.innerWidth - FLOATING_POPOVER_WIDTH - FLOATING_POPOVER_MARGIN
      setFloatingPopoverStyle({
        left: `${Math.max(FLOATING_POPOVER_MARGIN, Math.min(anchor.right - FLOATING_POPOVER_WIDTH, maxLeft))}px`,
        top: `${anchor.bottom + FLOATING_POPOVER_GAP}px`,
        maxHeight: Math.max(0, window.innerHeight - anchor.bottom - FLOATING_POPOVER_GAP - 8),
      })
    }
    update()
    return observeFloatingMenuLayout(rootRef.current, update)
  }, [open, docked])

  const branchLabel = info.branchName?.trim() || t('workbench.environment_branch_empty', '暂无分支')
  const summary = info.changeSummary
  const comparisonLabel = summary
    ? summary.kind === 'merge-base'
      ? t('workbench.environment_comparison_merge_base', { branch: summary.reference })
      : summary.kind === 'head'
        ? t('workbench.environment_comparison_head')
        : t('workbench.environment_comparison_empty')
    : t('workbench.environment_comparison_unknown')
  const currentBranchLabel =
    info.branchName?.trim() ||
    t(
      summary && summary.kind !== 'empty'
        ? 'workbench.environment_detached_head'
        : 'workbench.environment_branch_empty'
    )
  const changesDescription = [
    t('workbench.environment_changes_workspace', { path: info.workspacePath || '—' }),
    gitRepositoryAvailable &&
      t('workbench.environment_changes_branch', { branch: currentBranchLabel }),
    gitRepositoryAvailable && comparisonLabel,
    summary?.commit && t('workbench.environment_changes_base_commit', { commit: summary.commit }),
    !hasDiffStats
      ? t('workbench.environment_changes_unavailable')
      : t(
          summary
            ? 'workbench.environment_changes_scope'
            : 'workbench.environment_changes_legacy_scope'
        ),
    summary && t('workbench.environment_changes_files', { count: summary.fileCount }),
    Boolean(summary?.binaryFiles) &&
      t('workbench.environment_changes_binary', { count: summary?.binaryFiles }),
    Boolean(info.untrackedFileCount) &&
      t('workbench.environment_changes_untracked', { count: info.untrackedFileCount }),
    hasDiffStats && t('workbench.environment_changes_shared_scope'),
    gitRepositoryAvailable && onOpenChangesReview && t('workbench.environment_changes_open'),
  ]
    .filter(Boolean)
    .join('\n')
  const popoverPortalContainer = docked
    ? popoverContainer
    : typeof document !== 'undefined'
      ? document.body
      : null

  return (
    <div ref={rootRef}>
      <button
        type="button"
        data-testid="environment-info-button"
        onClick={handleToggleOpen}
        className={cn(DESKTOP_TOP_BAR_BUTTON_CLASS, open && 'bg-muted text-text-primary')}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={taskSummaryToggleLabel}
        title={taskSummaryToggleLabel}
      >
        <WorkspaceInfoIcon />
      </button>

      {open &&
        popoverPortalContainer &&
        createPortal(
          <div
            id={popoverId}
            ref={popoverRef}
            role="region"
            aria-label={t('workbench.environment_summary_title')}
            data-environment-info-popover
            data-testid="environment-info-popover"
            data-overlay-motion="popover"
            style={docked ? undefined : floatingPopoverStyle}
            className={cn(
              'w-[300px] max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover/95 p-1 text-text-primary shadow-lg backdrop-blur-xl',
              docked
                ? 'ml-2 mt-3'
                : 'fixed z-system overflow-y-auto overscroll-contain has-[[data-testid=environment-branch-menu]]:overflow-visible'
            )}
          >
            <h2 className="flex min-h-12 items-center gap-3 px-2 py-2 text-base font-semibold text-text-primary">
              <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-surface">
                <WorkspaceInfoIcon className="size-5" aria-hidden="true" />
              </span>
              {t('workbench.environment_summary_title', '环境')}
            </h2>

            <div className="space-y-1">
              <section
                data-testid="environment-device-section"
                className="mx-1 mb-2 flex min-w-0 flex-col gap-1 rounded-lg bg-surface/80 px-1.5 py-1"
              >
                {workspacePaths.map((workspacePath, index) => {
                  const copied = copiedWorkspacePath === workspacePath
                  return (
                    <div
                      key={workspacePath}
                      className="flex h-11 min-w-0 items-center gap-2 md:h-7"
                      data-testid={`environment-workspace-root-row-${index}`}
                    >
                      <FolderOpen className="h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
                      <button
                        type="button"
                        data-testid={
                          index === 0
                            ? 'environment-workspace-path-button'
                            : `environment-workspace-root-button-${index}`
                        }
                        onClick={() => void handleCopyWorkspacePath(workspacePath)}
                        title={workspacePath}
                        aria-label={`${t('workbench.environment_workspace_path')} · ${workspacePath}`}
                        className="flex min-h-11 min-w-0 flex-1 items-center gap-1 rounded-md py-1 text-left hover:bg-hover focus-visible:ring-2 focus-visible:ring-primary/30 md:min-h-7"
                      >
                        <span className="sr-only">{t('workbench.environment_workspace_path')}</span>
                        <span
                          data-testid={
                            index === 0
                              ? 'environment-workspace-path'
                              : `environment-workspace-root-${index}`
                          }
                          className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium text-text-primary"
                        >
                          {getWorkspacePathDisplayName(workspacePath)}
                        </span>
                        <span
                          data-testid={
                            index === 0
                              ? 'environment-workspace-path-copy-icon'
                              : `environment-workspace-root-copy-icon-${index}`
                          }
                          className={cn(
                            'flex h-3.5 w-3.5 shrink-0 items-center justify-center',
                            copied ? 'text-success' : 'text-text-muted'
                          )}
                          aria-hidden="true"
                        >
                          {copied ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </span>
                        {copied && (
                          <span role="status" className="sr-only">
                            {t('workbench.environment_copied')}
                          </span>
                        )}
                      </button>
                    </div>
                  )
                })}
                <div
                  data-testid="environment-execution-target-row"
                  title={`${executionTargetLabel} · ${executionLabel}; ${deviceTitle}`}
                  className="flex h-7 min-w-0 items-center gap-2 text-xs text-text-secondary"
                >
                  <ExecutorIcon className="h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
                  <span className="sr-only">
                    {executionTargetLabel} · {executionLabel} ·{' '}
                  </span>
                  <div data-testid="environment-device-button" className="min-w-0 truncate">
                    <span className="sr-only">{deviceLabel}</span>
                    <span data-testid="environment-device-name" className="whitespace-nowrap">
                      {executorDisplayName}
                    </span>
                  </div>
                </div>
              </section>

              <section
                data-testid={
                  gitRepositoryAvailable ? 'environment-git-section' : 'environment-changes-section'
                }
                className="space-y-0.5 border-t border-text-primary/10 pt-1 [&_[data-testid=environment-branch-row]]:gap-2 [&_[data-testid=environment-branch-row]]:rounded-lg [&_[data-testid=environment-branch-row]]:px-2.5 [&_[data-testid=environment-branch-row]>svg]:size-4 [&_[data-testid=environment-branch-menu]]:rounded-xl [&_[data-testid=environment-branch-menu]]:bg-popover [&_[data-testid=environment-branch-menu]]:shadow-lg max-md:[&_[data-testid=environment-branch-row]]:min-h-11"
              >
                <EnvironmentChangesTooltip
                  id={changesDescriptionId}
                  description={changesDescription}
                >
                  <button
                    type="button"
                    data-testid="environment-changes-button"
                    disabled={!onOpenChangesReview || !gitRepositoryAvailable}
                    aria-describedby={changesDescriptionId}
                    onClick={handleOpenChangesReview}
                    className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors focus-visible:bg-hover md:min-h-9 text-sm text-text-primary hover:bg-hover disabled:cursor-default disabled:hover:bg-transparent"
                  >
                    <span className="flex size-4 shrink-0 items-center justify-center text-text-secondary">
                      <FileDiff className="size-4" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                      {t('workbench.environment_changes', '分支变更')}
                    </span>
                    <span
                      data-testid="environment-change-counts"
                      className="flex shrink-0 gap-1.5 whitespace-nowrap text-sm tabular-nums"
                    >
                      {hasDiffStats ? (
                        <>
                          <span className="text-success">{additions}</span>
                          <span className="text-destructive">{deletions}</span>
                        </>
                      ) : (
                        <span className="text-text-muted">—</span>
                      )}
                    </span>
                  </button>
                </EnvironmentChangesTooltip>
                {gitRepositoryAvailable && (
                  <div
                    data-testid="environment-comparison-base"
                    title={`${currentBranchLabel} · ${comparisonLabel}`}
                    className="space-y-0.5 pl-[34px] pr-2 text-xs text-text-muted"
                  >
                    {!canShowBranchSelector && <div className="truncate">{currentBranchLabel}</div>}
                    <div className="truncate">{comparisonLabel}</div>
                  </div>
                )}
                {gitRepositoryAvailable && hasDiffStats && !summary && (
                  <p className="pl-[34px] pr-2 text-xs text-text-muted">
                    {t('workbench.environment_changes_legacy_warning')}
                  </p>
                )}
                {canShowBranchSelector && onListBranches && onCheckoutBranch && (
                  <BranchSelector
                    target={
                      target ?? { deviceId: info.deviceId ?? '', path: info.workspacePath ?? '' }
                    }
                    variant="environment"
                    currentBranch={info.branchName}
                    loading={info.loading}
                    onRefresh={onRefresh}
                    onListBranches={onListBranches}
                    onSelectBranch={onCheckoutBranch}
                    onCreateBranch={onCreateBranch}
                  />
                )}
                {hasGitInfo && (
                  <>
                    {commitStatus === 'committing' ? (
                      <div
                        role="status"
                        data-testid="environment-commit-progress-row"
                        className="flex min-h-11 w-full items-center gap-2 rounded-lg bg-hover px-2.5 md:min-h-9 text-left text-sm leading-[18px] text-text-secondary"
                      >
                        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                          <LoaderCircle className="h-4 w-4 animate-spin" />
                        </span>
                        <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                          {commitProgressLabel ||
                            t('workbench.environment_committing_changes', '正在提交...')}
                        </span>
                        <span
                          data-testid="environment-commit-progress-stop-icon"
                          className="flex h-4 w-4 shrink-0 items-center justify-center text-text-muted"
                          aria-hidden="true"
                        >
                          <Square className="h-3.5 w-3.5 fill-current" strokeWidth={0} />
                        </span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        data-testid="environment-commit-button"
                        aria-haspopup="dialog"
                        aria-expanded={commitFormOpen}
                        disabled={!onCommitChanges}
                        onClick={() => {
                          setCommitFormOpen(open => !open)
                          setCommitError(null)
                        }}
                        className={cn(
                          'flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors focus-visible:bg-hover md:min-h-9 text-sm leading-[18px] text-text-primary hover:bg-hover disabled:cursor-not-allowed disabled:text-text-muted',
                          commitFormOpen && 'bg-hover'
                        )}
                      >
                        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-text-secondary">
                          <GitCommit className="h-4 w-4" />
                        </span>
                        <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                          {t('workbench.environment_commit_or_push', '提交或推送')}
                        </span>
                        {commitStatus === 'success' && (
                          <span className="shrink-0 text-xs text-success">
                            {t('workbench.environment_committed', '已提交')}
                          </span>
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="create-pull-request-button"
                      disabled={!info.createPullRequestUrl}
                      onClick={handleCreatePullRequest}
                      className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors focus-visible:bg-hover md:min-h-9 text-sm text-text-primary hover:bg-hover disabled:cursor-not-allowed disabled:text-text-muted"
                    >
                      <span className="flex size-4 shrink-0 items-center justify-center text-text-secondary">
                        <GitPullRequest className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                        {t('workbench.environment_create_pr', '创建拉取请求')}
                      </span>
                    </button>
                  </>
                )}
              </section>
              {(onManageTodo || onDeliver) && (
                <section className="border-t border-text-primary/10 pt-1">
                  {onManageTodo && (
                    <button
                      type="button"
                      data-testid="environment-todo-binding-button"
                      onClick={onManageTodo}
                      className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors focus-visible:bg-hover md:min-h-9 text-sm text-text-primary hover:bg-hover"
                    >
                      <span className="flex size-4 shrink-0 items-center justify-center text-text-secondary">
                        <Link2 className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{todoLabel || '关联项目空间'}</span>
                    </button>
                  )}
                  {onDeliver && (
                    <button
                      type="button"
                      data-testid="environment-delivery-button"
                      onClick={onDeliver}
                      className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors focus-visible:bg-hover md:min-h-9 text-sm text-text-primary hover:bg-hover"
                    >
                      <span className="flex size-4 shrink-0 items-center justify-center text-text-secondary">
                        <PackageCheck className="size-4" aria-hidden="true" />
                      </span>
                      <span>{todoLabel ? t('delivery.action', '交付') : '交付到任务…'}</span>
                    </button>
                  )}
                </section>
              )}
            </div>

            {displayError && (
              <p
                role="alert"
                className="mt-2 break-words rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {displayError}
              </p>
            )}
            {commitError && !commitFormOpen && (
              <p
                data-testid="environment-commit-error"
                role="alert"
                className="mt-2 break-words rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {commitError}
              </p>
            )}
            {!docked && floatingFooter && (
              <div className="mt-3 border-t border-text-primary/10 pt-1">{floatingFooter}</div>
            )}
          </div>,
          popoverPortalContainer
        )}
      {open && commitFormOpen && (
        <ToolbarDialog
          title={t('workbench.environment_commit_or_push')}
          icon={GitFork}
          testId="environment-commit-form"
          closeLabel={t('workbench.close_dialog')}
          pending={commitStatus === 'committing'}
          onClose={() => {
            setCommitFormOpen(false)
            setCommitError(null)
          }}
          subtitle={
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <GitBranch className="size-4 shrink-0" aria-hidden="true" />
              <span title={branchLabel} className="min-w-0 flex-1 truncate font-mono text-xs">
                {branchLabel}
              </span>
              {hasDiffStats && (
                <span className="flex gap-1.5 font-medium tabular-nums">
                  <span className="text-success">{additions}</span>
                  <span className="text-destructive">{deletions}</span>
                </span>
              )}
            </div>
          }
          footer={
            <>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 md:min-h-9"
                disabled={commitStatus === 'committing'}
                data-testid="environment-cancel-commit-button"
                onClick={() => {
                  setCommitFormOpen(false)
                  setCommitError(null)
                }}
              >
                {t('workbench.environment_commit_cancel')}
              </Button>
              <div className="ml-auto flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 md:min-h-9"
                  data-testid="environment-push-button"
                  disabled={!onPushChanges || commitStatus === 'committing'}
                  onClick={() => void handleCommitPanelAction('push')}
                >
                  <Upload aria-hidden="true" />
                  {t('workbench.environment_push')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 md:min-h-9"
                  data-testid="environment-commit-and-push-button"
                  disabled={!onCommitAndPushChanges || commitStatus === 'committing'}
                  onClick={() => void handleCommitPanelAction('commit-and-push')}
                >
                  <CloudUpload aria-hidden="true" />
                  {t('workbench.environment_commit_and_push')}
                </Button>
                <Button
                  type="submit"
                  form={commitFormId}
                  variant="primary"
                  className="min-h-11 md:min-h-9"
                  data-testid="environment-confirm-commit-button"
                  disabled={!onCommitChanges || commitStatus === 'committing'}
                >
                  <GitCommit aria-hidden="true" />
                  {commitStatus === 'committing'
                    ? t('workbench.environment_committing')
                    : t('workbench.environment_commit')}
                  <kbd className="hidden items-center gap-0.5 text-xs opacity-80 md:inline-flex">
                    {getKeyboardPlatform() === 'mac' ? '⌘' : 'Ctrl'}
                    <CornerDownLeft aria-hidden="true" className="size-3" />
                  </kbd>
                </Button>
              </div>
            </>
          }
        >
          <form
            id={commitFormId}
            data-testid="environment-commit-editor"
            className="space-y-3"
            onSubmit={handleSubmitCommit}
          >
            <label className="block space-y-2">
              <span className="text-sm font-medium">
                {t('workbench.environment_commit_message')}
              </span>
              <textarea
                data-testid="environment-commit-message-input"
                value={commitMessage}
                disabled={commitStatus === 'committing'}
                onChange={event => setCommitMessage(event.target.value)}
                onKeyDown={event => {
                  if (
                    (event.metaKey || event.ctrlKey) &&
                    event.key === 'Enter' &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault()
                    if (onCommitChanges && commitStatus !== 'committing')
                      event.currentTarget.form?.requestSubmit()
                  }
                }}
                className="block min-h-28 w-full resize-y rounded-xl border border-border bg-background px-3 py-2.5 text-sm leading-6 text-text-primary placeholder:text-text-muted focus:border-text-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/20"
                placeholder={t('workbench.environment_commit_message_placeholder')}
              />
            </label>
            <div
              data-testid="environment-include-unstaged-row"
              className="flex items-start gap-2 text-sm leading-5 text-text-secondary"
            >
              <Files aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <span>{t('workbench.commitAllNote')}</span>
            </div>
            {commitStatus === 'committing' && (
              <p role="status" className="flex items-center gap-2 text-sm">
                <LoaderCircle className="size-4 animate-spin" />
                {commitProgressLabel}
              </p>
            )}
            {commitError && (
              <p
                role="alert"
                data-testid="environment-commit-error"
                className="break-words rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {commitError}
              </p>
            )}
          </form>
        </ToolbarDialog>
      )}
    </div>
  )
}
