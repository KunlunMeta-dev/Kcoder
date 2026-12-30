import { act, renderHook, waitFor } from '@testing-library/react'
import { useCallback, useRef, useState } from 'react'
import { expect, test, vi } from 'vitest'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import { useWorkspaceFileNavigation } from '@/kcoder/useWorkspaceFileNavigation'
import type { WorkspaceTarget, WorkspaceTextFileResponse } from '@/types/workspace-files'
import { EMPTY_DESKTOP_REVIEW_STATE, type DesktopReviewState } from '../desktopWorkbenchPaneTypes'
import { usePanePanelActions } from './usePanePanelActions'

const target: WorkspaceTarget = { deviceId: 'review-owner', path: '/owned/review', source: 'runtime' }
const translate = (key: string) => key
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function fixture(load = vi.fn<() => Promise<string>>().mockResolvedValue('current diff')) {
  const publications = vi.fn()
  const renders = vi.fn()
  const hook = renderHook(({ workspace }) => {
    renders()
    const [reviewState, setReview] = useState<DesktopReviewState>(EMPTY_DESKTOP_REVIEW_STATE)
    const [rightPanelOpen, setRightPanelOpen] = useState(true)
    const [rightPanelView, setRightPanelView] = useState('launcher')
    const [rightPanelTabs, setRightPanelTabs] = useState<string[]>([])
    const [, setHasPreviousTurnReview] = useState(false)
    const reviewRequestSequenceRef = useRef(0)
    const previousTurnReviewRef = useRef(null)
    const setReviewState = useCallback((value: DesktopReviewState) => {
      publications(value); setReview(value)
    }, [])
    const openRightPanelTab = useCallback((tab: string) => {
      setRightPanelOpen(true); setRightPanelView(tab)
      setRightPanelTabs(tabs => tabs.includes(tab) ? tabs : [...tabs, tab])
    }, [])
    return usePanePanelActions({
      paneActive: false, paneKey: 'same-pane', workspaceTarget: workspace,
      activeDeviceId: workspace.deviceId, effectiveWorkspaceTarget: workspace,
      currentRuntimeTask: { deviceId: workspace.deviceId, taskId: 'same-task', workspacePath: workspace.path },
      paneSession: {}, t: translate, tChat: translate,
      projectChatWithModelSelectorSignal: { scopeKey: 'owned-draft' },
      environmentInfo: { branchName: 'main' }, loadEnvironmentDiff: load,
      reviewState, setReviewState, reviewRequestSequenceRef, previousTurnReviewRef,
      rightPanelOpen, setRightPanelOpen, rightPanelView, setRightPanelView,
      rightPanelTabs, setRightPanelTabs, effectiveRightPanelTabs: rightPanelTabs,
      openRightPanelTab, setHasPreviousTurnReview,
      paneMessagesRef: useRef([]),
      temporaryChatInitialInputsRef: useRef(new Map()), latestPreviousTurnSubtaskId: null,
      fileEditorNavigation: { request: (work: () => void) => work() },
    } as unknown as Parameters<typeof usePanePanelActions>[0])
  }, { initialProps: { workspace: target } })
  return { ...hook, load, publications, renders }
}

const remoteTarget = { ...target, deviceId: 'ssh-owner', workspaceSource: 'remote' }

