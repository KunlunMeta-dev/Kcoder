import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { SELECTED_SERVER_KEY } from '@/kcoder/gateway/runtime/contracts'
import { WorkspaceHandoverAction } from './WorkspaceHandoverAction'

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.localStorage.clear()
})

test('only a confirmed handover selects the destination', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
    status: 'ready', destinationTargetId: 'alias',
  })))
  vi.stubGlobal('fetch', fetch)
  const ready = vi.fn()
  render(<WorkspaceHandoverAction sourceId="local" destinationId="alias" onReady={ready} />)
  fireEvent.click(screen.getByTestId('workspace-runtime-handover'))
  await waitFor(() => expect(ready).toHaveBeenCalledOnce())
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    sourceTargetId: 'local', destinationTargetId: 'alias',
  })
  expect(window.localStorage.getItem(SELECTED_SERVER_KEY)).toBe('alias')
})

test('a busy current owner stays selected', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
    '{"status":"busy","destinationTargetId":"alias"}', { status: 409 }
  )))
  window.localStorage.setItem(SELECTED_SERVER_KEY, 'local')
  const ready = vi.fn()
  render(<WorkspaceHandoverAction destinationId="alias" onReady={ready} />)
  fireEvent.click(screen.getByTestId('workspace-runtime-handover'))
  expect(await screen.findByRole('status')).toHaveTextContent('workspace_handover_busy')
  expect(window.localStorage.getItem(SELECTED_SERVER_KEY)).toBe('local')
  expect(ready).not.toHaveBeenCalled()
})

test('a completed switch is still known when this window cannot save the selection', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
    '{"status":"ready","destinationTargetId":"alias"}'
  )))
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('storage denied') })
  const ready = vi.fn()
  render(<WorkspaceHandoverAction destinationId="alias" onReady={ready} />)
  fireEvent.click(screen.getByTestId('workspace-runtime-handover'))
  expect(await screen.findByRole('status')).toHaveTextContent('workspace_handover_selection_failed')
  expect(screen.getByTestId('workspace-runtime-handover')).toBeDisabled()
  expect(ready).not.toHaveBeenCalled()
})

test('an uncertain response disables another handover from the same view', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection lost')))
  const ready = vi.fn()
  render(<WorkspaceHandoverAction destinationId="alias" onReady={ready} />)
  fireEvent.click(screen.getByTestId('workspace-runtime-handover'))
  expect(await screen.findByRole('status')).toHaveTextContent('workspace_handover_unknown')
  expect(screen.getByTestId('workspace-runtime-handover')).toBeDisabled()
  expect(ready).not.toHaveBeenCalled()
})
