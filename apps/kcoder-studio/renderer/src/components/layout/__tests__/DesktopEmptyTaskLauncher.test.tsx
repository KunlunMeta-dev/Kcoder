import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, test, vi } from 'vitest'
import '@/i18n'
import { DesktopEmptyTaskLauncher } from '../DesktopEmptyTaskLauncher'
import { DESKTOP_CHAT_CONTENT_COLUMN_WIDTH_CLASS } from '../workbench/paneLayoutStyles'
import { readStudioWorkMode, setStudioWorkMode } from '@/features/workbench/studioWorkMode'

function LauncherHarness({
  projectName = 'Wegent',
  initialDraft = '已有草稿',
  draftScope,
  active,
  onOpenProjectSelector = vi.fn(),
}: {
  projectName?: string | null
  initialDraft?: string
  draftScope?: string
  active?: boolean
  onOpenProjectSelector?: (anchorElement: HTMLButtonElement) => void
}) {
  const [draft, setDraft] = useState(initialDraft)
  return (
    <DesktopEmptyTaskLauncher
      projectName={projectName}
      draft={draft}
      draftScope={draftScope}
      active={active}
      onOpenProjectSelector={onOpenProjectSelector}
      onSelectSuggestion={setDraft}
      composer={
        <textarea
          data-testid="chat-message-input"
          value={draft}
          onChange={event => setDraft(event.target.value)}
        />
      }
    />
  )
}

