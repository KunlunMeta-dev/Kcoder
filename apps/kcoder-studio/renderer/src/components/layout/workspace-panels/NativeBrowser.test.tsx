import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { vi, test, expect, afterEach } from 'vitest'
import type { WorkspaceBrowserBridge, WorkspaceBrowserState } from '@/kcoder/desktopHost'
import { NativeBrowser } from './NativeBrowser'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test('opens a request once, hides under a dialog, clears and disposes the owning surface', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(10, 20, 300, 500)
  )
  const command = vi.fn<WorkspaceBrowserBridge['command']>().mockResolvedValue(undefined)
  let receive: ((s: WorkspaceBrowserState) => void) | undefined
  const bridge: WorkspaceBrowserBridge = {
    command,
    subscribe(fn) {
      receive = fn
      return () => {
        receive = undefined
      }
    },
  }
  const request = { id: 1, url: 'https://example.org/' }
  const view = render(
    <StrictMode>
      <NativeBrowser active bridge={bridge} openRequest={request} />
    </StrictMode>
  )
  const commands = (action: string) => command.mock.calls.filter(([item]) => item.action === action)
  await waitFor(() => expect(commands('open')).toHaveLength(1))
  const { id } = commands('open')[0][0]
  const tab = {
    id: 'a',
    title: 'sample',
    url: request.url,
    loading: false,
    failed: false,
    back: true,
    forward: false,
  }
  act(() => receive?.({ id, selected: 'a', tabs: [tab] }))
  await waitFor(() => expect(commands('bounds')).toHaveLength(1))
  fireEvent.click(screen.getByTestId('workspace-browser-back-button'))
  expect(command).toHaveBeenCalledWith({ action: 'back', id, tab: 'a' })
  act(() => receive?.({ id, selected: 'a', tabs: [tab], command: 'find' }))
  const search = screen.getByRole('search').querySelector('input')!
  expect(document.activeElement).toBe(search)
  fireEvent.change(search, { target: { value: 'sample' } })
  expect(command).toHaveBeenCalledWith({ action: 'find', id, tab: 'a', query: 'sample' })
  act(() => receive?.({ id, selected: 'a', tabs: [{ ...tab, match: { active: 1, count: 3 } }] }))
  expect(screen.getByRole('status').textContent).toBe('1/3')
  fireEvent.keyDown(search, { key: 'Enter', shiftKey: true })
  expect(command).toHaveBeenCalledWith({ action: 'find', id, tab: 'a', query: 'sample', direction: 'previous' })
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(command).toHaveBeenCalledWith({ action: 'endFind', id, tab: 'a' })
  expect(screen.queryByRole('search')).toBeNull()
  act(() => receive?.({ id, selected: 'a', tabs: [tab], command: 'find' }))
  act(() => receive?.({ id, selected: 'b', tabs: [tab, { ...tab, id: 'b', zoom: 110 }] }))
  expect(screen.queryByRole('search')).toBeNull()
  fireEvent.click(screen.getByText('110%'))
  expect(command).toHaveBeenCalledWith({ action: 'resetZoom', id, tab: 'b' })
  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'dialog')
  document.body.appendChild(dialog)
  await waitFor(() => expect(commands('hide').length).toBeGreaterThan(0))
  dialog.remove()
  await waitFor(() => expect(commands('bounds')).toHaveLength(2))
  act(() => receive?.({ id, selected: null, tabs: [], command: 'cleared' }))
  expect(screen.queryByText('sample')).toBeNull()
  view.rerender(<NativeBrowser active bridge={bridge} openRequest={null} />)
  expect(commands('open')).toHaveLength(1)
  view.unmount()
  expect(command).toHaveBeenCalledWith({ action: 'dispose', id })
  expect(receive).toBeUndefined()
})
