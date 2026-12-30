import { ToolbarDialog } from '@/components/ui/toolbar-dialog'
import { Button } from '@/components/ui/button'
import { memo, useState } from 'react'
import type { ReactNode } from 'react'
import { AlertCircle, Loader2, PanelBottom, PanelRight } from 'lucide-react'
import type { WorkspaceSessionApi } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { useConfiguredKeybinding } from '@/hooks/useConfiguredKeybinding'
import { OPEN_TERMINAL_COMMAND, TOGGLE_SIDE_PANEL_COMMAND } from '@/lib/keybindings'
import {
  supportsCloudSessions,
  supportsCodeServerSessions,
  supportsLocalTerminalLaunch,
  supportsRemoteSessions,
} from '@/lib/device-capabilities'
import {
  DEFAULT_LOCAL_WORKSPACE_OPENER_ID,
  type LocalWorkspaceOpenerId,
} from '@/lib/local-workspace-openers'
import { isLocalTerminalAvailable, openLocalWorkspace } from '@/lib/local-terminal'
import { configuredWorkspacePath } from '@/lib/project-workspace'
import { findWorkbenchDevice, getProjectDeviceId } from '@/lib/workbench-device'
import { EnvironmentInfoPopover } from '../EnvironmentInfoPopover'
import { DESKTOP_TOP_BAR_BUTTON_CLASS } from '../DesktopTopBar'
import { TitlebarTooltip } from '@/components/topnav/TitlebarTooltip'
import { openExternalUrl } from '@/lib/external-links'
import { cn } from '@/lib/utils'
import { LocalWorkspaceOpenerIcon, LocalWorkspaceOpenerPicker } from './LocalWorkspaceOpenerMenu'
import type { DeviceInfo, ProjectWithTasks } from '@/types/api'
import type { EnvironmentInfo } from '@/types/environment'
import type { WorkspaceTarget } from '@/types/workspace-files'

interface WorkspacePanelActionsProps {
  mode?:
    | 'all'
    | 'environment'
    | 'primary-target'
    | 'panel-toggles'
    | 'bottom-panel-toggle'
    | 'right-panel-toggle'
  currentProject?: ProjectWithTasks | null
  devices?: DeviceInfo[]
  workspaceTarget?: WorkspaceTarget | null
  workspaceSessionApi?: WorkspaceSessionApi
  environmentInfo: EnvironmentInfo
  environmentInfoPopoverContainer: HTMLElement | null
  environmentInfoVisible?: boolean
  environmentInfoDocked?: boolean
  environmentInfoOpen: boolean
  onEnvironmentInfoOpenChange: (open: boolean) => void
  environmentInfoFloatingFooter?: ReactNode
  onRefreshEnvironmentInfo: () => Promise<void>
  onCommitEnvironmentChanges: (message: string) => Promise<void>
  onCommitAndPushEnvironmentChanges: (message: string) => Promise<void>
  onPushEnvironmentChanges: () => Promise<void>
  onListEnvironmentBranches: () => Promise<string[]>
  onCheckoutEnvironmentBranch: (branchName: string) => Promise<void>
  onCreateEnvironmentBranch: (branchName: string) => Promise<void>
  onOpenEnvironmentChangesReview: () => void
  onDeliver?: () => void
  todoLabel?: string
  onManageTodo?: () => void
  rightPanelOpen: boolean
  bottomPanelOpen: boolean
  onToggleRightPanel: () => void
  onToggleBottomPanel: () => void
}

