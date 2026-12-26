import type { ExternalFileDock } from '@/host/externalFileDock'
import { usePageSurfaceTransition } from '@/components/layout/pageTransitionAnimation'
import { useWorkspaceFileEditorGuard } from '@/kcoder/useWorkspaceFileEditorGuard'
import {
  File,
  FileDiff,
  Globe2,
  ListChecks,
  MessageCircle,
  Plus,
  SquareTerminal,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Suspense, memo, useCallback, useEffect, useMemo, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { FileChangesReviewViewOption } from '@/components/chat/FileChangesReviewPanel'
import { KeyboardShortcut } from '@/components/common/KeyboardShortcut'
import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { MacOSTitleBarDragRegion } from '@/components/layout/MacOSTitleBarDragRegion'
import { TitlebarRightPanelPortal } from '@/components/topnav/TitlebarActionsPortal'
import type { WorkspaceSessionApi } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { useConfiguredKeybindings } from '@/hooks/useConfiguredKeybinding'
import type {
  CodeCommentContext,
  WorkspaceFileCommentController,
  WorkspaceFileEditorNavigation,
  WorkspaceFileApi,
  WorkspaceFileOpenRequest,
  WorkspaceTarget,
} from '@/types/workspace-files'
import { isGatewayRuntime } from '@/lib/runtime-environment'
import type { EmbeddedBrowserOpenRequest } from '@/lib/embedded-browser'
import { cn } from '@/lib/utils'
import type { DeviceInfo, ProjectWithTasks, RuntimeTaskAddress } from '@/types/api'
import { getKeyboardPlatform } from '@/lib/keyboard-platform'
import {
  hasOpenShortcutModal,
  isEditableShortcutTarget,
  keybindingFromKeyboardEvent,
} from '@/lib/keybindings'
import { isImeComposingEvent } from '@/lib/ime'
import {
  LazyFileChangesReviewPanel as FileChangesReviewPanel,
  LazyFileWorkspacePanel as FileWorkspacePanel,
  LazyWorkspaceBrowserPanel as WorkspaceBrowserPanel,
} from './workspacePanelChunks'
import { WorkspaceAddMenu, type WorkspaceAddMenuItem } from './WorkspaceAddMenu'
import { WorkspacePanelCards } from './WorkspacePanelCards'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { Button } from '@/components/ui/button'
import { TemporaryChatPanel } from './TemporaryChatPanel'
import { WorkspaceBrowserDocument, type WorkspaceBrowserDocumentState } from './WorkspaceBrowserDocument'

export type RightWorkspaceChatTab = `chat:${string}`
export type RightWorkspacePanelTab =
  'review' | 'terminal' | 'browser' | 'files' | 'plan' | RightWorkspaceChatTab
export type RightWorkspacePanelView = 'launcher' | RightWorkspacePanelTab

function isRightWorkspaceChatTab(tab: RightWorkspacePanelView): tab is RightWorkspaceChatTab {
  return tab.startsWith('chat:')
}

function getRightWorkspaceChatTabSuffix(tab: RightWorkspaceChatTab) {
  return tab.slice('chat:'.length)
}

interface RightWorkspaceReviewState {
  loading: boolean
  diff: string
  diffTruncated?: boolean
  error?: string
  reviewTitle?: string
  defaultFileTreeVisible?: boolean
  branchName?: string
  targetBranchName?: string
  focusFilePath?: string
}

interface RightWorkspacePanelProps {
  fileEditorNavigation?: WorkspaceFileEditorNavigation
  fileCommentController?: WorkspaceFileCommentController
  showWorkbenchBackground?: boolean
  visible: boolean
  activeView: RightWorkspacePanelView
  openTabs: RightWorkspacePanelTab[]
  currentProject: ProjectWithTasks | null
  nativeLocalBrowser?: boolean
  onBrowserAgent?: () => void
  canOpenBrowser?: boolean
  canBrowseFiles: boolean
  currentRuntimeTask: RuntimeTaskAddress | null
  devices: DeviceInfo[]
  workspaceTarget: WorkspaceTarget | null
  fileWorkspaceTarget?: WorkspaceTarget | null
  fileWorkspaceTargets?: WorkspaceTarget[]
  preferLocalTerminal?: boolean
  terminalContextTitle?: string | null
  workspaceSessionApi?: WorkspaceSessionApi
  workspaceFileApi: WorkspaceFileApi
  openFileRequest?: WorkspaceFileOpenRequest | null
  fileNavigationScope?: string
  onCommitFileOpenRequest?: (request: WorkspaceFileOpenRequest) => boolean
  onCancelFileOpenRequest?: (request: WorkspaceFileOpenRequest) => void
  workspaceTargetError?: string | null
  review: RightWorkspaceReviewState
  planContent?: string | null
  embeddedBrowserLabel?: string
  embeddedBrowserOpenRequest?: (EmbeddedBrowserOpenRequest & { id: number }) | null
  workspaceBrowserDocument?: WorkspaceBrowserDocumentState | null
  externalFileDock?: ExternalFileDock | null
  onEmbeddedBrowserUrlChange?: (url: string | null) => void
  codeCommentCount?: number
  canOpenReview: boolean
  reviewViewOptions?: FileChangesReviewViewOption[]
  onAddCodeComment: (context: CodeCommentContext) => void
  onSelectFileWorkspaceTarget?: (target: WorkspaceTarget) => void
  onSelectReview: () => void
  onSelectTerminal: () => void
  onSelectBrowser: () => void
  onSelectFiles: () => void
  onSelectChat: () => void
  onSelectPlan: () => void
  onSelectTab: (tab: RightWorkspacePanelTab) => void
  onCloseTab: (tab: RightWorkspacePanelTab) => void
  onRefreshReview?: () => void
  getChatInitialInput?: (tab: RightWorkspaceChatTab) => string | undefined
  shouldAutoSubmitChat?: (tab: RightWorkspaceChatTab) => boolean
  onChatInitialInputSubmitted?: (tab: RightWorkspaceChatTab) => void
}

export const RightWorkspacePanel = memo(function RightWorkspacePanel({
  fileEditorNavigation,
  fileCommentController,
  showWorkbenchBackground = false,
  visible,
  activeView,
  openTabs,
  currentProject,
  nativeLocalBrowser,
  onBrowserAgent,
  canOpenBrowser = true,
  canBrowseFiles,
  currentRuntimeTask,
  devices,
  workspaceTarget,
  fileWorkspaceTarget = workspaceTarget,
  fileWorkspaceTargets,
  preferLocalTerminal = false,
  terminalContextTitle,
  workspaceSessionApi,
  workspaceFileApi,
  openFileRequest,
  fileNavigationScope,
  onCommitFileOpenRequest,
  onCancelFileOpenRequest,
  workspaceTargetError,
  review,
  planContent,
  embeddedBrowserLabel = 'workspace-browser',
  embeddedBrowserOpenRequest,
  workspaceBrowserDocument,
  externalFileDock,
  onEmbeddedBrowserUrlChange,
  codeCommentCount = 0,
  canOpenReview,
  reviewViewOptions,
  onAddCodeComment,
  onSelectFileWorkspaceTarget,
  onSelectReview,
  onSelectTerminal,
  onSelectBrowser,
  onSelectFiles,
  onSelectChat,
  onSelectTab,
  onCloseTab,
  onRefreshReview,
  getChatInitialInput,
  shouldAutoSubmitChat,
  onChatInitialInputSubmitted,
}: RightWorkspacePanelProps) {
  const { t } = useTranslation('common')
  const standaloneEditorNavigation = useWorkspaceFileEditorGuard(
    JSON.stringify([
      fileNavigationScope,
      currentRuntimeTask?.deviceId,
      currentRuntimeTask?.taskId,
      fileWorkspaceTarget?.deviceId,
      fileWorkspaceTarget?.path,
      fileWorkspaceTarget?.source,
    ]),
    fileWorkspaceTarget?.deviceId
  )
  const editorNavigation = fileEditorNavigation ?? standaloneEditorNavigation
  const navigateStandaloneEditor = useCallback(
    (action: () => void) => {
      // The workbench handlers use the same registered guard at their navigation boundary.
      if (fileEditorNavigation) action()
      else standaloneEditorNavigation.request(action)
    },
    [fileEditorNavigation, standaloneEditorNavigation]
  )

  const viewPanel = usePageSurfaceTransition<HTMLDivElement>(activeView)
  const attachExternalFile = useCallback((node: HTMLDivElement | null) => {
    externalFileDock?.attach(node)
  }, [externalFileDock])
  // A preview may add a title tab without starting a native browser or a file tree.
  const workspaceTabs = canBrowseFiles ? openTabs : openTabs.filter(tab => tab !== 'files')
  const visibleTabs = externalFileDock && !workspaceTabs.includes(externalFileDock.view)
    ? [...workspaceTabs, externalFileDock.view]
    : workspaceTabs
  const showTabs = visibleTabs.length > 0
  const renderTabsInTitlebar = isGatewayRuntime() && visible && showTabs
  const browserOpen = visibleTabs.includes('browser')
  const [browserFaviconUrl, setBrowserFaviconUrl] = useState<string | null>(null)
  const [browserTitle, setBrowserTitle] = useState<string | null>(null)
  const browserDock = externalFileDock?.view === 'browser' ? externalFileDock : null
  const visibleBrowserFaviconUrl = browserOpen && !workspaceBrowserDocument && !browserDock ? browserFaviconUrl : null
  const visibleBrowserTitle = browserOpen ? (browserDock?.title ?? workspaceBrowserDocument?.title ?? browserTitle) : null

  const openBrowserTab = useCallback(() => {
    setBrowserFaviconUrl(null)
    setBrowserTitle(null)
    navigateStandaloneEditor(onSelectBrowser)
  }, [onSelectBrowser, navigateStandaloneEditor])

  const [drafts, setDrafts] = useState(() => new Map<string, string>())
  const [pendingClose, setPendingClose] = useState<RightWorkspaceChatTab | null>(null)
  const updateDraft = useCallback((tab: string, preview: string | undefined) => {
    setDrafts(previous => {
      if (previous.get(tab) === preview) return previous
      const next = new Map(previous)
      if (preview === undefined) next.delete(tab)
      else next.set(tab, preview)
      return next
    })
  }, [])

  const closeTab = (tab: RightWorkspacePanelTab) => {
    if (isRightWorkspaceChatTab(tab) && drafts.has(tab)) {
      setPendingClose(tab)
      return
    }
    const close = () => {
      if (tab === 'browser') {
        setBrowserFaviconUrl(null)
        setBrowserTitle(null)
      }
      onCloseTab(tab)
    }
    if (tab === 'files') navigateStandaloneEditor(close)
    else close()
  }

  const getTabSelectHandler =
    (tab: RightWorkspacePanelTab): (() => void) =>
    () => {
      if (tab === 'files') onSelectTab(tab)
      else navigateStandaloneEditor(() => onSelectTab(tab))
    }

  // Local Mac shortcuts are available only while this panel is active.
  // Explicit application bindings take precedence over panel defaults.
  const configuredBindings = useConfiguredKeybindings()
  const shortcutsEnabled = visible && getKeyboardPlatform() === 'mac'
  const newTabOptions = useMemo<WorkspaceAddMenuItem[]>(() => {
    const assignedKeys = Object.values(configuredBindings)
    const shortcut = (key: string) =>
      shortcutsEnabled && !assignedKeys.includes(key) ? key : undefined
    return [
      {
        id: 'review',
        testId: 'right-workspace-review-option',
        icon: FileDiff,
        label: t('workbench.workspace_tab_review', '审查'),
        shortcut: canOpenReview ? shortcut('Alt+Command+R') : undefined,
        disabled: !canOpenReview,
        onSelect: () => navigateStandaloneEditor(onSelectReview),
      },
      {
        id: 'terminal',
        testId: 'right-workspace-terminal-option',
        icon: SquareTerminal,
        label: t('workbench.terminal', '终端'),
        onSelect: () => navigateStandaloneEditor(onSelectTerminal),
      },
      ...(canOpenBrowser && !browserOpen
        ? [
            {
              id: 'browser' as const,
              testId: 'right-workspace-browser-option',
              icon: Globe2,
              label: t('workbench.browser'),
              shortcut: shortcut('Command+T'),
              onSelect: openBrowserTab,
            },
          ]
        : []),
      {
        id: 'chat',
        testId: 'right-workspace-chat-option',
        icon: MessageCircle,
        label: t('workbench.workspace_tab_chat', '临时聊天'),
        shortcut: shortcut('Alt+Command+S'),
        onSelect: () => navigateStandaloneEditor(onSelectChat),
      },
      ...(canBrowseFiles
        ? [
            {
              id: 'files' as const,
              testId: 'right-workspace-file-option',
              icon: File,
              label: t('workbench.workspace_tab_files', '文件'),
              shortcut: shortcut('Alt+Command+F'),
              onSelect: onSelectFiles,
            },
          ]
        : []),
    ]
  }, [
    browserOpen,
    canBrowseFiles,
    canOpenBrowser,
    canOpenReview,
    configuredBindings,
    navigateStandaloneEditor,
    onSelectChat,
    onSelectFiles,
    onSelectReview,
    onSelectTerminal,
    openBrowserTab,
    shortcutsEnabled,
    t,
  ])

  useEffect(() => {
    if (!shortcutsEnabled) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.metaKey || event.defaultPrevented || isImeComposingEvent(event)) return
      const key = keybindingFromKeyboardEvent(event)
      const item = newTabOptions.find(option => !option.disabled && option.shortcut === key)
      if (!item || isEditableShortcutTarget(event.target) || hasOpenShortcutModal()) return
      event.preventDefault()
      void item.onSelect()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [newTabOptions, shortcutsEnabled])

  const tabBar = showTabs ? (
    <header
      data-testid="right-workspace-tabbar"
      role="tablist"
      className={cn(
        'relative z-chrome flex shrink-0 items-center gap-1.5 pointer-events-auto',
        renderTabsInTitlebar
          ? 'h-[38px] w-full bg-transparent pl-4 pr-2'
          : cn(
              'h-10 border-b border-border px-3',
              showWorkbenchBackground ? 'bg-transparent' : 'bg-background'
            )
      )}
    >
      {visibleTabs.map(tab => (
        <RightWorkspaceTitleTab
          key={tab}
          tab={tab}
          active={activeView === tab}
          label={drafts.get(tab) || getRightWorkspaceTabLabel(tab, t, visibleBrowserTitle)}
          icon={getRightWorkspaceTabIcon(tab)}
          iconSrc={tab === 'browser' ? visibleBrowserFaviconUrl : null}
          onSelect={getTabSelectHandler(tab)}
          onClose={() => closeTab(tab)}
        />
      ))}
      <div className="relative">
        {visible ? (
          <WorkspaceAddMenu
            ariaLabel={t('workbench.workspace_tab_new', '打开新标签页')}
            buttonTestId="right-workspace-new-tab-button"
            menuTestId="right-workspace-new-tab-menu"
            items={newTabOptions}
            buttonClassName="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-muted hover:text-text-primary pointer-events-auto"
          />
        ) : (
          <button
            type="button"
            data-testid="right-workspace-new-tab-button"
            disabled
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary opacity-50"
            aria-label={t('workbench.workspace_tab_new', '打开新标签页')}
          >
            <Plus className="h-4 w-4" />
          </button>
        )}
      </div>
      {renderTabsInTitlebar ? (
        <div
          data-testid="right-workspace-titlebar-drag-region"
          className="min-w-0 flex-1 self-stretch"
        >
          <MacOSTitleBarDragRegion className="h-full w-full" />
        </div>
      ) : null}
    </header>
  ) : null
  const chatTabs = openTabs.filter(isRightWorkspaceChatTab)

  return (
    <section
      data-testid="right-workspace-panel"
      className={cn(
        'relative flex h-full w-full min-w-0 flex-1 basis-0 flex-col opacity-100 transition-[opacity,transform] duration-300 ease-out',
        showWorkbenchBackground ? 'bg-transparent' : 'bg-background'
      )}
    >
      {pendingClose && visible && chatTabs.includes(pendingClose) && (
        <ModalDialog
          title={t('workbench.temporary_chat_close_title')}
          testId="temporary-chat-confirm-close"
          closeLabel={t('workbench.cancel')}
          onClose={() => setPendingClose(null)}
        >
          <p className="text-sm text-text-secondary">{t('workbench.temporary_chat_close_description')}</p>
          {drafts.get(pendingClose) && (
            <p className="mt-2 truncate rounded-lg bg-muted px-3 py-2 text-sm text-text-primary">
              {drafts.get(pendingClose)}
            </p>
          )}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" data-testid="temporary-chat-keep-draft"
              onClick={() => setPendingClose(null)}>
              {t('workbench.temporary_chat_keep_draft')}
            </Button>
            <Button type="button" variant="destructive" data-testid="temporary-chat-discard-draft"
              onClick={() => {
                setPendingClose(null)
                onCloseTab(pendingClose)
              }}>
              {t('workbench.temporary_chat_discard_draft')}
            </Button>
          </div>
        </ModalDialog>
      )}
      {renderTabsInTitlebar ? <TitlebarRightPanelPortal>{tabBar}</TitlebarRightPanelPortal> : null}
      {renderTabsInTitlebar ? null : tabBar}
      <div ref={viewPanel} className="flex min-h-0 flex-1">
        {visible && externalFileDock && activeView === externalFileDock.view ? (
          <div ref={attachExternalFile} data-testid="workspace-external-file" className="flex min-h-0 min-w-0 flex-1 flex-col" />
        ) : !isRightWorkspaceChatTab(activeView) && activeView === 'launcher' ? (
          <RightWorkspaceLauncher items={newTabOptions} />
        ) : !isRightWorkspaceChatTab(activeView) && activeView === 'review' ? (
          <Suspense fallback={<div className="min-h-0 flex-1" />}>
            <FileChangesReviewPanel
              loading={review.loading}
              diff={review.diff}
              diffTruncated={review.diffTruncated}
              error={review.error}
              reviewTitle={review.reviewTitle}
              defaultFileTreeVisible={review.defaultFileTreeVisible}
              branchName={review.branchName}
              targetBranchName={review.targetBranchName}
              focusFilePath={review.focusFilePath}
              viewOptions={reviewViewOptions}
              onRefresh={onRefreshReview}
            />
          </Suspense>
        ) : !isRightWorkspaceChatTab(activeView) && activeView === 'terminal' ? (
          <WorkspacePanelCards
            showWorkbenchBackground={showWorkbenchBackground}
            currentProject={currentProject}
            devices={devices}
            workspaceTarget={workspaceTarget}
            defaultOpenTool="terminal"
            hideTerminalChrome
            panelActive={
              visible && (workspaceTarget?.source !== 'runtime' || Boolean(currentRuntimeTask))
            }
            preferLocalTerminal={preferLocalTerminal}
            terminalContextTitle={terminalContextTitle}
            workspaceSessionApi={workspaceSessionApi}
          />
        ) : !isRightWorkspaceChatTab(activeView) && activeView === 'plan' ? (
          <PlanWorkspacePanel content={planContent ?? ''} />
        ) : !isRightWorkspaceChatTab(activeView) && workspaceTargetError ? (
          <section
            data-testid="workspace-target-error"
            hidden={activeView !== 'files'}
            className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-red-500"
          >
            {workspaceTargetError}
          </section>
        ) : (
          !isRightWorkspaceChatTab(activeView) &&
          canBrowseFiles &&
          activeView === 'files' && (
            <Suspense fallback={<div className="min-h-0 flex-1" />}>
              <FileWorkspacePanel
                registerEditorGuard={editorNavigation.register}
                commentController={fileCommentController}
                key={
                  fileWorkspaceTarget
                    ? `${fileNavigationScope ?? ''}:${fileWorkspaceTarget.deviceId}:${fileWorkspaceTarget.path}`
                    : `empty:${fileNavigationScope ?? ''}`
                }
                target={fileWorkspaceTarget}
                workspaceTargets={fileWorkspaceTargets}
                workspaceFileApi={workspaceFileApi}
                openFileRequest={openFileRequest}
                onCommitFileOpenRequest={onCommitFileOpenRequest}
                onCancelFileOpenRequest={onCancelFileOpenRequest}
                onAddCodeComment={onAddCodeComment}
                onSelectWorkspaceTarget={onSelectFileWorkspaceTarget}
              />
            </Suspense>
          )
        )}
        {chatTabs.map(tab => (
          <div
            key={tab}
            className={cn('min-h-0 flex-1 flex-col', activeView === tab ? 'flex' : 'hidden')}
          >
            <TemporaryChatPanel
              currentProject={currentProject}
              source={currentRuntimeTask}
              instanceId={tab}
              onDraftChange={updateDraft}
              initialInput={getChatInitialInput?.(tab)}
              autoSubmitInitialInput={shouldAutoSubmitChat?.(tab)}
              onInitialInputSubmitted={() => onChatInitialInputSubmitted?.(tab)}
              testId={
                activeView === tab
                  ? 'right-workspace-chat-panel'
                  : `right-workspace-chat-panel-${getRightWorkspaceChatTabSuffix(tab)}`
              }
            />
          </div>
        ))}
        {browserOpen && !browserDock && workspaceBrowserDocument && activeView === 'browser' && visible && (
          <WorkspaceBrowserDocument
            document={workspaceBrowserDocument}
            onAgent={onBrowserAgent}
            onBrowse={canOpenBrowser ? openBrowserTab : undefined}
          />
        )}
        {openTabs.includes('browser') && canOpenBrowser && (
          <Suspense fallback={activeView === 'browser' && !workspaceBrowserDocument && !browserDock ? <div className="min-h-0 flex-1" /> : null}>
            <WorkspaceBrowserPanel
              nativeLocal={nativeLocalBrowser}
              onAgent={onBrowserAgent}
              active={visible && activeView === 'browser' && !workspaceBrowserDocument && !browserDock}
              label={embeddedBrowserLabel}
              openRequest={workspaceBrowserDocument ? null : embeddedBrowserOpenRequest}
              onUrlChange={onEmbeddedBrowserUrlChange}
              codeCommentCount={codeCommentCount}
              onAddCodeComment={onAddCodeComment}
              onFaviconChange={setBrowserFaviconUrl}
              onTitleChange={setBrowserTitle}
            />
          </Suspense>
        )}
      </div>
    </section>
  )
})

function RightWorkspaceTitleTab({
  tab,
  active,
  label,
  icon: Icon,
  iconSrc,
  onSelect,
  onClose,
}: {
  tab: RightWorkspacePanelTab
  active: boolean
  label: string
  icon: LucideIcon
  iconSrc?: string | null
  onSelect: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('common')
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key !== 'Enter' && event.key !== ' ') {
      return
    }
    event.preventDefault()
    onSelect()
  }

  return (
    <div
      data-testid={getRightWorkspaceTabTestId(tab)}
      title={isRightWorkspaceChatTab(tab) ? label : undefined}
      role="tab"
      aria-selected={active}
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={handleKeyDown}
      className={cn(
        'group/tab relative flex h-8 min-w-0 max-w-[200px] cursor-pointer items-stretch rounded-md text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 pointer-events-auto',
        active
          ? 'bg-muted text-text-primary'
          : 'text-text-secondary hover:bg-muted hover:text-text-primary'
      )}
    >
      <button
        type="button"
        onClick={event => {
          event.stopPropagation()
          onSelect()
        }}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 pl-2 pr-7 text-left"
      >
        <RightWorkspaceTabIcon
          icon={Icon}
          iconSrc={iconSrc}
          testId={getRightWorkspaceTabTestId(tab)}
        />
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </button>
      <span className="pointer-events-auto absolute right-1 top-1/2 z-critical flex -translate-y-1/2 items-center opacity-0 transition-opacity group-hover/tab:opacity-100 hover:opacity-100 focus-within:opacity-100">
        <button
          type="button"
          data-testid={`${getRightWorkspaceTabTestId(tab)}-close-button`}
          onClick={event => {
            event.stopPropagation()
            onClose()
          }}
          className="flex h-[18px] w-[18px] items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-black/70 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          aria-label={isRightWorkspaceChatTab(tab)
            ? t('workbench.temporary_chat_close_tab', { label })
            : t('workbench.close_right_workspace_panel')}
        >
          <X className="h-3 w-3" />
        </button>
      </span>
    </div>
  )
}

