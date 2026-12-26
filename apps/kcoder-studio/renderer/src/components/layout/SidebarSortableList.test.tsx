import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import { SidebarSortableList } from './SidebarSortableList'

test('disabling task reordering leaves its recovery controls operable', async () => {
  const recover = vi.fn()
  render(
    <SidebarSortableList
      testId="recovery-list"
      items={['failed-task']}
      getId={item => item}
      getLabel={item => item}
      canDrag={() => false}
      onMove={vi.fn()}
      renderItem={() => (
        <div>
          <button onClick={recover}>Query original creation</button>
          <details><summary>Failure details</summary>Transport disconnected</details>
        </div>
      )}
    />
  )
  const button = screen.getByRole('button', { name: 'Query original creation' })
  expect(button.closest('[aria-disabled="true"]')).toBeNull()
  expect(screen.getByText('Failure details').closest('[aria-disabled="true"]')).toBeNull()
  await userEvent.tab()
  expect(button).toHaveFocus()
  await userEvent.keyboard('{Enter}')
  expect(recover).toHaveBeenCalledOnce()
})

test('an explicit project handle moves the existing row and cancels when the window blurs', () => {
  const onMove = vi.fn()
  render(
    <SidebarSortableList
      testId="project-list"
      items={['Example project']}
      getId={item => item}
      getLabel={item => item}
      getHandleLabel={() => 'Reorder project'}
      onMove={onMove}
      renderItem={(item, handle) => (
        <>
          {handle}
          <span>{item}</span>
          <button>Open session</button>
        </>
      )}
    />
  )
  const row = screen.getByText('Example project').closest('[data-sidebar-sortable-id]')!
  const down = { button: 0, isPrimary: true, pointerId: 1, clientX: 0, clientY: 0 }
  const move = { ...down, clientY: 24 }

  fireEvent.pointerDown(screen.getByRole('button', { name: 'Open session' }), down)
  fireEvent.pointerMove(document, move)
  expect(row).not.toHaveAttribute('data-dragging')
  fireEvent.pointerUp(document, move)

  fireEvent.pointerDown(screen.getByRole('button', { name: 'Reorder project' }), down)
  fireEvent.pointerMove(document, move)
  expect(row).toHaveAttribute('data-dragging', 'true')
  expect(row).not.toHaveClass('opacity-35')
  expect(screen.getAllByText('Example project')).toHaveLength(1)
  fireEvent.blur(window)
  expect(row).not.toHaveAttribute('data-dragging')
  expect(onMove).not.toHaveBeenCalled()
})