function browserFixture(read = vi.fn<() => Promise<WorkspaceTextFileResponse>>()) {
  const pendingNavigations: Array<() => void> = []
  const requestNavigation = (work: () => void) => pendingNavigations.push(work)
  const setEmbeddedBrowserUrl = vi.fn()
  const hook = renderHook(({ workspace }) => {
    const navigation = useWorkspaceFileNavigation(workspace.path, workspace)
    const [rightPanelOpen, setRightPanelOpen] = useState(false)
    const [rightPanelView, setRightPanelView] = useState('launcher')
    const [rightPanelTabs, setRightPanelTabs] = useState<string[]>([])
    const openRightPanelTab = (tab: string, prepare?: () => boolean | void) => requestNavigation(() => {
      if (prepare?.() === false) return
      setRightPanelOpen(true)
      setRightPanelTabs(tabs => tabs.includes(tab) ? tabs : [...tabs, tab])
      setRightPanelView(tab)
    })
    return usePanePanelActions({
      ...navigation, paneActive: false, paneKey: 'same-pane', devices: [],
      workspaceTarget: workspace, effectiveWorkspaceTarget: workspace,
      activeDeviceId: workspace.deviceId, currentRuntimeTask: { deviceId: workspace.deviceId, taskId: 'same-task' },
      paneSession: { readSubagentArtifact: vi.fn() }, t: translate, tChat: translate,
      projectChatWithModelSelectorSignal: { scopeKey: 'owned-draft' }, environmentInfo: {},
      reviewState: EMPTY_DESKTOP_REVIEW_STATE, setReviewState: vi.fn(), reviewRequestSequenceRef: useRef(0), previousTurnReviewRef: useRef(null),
      setHasPreviousTurnReview: vi.fn(), rightPanelOpen, setRightPanelOpen, rightPanelView, setRightPanelView,
      rightPanelTabs, setRightPanelTabs, effectiveRightPanelTabs: rightPanelTabs.filter(tab => tab !== 'browser'),
      setEmbeddedBrowserUrl, openRightPanelTab, fileEditorNavigation: { request: requestNavigation },
      workspaceFileApi: { readWorkspaceTextFile: read },
      temporaryChatInitialInputsRef: useRef(new Map()),
    } as unknown as Parameters<typeof usePanePanelActions>[0])
  }, { initialProps: { workspace: remoteTarget } })
  return { ...hook, read, pendingNavigations }
}

function htmlResponse(truncated = false): WorkspaceTextFileResponse {
  return { name: 'report.html', path: '/owned/review/report.html', content: '<p>Owned HTML</p>', editable: false, revision: 'owned', truncated, size: 17 }
}

test('HTML opens in the Browser after dirty navigation approval using the owning workspace', async () => {
  const f = browserFixture(vi.fn().mockResolvedValue(htmlResponse()))
  await act(async () => { await f.result.current.openWorkspaceFileFromMessage('report.html', { previewHtml: true }) })
  expect(f.result.current.rightPanelView).toBe('launcher')
  expect(f.read).not.toHaveBeenCalled()
  await act(async () => { f.pendingNavigations.shift()?.() })
  expect(f.read).toHaveBeenCalledExactlyOnceWith('ssh-owner', '/owned/review/report.html')
  expect(f.result.current.rightPanelView).toBe('browser')
  expect(f.result.current.effectiveRightPanelTabs).toContain('browser')
  expect(f.result.current.workspaceBrowserDocument).toEqual({
    title: 'report.html', status: 'ready', content: '<p>Owned HTML</p>',
  })
})

test('a generated HTML card stays bound to its original remote workspace', async () => {
  const f = browserFixture(vi.fn().mockResolvedValue(htmlResponse()))
  const options = { isDirectory: false, previewHtml: true }
  const original = { deviceId: remoteTarget.deviceId, workspacePath: remoteTarget.path }
  const path = remoteTarget.path + '/report.html'
  for (const generatedIn of [{ ...original, deviceId: 'other' }, { ...original, workspacePath: '/elsewhere' }]) {
    await act(async () => { await f.result.current.openWorkspaceFileFromMessage(path, { ...options, generatedIn }) })
  }
  expect(f.pendingNavigations).toHaveLength(0)
  await act(async () => { await f.result.current.openWorkspaceFileFromMessage(path, { ...options, generatedIn: original }) })
  act(() => { f.pendingNavigations.shift()?.() })
  await waitFor(() => expect(f.result.current.workspaceBrowserDocument?.status).toBe('ready'))
  expect(f.read).toHaveBeenCalledExactlyOnceWith('ssh-owner', path, original.workspacePath)
})

test.each(['account', 'workspace', 'close'] as const)('an HTML read cannot publish after %s changes its owner', async change => {
  const response = deferred<WorkspaceTextFileResponse>()
  const f = browserFixture(vi.fn().mockReturnValue(response.promise))
  await act(async () => { await f.result.current.openWorkspaceFileFromMessage('report.html', { previewHtml: true }) })
  act(() => { f.pendingNavigations.shift()?.() })
  expect(f.result.current.workspaceBrowserDocument?.status).toBe('loading')
  act(() => {
    if (change === 'account') notifyAccountContextChange(remoteTarget.deviceId)
    if (change === 'workspace') f.rerender({ workspace: { ...remoteTarget, path: '/other' } })
    if (change === 'close') f.result.current.closeRightPanelTab('browser')
  })
  await act(async () => { response.resolve(htmlResponse()) })
  expect(f.result.current.workspaceBrowserDocument).toBeNull()
})