function RightWorkspaceTabIcon({
  icon: Icon,
  iconSrc,
  testId,
}: {
  icon: typeof File
  iconSrc?: string | null
  testId: string
}) {
  const [failedIconSrc, setFailedIconSrc] = useState<string | null>(null)
  const imageFailed = Boolean(iconSrc && failedIconSrc === iconSrc)

  if (iconSrc && !imageFailed) {
    return (
      <img
        data-testid={`${testId}-favicon`}
        src={iconSrc}
        alt=""
        className="h-4 w-4 shrink-0 rounded-[3px] object-contain"
        onError={() => setFailedIconSrc(iconSrc)}
      />
    )
  }

  return (
    <Icon data-testid={`${testId}-icon`} className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
  )
}

function PlanWorkspacePanel({ content }: { content: string }) {
  const { t } = useTranslation('common')

  return (
    <section
      data-testid="workspace-plan-panel"
      className="min-h-0 flex-1 overflow-y-auto bg-background px-8 py-6 [scrollbar-gutter:stable]"
    >
      <div className="mx-auto max-w-4xl text-base leading-7 text-text-primary">
        {content.trim() ? (
          <AssistantMarkdown content={content} />
        ) : (
          <div className="text-sm text-text-muted">
            {t('workbench.workspace_plan_empty', '暂无计划内容')}
          </div>
        )}
      </div>
    </section>
  )
}