export const WorkspacePanelActions = memo(function WorkspacePanelActions({
  mode = 'all',
  currentProject = null,
  devices = [],
  workspaceTarget = null,
  workspaceSessionApi,
  environmentInfo,
  environmentInfoPopoverContainer,
  environmentInfoVisible = true,
  environmentInfoDocked = true,
  environmentInfoOpen,
  onEnvironmentInfoOpenChange,
  environmentInfoFloatingFooter,
  onRefreshEnvironmentInfo,
  onCommitEnvironmentChanges,
  onCommitAndPushEnvironmentChanges,
  onPushEnvironmentChanges,
  onListEnvironmentBranches,
  onCheckoutEnvironmentBranch,
  onCreateEnvironmentBranch,
  onOpenEnvironmentChangesReview,
  onDeliver,
  todoLabel,
  onManageTodo,
  rightPanelOpen,
  bottomPanelOpen,
  onToggleRightPanel,
  onToggleBottomPanel,
}: WorkspacePanelActionsProps) {
  const { t } = useTranslation('common')
  const terminalShortcut = useConfiguredKeybinding(OPEN_TERMINAL_COMMAND)
  const sidePanelShortcut = useConfiguredKeybinding(TOGGLE_SIDE_PANEL_COMMAND)
  const [ideLoading, setIdeLoading] = useState(false)
  const [ideError, setIdeError] = useState<string | null>(null)
  const showEnvironmentInfo = environmentInfoVisible && (mode === 'all' || mode === 'environment')
  const showPrimaryTarget = mode === 'all' || mode === 'primary-target'
  const showBottomPanelToggle =
    mode === 'all' || mode === 'panel-toggles' || mode === 'bottom-panel-toggle'
  const showRightPanelToggle =
    mode === 'all' || mode === 'panel-toggles' || mode === 'right-panel-toggle'
  const codeServerProjectDeviceId = workspaceTarget?.deviceId ?? getProjectDeviceId(currentProject)
  const canOpenCodeServer = Boolean(
    codeServerProjectDeviceId && (currentProject || workspaceTarget)
  )
  const codeServerDevice = codeServerProjectDeviceId
    ? findWorkbenchDevice(devices, codeServerProjectDeviceId)
    : undefined
  const remoteWorkspaceSession = Boolean(
    workspaceTarget?.workspaceSource === 'remote' ||
    (codeServerDevice &&
      (supportsCloudSessions(codeServerDevice, codeServerProjectDeviceId) ||
        supportsRemoteSessions(codeServerDevice, codeServerProjectDeviceId)))
  )
  const useDeviceCodeServerSession = Boolean(remoteWorkspaceSession && workspaceTarget)
  const codeServerEnabled = Boolean(
    workspaceSessionApi &&
    codeServerDevice &&
    supportsCodeServerSessions(codeServerDevice, codeServerProjectDeviceId)
  )
  const localWorkspacePath =
    workspaceTarget?.path ?? (currentProject ? configuredWorkspacePath(currentProject) : undefined)
  const projectUsesLocalWorkspace = Boolean(
    currentProject &&
    (currentProject.config?.execution?.targetType === 'local' ||
      currentProject.config?.workspace?.source === 'local_path')
  )
  const localWorkspaceEnabled = Boolean(
    !remoteWorkspaceSession &&
    localWorkspacePath?.trim() &&
    isLocalTerminalAvailable() &&
    (projectUsesLocalWorkspace ||
      (codeServerDevice && supportsLocalTerminalLaunch(codeServerDevice)))
  )
  const ideTitle = localWorkspaceEnabled
    ? t('workbench.open_project_ide_with', {
        opener: 'VS Code',
      })
    : codeServerEnabled
      ? t('workbench.open_project_ide')
      : t('workbench.project_ide_cloud_only_tooltip')
  const bottomPanelTitle = t('workbench.toggle_bottom_workspace_panel')
  const rightPanelTitle = rightPanelOpen
    ? t('workbench.close_right_workspace_panel')
    : t('workbench.toggle_right_workspace_panel')

  const getStartFailedMessage = (error: unknown) => {
    if (error instanceof Error && error.message) {
      return error.message
    }
    return t('workbench.project_ide_start_failed_message')
  }

  const handleOpenCodeServer = async () => {
    const workspacePath = localWorkspacePath?.trim()
    if (
      !codeServerProjectDeviceId ||
      !workspaceSessionApi ||
      ideLoading ||
      !codeServerEnabled ||
      (useDeviceCodeServerSession && !workspacePath)
    ) {
      return
    }
    setIdeLoading(true)
    setIdeError(null)
    try {
      const session = useDeviceCodeServerSession
        ? await workspaceSessionApi.startDeviceCodeServer(codeServerProjectDeviceId, workspacePath)
        : currentProject
          ? await workspaceSessionApi.startProjectCodeServer(currentProject.id)
          : null
      if (!session) {
        throw new Error('IDE session target is missing')
      }
      if (!session.url) {
        throw new Error('IDE session URL is missing')
      }
      await openExternalUrl(session.url, { target: 'system' })
    } catch (error) {
      console.error('Failed to start project IDE:', error)
      setIdeError(getStartFailedMessage(error))
    } finally {
      setIdeLoading(false)
    }
  }

  const handleOpenLocalWorkspace = async (
    opener: LocalWorkspaceOpenerId = DEFAULT_LOCAL_WORKSPACE_OPENER_ID
  ) => {
    if (!localWorkspacePath || ideLoading || !localWorkspaceEnabled) return
    setIdeLoading(true)
    setIdeError(null)
    try {
      await openLocalWorkspace({
        opener,
        path: localWorkspacePath,
      })
    } catch (error) {
      console.error('Failed to open local workspace:', error)
      setIdeError(getStartFailedMessage(error))
    } finally {
      setIdeLoading(false)
    }
  }

  return (
    <>
      {showEnvironmentInfo && (
        <EnvironmentInfoPopover
          key={environmentInfoDocked ? 'docked' : 'floating'}
          info={environmentInfo}
          target={workspaceTarget}
          popoverContainer={environmentInfoPopoverContainer}
          docked={environmentInfoDocked}
          open={environmentInfoOpen}
          onOpenChange={onEnvironmentInfoOpenChange}
          floatingFooter={environmentInfoFloatingFooter}
          devices={devices}
          onRefresh={onRefreshEnvironmentInfo}
          onCommitChanges={onCommitEnvironmentChanges}
          onCommitAndPushChanges={onCommitAndPushEnvironmentChanges}
          onPushChanges={onPushEnvironmentChanges}
          onListBranches={onListEnvironmentBranches}
          onCheckoutBranch={onCheckoutEnvironmentBranch}
          onCreateBranch={onCreateEnvironmentBranch}
          onOpenChangesReview={onOpenEnvironmentChangesReview}
          onDeliver={onDeliver}
          todoLabel={todoLabel}
          onManageTodo={onManageTodo}
        />
      )}
      {showPrimaryTarget && canOpenCodeServer && localWorkspaceEnabled && (
        <div
          data-testid="local-workspace-titlebar-control"
          className={cn(
            'group inline-flex h-8 shrink-0 items-center overflow-hidden rounded-[14px] border border-border/60 bg-background text-text-secondary transition-colors hover:border-border/80 hover:bg-background focus-within:ring-2 focus-within:ring-primary/25',
            ideLoading && 'cursor-wait opacity-70'
          )}
        >
          <button
            type="button"
            data-testid="open-code-server-titlebar-button"
            onClick={() => void handleOpenLocalWorkspace()}
            disabled={ideLoading}
            className={cn(
              'flex h-8 shrink-0 items-center gap-1.5 border-0 bg-transparent pl-2 pr-1.5 text-sm font-medium leading-[18px] text-text-primary transition-colors hover:bg-black/[0.06] hover:text-text-primary active:bg-black/[0.10] dark:hover:bg-hover dark:active:bg-muted focus-visible:outline-none disabled:cursor-wait',
              ideLoading && 'cursor-wait opacity-70'
            )}
            aria-label={t('workbench.open_project_ide_with', {
              opener: 'VS Code',
            })}
            title={ideTitle}
          >
            {ideLoading ? (
              <Loader2 className="animate-spin" />
            ) : (
              <LocalWorkspaceOpenerIcon opener="vscode" className="h-4 w-4" />
            )}
            <span className="whitespace-nowrap">{t('workbench.open_workspace_location')}</span>
          </button>
          <LocalWorkspaceOpenerPicker
            ariaLabel={t('workbench.choose_project_ide')}
            buttonTestId="open-local-workspace-picker-button"
            menuTestId="open-local-workspace-picker-menu"
            optionTestIdPrefix="open-local-workspace-option"
            disabled={ideLoading}
            buttonClassName={cn(
              'flex h-8 w-7 shrink-0 items-center justify-center border-0 bg-transparent p-0 text-text-secondary transition-colors hover:bg-black/[0.06] hover:text-text-primary active:bg-black/[0.10] dark:hover:bg-hover dark:active:bg-muted focus-visible:outline-none disabled:cursor-wait [&_svg]:h-4 [&_svg]:w-4 [&_svg]:stroke-[2]',
              ideLoading && 'cursor-wait opacity-70'
            )}
            onSelect={handleOpenLocalWorkspace}
          />
        </div>
      )}
      {showPrimaryTarget &&
        canOpenCodeServer &&
        !localWorkspaceEnabled &&
        (!codeServerDevice?.capabilities?.includes('kcoder-gateway') || codeServerEnabled) && (
          <button
            type="button"
            data-testid="open-code-server-titlebar-button"
            onClick={() => void handleOpenCodeServer()}
            disabled={ideLoading || !codeServerEnabled}
            className={cn(
              DESKTOP_TOP_BAR_BUTTON_CLASS,
              !codeServerEnabled && 'cursor-not-allowed opacity-45',
              ideLoading && 'cursor-wait opacity-70'
            )}
            aria-label={t('workbench.open_project_ide')}
            title={ideTitle}
          >
            {ideLoading ? (
              <Loader2 className="animate-spin" />
            ) : (
              <LocalWorkspaceOpenerIcon opener="vscode" className="h-[18px] w-[18px]" />
            )}
          </button>
        )}
      {ideError && <CodeServerErrorDialog message={ideError} onClose={() => setIdeError(null)} />}
      {(showBottomPanelToggle || showRightPanelToggle) && (
        <>
          {showBottomPanelToggle && (
            <TitlebarTooltip
              label={t('workbench.toggle_bottom_workspace_panel_visible', '切换底部面板显示')}
              shortcut={terminalShortcut ?? undefined}
              align="end"
            >
              <button
                type="button"
                data-testid="toggle-bottom-workspace-panel-button"
                onClick={onToggleBottomPanel}
                className={cn(
                  DESKTOP_TOP_BAR_BUTTON_CLASS,
                  bottomPanelOpen && 'bg-black/[0.10] text-[#374151]'
                )}
                aria-label={bottomPanelTitle}
              >
                <PanelBottom />
              </button>
            </TitlebarTooltip>
          )}
          {showRightPanelToggle && (
            <TitlebarTooltip
              label={rightPanelTitle}
              shortcut={sidePanelShortcut ?? undefined}
              align="end"
            >
              <button
                type="button"
                data-testid="toggle-right-workspace-panel-button"
                onClick={onToggleRightPanel}
                className={cn(
                  DESKTOP_TOP_BAR_BUTTON_CLASS,
                  rightPanelOpen && 'bg-black/[0.10] text-[#374151]'
                )}
                aria-label={rightPanelTitle}
              >
                <PanelRight />
              </button>
            </TitlebarTooltip>
          )}
        </>
      )}
    </>
  )
})

function CodeServerErrorDialog({ message, onClose }: { message: string; onClose: () => void }) {
  const { t } = useTranslation('common')

  return (
    <ToolbarDialog
      icon={AlertCircle}
      role="alertdialog"
      dismissOnBackdrop
      testId="code-server-error-dialog"
      className="max-w-[420px]"
      title={t('workbench.project_ide_start_failed_title')}
      onClose={onClose}
      closeLabel={t('workbench.close_dialog')}
      footer={
        <Button
          type="button"
          data-testid="close-code-server-error-dialog-button"
          className="ml-auto min-h-11 md:min-h-9"
          onClick={onClose}
        >
          {t('workbench.project_ide_error_close')}
        </Button>
      }
    >
      <p className="whitespace-pre-wrap break-words text-sm leading-6 text-text-secondary">
        {message}
      </p>
    </ToolbarDialog>
  )
}
