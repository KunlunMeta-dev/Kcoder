import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import '@/i18n'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import { RewindDialog } from './RewindDialog'

const address = { deviceId: 'local', taskId: 't', threadId: 'thread-1' }
const turns = [
  { turn: 12, preview: 'Latest prompt', deleteFiles: 0, restoreFiles: 0 },
  { turn: 5, preview: 'Change readme', deleteFiles: 1, restoreFiles: 2 },
]
const preview = { threadId: 'thread-1', previewId: 'preview-1', turns }
const result = { threadId: 'thread-1', turn: 5, deletedFiles: 1, restoredFiles: 2, failedFiles: 0, removedMessages: 4 }
function fixture() {
  const runtime = {
    previewRuntimeRewind: vi.fn(async () => preview),
    applyRuntimeRewind: vi.fn(async () => result),
  }
  return { address, runtime, blocked: false, onClose: vi.fn(), onRefresh: vi.fn() }
}

test('a partial rewind warning names the uncovered file without offering a destructive retry', async () => {
  const f = fixture()
  f.runtime.previewRuntimeRewind.mockRejectedValueOnce(new Error('partial workspace rewind blocked: view.py'))
  render(<RewindDialog {...f} turn={5} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('view.py')
  expect(screen.queryByTestId('rewind-confirm')).toBeNull()
  expect(f.runtime.applyRuntimeRewind).not.toHaveBeenCalled()
})

test('selecting a prompt never changes files before confirmation and only applies once', async () => {
  const f = fixture()
  let release!: () => void
  f.runtime.applyRuntimeRewind.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve(result)
  }))
  render(<RewindDialog {...f} />)
  const row = await screen.findByTestId('rewind-turn-12')
  fireEvent.keyDown(row, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(screen.getByTestId('rewind-turn-5'))
  fireEvent.click(screen.getByTestId('rewind-turn-5'))
  expect(f.runtime.applyRuntimeRewind).not.toHaveBeenCalled()
  const confirm = screen.getByTestId('rewind-confirm')
  fireEvent.click(confirm)
  fireEvent.click(confirm)
  expect(f.runtime.applyRuntimeRewind).toHaveBeenCalledExactlyOnceWith({
    address, turn: 5, previewId: 'preview-1',
  })
  expect(f.onRefresh).not.toHaveBeenCalled()
  await act(async () => release())
  expect(f.onRefresh).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('rewind-done')).toBeVisible()
})

test('numbered rewind still asks for confirmation and invalidates uncertain results', async () => {
  const f = fixture()
  f.runtime.previewRuntimeRewind.mockResolvedValue({ ...preview, turns: [turns[1]] })
  f.runtime.applyRuntimeRewind.mockRejectedValue(new Error('connection lost'))
  render(<RewindDialog {...f} turn={5} />)
  const confirm = await screen.findByTestId('rewind-confirm')
  expect(f.runtime.previewRuntimeRewind).toHaveBeenCalledWith({ address, turn: 5 })
  fireEvent.click(confirm)
  await screen.findByRole('alert')
  expect(f.onRefresh).toHaveBeenCalledOnce()
  expect(screen.queryByTestId('rewind-confirm')).toBeNull()
  expect(f.runtime.applyRuntimeRewind).toHaveBeenCalledTimes(1)
})

test('a busy task or changed account cannot use a stale confirmation', async () => {
  const f = fixture()
  const { rerender } = render(<RewindDialog {...f} />)
  fireEvent.click(await screen.findByTestId('rewind-turn-5'))
  rerender(<RewindDialog {...f} blocked />)
  expect(screen.getByTestId('rewind-confirm')).toBeDisabled()
  act(() => notifyAccountContextChange(address.deviceId))
  await waitFor(() => expect(f.onClose).toHaveBeenCalled())
  expect(f.runtime.applyRuntimeRewind).not.toHaveBeenCalled()
})

test('an earlier page uses the server cursor and never assumes contiguous turn IDs', async () => {
  const f = fixture()
  f.runtime.previewRuntimeRewind.mockResolvedValueOnce({ ...preview, nextBeforeTurn: 5 } as typeof preview)
  f.runtime.previewRuntimeRewind.mockResolvedValueOnce({ ...preview, turns: [{ ...turns[1], turn: 2 }] })
  render(<RewindDialog {...f} />)
  fireEvent.click(await screen.findByTestId('rewind-earlier'))
  await screen.findByTestId('rewind-turn-2')
  expect(f.runtime.previewRuntimeRewind).toHaveBeenLastCalledWith({ address, beforeTurn: 5 })
  expect(screen.queryByTestId('rewind-turn-12')).toBeNull()
})