function RightWorkspaceLauncher({ items }: { items: WorkspaceAddMenuItem[] }) {
  return (
    <div
      data-testid="right-workspace-launcher"
      className="flex min-h-0 flex-1 items-center justify-center px-8"
    >
      <div className="flex w-full max-w-xl flex-col gap-1.5">
        {items.map(item => (
          <button
            key={item.id}
            type="button"
            data-testid={item.testId}
            onClick={() => void item.onSelect()}
            disabled={item.disabled}
            className="flex h-11 w-full items-center gap-2 rounded-xl bg-surface px-3 text-left text-sm font-light leading-[18px] text-text-primary transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            <item.icon className="h-4 w-4 shrink-0 text-text-secondary" />
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.shortcut && (
              <KeyboardShortcut
                value={item.shortcut}
                className="h-auto rounded-lg bg-background/80 px-1.5 py-0.5 text-xs font-light leading-4 text-text-muted shadow-[inset_0_0_0_1px_rgba(0,0,0,0.04)]"
              />
            )}
          </button>
        ))}
      </div>
    </div>
  )
}

function getRightWorkspaceTabLabel(
  tab: RightWorkspacePanelTab,
  t: ReturnType<typeof useTranslation>['t'],
  browserTitle?: string | null
) {
  if (tab === 'review') return t('workbench.workspace_tab_review', '审查')
  if (tab === 'terminal') return t('workbench.terminal', '终端')
  if (tab === 'browser') return browserTitle || t('workbench.browser_new_tab', '新选项卡')
  if (isRightWorkspaceChatTab(tab)) return t('workbench.workspace_tab_chat', '临时聊天')
  if (tab === 'plan') return t('workbench.workspace_tab_plan', '计划')
  return t('workbench.workspace_tab_files', '文件')
}

function getRightWorkspaceTabTestId(tab: RightWorkspacePanelTab) {
  if (tab === 'terminal') return 'right-workspace-terminal-tab'
  if (tab === 'files') return 'right-workspace-file-tab'
  if (isRightWorkspaceChatTab(tab)) {
    return `right-workspace-chat-tab-${getRightWorkspaceChatTabSuffix(tab)}`
  }
  return `right-workspace-${tab}-tab`
}

function getRightWorkspaceTabIcon(tab: RightWorkspacePanelTab) {
  if (tab === 'review') return FileDiff
  if (tab === 'terminal') return SquareTerminal
  if (tab === 'browser') return Globe2
  if (isRightWorkspaceChatTab(tab)) return MessageCircle
  if (tab === 'plan') return ListChecks
  return File
}
