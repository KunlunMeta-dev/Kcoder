import { registerWorkspaceBrowserLinks } from '@/lib/workspace-browser-links'
import type { EnvironmentDiffMode } from '@/api/environment'
import type { AssistantPlanOpenRequest } from '@/components/chat/AssistantPlanCard'
import { exceedsHtmlPreviewBudget, isHtmlFilePath } from '@/components/chat/assistantMarkdownLinks'
import { subscribeDesktopFileAction } from '@/kcoder/desktopFileActions'
import { releaseExternalFileDock } from '@/host/externalFileDock'
import { captureAccountContextRevision, listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { isAbortError } from '@/lib/async-errors'
import {
  DEFAULT_EMBEDDED_BROWSER_LABEL,
  listenEmbeddedBrowserOpenRequests,
} from '@/lib/embedded-browser'
import { KCODER_STUDIO_OPEN_TERMINAL_EVENT } from '@/lib/keybindings'
import { getLocalPathKind } from '@/lib/local-terminal'
import { subagentArtifactKindFromPath } from '@/lib/subagent-artifact'
import { normalizeAbsoluteWorkspacePath, relativeWorkspaceFilePath, resolveWorkspaceFilePath } from '@/lib/workspace-file-path'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { workspaceMediaReader } from '@/lib/workspace-html-media'
import { readWorkspaceHtmlPreview } from '@/lib/workspace-html-preview'
import { workspacePreviewError } from '@/lib/workspace-preview-error'
import {
  createLocalAttachmentWorkspaceTarget,
  createLocalFileWorkspaceTarget,
} from '@/lib/workspace-target'
import type { RuntimeGoal } from '@/types/api'
import type { WorkspaceFileOpenOptions, WorkspaceTarget } from '@/types/workspace-files'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  EMPTY_DESKTOP_REVIEW_STATE,
  formatEnvironmentReviewErrorMessage,
  type DesktopReviewMetadata,
  type DesktopReviewState,
} from '../desktopWorkbenchPaneTypes'
import {
  type RightWorkspaceChatTab,
  type RightWorkspacePanelTab,
} from '../workspace-panels/RightWorkspacePanel'
import type { WorkspaceBrowserDocumentState } from '../workspace-panels/WorkspaceBrowserDocument'

import type { usePaneWorkspaceResources } from './usePaneWorkspaceResources'

