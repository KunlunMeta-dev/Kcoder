import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RetainedPage } from '@/components/layout/retainedPages'
import i18n from '@/i18n'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import type { GroupCreateAttempt } from './GroupChatCreateDialog'
import { GroupChatWorkspace } from './GroupChatWorkspace'
import { openGroupChatList, requestGroupChatFromConversation, takePendingGroupChatSource } from './groupChatReview'

vi.mock('./useGroupPlanTaskService', () => ({ useGroupPlanTaskService: () => undefined }))
vi.mock('./GroupRoomView', () => ({ GroupRoomView: () => null }))
vi.mock('@/kcoder/useGroupRoom', () => ({
  useGroupRoom: () => ({ snapshot: null, status: 'loading', refresh: () => {} }),
}))
vi.mock('./GroupChatCreateDialog', () => ({
  GroupChatCreateDialog: ({ scopeKey, onCreated, models, attempt, onClose }: {
    scopeKey: string
    models: { model: string }[]
    attempt: GroupCreateAttempt | null
    onCreated: (key: string, room: GroupRoomState) => void
    onClose: () => void
  }) => <>
    <output data-testid="ordered-models">{models.map(choice => choice.model).join(',')}</output>
    <output data-testid="opened-creation">{attempt?.clientRequestId ?? 'new-draft'}</output>
    <button onClick={onClose}>Close creation editor</button>
    <button onClick={() => onCreated(scopeKey, created)}>Accept creation receipt</button>
    <button onClick={() => onCreated('another-scope', created)}>Accept foreign receipt</button>
  </>,
}))

const base = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
const created = { ...base, charter: { ...base.charter, topic: '', goal: '' } }
const empty = { rooms: [], unavailable: 0 }
const isCurrent = () => true

beforeEach(async () => { localStorage.clear(); await i18n.changeLanguage('en') })
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  takePendingGroupChatSource()
  localStorage.clear()
  await i18n.changeLanguage('zh-CN')
})

function gateway(request: ReturnType<typeof vi.fn>) {
  return { request, connect: async () => {}, supportsExperimental: () => true } as unknown as GatewayClient
}

function view(
  client: GatewayClient,
  models?: Parameters<typeof GroupChatWorkspace>[0]['models'],
  pendingCreations: GroupCreateAttempt[] = []
) {
  const connection = {
    client, scopeKey: 'owned-scope', storageScopeKey: 'persistent-owned-scope', isCurrent, status: 'ready', available: true,
    target: { deviceId: 'local', workspacePath: '/owned' }, settling: false,
    pendingCreations, saveCreation: () => {}, reconnect: () => {},
  } as unknown as Parameters<typeof GroupChatWorkspace>[0]['connection']
  return <GroupChatWorkspace connection={connection} models={models} />
}

it.each(['error', 'unavailable'] as const)('offers one reconnect action for a workspace in %s state', status => {
  const reconnect = vi.fn()
  const connection = {
    scopeKey: 'owned-scope', storageScopeKey: 'private-scope', isCurrent, status, client: null,
    target: { deviceId: 'remote', workspacePath: '/owned' }, canOpen: true,
    reconnect, settling: false, pendingCreations: [],
  } as unknown as Parameters<typeof GroupChatWorkspace>[0]['connection']
  render(<GroupChatWorkspace connection={connection} models={undefined} />)
  expect(screen.getByTestId('group-chat-new')).toBeDisabled()
  const retry = screen.getAllByRole('button', { name: /retry/i })
  expect(retry).toHaveLength(1)
  if (status === 'unavailable') {
    expect(screen.getByText(/Linux x86_64/)).toHaveTextContent('Windows x86_64')
    expect(screen.getByText(/Linux x86_64/)).toHaveTextContent(/trust/i)
  }
  fireEvent.click(retry[0])
  expect(reconnect).toHaveBeenCalledTimes(1)
})

it('opens a fresh draft while an earlier creation request still needs confirmation', async () => {
  const pending: GroupCreateAttempt = {
    scopeKey: 'owned-scope',
    clientRequestId: 'owned-original',
    draft: { charter: { topic: 'Original discussion', goal: '' }, members: [], author: 0, budget: {} },
  }
  render(view(gateway(vi.fn().mockResolvedValue(empty)), undefined, [pending]))
  const recovery = await screen.findByTestId('group-chat-pending-creation')
  expect(recovery).toHaveTextContent('Original discussion')
  fireEvent.click(screen.getByTestId('group-chat-new'))
  expect(screen.getByTestId('opened-creation')).toHaveTextContent('new-draft')
  fireEvent.click(screen.getByRole('button', { name: 'Close creation editor' }))
  fireEvent.click(screen.getByTestId('group-chat-check-creation'))
  expect(screen.getByTestId('opened-creation')).toHaveTextContent('owned-original')
})

