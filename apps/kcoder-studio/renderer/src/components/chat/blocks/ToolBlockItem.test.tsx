import '@/i18n'

import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { ToolBlockItem } from './ToolBlockItem'
import type { ProcessingBlock } from '@/types/workbench'
import { ToolsCatalogContext } from '@/kcoder/toolsCatalogContext'

const streamingThinkingBlock: ProcessingBlock = {
  id: 'thinking-1',
  subtaskId: 1,
  type: 'thinking',
  content: 'First step. Latest visible thought',
  status: 'streaming',
  createdAt: 1770000000000,
}

const streamingTextBlock: ProcessingBlock = {
  id: 'text-1',
  subtaskId: 1,
  type: 'text',
  content: 'Let me explore the repository structure.',
  status: 'streaming',
  createdAt: 1770000000001,
}

describe('ToolBlockItem', () => {
  test('closes manually opened command details at completion and allows reopening', () => {
    const block: ProcessingBlock = {
      id: 'live-command-fold', subtaskId: 1, type: 'tool', toolName: 'bash',
      toolInput: { command: 'echo ready' }, status: 'streaming', createdAt: 1770000000000,
    }
    const view = render(<ToolBlockItem block={block} />)
    fireEvent.click(screen.getByRole('button', { name: /展开工具详情/ }))
    expect(screen.getByRole('button', { name: /收起工具详情/ })).toBeInTheDocument()
    view.rerender(<ToolBlockItem block={{ ...block, status: 'done', toolOutput: 'ready',
      completedAt: 1770000001000 }} />)
    expect(screen.getByRole('button', { name: /展开工具详情/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /展开工具详情/ }))
    expect(screen.getByRole('button', { name: /收起工具详情/ })).toBeInTheDocument()
  })

  test('collapses a subagent on interruption without losing its prompt or reporting failure', () => {
    const block: ProcessingBlock = {
      id: 'live-agent-fold', subtaskId: 1, type: 'tool', toolName: 'spawn_agent',
      toolInput: { message: 'A long private instruction\nthat belongs in details.', agent_type: 'review' },
      status: 'streaming', createdAt: 1770000000000,
    }
    const view = render(<ToolBlockItem block={block} />)
    expect(screen.queryByText(/A long private instruction/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('subagent-tool-toggle'))
    expect(screen.getByTestId('subagent-tool-detail')).toHaveTextContent('A long private instruction')
    view.rerender(<ToolBlockItem block={{ ...block, status: 'error',
      toolOutput: { status: 'interrupted' }, completedAt: 1770000001000 }} />)
    expect(screen.getByTestId('subagent-tool-block')).toHaveAttribute('data-subagent-lifecycle', 'interrupted')
    expect(screen.getByTestId('subagent-tool-toggle')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('subagent-tool-detail')).not.toBeInTheDocument()
    expect(view.container.querySelector('.animate-spin')).toBeNull()
  })

  test('labels a restored missing workflow result without claiming tool failure', () => {
    const { container } = render(<ToolBlockItem block={{
      id: 'lost-workflow-help', subtaskId: 1, type: 'tool', toolName: 'WorkflowDraft',
      status: 'unknown', rawStatus: 'result_unrecorded', createdAt: 1,
      toolOutput: 'The final tool result was not saved.',
    }} />)
    expect(screen.getByText(/未记录结果|Result not recorded/)).toBeInTheDocument()
    expect(screen.queryByText(/失败|Failed/)).not.toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).toBeNull()
  })

  test.each(['local_knowledge_search', 'KnowledgeServer'])(
    'keeps the localized knowledge base label for %s without a result',
    toolName => {
      render(<ToolBlockItem block={{
        id: 'lost-knowledge-retrieval', subtaskId: 1, type: 'tool', toolName,
        status: 'unknown', rawStatus: 'result_unrecorded', createdAt: 1,
      }} />)
      expect(screen.getByText(/服务器知识库/)).toBeInTheDocument()
      expect(screen.queryByText(toolName, { exact: false })).not.toBeInTheDocument()
    }
  )

  test('labels repeated knowledge search matches as already returned in the actual tool row', () => {
    render(<ToolBlockItem block={{
      id: 'deduplicated-search', subtaskId: 1, type: 'tool', toolName: 'local_knowledge_search',
      status: 'done', createdAt: 1, toolInput: { action: 'search' },
      toolOutput: { tool: 'local_knowledge_search', action: 'search', resultCount: 0,
        alreadyReturnedCount: 2, alreadyReturnedHandles: ['kh1:connection:workspace:kb:doc:chunk'] },
    }} />)
    expect(screen.getByText('跳过 2 段已返回内容')).toBeInTheDocument()
    expect(screen.queryByText(/0 条结果|没有匹配/)).not.toBeInTheDocument()
  })

  test('shows unknown tool history without running or success indicators', () => {
    const { container } = render(
      <ToolBlockItem
        block={{
          id: 'future-tool',
          subtaskId: 1,
          type: 'tool',
          toolName: 'Read',
          status: 'unknown',
          rawStatus: 'future_cleanup',
          createdAt: 1,
          toolOutput: 'Historical output',
        }}
      />
    )
    expect(screen.getByText(/暂不可识别|Temporarily unrecognized/)).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(container.querySelector('.tool-activity-shimmer')).toBeNull()
  })

  test('keeps Windows file actions specialized when catalog metadata is present', async () => {
    const user = userEvent.setup()
    const onOpenWorkspaceFile = vi.fn()
    const path = 'C:\\Users\\tester\\项目\\package.json'
    const entries = new Map([
      [
        'Read',
        {
          name: 'Read',
          displayName: 'Custom file metadata',
          description: '',
          icon: 'globe' as const,
          group: 'web',
        },
      ],
    ])
    render(
      <ToolsCatalogContext.Provider value={entries}>
        <ToolBlockItem
          block={{
            id: 'windows-read',
            subtaskId: 1,
            type: 'tool',
            toolName: 'Read',
            toolInput: { filePath: path },
            status: 'done',
            createdAt: 1,
          }}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        />
      </ToolsCatalogContext.Provider>
    )
    await user.click(screen.getByRole('button', { name: /读取 package.json/ }))
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith(path)
    expect(screen.queryByText(/Custom file metadata/)).not.toBeInTheDocument()
  })
  test('bounds and sanitizes an unavailable historical tool label without changing identity', () => {
    const toolName = `removed__\u0001\u007f\u0085\u009b${'😀'.repeat(200)}`
    const block = {
      id: 'removed-tool',
      subtaskId: 1,
      type: 'tool' as const,
      toolName,
      status: 'done' as const,
      createdAt: 1,
    }
    const { container } = render(<ToolBlockItem block={block} />)
    expect(container.textContent).not.toContain('\u0001')
    expect(container.textContent).not.toContain('\u007f')
    expect(container.textContent).not.toContain('\u0085')
    expect(container.textContent).not.toContain('\u009b')
    expect(container.textContent).toContain('😀'.repeat(128))
    expect(container.textContent).not.toContain('😀'.repeat(129))
    expect(container.querySelector('.lucide-wrench')).not.toBeNull()
    expect(block.toolName).toBe(toolName)
  })
  test('reports interrupted historical commands with original timing or an explicit unknown duration', () => {
    const block: ProcessingBlock = {
      id: 'interrupted-command', type: 'tool', subtaskId: 'first', toolName: 'bash',
      status: 'unknown', rawStatus: 'interrupted', toolInput: { command: 'sleep 55' },
      createdAt: 1770000000000, completedAt: 1770000000000,
    }
    const { rerender } = render(<ToolBlockItem block={block} />)
    expect(screen.getByText(/已中断.*sleep 55|Interrupted.*sleep 55/i)).toBeVisible()
    expect(screen.getByTestId('tool-block-duration')).toHaveTextContent(/耗时未知|Duration unknown/)
    rerender(<ToolBlockItem block={{ ...block, completedAt: 1770000002300 }} />)
    expect(screen.getByTestId('tool-block-duration')).toHaveTextContent('2.3s')
  })

  test('renders a completed tool duration with 0.1 second precision', () => {
    render(
      <ToolBlockItem
        block={{
          id: 'tool-duration',
          subtaskId: 1,
          type: 'tool',
          toolName: 'bash',
          toolInput: { command: 'sleep 3' },
          status: 'done',
          createdAt: 1770000000000,
          completedAt: 1770000003278,
        }}
      />
    )

    expect(screen.getByText('3.3s')).toBeInTheDocument()
  })

  test('uses the standard tool row height for file changes', () => {
    render(
      <ToolBlockItem
        block={{
          id: 'file-change-height',
          subtaskId: 1,
          type: 'file_changes',
          status: 'done',
          createdAt: 1770000000000,
          fileChanges: {
            version: 1,
            status: 'completed',
            artifact_id: 'artifact-1',
            device_id: 'device-1',
            workspace_path: '/workspace',
            file_count: 1,
            additions: 1,
            deletions: 0,
            files: [
              {
                path: 'src/example.ts',
                change_type: 'modified',
                additions: 1,
                deletions: 0,
                binary: false,
              },
            ],
          },
        }}
      />
    )

    expect(screen.getByRole('button')).toHaveClass('min-h-8')
  })

  test('renders streaming thinking as a single live preview row', () => {
    render(<ToolBlockItem block={streamingThinkingBlock} />)

    const preview = screen.getByTestId('thinking-live-preview')

    expect(preview).toHaveTextContent('正在思考')
    expect(preview.firstElementChild?.tagName.toLowerCase()).toBe('svg')
    expect(preview.firstElementChild).toHaveAttribute('aria-hidden', 'true')
    expect(preview.children[1]).toHaveTextContent('正在思考')
    expect(preview).toHaveTextContent('Latest visible thought')
    expect(screen.queryByText('First step. Latest visible thought')).not.toBeInTheDocument()
    expect(screen.queryByTestId('thinking-toggle-button')).not.toBeInTheDocument()
  })

  test('renders completed thinking collapsed and expands on click', async () => {
    const user = userEvent.setup()

    render(
      <ToolBlockItem
        block={{
          ...streamingThinkingBlock,
          status: 'done',
          content: 'I will inspect the repository before answering.',
        }}
      />
    )

    const toggle = screen.getByTestId('thinking-toggle-button')

    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle.firstElementChild?.tagName.toLowerCase()).toBe('svg')
    expect(toggle.firstElementChild).toHaveAttribute('aria-hidden', 'true')
    expect(toggle.children[1]).toHaveTextContent('思考过程')
    expect(screen.queryByTestId('thinking-detail')).not.toBeInTheDocument()

    await user.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('thinking-detail')).toHaveTextContent(
      'I will inspect the repository before answering.'
    )
  })

  test('renders streaming process text directly in the timeline', () => {
    render(<ToolBlockItem block={streamingTextBlock} />)

    const block = screen.getByTestId('process-text-block')

    expect(block).toHaveAccessibleName('正在处理')
    expect(block).toHaveTextContent('Let me explore the repository structure.')
    expect(block.querySelector('svg')).not.toBeInTheDocument()
    expect(screen.queryByTestId('process-text-toggle-button')).not.toBeInTheDocument()
  })

  test('renders completed process text without folding it', () => {
    render(<ToolBlockItem block={{ ...streamingTextBlock, status: 'done' }} />)

    expect(screen.queryByTestId('process-text-toggle-button')).not.toBeInTheDocument()
    expect(screen.getByTestId('process-text-block')).toHaveTextContent(
      'Let me explore the repository structure.'
    )
  })

  test('renders web search tools without raw JSON details', async () => {
    const user = userEvent.setup()

    render(
      <ToolBlockItem
        block={{
          id: 'web-search-1',
          subtaskId: 1,
          type: 'tool',
          toolName: 'web_search',
          toolInput: {
            type: 'search',
            query: 'Beijing weather today June 17 2026 temperature rain',
          },
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    expect(screen.getByText('搜索网页')).toBeInTheDocument()
    expect(screen.queryByText('运行 web_search')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /展开工具详情/ }))

    expect(screen.getByTestId('web-search-block-detail')).toHaveTextContent(
      'Beijing weather today June 17 2026 temperature rain'
    )
    expect(screen.queryByText(/"query"/)).not.toBeInTheDocument()
  })

  test('renders shell command working directory in expanded details', async () => {
    const user = userEvent.setup()

    render(
      <ToolBlockItem
        block={{
          id: 'cmd-1',
          subtaskId: 1,
          type: 'tool',
          toolName: 'exec_command',
          toolInput: {
            cmd: 'pwd',
            cwd: '/Users/dev/project',
          },
          toolOutput: '/Users/dev/project\n',
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: /展开工具详情/ }))

    expect(screen.getByText('cwd: /Users/dev/project')).toBeInTheDocument()
  })

  test('renders terminal control sequences as stable plain shell output', async () => {
    const user = userEvent.setup()

    render(
      <ToolBlockItem
        block={{
          id: 'cmd-ansi',
          subtaskId: 1,
          type: 'tool',
          toolName: 'exec_command',
          toolInput: { cmd: 'npm install' },
          toolOutput:
            '\u001b[1G\u001b[0K⠙\u001b[1G\u001b[0K⠹\u001b[1G\u001b[0Kadded 703 packages\n\u001b[32msuccess\u001b[0m',
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: /展开工具详情/ }))

    expect(screen.getByText(/added 703 packages/)).toHaveTextContent('added 703 packages success')
    expect(screen.queryByText(/⠙|⠹/)).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain('\u001b')
  })

  test('keeps the latest shell output lines in terminal-style scrollback', async () => {
    const user = userEvent.setup()
    const toolOutput = Array.from({ length: 201 }, (_, index) => `line ${index}`).join('\n')
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(400)

    render(
      <ToolBlockItem
        block={{
          id: 'cmd-scrollback',
          subtaskId: 1,
          type: 'tool',
          toolName: 'exec_command',
          toolInput: { cmd: 'long-running-command' },
          toolOutput,
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: /展开工具详情/ }))

    const outputElement = screen.getByTestId('shell-tool-output')
    const renderedOutput = outputElement.textContent
    expect(renderedOutput).not.toContain('line 0\n')
    expect(renderedOutput).toContain('line 1\n')
    expect(renderedOutput).toContain('line 200')
    expect(outputElement.scrollTop).toBe(400)
    scrollHeight.mockRestore()
  })

  test('renders unknown tool as a non-expandable activity row', () => {
    render(
      <ToolBlockItem
        block={{
          id: 'tool-unknown',
          subtaskId: 1,
          type: 'tool',
          toolName: 'custom_agent_tool',
          toolInput: {
            action: 'inspect',
            payload: 'raw details should stay hidden',
          },
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    expect(screen.getByText('调用 custom agent tool')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /展开工具详情/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/raw details should stay hidden/)).not.toBeInTheDocument()
  })

  test('renders TodoWrite input as a structured checklist with semantic states', () => {
    render(
      <ToolBlockItem
        block={{
          id: 'todo-1',
          subtaskId: 1,
          type: 'tool',
          toolName: 'TodoWrite',
          toolInput: {
            TodoList: [
              { content: '检查协议', activeForm: '正在检查协议', status: 'completed' },
              { content: '实现界面', activeForm: '正在实现界面', status: 'in_progress' },
              { content: '运行测试', activeForm: '正在运行测试', status: 'pending' },
            ],
          },
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    expect(screen.getByTestId('todo-write-block')).toHaveTextContent('任务清单')
    expect(screen.getAllByTestId('todo-write-item')).toHaveLength(3)
    expect(screen.getByTestId('todo-write-item-completed')).toHaveTextContent('检查协议')
    expect(screen.getByTestId('todo-write-item-in_progress')).toHaveTextContent('正在实现界面')
    expect(screen.getByTestId('todo-write-item-pending')).toHaveTextContent('运行测试')
  })

  test('renders TodoWrite failure with error semantics and no success icon', () => {
    render(
      <ToolBlockItem
        block={{
          id: 'todo-error',
          subtaskId: 1,
          type: 'tool',
          toolName: 'TodoWrite',
          toolInput: {
            TodoList: [{ content: '更新任务', status: 'pending' }],
          },
          toolOutput: { error: '任务存储不可写' },
          status: 'error',
          createdAt: 1770000000002,
        }}
      />
    )

    const block = screen.getByTestId('todo-write-block')
    expect(block).toHaveAttribute('role', 'alert')
    expect(block).toHaveTextContent('任务清单更新失败')
    expect(screen.getByTestId('todo-write-error')).toHaveTextContent('任务存储不可写')
    expect(screen.getByTestId('todo-write-error-icon')).toBeInTheDocument()
    expect(screen.queryByTestId('todo-write-success-icon')).not.toBeInTheDocument()
  })

  test('restored launch text cannot freeze a child whose exact run is still active', () => {
    vi.useFakeTimers()
    try {
      const start = 1770000000000
      vi.setSystemTime(start + 2500)
      render(<ToolBlockItem nestedDisclosure block={{
        id: 'launch', subtaskId: 1, type: 'tool', toolName: 'spawn_agent',
        status: 'done', toolOutput: 'launch receipt', createdAt: start, completedAt: start,
        backgroundTiming: { jobId: 'worker', runId: 'run', startedAtMs: start, status: 'running' },
      }} />)
      expect(screen.getByTestId('subagent-tool-block')).toHaveAttribute('data-subagent-lifecycle', 'running')
      expect(screen.getByTestId('tool-block-duration')).toHaveTextContent('2.5s')
      act(() => { vi.advanceTimersByTime(700) })
      expect(screen.getByTestId('tool-block-duration')).toHaveTextContent('3.2s')
    } finally {
      vi.useRealTimers()
    }
  })

  test.each(['bash', 'PowerShell', 'spawn_agent'])('keeps the %s clock independent of the completed launch and its parent', toolName => {
    vi.useFakeTimers()
    try {
      const start = 1770000000000
      vi.setSystemTime(start + 2000)
      const timing = { jobId: 'worker', runId: 'run', startedAtMs: start, status: 'running' as const }
      const block: ProcessingBlock = {
        id: 'shell-launch', subtaskId: 1, type: 'tool', toolName,
        toolInput: { command: 'echo hello' }, toolOutput: { status: 'running', task_id: 'worker' },
        status: 'done', createdAt: start + 50, completedAt: start + 100, backgroundTiming: timing,
      }
      const { rerender, unmount } = render(<ToolBlockItem block={block} nestedDisclosure durationEndAt={start + 200} />)
      const clock = screen.getByTestId('tool-block-duration')
      expect(clock).toHaveTextContent('2.0s')
      act(() => { vi.advanceTimersByTime(1300) })
      expect(clock).toHaveTextContent('3.3s')
      const terminal = { ...timing, status: 'completed' as const, completedAtMs: start + 3250 }
      rerender(<ToolBlockItem block={{ ...block, backgroundTiming: terminal }} nestedDisclosure durationEndAt={start + 200} />)
      act(() => { vi.advanceTimersByTime(800) })
      expect(clock).toHaveTextContent('3.3s')
      unmount()
      render(<ToolBlockItem block={{ ...block, backgroundTiming: terminal }} nestedDisclosure />)
      expect(screen.getByTestId('tool-block-duration')).toHaveTextContent('3.3s')
    } finally {
      vi.useRealTimers()
    }
  })

  test.each(['running', 'queued'])('the right-hand subagent timer advances while %s after launch returned', status => {
    vi.useFakeTimers()
    try {
      const start = 1770000000000
      vi.setSystemTime(start + 2000)
      const block: ProcessingBlock = {
        id: 'owned-launch', subtaskId: 1, type: 'tool', toolName: 'spawn_agent',
        toolInput: { message: 'inspect' }, toolOutput: { agent_id: 'worker', status },
        status: 'done', createdAt: start, completedAt: start + 100,
      }
      const { rerender, unmount } = render(<ToolBlockItem block={block} nestedDisclosure />)
      const time = screen.getByTestId('tool-block-duration')
      expect(time).toHaveTextContent('2.0s')
      act(() => { vi.advanceTimersByTime(1300) })
      expect(time).toHaveTextContent('3.3s')
      rerender(<ToolBlockItem block={{ ...block, toolOutput: { status: 'running' } }} nestedDisclosure />)
      act(() => { vi.advanceTimersByTime(700) })
      expect(time).toHaveTextContent('4.0s')
      rerender(<ToolBlockItem block={{ ...block, toolOutput: { status: 'completed' } }} nestedDisclosure />)
      act(() => { vi.advanceTimersByTime(2000) })
      expect(time).toHaveTextContent('4.0s')
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  test.each(['completed', 'failed', 'paused', 'interrupted', 'cancelled'])(
    'the tool timer settles at the confirmed %s event even if its parent is still streaming', status => {
      vi.useFakeTimers()
      try {
        const start = 1770000000000
        vi.setSystemTime(start + 4200)
        const block: ProcessingBlock = {
          id: 'owned-terminal', subtaskId: 1, type: 'tool', toolName: 'explore_agent',
          toolOutput: { status }, status: 'streaming', createdAt: start, completedAt: start + 3000,
        }
        render(<ToolBlockItem block={block} nestedDisclosure />)
        act(() => { vi.advanceTimersByTime(1000) })
        expect(screen.getByTestId('tool-block-duration')).toHaveTextContent('3.0s')
      } finally {
        vi.useRealTimers()
      }
    }
  )

  test('renders a subagent tool as a structured status row with expandable result', async () => {
    const user = userEvent.setup()
    render(
      <ToolBlockItem
        block={{
          id: 'agent-1',
          subtaskId: 1,
          type: 'tool',
          toolName: 'spawn_agent',
          toolInput: {
            agent_type: 'review',
            message: '审查 Markdown 渲染链路',
          },
          toolOutput: {
            agent_id: '019fa981',
            status: 'completed',
            output: '发现公式插件缺失。',
          },
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    const block = screen.getByTestId('subagent-tool-block')
    expect(block).toHaveAttribute('data-subagent-lifecycle', 'completed')
    expect(block).toHaveTextContent('审查 Markdown 渲染链路')
    expect(block).not.toHaveTextContent('review')
    expect(block).toHaveTextContent('已完成')

    await user.click(screen.getByTestId('subagent-tool-toggle'))
    expect(screen.getByTestId('subagent-tool-detail')).toHaveTextContent('review')
    expect(screen.getByTestId('subagent-tool-detail')).toHaveTextContent('发现公式插件缺失。')
  })

  test.each([
    'spawn_agent',
    'explore_agent',
    'PlanAgent',
    'Agent',
    'AgentTool',
    'functions.spawn_agent',
    'mcp__agents__explore_agent',
  ])('keeps %s animated while queued or running and stops at terminal states', toolName => {
    const block: ProcessingBlock = {
      id: 'agent-motion',
      subtaskId: 1,
      type: 'tool',
      toolName,
      toolInput: { message: '等待子代理' },
      status: 'done',
      createdAt: 1770000000002,
    }
    const { rerender, container } = render(<ToolBlockItem block={block} />)
    for (const status of ['queued', 'running', 'queued', 'running']) {
      rerender(<ToolBlockItem block={{ ...block, toolOutput: { status } }} />)
      expect(container.querySelector('svg.animate-spin')).toHaveClass(
        status === 'queued' ? 'lucide-hourglass' : 'lucide-loader-circle'
      )
      expect(screen.getByTestId('subagent-tool-block')).toHaveAttribute(
        'data-subagent-lifecycle',
        status
      )
    }
    for (const status of ['paused', 'completed', 'failed', 'interrupted', 'cancelled']) {
      rerender(<ToolBlockItem block={{ ...block, toolOutput: { status } }} />)
      expect(container.querySelector('svg.animate-spin')).toBeNull()
      if (status === 'paused') {
        expect(screen.getByTestId('subagent-tool-block')).toHaveAttribute(
          'data-subagent-lifecycle',
          'paused'
        )
        expect(screen.getByTestId('subagent-tool-block')).toHaveTextContent('已暂停')
      }
    }
  })

  test('updates a subagent card when the same tool block receives its final result', async () => {
    const user = userEvent.setup()
    const runningBlock: ProcessingBlock = {
      id: 'agent-linked',
      subtaskId: 1,
      type: 'tool',
      toolName: 'spawn_agent',
      toolInput: { message: '检查最终状态' },
      toolOutput: { agent_id: 'agent-linked-id', status: 'running' },
      status: 'done',
      createdAt: 1770000000002,
    }
    const { rerender } = render(<ToolBlockItem block={runningBlock} />)

    expect(screen.getByTestId('subagent-tool-block')).toHaveAttribute(
      'data-subagent-lifecycle',
      'running'
    )
    expect(screen.getByTestId('subagent-tool-block')).toHaveTextContent('运行中')

    rerender(
      <ToolBlockItem
        block={{
          ...runningBlock,
          toolOutput: {
            agent_id: 'agent-linked-id',
            status: 'completed',
            output: '最终审查已完成。',
          },
        }}
      />
    )

    expect(screen.getByTestId('subagent-tool-block')).toHaveAttribute(
      'data-subagent-lifecycle',
      'completed'
    )
    expect(screen.getByTestId('subagent-tool-block')).toHaveTextContent('已完成')
    await user.click(screen.getByTestId('subagent-tool-toggle'))
    expect(screen.getByTestId('subagent-tool-detail')).toHaveTextContent('最终审查已完成。')
  })

  test('expands view_image tool details with an image preview', async () => {
    const user = userEvent.setup()
    const imageUrl = 'data:image/png;base64,aW1hZ2U='

    render(
      <ToolBlockItem
        block={{
          id: 'view-image-1',
          subtaskId: 1,
          type: 'tool',
          toolName: 'functions.view_image',
          toolInput: { path: '/tmp/screenshot.png' },
          toolOutput: { image_url: imageUrl, detail: 'high' },
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    expect(screen.getByText('查看 screenshot.png')).toBeInTheDocument()
    expect(screen.queryByTestId('image-view-preview')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /展开工具详情/ }))

    expect(screen.getByTestId('image-view-preview')).toHaveAttribute('src', imageUrl)
    expect(screen.getByTestId('image-view-preview')).toHaveAttribute('alt', '工具查看的图片')
  })

  test('keeps view_image details expanded after remounting', async () => {
    const user = userEvent.setup()
    const block: ProcessingBlock = {
      id: 'view-image-remount',
      subtaskId: 1,
      type: 'tool',
      toolName: 'view_image',
      toolInput: { path: '/tmp/remount.png' },
      toolOutput: { image_url: 'data:image/png;base64,aW1hZ2U=' },
      status: 'done',
      createdAt: 1770000000002,
    }
    const stateKey = 'view-image-remount-expansion'
    const firstRender = render(<ToolBlockItem block={block} stateKey={stateKey} />)

    await user.click(screen.getByRole('button', { name: /展开工具详情/ }))
    expect(screen.getByTestId('image-view-preview')).toBeInTheDocument()

    firstRender.unmount()
    render(<ToolBlockItem block={block} stateKey={stateKey} />)

    expect(screen.getByRole('button', { name: /收起工具详情/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByTestId('image-view-preview')).toBeInTheDocument()
  })

  test('uses Codex filePath aliases for file tool labels and open actions', async () => {
    const user = userEvent.setup()
    const onOpenWorkspaceFile = vi.fn()

    render(
      <ToolBlockItem
        block={{
          id: 'read-1',
          subtaskId: 1,
          type: 'tool',
          toolName: 'Read',
          toolInput: { filePath: '/Users/dev/package.json' },
          status: 'done',
          createdAt: 1770000000002,
        }}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />
    )

    await user.click(screen.getByRole('button', { name: /读取 package.json/ }))

    expect(onOpenWorkspaceFile).toHaveBeenCalledWith('/Users/dev/package.json')
  })

  test('renders Claude MultiEdit blocks as editable file activity', async () => {
    const user = userEvent.setup()

    render(
      <ToolBlockItem
        block={{
          id: 'edit-1',
          subtaskId: 1,
          type: 'tool',
          toolName: 'MultiEdit',
          toolInput: {
            file_path: '/Users/dev/src/config.ts',
            edits: [
              {
                old_string: 'enabled: false',
                new_string: 'enabled: true',
              },
            ],
          },
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    expect(screen.getByText('编辑 config.ts')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /展开工具详情/ }))

    expect(screen.getByText('/Users/dev/src/config.ts')).toBeInTheDocument()
    expect(screen.getByText('enabled: false')).toBeInTheDocument()
    expect(screen.getByText('enabled: true')).toBeInTheDocument()
  })

  test('renders apply_patch blocks with file names parsed from the patch body', async () => {
    const user = userEvent.setup()

    render(
      <ToolBlockItem
        block={{
          id: 'patch-1',
          subtaskId: 1,
          type: 'tool',
          toolName: 'apply_patch',
          toolInput: {
            input: [
              '*** Begin Patch',
              '*** Update File: /workspace/project/executor/src/server/mod.rs',
              '@@',
              '-old',
              '+new',
              '*** End Patch',
            ].join('\n'),
          },
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    expect(screen.getByText('编辑 mod.rs')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /展开工具详情/ }))

    expect(screen.getByText('/workspace/project/executor/src/server/mod.rs')).toBeInTheDocument()
  })

  test('renders unknown edit targets without an awkward file fallback', () => {
    render(
      <ToolBlockItem
        block={{
          id: 'edit-unknown',
          subtaskId: 1,
          type: 'tool',
          toolName: 'apply_patch',
          toolInput: { input: 'invalid patch text' },
          status: 'done',
          createdAt: 1770000000002,
        }}
      />
    )

    expect(screen.getByText('编辑文件')).toBeInTheDocument()
    expect(screen.queryByText('编辑 文件')).not.toBeInTheDocument()
  })

  test('renders process text code blocks with shared syntax highlighting', () => {
    render(
      <ToolBlockItem
        block={{
          ...streamingTextBlock,
          status: 'done',
          content: [
            'Use CSS:',
            '',
            '```css',
            '.collapsible {',
            '  display: grid;',
            '}',
            '```',
          ].join('\n'),
        }}
      />
    )

    expect(screen.getByTestId('markdown-code-block')).toHaveTextContent('.collapsible')
    expect(screen.getByTestId('markdown-code-block-language')).toHaveTextContent('css')
    expect(screen.queryByTestId('markdown-code-wrap-button')).not.toBeInTheDocument()
  })

  test('opens streaming process text file links with line numbers in the workspace', () => {
    const onOpenWorkspaceFile = vi.fn()

    render(
      <ToolBlockItem
        block={{
          ...streamingTextBlock,
          content:
            '[workbenchPaneStack.test.tsx](/Users/dev/Wegent/renderer/src/components/layout/workbenchPaneStack.test.tsx:184)',
        }}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />
    )

    expect(
      screen.queryByRole('link', { name: /workbenchPaneStack\.test\.tsx/ })
    ).not.toBeInTheDocument()
    expect(screen.getByTestId('assistant-markdown-link-line')).toHaveTextContent('(line 184)')

    fireEvent.click(screen.getByTestId('assistant-markdown-link'))

    expect(onOpenWorkspaceFile).toHaveBeenCalledWith(
      '/Users/dev/Wegent/renderer/src/components/layout/workbenchPaneStack.test.tsx',
      { lineStart: 184, lineEnd: undefined }
    )
  })

  test('renders markdown code labels as md and toggles line wrapping', async () => {
    const user = userEvent.setup()

    render(
      <ToolBlockItem
        block={{
          ...streamingTextBlock,
          status: 'done',
          content: ['```markdown', 'After creating the PR, check for merge conflicts.', '```'].join(
            '\n'
          ),
        }}
      />
    )

    expect(screen.getByTestId('markdown-code-block-language')).toHaveTextContent('md')

    const wrapButton = screen.getByTestId('markdown-code-wrap-button')
    const scrollContainer = screen.getByTestId('markdown-code-scroll-container')
    const code = screen.getByTestId('markdown-code-block').querySelector('code')

    expect(wrapButton).toHaveAttribute('aria-pressed', 'false')
    expect(wrapButton).toHaveAttribute('aria-label', '开启自动换行')
    expect(wrapButton).toHaveAttribute('title', '开启自动换行')
    expect(screen.getByTestId('markdown-code-wrap-disabled-icon')).toBeInTheDocument()
    expect(scrollContainer).toHaveAttribute('data-wrap', 'false')
    expect(scrollContainer).toHaveClass('overflow-x-auto')
    expect(code).toHaveStyle({
      whiteSpace: 'pre',
      overflowWrap: 'normal',
      wordBreak: 'normal',
    })

    await user.click(wrapButton)

    expect(wrapButton).toHaveAttribute('aria-pressed', 'true')
    expect(wrapButton).toHaveAttribute('aria-label', '禁用自动换行')
    expect(wrapButton).toHaveAttribute('title', '禁用自动换行')
    expect(screen.getByTestId('markdown-code-wrap-enabled-icon')).toBeInTheDocument()
    expect(scrollContainer).toHaveAttribute('data-wrap', 'true')
    expect(scrollContainer).toHaveClass('overflow-x-hidden')
    expect(code).toHaveStyle({
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
      wordBreak: 'break-word',
    })

    await user.unhover(wrapButton)

    expect(wrapButton).toHaveAttribute('aria-pressed', 'true')
    expect(wrapButton).toHaveAttribute('aria-label', '禁用自动换行')
    expect(scrollContainer).toHaveAttribute('data-wrap', 'true')
    expect(code).toHaveStyle({
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
      wordBreak: 'break-word',
    })

    await user.click(wrapButton)

    expect(wrapButton).toHaveAttribute('aria-pressed', 'false')
    expect(wrapButton).toHaveAttribute('aria-label', '开启自动换行')
    expect(scrollContainer).toHaveAttribute('data-wrap', 'false')
    expect(code).toHaveStyle({
      whiteSpace: 'pre',
      overflowWrap: 'normal',
      wordBreak: 'normal',
    })
  })

  test('keeps markdown line wrapping when the code block remounts', async () => {
    const user = userEvent.setup()
    const markdownContent = [
      '```markdown',
      'Persistent markdown wrap state after pointer leaves and the block remounts.',
      '```',
    ].join('\n')

    const { unmount } = render(
      <ToolBlockItem
        block={{
          ...streamingTextBlock,
          status: 'done',
          content: markdownContent,
        }}
      />
    )

    await user.click(screen.getByTestId('markdown-code-wrap-button'))

    expect(screen.getByTestId('markdown-code-scroll-container')).toHaveAttribute(
      'data-wrap',
      'true'
    )

    unmount()

    render(
      <ToolBlockItem
        block={{
          ...streamingTextBlock,
          status: 'done',
          content: markdownContent,
        }}
      />
    )

    expect(screen.getByTestId('markdown-code-wrap-button')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('markdown-code-scroll-container')).toHaveAttribute(
      'data-wrap',
      'true'
    )
  })
})

test('switches application tool states live without translating commands or raw output', async () => {
  const i18n = (await import('@/i18n')).default
  const previous = i18n.language
  await i18n.changeLanguage('en')
  const view = render(
    <ToolBlockItem
      forceExpanded
      block={{
        id: 'tool-locale',
        subtaskId: 1,
        type: 'tool',
        toolName: 'bash',
        toolInput: { command: 'printf fixture' },
        toolOutput: '原始命令输出',
        toolOutputTruncated: true,
        toolOutputOriginalBytes: 5000,
        status: 'running',
        createdAt: Date.now(),
      }}
      onLoadFullTranscript={async () => {}}
    />
  )
  try {
    expect(screen.getByText('Running printf fixture')).toBeVisible()
    expect(screen.getByText('Load full output')).toBeVisible()
    expect(screen.getByTestId('shell-tool-output')).toHaveTextContent('原始命令输出')
    await i18n.changeLanguage('zh-CN')
    await screen.findByText('正在运行 printf fixture')
    expect(screen.getByText('加载完整输出')).toBeVisible()
    expect(screen.getByTestId('shell-tool-output')).toHaveTextContent('原始命令输出')
  } finally {
    view.unmount()
    await i18n.changeLanguage(previous)
  }
})