export function usePanePanelActions(context: ReturnType<typeof usePaneWorkspaceResources>) {
  const {
    onTerminalPanePinChange,
    paneActive,
    workbenchMainRef,
    loadTurnFileChangesDiff,
    t,
    tChat,
    currentRuntimeTask,
    paneKey,
    paneSession,
    setSubagentArtifact,
    workspaceTarget,
    activeDeviceId,
    environmentInfo,
    loadEnvironmentDiff,
    devices,
    externalFileDock,
    rightPanelOpen,
    setRightPanelOpen,
    rightPanelView,
    setRightPanelView,
    setRightPanelTabs,
    setEmbeddedBrowserUrl,
    setMigratedEmbeddedBrowserLabel,
    temporaryChatTabSequenceRef,
    setEmbeddedBrowserOpenRequest,
    setConversationSelectionInsertion,
    projectChatWithModelSelectorSignal,
    temporaryChatInitialInputsRef,
    temporaryChatAutoSubmitTabsRef,
    setSelectedAssistantPlan,
    setBottomPanelOpenByKey,
    setOpenFileRequest,
    beginFileOpenRequest,
    fileNavigationScope,
    workspaceFileApi,
    setSelectedFileWorkspaceTargetKey,
    hasPreviousTurnReview,
    setHasPreviousTurnReview,
    reviewState,
    setReviewState,
    embeddedBrowserLabel,
    canOpenRuntimeBrowser,
    effectiveWorkspaceTarget,
    canBrowseFiles,
    effectiveRightPanelTabs: availableRightPanelTabs,
    setCurrentBottomPanelOpen,
    reviewRequestSequenceRef,
    previousTurnReviewRef,
    paneMessagesRef,
    paneIsBusy,
    latestPreviousTurnSubtaskId,
    openRightPanelTab,
    fileEditorNavigation,
  } = context
  const [browserDocument, setBrowserDocument] = useState<{
    scope: string
    targetId?: string
    document: WorkspaceBrowserDocumentState
  } | null>(null)
  const workspaceBrowserDocument = browserDocument?.scope === fileNavigationScope
    ? browserDocument?.document ?? null
    : null
  const effectiveRightPanelTabs = useMemo<RightWorkspacePanelTab[]>(() =>
    workspaceBrowserDocument && !availableRightPanelTabs.includes('browser')
      ? [...availableRightPanelTabs, 'browser']
      : availableRightPanelTabs, [availableRightPanelTabs, workspaceBrowserDocument])
  useLayoutEffect(() => {
    setBrowserDocument(current => current?.scope === fileNavigationScope ? current : null)
  }, [fileNavigationScope])
  useEffect(() => listenAccountContextChanges(targetId => {
    setBrowserDocument(current => current?.targetId === targetId ? null : current)
  }), [])
  const openBrowserWith = useCallback((prepare: () => boolean | void) => {
    openRightPanelTab('browser', prepare)
  }, [openRightPanelTab])

  const selectRightPanelTab = useCallback(
    (tab: RightWorkspacePanelTab) => {
      if (tab === externalFileDock?.view) return
      const select = () => {
        releaseExternalFileDock(externalFileDock)
        setRightPanelOpen(true)
        setRightPanelView(tab)
      }
      if (tab === 'files') select()
      else fileEditorNavigation.request(select)
    },
    [setRightPanelOpen, setRightPanelView, fileEditorNavigation, externalFileDock]
  )

  const openTemporaryChatTab = useCallback(
    (initialInput?: string, options?: { submit?: boolean }) => {
      temporaryChatTabSequenceRef.current += 1
      const tab: RightWorkspaceChatTab = `chat:${Date.now()}-${temporaryChatTabSequenceRef.current}`
      if (initialInput) {
        temporaryChatInitialInputsRef.current.set(tab, initialInput)
        if (options?.submit) temporaryChatAutoSubmitTabsRef.current.add(tab)
      }
      openRightPanelTab(tab)
    },
    [
      openRightPanelTab,
      temporaryChatAutoSubmitTabsRef,
      temporaryChatInitialInputsRef,
      temporaryChatTabSequenceRef,
    ]
  )

  useLayoutEffect(
    () =>
      paneActive
        ? subscribeDesktopFileAction('new-temporary-chat', () => openTemporaryChatTab())
        : undefined,
    [openTemporaryChatTab, paneActive]
  )

  const insertionScopeKey = JSON.stringify([paneKey, projectChatWithModelSelectorSignal.scopeKey])
  const addSelectionToConversation = useCallback(
    (selectedText: string, reviewReference?: string) => {
      const accountCurrent = captureAccountContextRevision()
      const targetId = currentRuntimeTask?.deviceId ?? activeDeviceId
      setConversationSelectionInsertion(current => ({
        id: (current?.id ?? 0) + 1,
        text: selectedText,
        reviewReference,
        scopeKey: insertionScopeKey,
        isCurrent: () => !targetId || accountCurrent(targetId),
      }))
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          workbenchMainRef.current
            ?.querySelector<HTMLElement>(
              '[data-testid="desktop-floating-composer-card"] [data-testid="chat-message-input"]'
            )
            ?.focus()
        })
      })
    },
    [
      activeDeviceId,
      currentRuntimeTask?.deviceId,
      insertionScopeKey,
      setConversationSelectionInsertion,
      workbenchMainRef,
    ]
  )

  const askSelectionInSidebar = useCallback(
    (selectedText: string) => openTemporaryChatTab(selectedText),
    [openTemporaryChatTab]
  )

  useLayoutEffect(() => {
    if (!paneActive || !context.workbenchVisible || !context.nativeLocalBrowser) return
    return registerWorkspaceBrowserLinks(url => openBrowserWith(() => {
      setBrowserDocument(null)
      setEmbeddedBrowserOpenRequest(previous => ({
        id: (previous?.id ?? 0) + 1, label: embeddedBrowserLabel, url,
      }))
    }))
  }, [paneActive, context.workbenchVisible, context.nativeLocalBrowser, openBrowserWith,
    setEmbeddedBrowserOpenRequest, embeddedBrowserLabel])

  const embeddedBrowserListenerStateRef = useRef({
    embeddedBrowserLabel,
    openBrowserWith,
  })

  useEffect(() => {
    embeddedBrowserListenerStateRef.current = {
      embeddedBrowserLabel,
      openBrowserWith,
    }
  }, [embeddedBrowserLabel, openBrowserWith])

  useEffect(() => {
    if (!paneActive) return
    const listener = listenEmbeddedBrowserOpenRequests(request => {
      const current = embeddedBrowserListenerStateRef.current
      if (request.label && request.label !== current.embeddedBrowserLabel) {
        if (request.label !== DEFAULT_EMBEDDED_BROWSER_LABEL) return
      }
      current.openBrowserWith(() => {
        if (request.label === DEFAULT_EMBEDDED_BROWSER_LABEL && request.label !== current.embeddedBrowserLabel)
          setMigratedEmbeddedBrowserLabel(request.label)
        setBrowserDocument(null)
        setEmbeddedBrowserOpenRequest(previous => ({
          ...request,
          id: (previous?.id ?? 0) + 1,
        }))
      })
    })

    return () => {
      void listener?.then(unlisten => unlisten())
    }
  }, [paneActive, setEmbeddedBrowserOpenRequest, setMigratedEmbeddedBrowserLabel])

  const openAssistantPlan = useCallback(
    (request: AssistantPlanOpenRequest) => {
      setSelectedAssistantPlan({
        blockId: request.blockId,
        subtaskId: request.subtaskId,
        fallbackContent: request.content,
      })
      openRightPanelTab('plan')
    },
    [openRightPanelTab, setSelectedAssistantPlan]
  )

  const clearReview = useCallback(() => {
    reviewRequestSequenceRef.current += 1
    setReviewState(EMPTY_DESKTOP_REVIEW_STATE)
  }, [reviewRequestSequenceRef, setReviewState])
  const retireReview = useCallback(() => {
    clearReview()
    setRightPanelTabs(tabs => tabs.includes('review') ? tabs.filter(tab => tab !== 'review') : tabs)
    setRightPanelView(view => view === 'review' ? 'launcher' : view)
  }, [clearReview, setRightPanelTabs, setRightPanelView])
  const reviewDeviceId = workspaceTarget?.deviceId ?? currentRuntimeTask?.deviceId ?? activeDeviceId
  const reviewOwner = useMemo(() => ({ paneKey, deviceId: reviewDeviceId, path: workspaceTarget?.path }),
    [paneKey, reviewDeviceId, workspaceTarget?.path])
  const currentReviewOwner = useRef<object | null>(reviewOwner)
  useLayoutEffect(() => {
    currentReviewOwner.current = reviewOwner
    const reset = () => {
      retireReview()
      previousTurnReviewRef.current = null
      setHasPreviousTurnReview(false)
    }
    reset()
    const stop = listenAccountContextChanges(deviceId => {
      if (deviceId === reviewDeviceId) reset()
    })
    return () => {
      currentReviewOwner.current = null
      reviewRequestSequenceRef.current += 1
      stop()
    }
  }, [reviewOwner, reviewDeviceId, retireReview, previousTurnReviewRef, reviewRequestSequenceRef, setHasPreviousTurnReview])

  const closeRightPanelTab = useCallback(
    (tab: RightWorkspacePanelTab) => {
      if (externalFileDock?.view === tab) {
        releaseExternalFileDock(externalFileDock)
        return
      }
      const close = () => {
        if (tab === 'review') clearReview()
        if (tab.startsWith('chat:')) {
          temporaryChatInitialInputsRef.current.delete(tab as RightWorkspaceChatTab)
          temporaryChatAutoSubmitTabsRef.current.delete(tab as RightWorkspaceChatTab)
        }
        if (tab === 'files') {
          setOpenFileRequest(null)
        }
        if (tab === 'browser') {
          setEmbeddedBrowserUrl(null)
          setBrowserDocument(null)
        }
        setRightPanelTabs(current => {
          const currentTabs = current.includes(tab) ? current : [...current, tab]
          const next = currentTabs.filter(openTab => openTab !== tab)
          if (next.length === 0) {
            setRightPanelOpen(false)
            setRightPanelView('launcher')
            return next
          }
          if (rightPanelView === tab) {
            setRightPanelView(next[next.length - 1])
          }
          return next
        })
      }
      if (tab === 'files') fileEditorNavigation.request(close)
      else close()
    },
    [
      rightPanelView,
      externalFileDock,
      clearReview,
      fileEditorNavigation,
      setEmbeddedBrowserUrl,
      setOpenFileRequest,
      setRightPanelOpen,
      setRightPanelTabs,
      setRightPanelView,
      temporaryChatAutoSubmitTabsRef,
      temporaryChatInitialInputsRef,
    ]
  )

  const openReviewFromDiffLoader = useCallback(
    async function readReview(
      loadDiff: () => Promise<{ diff: string; truncated: boolean }>,
      metadata: DesktopReviewMetadata = {}
    ): Promise<void> {
      if (currentReviewOwner.current !== reviewOwner) return
      const accountCurrent = captureAccountContextRevision()
      const requestId = ++reviewRequestSequenceRef.current
      const isCurrent = () => currentReviewOwner.current === reviewOwner &&
        reviewRequestSequenceRef.current === requestId && (!reviewDeviceId || accountCurrent(reviewDeviceId))
      const source = metadata.reviewMode === 'previous-turn' && metadata.sourceSubtaskId
        ? paneMessagesRef.current.find(row => row.subtaskId === metadata.sourceSubtaskId && row.fileChanges)
        : undefined
      const number = source?.turnId?.match(/^turn-(\d+)$/)?.[1]
      const stamp = source?.createdAt && Date.parse(source.createdAt)
      const reviewTitle = number
        ? tChat('file_changes.numbered_turn', { number })
        : stamp && Number.isFinite(stamp)
          ? tChat('file_changes.timed_turn', { time: new Date(stamp).toLocaleString() })
          : metadata.reviewTitle
      const pending: DesktopReviewState = {
        ...metadata, reviewTitle, loading: true, diff: '',
        reloadDiff: async () => {
          if (isCurrent()) await readReview(loadDiff, { ...metadata, reviewTitle })
        },
      }
      openRightPanelTab('review')
      setReviewState(pending)
      try {
        const { diff, truncated } = await loadDiff()
        if (isCurrent()) setReviewState({ ...pending, loading: false, diff, diffTruncated: truncated })
      } catch (error) {
        if (!isCurrent()) return
        if (isAbortError(error)) { retireReview(); return }
        setReviewState({ ...pending, loading: false, error: formatEnvironmentReviewErrorMessage({
          error,
          fallbackMessage: t('workbench.environment_review_failed'),
          deviceUnavailableMessage: t('workbench.environment_review_device_unavailable'),
        }) })
      }
    },
    [openRightPanelTab, reviewOwner, reviewDeviceId, reviewRequestSequenceRef, retireReview, setReviewState, t, tChat, paneMessagesRef]
  )

  const openEnvironmentChangesReview = useCallback(
    async (mode: EnvironmentDiffMode = 'branch') => {
      await openReviewFromDiffLoader(
        async () => {
          if (!loadEnvironmentDiff || !workspaceTarget) {
            throw new Error(t('workbench.environment_review_unavailable'))
          }
          return { diff: await loadEnvironmentDiff(workspaceTarget, mode), truncated: false }
        },
        {
          reviewTitle: tChat(`file_changes.${mode}_label`),
          reviewMode: mode,
          branchName: environmentInfo.branchName,
        }
      )
    },
    [
      environmentInfo.branchName,
      loadEnvironmentDiff,
      openReviewFromDiffLoader,
      t,
      tChat,
      workspaceTarget,
    ]
  )

  const openDefaultEnvironmentChangesReview = useCallback(() => {
    void openEnvironmentChangesReview()
  }, [openEnvironmentChangesReview])

  const selectReviewView = useCallback(() => {
    if (reviewState.diff || reviewState.loading) {
      openRightPanelTab('review')
      return
    }

    void openEnvironmentChangesReview()
  }, [openEnvironmentChangesReview, openRightPanelTab, reviewState.diff, reviewState.loading])

  const selectFilesView = useCallback(() => {
    if (!canBrowseFiles) return
    openRightPanelTab('files')
  }, [canBrowseFiles, openRightPanelTab])

  const selectFileWorkspaceTarget = useCallback(
    (target: WorkspaceTarget) => {
      setSelectedFileWorkspaceTargetKey(`${target.deviceId}:${target.path}`)
      setOpenFileRequest(null)
    },
    [setOpenFileRequest, setSelectedFileWorkspaceTargetKey]
  )

  const selectBrowserView = useCallback(() => {
    if (!canOpenRuntimeBrowser) return
    openBrowserWith(() => setBrowserDocument(null))
  }, [canOpenRuntimeBrowser, openBrowserWith])

  const selectTerminalView = useCallback(() => {
    openRightPanelTab('terminal')
  }, [openRightPanelTab])

  const selectChatView = useCallback(() => {
    openTemporaryChatTab()
  }, [openTemporaryChatTab])

  const selectPlanView = useCallback(() => {
    openRightPanelTab('plan')
  }, [openRightPanelTab])

  const openHtmlContentFromMessage = useCallback((title: string, html: string) => {
    const token = beginFileOpenRequest()
    const targetId = currentRuntimeTask?.deviceId ?? effectiveWorkspaceTarget?.deviceId
    openBrowserWith(() => {
      if (!token.isCurrent(targetId)) return false
      setBrowserDocument({
        scope: fileNavigationScope,
        targetId,
        document: exceedsHtmlPreviewBudget(html)
          ? { title, status: 'error', message: t('workbench.browser_html_preview_too_large') }
          : { title, status: 'ready', content: html },
      })
    })
  }, [beginFileOpenRequest, currentRuntimeTask?.deviceId, effectiveWorkspaceTarget?.deviceId,
    fileNavigationScope, openBrowserWith, t])

  const readSubagentArtifact = paneSession.readSubagentArtifact
  const openWorkspaceFileFromMessage = useCallback(
    async (path: string, options?: WorkspaceFileOpenOptions) => {
      const trimmedPath = path.trim()
      if (!trimmedPath) return
      const owner = options?.generatedIn
      const ownerId = currentRuntimeTask?.deviceId ?? effectiveWorkspaceTarget?.deviceId
      const ownerPath = currentRuntimeTask?.workspacePath ?? effectiveWorkspaceTarget?.path
      if (owner && (owner.deviceId !== ownerId || !sameWorkspacePath(owner.workspacePath, ownerPath) ||
        !relativeWorkspaceFilePath(owner.workspacePath, trimmedPath))) return
      const token = beginFileOpenRequest()
      // Sub-agent reports live inside the client storage tree, which is not a workspace root the
      // gateway can open a connection on; read them through the whitelisted artifact RPC instead.
      // Any miss (not a report, missing capability, unknown agent) falls through to the file panel.
      if (!owner && subagentArtifactKindFromPath(trimmedPath)) {
        const artifact = await readSubagentArtifact(trimmedPath)
        if (!token.isCurrent(effectiveWorkspaceTarget?.deviceId)) return
        if (artifact) {
          setSubagentArtifact({
            title: artifact.name || trimmedPath,
            content: artifact.content,
            truncated: artifact.truncated,
          })
          return
        }
      }
      const attachmentTarget = createLocalAttachmentWorkspaceTarget(trimmedPath, devices)
      const absoluteLocalTarget = createLocalFileWorkspaceTarget(trimmedPath, devices)
      let localTarget: WorkspaceTarget | null = owner
        ? { deviceId: owner.deviceId, path: owner.workspacePath, source: 'runtime', taskId: currentRuntimeTask?.taskId }
        : attachmentTarget ??
        (absoluteLocalTarget &&
        (!effectiveWorkspaceTarget ||
          effectiveWorkspaceTarget.workspaceSource === 'local' ||
          effectiveWorkspaceTarget.deviceId === absoluteLocalTarget.deviceId)
          ? absoluteLocalTarget
          : null)
      let isDirectory = options?.isDirectory
      if (localTarget && isDirectory === undefined) {
        isDirectory = (await getLocalPathKind(trimmedPath)) === 'directory'
      }
      if (localTarget && isDirectory) {
        let directoryPath = trimmedPath.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
        try {
          directoryPath = normalizeAbsoluteWorkspacePath(trimmedPath, 'invalid directory path')
        } catch {
          // Keep the slash-normalized spelling for inputs that are not absolute.
        }
        localTarget = {
          ...localTarget,
          path: directoryPath,
        }
      }
      const resolvedTargetId = localTarget?.deviceId ?? effectiveWorkspaceTarget?.deviceId
      if (!token.isCurrent(resolvedTargetId)) return
      if (options?.previewHtml && !isDirectory && isHtmlFilePath(trimmedPath)) {
        const target = localTarget ?? effectiveWorkspaceTarget
        const absolutePath = target ? resolveWorkspaceFilePath(target.path, trimmedPath) : null
        const title = trimmedPath.split(/[\\/]/).pop() || trimmedPath
        const loadDocument = () => {
          if (!token.isCurrent(resolvedTargetId)) return false
          const pending = {
            scope: fileNavigationScope,
            targetId: resolvedTargetId,
            document: { title, status: 'loading' } as const,
          }
          setBrowserDocument(pending)
          const finish = (document: WorkspaceBrowserDocumentState) => setBrowserDocument(current =>
            current === pending ? token.isCurrent(resolvedTargetId) ? { ...pending, document } : null : current
          )
          if (!target || !absolutePath || !workspaceFileApi) {
            finish({ title, status: 'error', message: t('workbench.workspace_file_preview_failed') })
            return
          }
          const workspace: [] | [string] = owner ? [owner.workspacePath] : []
          void readWorkspaceHtmlPreview(workspaceFileApi, target.deviceId, absolutePath, workspace,
            () => token.isCurrent(resolvedTargetId)).then(file => {
            finish(file.truncated || exceedsHtmlPreviewBudget(file.content)
              ? { title, status: 'error', message: t('workbench.browser_html_preview_too_large') }
              : { title, status: 'ready', content: file.content,
                  readMedia: workspaceMediaReader(workspaceFileApi.readWorkspaceFileChunk, target.deviceId, file.path, workspace[0]) })
          }).catch(error => finish({ title, status: 'error',
            message: workspacePreviewError(error, t('workbench.workspace_file_preview_failed')), retry: loadDocument }))
        }
        openBrowserWith(loadDocument)
        return
      }
      setOpenFileRequest({
        id: token.id,
        isCurrent: () => token.isCurrent(resolvedTargetId),
        path: trimmedPath,
        generatedIn: owner,
        lineStart: options?.lineStart,
        lineEnd: options?.lineEnd,
        sourceRevision: options?.sourceRevision,
        isDirectory,
        target: localTarget ?? undefined,
      })
      openRightPanelTab('files')
    },
    [
      devices,
      currentRuntimeTask?.deviceId,
      currentRuntimeTask?.workspacePath,
      currentRuntimeTask?.taskId,
      effectiveWorkspaceTarget,
      fileNavigationScope,
      openBrowserWith,
      openRightPanelTab,
      readSubagentArtifact,
      beginFileOpenRequest,
      setOpenFileRequest,
      setSubagentArtifact,
      t,
      workspaceFileApi,
    ]
  )

  const openLocalSkillFile = useCallback(
    (path: string) => {
      const trimmedPath = path.trim()
      if (!trimmedPath) return
      const target = createLocalFileWorkspaceTarget(trimmedPath, devices)
      if (!target) return
      const token = beginFileOpenRequest()
      setOpenFileRequest({
        id: token.id,
        isCurrent: () => token.isCurrent(target.deviceId),
        path: trimmedPath,
        target,
      })
      openRightPanelTab('files')
    },
    [beginFileOpenRequest, devices, openRightPanelTab, setOpenFileRequest]
  )

  const reloadReview = reviewState.reloadDiff
  const refreshReview = useCallback(() => {
    void reloadReview?.()
  }, [reloadReview])

  const reviewViewOptions = useMemo(
    () => [
      {
        id: 'unstaged',
        label: tChat('file_changes.unstaged_label'),
        active: reviewState.reviewMode === 'unstaged',
        disabled: !loadEnvironmentDiff || !workspaceTarget,
        onSelect: () => void openEnvironmentChangesReview('unstaged'),
      },
      {
        id: 'staged',
        label: tChat('file_changes.staged_label'),
        active: reviewState.reviewMode === 'staged',
        disabled: !loadEnvironmentDiff || !workspaceTarget,
        onSelect: () => void openEnvironmentChangesReview('staged'),
      },
      {
        id: 'commit',
        label: tChat('file_changes.commit_label'),
        active: reviewState.reviewMode === 'commit',
        disabled: !loadEnvironmentDiff || !workspaceTarget,
        onSelect: () => void openEnvironmentChangesReview('commit'),
      },
      {
        id: 'branch',
        label: tChat('file_changes.branch_label'),
        active: reviewState.reviewMode === 'branch',
        disabled: !loadEnvironmentDiff || !workspaceTarget,
        onSelect: () => void openEnvironmentChangesReview('branch'),
      },
      {
        id: 'previous-turn',
        label: tChat('file_changes.latest_changes'),
        active: reviewState.reviewMode === 'previous-turn' &&
          (!latestPreviousTurnSubtaskId || latestPreviousTurnSubtaskId === reviewState.sourceSubtaskId),
        disabled: latestPreviousTurnSubtaskId === null && !hasPreviousTurnReview,
        onSelect: () => {
          const previousTurn =
            latestPreviousTurnSubtaskId !== null
              ? {
                  loadDiff: () =>
                    loadTurnFileChangesDiff(
                      latestPreviousTurnSubtaskId,
                      paneMessagesRef.current,
                      undefined,
                      currentRuntimeTask
                    ),
                  defaultFileTreeVisible: false,
                  sourceSubtaskId: latestPreviousTurnSubtaskId,
                }
              : previousTurnReviewRef.current
          if (!previousTurn) return
          void openReviewFromDiffLoader(previousTurn.loadDiff, {
            reviewTitle: tChat('file_changes.previous_turn_label'),
            reviewMode: 'previous-turn',
            defaultFileTreeVisible: previousTurn.defaultFileTreeVisible,
            sourceSubtaskId: previousTurn.sourceSubtaskId,
          })
        },
      },
    ],
    [
      currentRuntimeTask,
      hasPreviousTurnReview,
      latestPreviousTurnSubtaskId,
      loadEnvironmentDiff,
      loadTurnFileChangesDiff,
      openEnvironmentChangesReview,
      openReviewFromDiffLoader,
      paneMessagesRef,
      previousTurnReviewRef,
      reviewState.reviewMode,
      reviewState.sourceSubtaskId,
      tChat,
      workspaceTarget,
    ]
  )

  const fileChangesDiffPreviewDisabledSubtaskId =
    rightPanelOpen &&
    rightPanelView === 'review' &&
    reviewState.reviewMode === 'previous-turn' &&
    reviewState.sourceSubtaskId &&
    (reviewState.loading || Boolean(reviewState.diff))
      ? reviewState.sourceSubtaskId
      : null

  const toggleRightPanel = useCallback(() => {
    if (rightPanelOpen) {
      fileEditorNavigation.request(() => {
        releaseExternalFileDock(externalFileDock)
        setRightPanelOpen(false)
      })
    } else {
      setRightPanelOpen(true)
      setRightPanelView(current =>
        effectiveRightPanelTabs.includes(current as RightWorkspacePanelTab) ? current : 'launcher'
      )
    }
  }, [
    rightPanelOpen,
    externalFileDock,
    fileEditorNavigation,
    effectiveRightPanelTabs,
    setRightPanelOpen,
    setRightPanelView,
  ])

  const toggleBottomPanel = useCallback(
    () => setCurrentBottomPanelOpen(open => !open),
    [setCurrentBottomPanelOpen]
  )

  const {
    pauseCurrentResponse: pauseCurrentResponseAction,
    compactContext: compactContextAction,
    setCurrentGoal: setCurrentGoalAction,
    pauseCurrentGoal: pauseCurrentGoalAction,
    resumeCurrentGoal: resumeCurrentGoalAction,
    clearCurrentGoal: clearCurrentGoalAction,
  } = paneSession

  const pauseCurrentResponse = useCallback(
    () => pauseCurrentResponseAction(),
    [pauseCurrentResponseAction]
  )

  const shortenCurrentWait = useCallback(() => void paneSession.shortenCurrentWait(), [paneSession])

  const shortenWaitAvailable = paneIsBusy && paneSession.status.hasRunningShortenableTool

  const compactCurrentContext = useCallback(
    () => void compactContextAction(),
    [compactContextAction]
  )

  const setCurrentGoal = useCallback(
    (mode?: RuntimeGoal['mode']) => void setCurrentGoalAction(mode),
    [setCurrentGoalAction]
  )

  const pauseCurrentGoal = useCallback(
    () => void pauseCurrentGoalAction(),
    [pauseCurrentGoalAction]
  )

  const resumeCurrentGoal = useCallback(
    () => void resumeCurrentGoalAction(),
    [resumeCurrentGoalAction]
  )

  const clearCurrentGoal = useCallback(
    () => void clearCurrentGoalAction(),
    [clearCurrentGoalAction]
  )

  const closeBottomPanelContext = useCallback(
    (key: string) => {
      setBottomPanelOpenByKey(current => ({ ...current, [key]: false }))
    },
    [setBottomPanelOpenByKey]
  )

  const handleTerminalTabsEmpty = useCallback(() => {
    onTerminalPanePinChange(paneKey, 'bottom-panel', false)
  }, [onTerminalPanePinChange, paneKey])

  useEffect(() => {
    if (!paneActive) return
    const handleOpenTerminal = () => {
      toggleBottomPanel()
    }

    window.addEventListener(KCODER_STUDIO_OPEN_TERMINAL_EVENT, handleOpenTerminal)
    return () => window.removeEventListener(KCODER_STUDIO_OPEN_TERMINAL_EVENT, handleOpenTerminal)
  }, [paneActive, toggleBottomPanel])
  return {
    ...context,
    invalidateRollbackReview: () => {
      if (currentReviewOwner.current !== reviewOwner) return
      previousTurnReviewRef.current = null
      setHasPreviousTurnReview(false)
      if (reviewState.reviewMode === 'previous-turn') retireReview()
    },
    effectiveRightPanelTabs,
    workspaceBrowserDocument,
    openHtmlContentFromMessage,
    selectRightPanelTab,
    openTemporaryChatTab,
    addSelectionToConversation,
    askSelectionInSidebar,
    embeddedBrowserListenerStateRef,
    openAssistantPlan,
    closeRightPanelTab,
    openReviewFromDiffLoader,
    openEnvironmentChangesReview,
    openDefaultEnvironmentChangesReview,
    selectReviewView,
    selectFilesView,
    selectFileWorkspaceTarget,
    selectBrowserView,
    selectTerminalView,
    selectChatView,
    selectPlanView,
    openWorkspaceFileFromMessage,
    openLocalSkillFile,
    refreshReview,
    reviewViewOptions,
    fileChangesDiffPreviewDisabledSubtaskId,
    toggleRightPanel,
    toggleBottomPanel,
    pauseCurrentResponseAction,
    compactContextAction,
    setCurrentGoalAction,
    pauseCurrentGoalAction,
    resumeCurrentGoalAction,
    clearCurrentGoalAction,
    pauseCurrentResponse,
    shortenCurrentWait,
    shortenWaitAvailable,
    compactCurrentContext,
    setCurrentGoal,
    pauseCurrentGoal,
    resumeCurrentGoal,
    clearCurrentGoal,
    closeBottomPanelContext,
    handleTerminalTabsEmpty,
  }
}