test('truncated responses report a preview error and inline HTML does not read workspace bytes', async () => {
  const f = browserFixture(vi.fn().mockResolvedValue(htmlResponse(true)))
  await act(async () => { await f.result.current.openWorkspaceFileFromMessage('report.html', { previewHtml: true }) })
  await act(async () => { f.pendingNavigations.shift()?.() })
  expect(f.result.current.workspaceBrowserDocument).toMatchObject({ status: 'error', message: 'workbench.browser_html_preview_too_large' })
  act(() => f.result.current.openHtmlContentFromMessage('Inline HTML', '<p>Own code block</p>'))
  act(() => { f.pendingNavigations.shift()?.() })
  expect(f.read).toHaveBeenCalledTimes(1)
  expect(f.result.current.workspaceBrowserDocument).toEqual({ title: 'Inline HTML', status: 'ready', content: '<p>Own code block</p>' })
})

test('the same UTF-8 byte ceiling applies to complete workspace and pasted HTML', async () => {
  const content = '中'.repeat(Math.ceil(32 * 1024 * 1024 / 3))
  const f = browserFixture(vi.fn().mockResolvedValue({ ...htmlResponse(), content }))
  const tooLarge = { status: 'error', message: 'workbench.browser_html_preview_too_large' }
  await act(async () => { await f.result.current.openWorkspaceFileFromMessage('report.html', { previewHtml: true }) })
  await act(async () => { f.pendingNavigations.shift()?.() })
  expect(f.result.current.workspaceBrowserDocument).toMatchObject(tooLarge)
  act(() => f.result.current.openHtmlContentFromMessage('Inline HTML', content))
  act(() => { f.pendingNavigations.shift()?.() })
  expect(f.result.current.workspaceBrowserDocument).toMatchObject(tooLarge)
})

test('a new empty pane does not render again just to clear an already empty review', () => {
  const f = fixture()
  expect(f.renders).toHaveBeenCalledTimes(1)
  expect(f.load).not.toHaveBeenCalled()
})

test.each(['success', 'failure'] as const)('a workspace change retires a late review %s without reading the replacement workspace', async outcome => {
  const response = deferred<string>(), f = fixture(vi.fn().mockReturnValueOnce(response.promise))
  let pending!: Promise<void>
  await act(async () => { pending = f.result.current.openEnvironmentChangesReview() })
  await act(async () => { f.rerender({ workspace: { ...target, path: '/replacement' } }) })
  const before = f.publications.mock.calls.length
  await act(async () => {
    if (outcome === 'success') response.resolve('private old workspace')
    else response.reject(new Error('private old workspace failure'))
    await pending
  })
  expect(f.publications).toHaveBeenCalledTimes(before)
  expect(f.load).toHaveBeenCalledTimes(1)
  expect(f.result.current.reviewState.reloadDiff).toBeUndefined()
})

test.each(['close', 'unmount', 'account', 'workspace'] as const)('a saved refresh cannot query its retired %s owner', async change => {
  const f = fixture()
  await act(async () => { await f.result.current.openEnvironmentChangesReview() })
  const refresh = f.result.current.refreshReview
  const before = f.load.mock.calls.length
  await act(async () => {
    if (change === 'close') f.result.current.closeRightPanelTab('review')
    if (change === 'unmount') f.unmount()
    if (change === 'account') notifyAccountContextChange(target.deviceId)
    if (change === 'workspace') f.rerender({ workspace: { ...target, path: '/replacement' } })
  })
  await act(async () => { refresh() })
  expect(f.load).toHaveBeenCalledTimes(before)
})

