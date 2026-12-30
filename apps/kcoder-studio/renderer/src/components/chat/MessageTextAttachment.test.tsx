import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { RetainedPageActive } from '@/components/layout/retainedPageState'
import type { Attachment } from '@/types/api'
import { MessageTextAttachment } from './MessageTextAttachment'
import '@/i18n'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), openLocalFile: vi.fn() }))
vi.mock('@/kcoder/gatewayRpc', () => ({ isKCoderGatewayPage: () => true }))
vi.mock('@/lib/runtime-commands', () => ({ invoke: mocks.invoke }))
vi.mock('@/lib/local-terminal', () => ({ openLocalFile: mocks.openLocalFile }))

const attachment: Attachment = {
  id: 1, filename: 'source.txt', file_size: 5, mime_type: 'text/plain', status: 'ready', file_extension: '.txt',
  created_at: '2026-12-12T00:00:00Z', local_path: 'D:\\owned\\source.txt',
  runtime_device_id: 'windows', runtime_thread_id: 'original', runtime_workspace_path: 'D:\\owned-workspace',
}

beforeEach(() => vi.resetAllMocks())

test('opens a bounded preview using the attachment’s original runtime owner', async () => {
  mocks.invoke.mockResolvedValue({ contentBase64: btoa('hello'), size: 5 })
  render(<MessageTextAttachment attachment={attachment} />)
  expect(mocks.invoke).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: attachment.filename }))
  expect(await screen.findByTestId('message-text-attachment-content')).toHaveTextContent('hello')
  expect(mocks.invoke).toHaveBeenCalledWith('read_local_attachment_file', {
    deviceId: 'windows', workspacePath: 'D:\\owned-workspace', threadId: 'original',
    path: 'D:\\owned\\source.txt', mimeType: 'text/plain', previewOnly: true,
  }, { signal: expect.any(AbortSignal) })
  expect(mocks.openLocalFile).not.toHaveBeenCalled()
})

test('a bounded preview stops after the last complete UTF-8 character', async () => {
  const prefix = '中文'
  const bytes = new TextEncoder().encode(prefix + '档')
  const partial = bytes.slice(0, -1)
  mocks.invoke.mockResolvedValue({
    contentBase64: btoa(String.fromCharCode(...partial)), size: bytes.length, truncated: true,
  })
  render(<MessageTextAttachment attachment={{ ...attachment, file_size: bytes.length }} />)
  fireEvent.click(screen.getByRole('button', { name: attachment.filename }))
  expect((await screen.findByTestId('message-text-attachment-content')).textContent).toBe(prefix)
  expect(mocks.invoke).toHaveBeenCalledTimes(1)
})

test('ignores a pending response after switching away from the conversation', async () => {
  let complete!: (response: { contentBase64: string; size: number }) => void
  mocks.invoke.mockImplementation(() => new Promise(resolve => { complete = resolve }))
  const tree = (active: boolean) => <RetainedPageActive.Provider value={active}>
    <MessageTextAttachment attachment={attachment} />
  </RetainedPageActive.Provider>
  const view = render(tree(true))
  fireEvent.click(screen.getByRole('button', { name: attachment.filename }))
  const { signal } = mocks.invoke.mock.calls[0][2]
  view.rerender(tree(false))
  expect(signal.aborted).toBe(true)
  await act(async () => complete({ contentBase64: btoa('hello'), size: 5 }))
  view.rerender(tree(true))
  expect(screen.queryByTestId('message-text-attachment-dialog')).toBeNull()
  expect(mocks.invoke).toHaveBeenCalledTimes(1)
})

test('shows a read error when the attachment revision no longer has the expected size', async () => {
  mocks.invoke.mockResolvedValue({ contentBase64: btoa('changed'), size: 7 })
  render(<MessageTextAttachment attachment={attachment} />)
  fireEvent.click(screen.getByRole('button', { name: attachment.filename }))
  await waitFor(() => expect(screen.getByRole('alert')).toBeVisible())
  expect(screen.queryByTestId('message-text-attachment-content')).toBeNull()
})