it('keeps pending room list reads and room selection free of visible loading notices', async () => {
  const page = { rooms: [{ roomId: base.roomId, topic: 'Existing room' }], unavailable: 0 }
  let resolveList!: (value: typeof page) => void
  const pendingList = new Promise<typeof page>(resolve => { resolveList = resolve })
  const request = vi.fn().mockResolvedValueOnce(page).mockReturnValueOnce(pendingList)
  render(view(gateway(request)))

  const row = await screen.findByRole('button', { name: 'Existing room', exact: true })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh group chats' }))
  expect(row).toBeVisible()
  expect(screen.getByRole('list')).toHaveAttribute('aria-busy', 'true')
  expect(screen.queryByText('Loading rooms…')).not.toBeInTheDocument()
  await act(async () => { resolveList(page) })

  fireEvent.click(row)
  expect(row).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByTestId('group-chat-room')).toHaveAttribute('aria-busy', 'true')
  expect(screen.queryByText('Opening the room…')).not.toBeInTheDocument()
})

it('defaults the group to the configured provider and model even when listed last', async () => {
  const models = { listModels: async () => ({ data: ['other', 'preferred'].map(modelId => ({
    modelId, config: { codexProviderId: 'local-provider', codexProviderCurrent: true, codexModelDefault: modelId === 'preferred' },
  })) }) } as Parameters<typeof GroupChatWorkspace>[0]['models']
  render(view(gateway(vi.fn().mockResolvedValue(empty)), models))
  await screen.findByText('No group chats yet.')
  fireEvent.click(screen.getByTestId('group-chat-new'))
  await waitFor(() => expect(screen.getByTestId('ordered-models')).toHaveTextContent('preferred,other'))
})