test.each(['close', 'unmount', 'account', 'aba'] as const)('a pending read cannot publish after %s', async change => {
  const response = deferred<string>(), f = fixture(vi.fn().mockReturnValueOnce(response.promise))
  let pending!: Promise<void>
  await act(async () => { pending = f.result.current.openEnvironmentChangesReview() })
  await act(async () => {
    if (change === 'close') f.result.current.closeRightPanelTab('review')
    if (change === 'unmount') f.unmount()
    if (change === 'account') notifyAccountContextChange(target.deviceId)
    if (change === 'aba') f.rerender({ workspace: { ...target, path: '/replacement' } })
  })
  if (change === 'aba') await act(async () => { f.rerender({ workspace: target }) })
  const before = f.publications.mock.calls.length
  await act(async () => { response.resolve('retired diff'); await pending })
  expect(f.publications).toHaveBeenCalledTimes(before)
})

test('a current review preserves metadata, same-workspace enrichment, refresh and current errors', async () => {
  const f = fixture()
  await act(async () => { await f.result.current.openEnvironmentChangesReview('staged') })
  const original = f.result.current.reviewState
  expect(original).toMatchObject({ loading: false, diff: 'current diff', reviewMode: 'staged', branchName: 'main' })
  await act(async () => { f.rerender({ workspace: { ...target, source: 'project' } }) })
  expect(f.result.current.reviewState).toBe(original)
  act(() => { notifyAccountContextChange('unrelated-review-device') })
  await act(async () => { f.result.current.refreshReview() })
  expect(f.load).toHaveBeenCalledTimes(2)
  f.load.mockRejectedValueOnce(new Error('current Native refusal'))
  await act(async () => { f.result.current.refreshReview() })
  expect(f.result.current.reviewState.error).toBe('current Native refusal')
})

test('Native cancellation retires the current display without showing internal cancellation text or an empty diff as fact', async () => {
  const f = fixture(vi.fn().mockRejectedValue(new DOMException('Internal owner changed', 'AbortError')))
  await act(async () => { await f.result.current.openEnvironmentChangesReview() })
  expect(f.result.current.rightPanelView).not.toBe('review')
  expect(f.result.current.reviewState.error).toBeUndefined()
  expect(f.result.current.reviewState.reloadDiff).toBeUndefined()
})

test('previous-turn metadata and truncation survive refresh through the original loader', async () => {
  const f = fixture(), read = vi.fn().mockResolvedValue({ diff: 'previous-turn diff', truncated: true })
  const metadata = { reviewTitle: 'Owned previous turn', reviewMode: 'previous-turn' as const,
    defaultFileTreeVisible: false, branchName: 'source', targetBranchName: 'destination',
    focusFilePath: 'owned.ts', sourceSubtaskId: 'owned-turn' }
  await act(async () => { await f.result.current.openReviewFromDiffLoader(read, metadata) })
  expect(f.result.current.reviewState).toMatchObject({ ...metadata, loading: false, diff: 'previous-turn diff', diffTruncated: true })
  const retiredRefresh = f.result.current.refreshReview
  await act(async () => { retiredRefresh(); retiredRefresh() })
  expect(read).toHaveBeenCalledTimes(2)
  expect(f.result.current.reviewState).toMatchObject({ ...metadata, loading: false, diffTruncated: true })
})

test.each(['account', 'workspace'] as const)('retiring review on %s preserves other panel tabs and permits a new explicit read', async change => {
  const f = fixture()
  await act(async () => { await f.result.current.openEnvironmentChangesReview() })
  act(() => { f.result.current.openRightPanelTab('files') })
  await act(async () => {
    if (change === 'account') notifyAccountContextChange(target.deviceId)
    else f.rerender({ workspace: { ...target, path: '/replacement' } })
  })
  expect(f.result.current.rightPanelView).toBe('files')
  expect(f.result.current.rightPanelTabs).toEqual(['files'])
  expect(f.result.current.reviewState.reloadDiff).toBeUndefined()
  expect(f.load).toHaveBeenCalledTimes(1)
  await act(async () => { await f.result.current.openEnvironmentChangesReview('unstaged') })
  expect(f.load).toHaveBeenCalledTimes(2)
  expect(f.result.current.reviewState).toMatchObject({ loading: false, diff: 'current diff', reviewMode: 'unstaged' })
})
