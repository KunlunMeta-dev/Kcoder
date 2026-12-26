import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { TextInputDialog } from './TextInputDialog'

describe('TextInputDialog', () => {
  test('submits exactly once on Enter and leaves IME, repeats and whitespace alone', () => {
    const submit = vi.fn(() => new Promise<void>(() => {}))
    render(<TextInputDialog open title="重命名" label="名称" initialValue="开始"
      confirmLabel="保存" cancelLabel="取消" inputTestId="name" confirmTestId="save"
      onSubmit={submit} onClose={vi.fn()} />)
    const name = screen.getByTestId('name')
    fireEvent.change(name, { target: { value: '  ' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    fireEvent.change(name, { target: { value: ' 新 任务 ' } })
    fireEvent.compositionStart(name)
    fireEvent.keyDown(name, { key: 'Enter', isComposing: true })
    fireEvent.compositionEnd(name)
    fireEvent.keyDown(name, { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(name, { key: 'Enter', repeat: true })
    expect(submit).not.toHaveBeenCalled()
    fireEvent.keyDown(name, { key: 'Enter' })
    fireEvent.click(screen.getByTestId('save'))
    expect(submit).toHaveBeenCalledExactlyOnceWith('新 任务')
  })

  test('focuses the input and keeps actions touch friendly', () => {
    render(
      <TextInputDialog
        open
        title="重命名项目"
        label="项目名称"
        initialValue="hello"
        confirmLabel="保存"
        cancelLabel="取消"
        inputTestId="rename-project-input"
        confirmTestId="confirm-rename-project-button"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    )

    expect(screen.getByTestId('rename-project-input')).toHaveFocus()
    expect(screen.getByRole('dialog')).toHaveClass(
      'bg-popover',
      'text-text-primary',
      'border-border'
    )
    expect(screen.getByTestId('rename-project-input')).toHaveClass(
      'bg-background',
      'text-text-primary',
      'border-border'
    )
    expect(screen.getByTestId('confirm-rename-project-button')).toHaveClass(
      'h-11',
      'bg-text-primary',
      'text-background'
    )
    expect(screen.getByTestId('confirm-rename-project-button')).not.toHaveClass(
      'bg-[#14b8a6]',
      'hover:bg-[#0f9f93]'
    )
    expect(screen.getByRole('dialog')).not.toHaveClass('bg-white')
    expect(screen.getByTestId('rename-project-input-cancel-button')).toHaveClass(
      'h-11',
      'text-text-primary',
      'border-border'
    )
  })

  test('closes when Escape is pressed', () => {
    const onClose = vi.fn()

    render(
      <TextInputDialog
        open
        title="重命名项目"
        label="项目名称"
        initialValue="hello"
        confirmLabel="保存"
        cancelLabel="取消"
        inputTestId="rename-project-input"
        confirmTestId="confirm-rename-project-button"
        onClose={onClose}
        onSubmit={vi.fn()}
      />
    )

    expect(screen.getByTestId('rename-project-input')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