it('shows the confirmed room before a slow list and preserves it through a stale empty reply', async () => {
  let settleList!: (value: typeof empty) => void
  const pendingList = new Promise<typeof empty>(resolve => { settleList = resolve })
  const request = vi.fn().mockResolvedValueOnce(empty).mockReturnValueOnce(pendingList)
  const { rerender } = render(view(gateway(request)))
  await screen.findByText('No group chats yet.')
  fireEvent.click(screen.getByTestId('group-chat-new'))
  expect(screen.queryByRole('button', { name: 'Untitled group chat', exact: true })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Accept creation receipt' }))
  expect(screen.getByRole('button', { name: 'Untitled group chat', exact: true })).toBeVisible()
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  await act(async () => { settleList(empty) })
  expect(screen.getAllByRole('button', { name: 'Untitled group chat', exact: true })).toHaveLength(1)

  // Once a real list contains the identity, its newer title and later deletion
  // remain authoritative; the acknowledgment is not a permanent local room.
  const confirmedList = vi.fn().mockResolvedValue({
    rooms: [{ roomId: created.roomId, topic: 'Updated title' }], unavailable: 0,
  })
  rerender(view(gateway(confirmedList)))
  await screen.findByRole('button', { name: 'Updated title', exact: true })
  expect(screen.queryByRole('button', { name: 'Untitled group chat', exact: true })).not.toBeInTheDocument()
  rerender(view(gateway(vi.fn().mockResolvedValue(empty))))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Updated title', exact: true })).not.toBeInTheDocument())
})

it.each(['refresh button', 'window focus'])('finds rooms saved after an empty read on %s', async trigger => {
  const request = vi.fn().mockResolvedValueOnce(empty).mockResolvedValue({
    rooms: [{ roomId: base.roomId, topic: 'Recovered room' }],
    unavailable: 0,
  })
  render(view(gateway(request)))
  await screen.findByText('No group chats yet.')
  expect(screen.getByText('Current workspace /owned')).toBeVisible()
  if (trigger === 'refresh button') fireEvent.click(screen.getByRole('button', { name: 'Refresh group chats' }))
  else fireEvent.focus(window)
  expect(await screen.findByRole('button', { name: 'Recovered room', exact: true })).toBeVisible()
  expect(request.mock.calls.map(([method]) => method)).toEqual(['group/list', 'group/list'])
})

it('does not insert a creation receipt from another workspace scope', async () => {
  render(view(gateway(vi.fn().mockResolvedValue(empty))))
  await screen.findByText('No group chats yet.')
  fireEvent.click(screen.getByTestId('group-chat-new'))
  fireEvent.click(screen.getByRole('button', { name: 'Accept foreign receipt' }))
  expect(screen.queryByRole('button', { name: 'Untitled group chat', exact: true })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Accept creation receipt' })).toBeVisible()
})

it('distinguishes identically named rooms by phase before either is opened', async () => {
  const request = vi.fn().mockResolvedValue({ rooms: [
    { roomId: '000000000000000018eb0022aa70a76c-00008aac-0000000000000001', topic: 'Financial review', phase: 'finalized' },
    { roomId: '000000000000000018eb00607e9ef13c-00008aac-000000000000000c', topic: 'Financial review', phase: 'auditing' },
  ], unavailable: 0 })
  render(view(gateway(request)))
  for (const phase of ['finalized', 'auditing']) {
    expect(await screen.findByRole('button', { name: new RegExp('Financial review.*' + i18n.t('groupChat:phase.' + phase)) })).toBeVisible()
  }
})

it('renames a room from its context menu, searches the name and restores it on reload', async () => {
  const request = vi.fn().mockResolvedValue({ rooms: [{ roomId: base.roomId, topic: 'Before' }], unavailable: 0 })
  const client = gateway(request)
  const first = render(view(client))
  fireEvent.contextMenu(await screen.findByRole('button', { name: 'Before', exact: true }))
  fireEvent.click(screen.getByTestId('group-chat-room-menu-rename'))
  const input = screen.getByRole('textbox', { name: 'Local group chat name' })
  fireEvent.change(input, { target: { value: '  Renamed meeting  ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
  expect(screen.getByRole('button', { name: 'Renamed meeting', exact: true })).toBeVisible()
  first.unmount()
  render(view(client))
  await screen.findByRole('button', { name: 'Renamed meeting', exact: true })
  const search = screen.getByPlaceholderText(i18n.t('groupChat:searchRooms'))
  fireEvent.change(search, { target: { value: 'Renamed' } })
  expect(screen.getByRole('button', { name: 'Renamed meeting', exact: true })).toBeVisible()
  fireEvent.change(search, { target: { value: 'Before' } })
  expect(screen.queryByRole('button', { name: 'Renamed meeting', exact: true })).toBeNull()
})

function windowsWorkspace(confirm = vi.fn()) {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
  vi.stubGlobal('kcoderDesktopHost', { confirmGroupWorkspaceTrust: confirm })
  const reconnect = vi.fn()
  type Connection = Parameters<typeof GroupChatWorkspace>[0]['connection']
  function page(changes: Partial<Connection> = {}, open = true) {
    const connection = {
      scopeKey: 'default', isCurrent, status: 'unavailable', client: null, canOpen: true,
      target: { deviceId: 'local', workspacePath: undefined }, resolvedWorkspacePath: 'D:/308',
      canCheckWorkspaceTrust: true, reconnect, settling: false, pendingCreations: [], ...changes,
    } as Connection
    return <StrictMode><RetainedPage open={open}>
      <GroupChatWorkspace connection={connection} models={undefined} />
    </RetainedPage></StrictMode>
  }
  return { page, confirm, reconnect }
}

it('checks the resolved sidebar workspace once, then offers a normal retry if still unavailable', async () => {
  const { page, confirm, reconnect } = windowsWorkspace(vi.fn().mockResolvedValue('ready'))
  const { rerender } = render(page())
  await waitFor(() => expect(reconnect).toHaveBeenCalledTimes(1))
  expect(confirm).toHaveBeenCalledWith({ serverId: 'local', path: 'D:/308', language: 'en' })
  rerender(page({ status: 'loading' }))
  rerender(page())
  expect(screen.getByText(/still unavailable/i)).toHaveTextContent(/history/i)
  fireEvent.click(screen.getByRole('button', { name: 'Retry group connection' }))
  expect(reconnect).toHaveBeenCalledTimes(2)
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(screen.queryByTestId('opened-creation')).toBeNull()
})

it('waits for the requested conversation scope unless the user explicitly opens the list', async () => {
  const { page, confirm } = windowsWorkspace(vi.fn().mockResolvedValue('cancelled'))
  requestGroupChatFromConversation({ deviceId: 'local', workspacePath: 'E:/elsewhere', threadId: 'old', title: 'Hello' })
  render(page())
  expect(confirm).not.toHaveBeenCalled()
  act(openGroupChatList)
  await screen.findByText(/trust was cancelled/i)
  expect(confirm).toHaveBeenCalledWith({ serverId: 'local', path: 'D:/308', language: 'en' })
  expect(takePendingGroupChatSource()).toBeNull()
})

it('confirms the explicit source directory when the default transport omits a workspace override', async () => {
  const source = { deviceId: 'local', workspacePath: 'D:\\308', threadId: 'existing', title: 'Hello' }
  const { page, confirm, reconnect } = windowsWorkspace(vi.fn().mockResolvedValueOnce('cancelled').mockResolvedValueOnce('ready'))
  requestGroupChatFromConversation(source)
  const { rerender } = render(page())
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(reconnect).toHaveBeenCalledTimes(1))
  expect(confirm).toHaveBeenCalledWith({ serverId: 'local', path: source.workspacePath, language: 'en' })
  expect(confirm).toHaveBeenCalledTimes(2)
  rerender(page({ status: 'ready', client: gateway(vi.fn().mockResolvedValue(empty)) }))
  expect(await screen.findByTestId('opened-creation')).toBeVisible()
  expect(takePendingGroupChatSource()).toBeNull()
})

it.each([
  ['never', /explicitly blocked/i],
  ['unsupported', /cannot confirm workspace trust/i],
] as const)('keeps a regular reconnect action when the host reports %s', async (result, explanation) => {
  const { page, confirm, reconnect } = windowsWorkspace(vi.fn().mockResolvedValue(result))
  render(page())
  expect(await screen.findByText(explanation)).toBeVisible()
  expect(reconnect).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry group connection' }))
  expect(reconnect).toHaveBeenCalledOnce()
  expect(confirm).toHaveBeenCalledOnce()
})

it('allows manual trust retries after an error or cancellation without implying a room was requested', async () => {
  const { page, confirm, reconnect } = windowsWorkspace(vi.fn().mockRejectedValueOnce(new Error('IPC')).mockResolvedValue('cancelled'))
  render(page())
  expect(await screen.findByText(/could not verify workspace trust/i)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText(/trust was cancelled/i)).not.toHaveTextContent(/creat/i)
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(reconnect).not.toHaveBeenCalled()
})

it('pauses busy retries while hidden, bounds them and lets the user continue', async () => {
  vi.useFakeTimers()
  const { page, confirm, reconnect } = windowsWorkspace(vi.fn().mockResolvedValue('busy'))
  const { rerender } = render(page())
  await act(async () => vi.advanceTimersByTimeAsync(0))
  expect(screen.getByText(/waiting for active tasks/i)).toBeVisible()
  rerender(page({}, false))
  await act(async () => vi.advanceTimersByTimeAsync(60_000))
  expect(confirm).toHaveBeenCalledOnce()
  rerender(page())
  await act(async () => vi.runAllTimersAsync())
  expect(confirm.mock.calls.length).toBeGreaterThan(1)
  expect(reconnect).not.toHaveBeenCalled()
  confirm.mockResolvedValue('ready')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
  expect(reconnect).toHaveBeenCalledOnce()
})

it('ignores a retired workspace reply and checks the new scope with its own path', async () => {
  let finish!: (value: string) => void
  const first = new Promise<string>(resolve => { finish = resolve })
  const { page, confirm, reconnect } = windowsWorkspace(vi.fn().mockReturnValueOnce(first).mockResolvedValue('cancelled'))
  const { rerender } = render(page())
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce())
  rerender(page({ scopeKey: 'second', resolvedWorkspacePath: 'E:/new' }))
  await screen.findByText(/trust was cancelled/i)
  expect(confirm).toHaveBeenLastCalledWith({ serverId: 'local', path: 'E:/new', language: 'en' })
  await act(async () => finish('ready'))
  expect(reconnect).not.toHaveBeenCalled()
})

it('never prompts for a hidden, settling, remote, retired, pathless or non-Windows target', async () => {
  const { page, confirm, reconnect } = windowsWorkspace(vi.fn().mockResolvedValue('ready'))
  const { rerender } = render(page({}, false))
  rerender(page({ settling: true }))
  rerender(page({ isCurrent: () => false }))
  rerender(page({ resolvedWorkspacePath: undefined }))
  rerender(page({ canCheckWorkspaceTrust: false, target: { deviceId: 'ssh', workspacePath: 'D:/308' } }))
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
  rerender(page())
  await act(async () => {})
  expect(confirm).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry group connection' }))
  expect(reconnect).toHaveBeenCalledOnce()
})

it('separates unselected, unmatched and failed group chat lists', async () => {
  const request = vi.fn().mockResolvedValue({ rooms: [{ roomId: base.roomId, topic: 'Budget' }], unavailable: 0 })
  render(view(gateway(request)))
  expect(await screen.findByTestId('group-chat-welcome')).toHaveTextContent('Select a group chat')
  fireEvent.change(screen.getByPlaceholderText('Search group chats'), { target: { value: 'no-match' } })
  expect(screen.getByText('No matches in the loaded group chats.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(screen.getByText('Budget')).toBeVisible()
  request.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh group chats' }))
  expect(await screen.findByText('Group chats could not be loaded.')).toBeInTheDocument()
  expect(screen.queryByTestId('group-chat-welcome')).toBeNull()
  expect(screen.queryByText('No group chats yet.')).toBeNull()
})