describe('DesktopEmptyTaskLauncher', () => {
  test('focuses the composer when the new chat view opens', async () => {
    render(<LauncherHarness />)

    await waitFor(() => expect(screen.getByTestId('chat-message-input')).toHaveFocus())
  })

  test('focuses the composer when a new chat is requested', async () => {
    render(<LauncherHarness />)
    screen.getByTestId('empty-project-title-button').focus()

    window.dispatchEvent(new Event('kcoder:focus-new-chat-composer'))

    await waitFor(() => expect(screen.getByTestId('chat-message-input')).toHaveFocus())
  })

  test('renders the project-aware heading and ordered suggestion cards with examples', () => {
    render(<LauncherHarness />)

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      '我们应该在 Wegent 中做些什么？'
    )
    const categoryButtons = within(screen.getByTestId('task-suggestion-categories')).getAllByRole(
      'button'
    )
    const expectedCards = [
      ['探索并理解代码', '梳理项目结构与关键逻辑。', '项目结构', '运行逻辑'],
      ['构建新功能、应用或工具', '把想法拆成可实现的步骤。', '功能开发', '工具构建'],
      ['审查代码并提出修改建议', '检查代码质量并整理改进建议。', '代码质量', '改进建议'],
      ['修复问题和失败', '从报错入手，定位并验证修复。', '问题定位', '修复验证'],
    ] as const
    expect(categoryButtons).toHaveLength(expectedCards.length)

    expectedCards.forEach(([label, description, ...examples], index) => {
      const card = categoryButtons[index]
      expect(card).toHaveAccessibleName(label)
      expect(card).toHaveAccessibleDescription(description)
      for (const text of [description, ...examples]) expect(within(card).getByText(text)).toBeVisible()
    })
  })

  test('uses distinct themed icons and corner illustrations across both work modes', () => {
    const previousMode = readStudioWorkMode()
    setStudioWorkMode('kcoder')
    const launcher = render(<LauncherHarness />)
    const readCards = (illustrations: (string | null)[]) => {
      const cards = within(screen.getByTestId('task-suggestion-categories')).getAllByRole('button')
      expect(cards).toHaveLength(illustrations.length)
      return cards.flatMap((card, index) => {
        const icons = [...card.querySelectorAll('svg')]
        expect(icons).toHaveLength(2)
        const illustration = illustrations[index]
        if (illustration) expect(icons[1]).toHaveClass(`lucide-${illustration}`)
        else expect(icons[1].querySelector('path[d="m14.8 17.5 2.2 2.2 4-4.6"]')).toBeInTheDocument()
        return icons.map(icon => `${icon.getAttribute('viewBox')}:${icon.innerHTML}`)
      })
    }
    try {
      const coding = readCards(['search-code', 'brick-wall', 'git-pull-request-arrow', null])
      act(() => setStudioWorkMode('kworker'))
      const office = readCards(['folder-tree', 'table-properties', 'notebook-pen', 'pen-tool'])
      expect(new Set([...coding, ...office]).size).toBe(16)
    } finally {
      launcher.unmount()
      setStudioWorkMode(previousMode)
    }
  })

  test('requires explicit replacement of a draft and keeps focus local', async () => {
    render(<LauncherHarness />)

    await userEvent.click(screen.getByTestId('task-suggestion-category-build'))

    const suggestions = within(screen.getByTestId('task-suggestion-list'))
      .getAllByRole('button')
      .map(button => button.textContent)
    expect(suggestions).toEqual([
      '返回全部建议',
      '构建功能',
      '构建 UI 更改',
      '构建原型',
      '构建内部工具',
    ])

    await userEvent.click(screen.getByTestId('task-suggestion-build-ui'))

    const input = screen.getByTestId('chat-message-input')
    expect(input).toHaveValue('已有草稿')
    await userEvent.click(screen.getByTestId('suggestion-replace'))
    expect((input as HTMLTextAreaElement).value).toContain('补齐字段标签')
    await waitFor(() => expect(input).toHaveFocus())
    expect(screen.getByTestId('task-suggestion-list')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('task-suggestions-back-button'))
    expect(screen.getByTestId('task-suggestion-categories')).toBeInTheDocument()
  })

  test.each([
    { draftScope: 'another-project', active: true },
    { draftScope: 'project', active: false },
  ])('drops the pending suggestion if the composer owner changes to %j', async next => {
    const launcher = render(<LauncherHarness draftScope="project" />)
    await userEvent.click(screen.getByTestId('task-suggestion-category-build'))
    await userEvent.click(screen.getByTestId('task-suggestion-build-ui'))
    await screen.findByRole('dialog')
    launcher.rerender(<LauncherHarness {...next} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    launcher.rerender(<LauncherHarness draftScope="project" />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-message-input')).toHaveValue('已有草稿')
  })

  test('cancel keeps the full file reference and append keeps it before the suggestion', async () => {
    const initialDraft = '只看 [$购物车.js](file:///project/cart.js)'
    render(<LauncherHarness initialDraft={initialDraft} />)
    const input = screen.getByTestId('chat-message-input') as HTMLTextAreaElement
    await userEvent.click(screen.getByTestId('task-suggestion-category-review'))
    const review = screen.getByTestId('task-suggestion-review-changes')
    await userEvent.click(review)
    await screen.findByRole('dialog')
    await userEvent.keyboard('{Escape}')
    expect(input).toHaveValue(initialDraft)
    await userEvent.click(review)
    await userEvent.click(screen.getByTestId('suggestion-append'))
    expect(input.value.startsWith(initialDraft + '\n')).toBe(true)
    expect(input.value).toContain('审查当前未提交的改动')
  })

  test('the suggestion immediately fills an empty draft', async () => {
    render(<LauncherHarness initialDraft="" />)
    await userEvent.click(screen.getByTestId('task-suggestion-category-review'))
    await userEvent.click(screen.getByTestId('task-suggestion-review-changes'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect((screen.getByTestId('chat-message-input') as HTMLTextAreaElement).value).toContain('审查当前未提交的改动')
  })

  test('uses the generic heading when no project is selected', () => {
    render(<LauncherHarness projectName={null} />)

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('我们该做什么？')
    expect(screen.queryByTestId('empty-project-title-button')).not.toBeInTheDocument()
    const logo = screen.getByRole('img', { name: 'KunlunMeta' })
    expect(logo).toHaveAttribute('src', expect.stringContaining('logo/logo.png'))
    expect(logo).toHaveAttribute('width', '311')
    expect(logo).toHaveAttribute('height', '64')
  })

  test('passes the title button as the project chooser anchor', async () => {
    const onOpenProjectSelector = vi.fn()
    render(<LauncherHarness onOpenProjectSelector={onOpenProjectSelector} />)

    const titleButton = screen.getByTestId('empty-project-title-button')
    await userEvent.click(titleButton)

    expect(onOpenProjectSelector).toHaveBeenCalledWith(titleButton)
  })

  test('aligns the hero and the composer dock to the widened desktop content column', () => {
    render(<LauncherHarness />)

    const dock = screen.getByTestId('desktop-empty-composer-dock')
    expect(dock).toHaveClass(DESKTOP_CHAT_CONTENT_COLUMN_WIDTH_CLASS)
    // The hero column and the composer dock share one width token instead of two literals.
    const heroColumn = screen.getByTestId('desktop-empty-hero-column')
    expect(heroColumn).toHaveClass(DESKTOP_CHAT_CONTENT_COLUMN_WIDTH_CLASS)
  })
})
