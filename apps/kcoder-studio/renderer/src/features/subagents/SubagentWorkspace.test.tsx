import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { SubagentWorkspace, type SubagentWorkspaceProps } from './SubagentWorkspace'
import { RuntimeInputRejectedError } from '@/kcoder/rpcOutcome'
import type { WorkbenchMessage } from '@/types/workbench'

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

// Receipt/state tests use a controlled input; native E2E covers the shared ProseMirror composer.
vi.mock('@/components/chat/composer/ComposerTextarea', () => ({
  ComposerTextarea: ({
    testId,
    value,
    onChange,
  }: {
    testId: string
    value: string
    onChange: (value: string) => void
  }) => (
    <textarea data-testid={testId} value={value} onChange={event => onChange(event.target.value)} />
  ),
}))

function props(): SubagentWorkspaceProps {
  return {
    agent: {
      id: 'agent-1',
      agentId: 'agent-1',
      agentPath: 'thread:agent-1',
      agentName: 'worker',
      status: 'running',
    },
    connected: true,
    canSteer: true,
    onReadArtifact: vi.fn().mockResolvedValue({
      content: 'public tool record',
      offset: 0,
      revision: 'r1',
      size: 18,
      truncated: false,
    }),
    onSteer: vi.fn().mockRejectedValue(new Error('socket closed')),
    onClose: vi.fn(),
  }
}

describe('SubagentWorkspace', () => {
  test('reads the selected worker and retains unknown command identity when checking authority', async () => {
    const host = props()
    host.onLookupCommand = vi.fn(async (_agentId, clientMessageId) => ({
      agentId: 'agent-1',
      clientMessageId,
      messageId: 'msg-1',
      accepted: true,
      queued: true,
      status: 'queued_live',
    }))
    render(<SubagentWorkspace {...host} />)
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent(
        'public tool record'
      )
    )
    expect(host.onReadArtifact).toHaveBeenCalledWith('agent-1', 'transcript', 0)
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), {
      target: { value: 'check the edge case' },
    })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-commands')).toHaveTextContent(
        'subagent_command_unknown'
      )
    )
    const identity = vi.mocked(host.onSteer).mock.calls[0][2]
    expect(identity).toMatch(/^cmd:0:/)
    fireEvent.click(screen.getByText(/subagent_detail_check/))
    await waitFor(() => expect(host.onLookupCommand).toHaveBeenCalledWith('agent-1', identity))
    expect(host.onSteer).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('subagent-workspace-back'))
    expect(host.onClose).toHaveBeenCalledTimes(1)
  })

  test('disconnection preserves a draft and disables mutation; completion is separately readable', async () => {
    const host = props()
    const view = render(<SubagentWorkspace {...host} connected={false} />)
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), {
      target: { value: 'still drafting' },
    })
    expect(screen.getByTestId('subagent-workspace-send')).toBeDisabled()
    expect(host.onReadArtifact).not.toHaveBeenCalled()
    view.rerender(
      <SubagentWorkspace {...host} agent={{ ...host.agent, status: 'done' }} canSteer={false} />
    )
    await waitFor(() => expect(host.onReadArtifact).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('subagent-workspace-input')).toHaveValue('still drafting')
    expect(screen.getByTestId('subagent-workspace-send')).toBeDisabled()
  })

  test('legacy history refresh is explicit and completion never simulates a live stream', async () => {
    const host = props()
    host.onReadLatest = vi.fn().mockResolvedValue({
      content: 'live preview',
      offset: 0,
      revision: 'live',
      size: 12,
      truncated: false,
    })
    const view = render(<SubagentWorkspace {...host} />)
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent('live preview')
    )
    vi.mocked(host.onReadLatest).mockResolvedValue({
      content: 'final public output',
      offset: 0,
      revision: 'final',
      size: 20,
      truncated: false,
    })
    view.rerender(<SubagentWorkspace {...host} agent={{ ...host.agent, status: 'done' }} />)
    expect(host.onReadLatest).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('subagent-workspace-refresh'))
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent(
        'final public output'
      )
    )
    expect(host.onReadLatest).toHaveBeenCalledTimes(2)
  })

  test('distinguishes a child waiting for model activity from a child reasoning', () => {
    const host = props()
    const message = {
      id: 'assistant-1',
      subtaskId: 'assistant-1',
      role: 'assistant' as const,
      content: '',
      status: 'streaming' as const,
      createdAt: '',
    }
    const view = render(
      <SubagentWorkspace {...host} conversationMessages={[message]} conversationActive />
    )
    expect(screen.getByTestId('thinking-indicator')).toHaveTextContent('thinking.waiting')
    view.rerender(
      <SubagentWorkspace
        {...host}
        conversationMessages={[{ ...message, latestModelActivity: 'thinking' }]}
        conversationActive
      />
    )
    expect(screen.getByTestId('thinking-indicator')).toHaveTextContent('thinking.running')
  })

  test('structured streaming uses the ordinary message area and composer without artifact polling', async () => {
    const host = props()
    const message = {
      id: 'assistant-1',
      subtaskId: 'assistant-1',
      role: 'assistant' as const,
      content: 'First chunk',
      status: 'streaming' as const,
      createdAt: '',
    }
    const view = render(
      <SubagentWorkspace {...host} conversationMessages={[message]} conversationActive />
    )
    expect(screen.getByTestId('subagent-workspace-scroll')).toBeInTheDocument()
    expect(screen.getByTestId('project-chat-composer')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent('First chunk')
    expect(screen.queryByTestId('model-selector')).not.toBeInTheDocument()
    expect(screen.queryByTestId('subagent-workspace-refresh')).not.toBeInTheDocument()
    expect(screen.queryByTestId('send-mode-menu-button')).not.toBeInTheDocument()
    view.rerender(
      <SubagentWorkspace
        {...host}
        conversationMessages={[{ ...message, content: 'First chunk plus delta' }]}
        conversationActive
      />
    )
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent(
        'First chunk plus delta'
      )
    )
    view.rerender(
      <SubagentWorkspace
        {...host}
        conversationMessages={[{ ...message, content: 'Final answer', status: 'done' }]}
        conversationActive={false}
      />
    )
    expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent('Final answer')
    expect(host.onReadArtifact).not.toHaveBeenCalled()
  })

  test('a structured snapshot preserves initial text blocks while tools stream and after reopening', async () => {
    const host = props()
    const narrative: NonNullable<WorkbenchMessage['blocks']>[number] = {
      id: 'text-first',
      subtaskId: 'assistant-live',
      type: 'text',
      content: 'S03_LIVE_VISIBLE',
      status: 'done',
      createdAt: 1000,
    }
    const message: WorkbenchMessage = {
      id: 'assistant-live',
      subtaskId: 'assistant-live',
      role: 'assistant',
      content: '',
      status: 'streaming',
      createdAt: '',
      blocks: [narrative],
    }
    const first = render(
      <SubagentWorkspace {...host} conversationMessages={[message]} conversationActive />
    )
    expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent('S03_LIVE_VISIBLE')
    const toolMessage: WorkbenchMessage = {
      ...message,
      blocks: [
        narrative,
        {
          id: 'read-live',
          subtaskId: 'assistant-live',
          type: 'tool',
          toolName: 'read',
          toolInput: { file_path: 'src/main.rs' },
          status: 'running',
          createdAt: 1100,
        },
      ],
    }
    first.rerender(
      <SubagentWorkspace {...host} conversationMessages={[toolMessage]} conversationActive />
    )
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent('S03_LIVE_VISIBLE')
    )
    expect(screen.queryByTestId('final-processing-toggle')).not.toBeInTheDocument()
    first.unmount()
    render(<SubagentWorkspace {...host} conversationMessages={[toolMessage]} conversationActive />)
    expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent('S03_LIVE_VISIBLE')
    expect(screen.queryByTestId('final-processing-toggle')).not.toBeInTheDocument()
    expect(host.onReadArtifact).not.toHaveBeenCalled()
  })

  test('authoritative applied user identity removes optimistic command duplication', async () => {
    const host = props()
    host.onSteer = vi.fn(async (_agentId, _message, clientMessageId) => ({
      agentId: 'agent-1',
      clientMessageId,
      messageId: 'user-ack',
      accepted: true,
      queued: true,
      status: 'queued_live',
    }))
    const view = render(<SubagentWorkspace {...host} conversationMessages={[]} />)
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), {
      target: { value: 'instruction exactly once' },
    })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    await waitFor(() => expect(host.onSteer).toHaveBeenCalledTimes(1))
    const clientMessageId = vi.mocked(host.onSteer).mock.calls[0][2]
    view.rerender(
      <SubagentWorkspace
        {...host}
        conversationMessages={[
          {
            id: 'user-ack',
            role: 'user',
            content: 'instruction exactly once',
            status: 'done',
            createdAt: '',
          },
        ]}
        commandHistory={[
          {
            clientMessageId,
            messageId: 'user-ack',
            message: 'instruction exactly once',
            status: 'applied',
          },
        ]}
      />
    )
    expect(screen.getAllByText('instruction exactly once')).toHaveLength(1)
  })

  test('a client identity arriving before its receipt prevents duplicates across the acknowledgement', async () => {
    const host = props()
    let acknowledge: (receipt: Awaited<ReturnType<typeof host.onSteer>>) => void = () => {}
    host.onSteer = vi.fn(
      () =>
        new Promise(resolve => {
          acknowledge = resolve
        })
    )
    const view = render(<SubagentWorkspace {...host} conversationMessages={[]} />)
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), {
      target: { value: 'early applied instruction' },
    })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    await waitFor(() => expect(host.onSteer).toHaveBeenCalledTimes(1))
    const clientMessageId = vi.mocked(host.onSteer).mock.calls[0][2]
    view.rerender(
      <SubagentWorkspace
        {...host}
        conversationMessages={[
          {
            id: clientMessageId,
            role: 'user',
            content: 'early applied instruction',
            status: 'done',
            createdAt: '',
            source: { source: 'subagent-command', clientMessageId },
          },
        ]}
      />
    )
    expect(screen.getAllByText('early applied instruction')).toHaveLength(1)
    await act(async () =>
      acknowledge({
        agentId: 'agent-1',
        clientMessageId,
        messageId: 'receipt-id',
        accepted: true,
        queued: true,
        status: 'queued_live',
      })
    )
    expect(screen.getAllByText('early applied instruction')).toHaveLength(1)
  })
  test('completion cannot replace the user selected historical page', async () => {
    const host = props()
    host.onReadLatest = vi.fn().mockResolvedValue({
      content: 'live preview',
      offset: 0,
      revision: 'live',
      size: 12,
      truncated: false,
    })
    const view = render(<SubagentWorkspace {...host} />)
    await waitFor(() => expect(host.onReadLatest).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByTestId('subagent-workspace-history'))
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent(
        'public tool record'
      )
    )
    view.rerender(<SubagentWorkspace {...host} agent={{ ...host.agent, status: 'done' }} />)
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10))
    })
    expect(host.onReadLatest).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent('public tool record')
  })
  test('reviews target receipt history and archives exactly its current epoch', async () => {
    const host = props()
    host.commandEpoch = 7
    host.commandHistory = [
      {
        clientMessageId: 'cmd:7:old',
        messageId: 'msg-old',
        message: 'previous command preview',
        status: 'applied',
      },
    ]
    host.retainedCommandCount = 1
    host.canArchiveCommands = true
    host.onArchiveCommands = vi.fn().mockResolvedValue(true)
    render(<SubagentWorkspace {...host} />)
    expect(screen.getByTestId('subagent-workspace-commands')).toHaveTextContent(
      'previous command preview'
    )
    fireEvent.click(screen.getByTestId('subagent-workspace-archive'))
    await waitFor(() => expect(host.onArchiveCommands).toHaveBeenCalledWith(['msg-old'], 7))
    expect(host.onSteer).not.toHaveBeenCalled()
  })

  test('keyboard focus stays in the detail view and a partial journal cannot be archived', () => {
    const host = props()
    host.commandHistory = [
      { clientMessageId: 'cmd:0:old', messageId: 'msg-old', message: 'command', status: 'applied' },
    ]
    host.retainedCommandCount = 2
    host.canArchiveCommands = true
    host.onArchiveCommands = vi.fn()
    render(<SubagentWorkspace {...host} />)
    expect(screen.getByTestId('subagent-workspace-archive')).toBeDisabled()
    const first = screen.getByTestId('subagent-workspace-back')
    expect(first).toHaveFocus()
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), { target: { value: 'draft' } })
    first.focus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(screen.getByTestId('subagent-workspace-send')).toHaveFocus()
    fireEvent.keyDown(screen.getByTestId('subagent-workspace-send'), { key: 'Tab' })
    expect(first).toHaveFocus()
  })

  test('observes the live tail without replacing manually selected history', async () => {
    const host = props()
    host.onReadLatest = vi.fn().mockResolvedValue({
      content: 'latest tool progress',
      offset: 1000,
      revision: 'live',
      size: 1020,
      truncated: false,
    })
    host.onReadArtifact = vi.fn().mockResolvedValue({
      content: 'historical beginning',
      offset: 0,
      revision: 'history',
      size: 20,
      truncated: false,
    })
    render(<SubagentWorkspace {...host} />)
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent(
        'latest tool progress'
      )
    )
    fireEvent.click(screen.getByTestId('subagent-workspace-history'))
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent(
        'historical beginning'
      )
    )
    await new Promise(resolve => setTimeout(resolve, 2100))
    expect(host.onReadLatest).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent(
      'historical beginning'
    )
    fireEvent.click(screen.getByTestId('subagent-workspace-refresh'))
    await waitFor(() => expect(host.onReadLatest).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('subagent-workspace-records')).toHaveTextContent(
      'latest tool progress'
    )
  })

  test('stop is a separate supported action and unknown cleanup never settles the agent locally', async () => {
    const host = props()
    host.runId = 'run-1'
    host.canStop = true
    host.onStop = vi.fn().mockResolvedValue({ stopped: false, status: 'cleanup_unknown' })
    const view = render(<SubagentWorkspace {...host} />)
    fireEvent.click(screen.getByTestId('subagent-workspace-stop'))
    await waitFor(() => expect(host.onStop).toHaveBeenCalledWith('agent-1'))
    expect(screen.getByTestId('subagent-workspace-stop-status')).toHaveTextContent(
      'subagent_stop_cleanup_unknown'
    )
    expect(host.onSteer).not.toHaveBeenCalled()
    view.rerender(<SubagentWorkspace {...host} runId="run-2" />)
    expect(screen.queryByTestId('subagent-workspace-stop-status')).not.toBeInTheDocument()
    view.rerender(<SubagentWorkspace {...host} canStop={false} />)
    expect(screen.queryByTestId('subagent-workspace-stop')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('subagent-workspace-back'))
    expect(host.onStop).toHaveBeenCalledTimes(1)
  })

  test('old targets only request output and never request a private transcript', async () => {
    const host = props()
    render(<SubagentWorkspace {...host} canReadTranscript={false} canSteer={false} />)
    await waitFor(() => expect(host.onReadArtifact).toHaveBeenCalledWith('agent-1', 'output', 0))
    expect(screen.queryByText('workbench.subagent_detail_transcript')).not.toBeInTheDocument()
    expect(screen.getByTestId('subagent-workspace-send')).toBeDisabled()
  })

  test('failure to save a client recovery handle prevents sending and preserves the draft', async () => {
    const host = props()
    host.onCommandIntent = vi.fn().mockRejectedValue(new Error('storage quota'))
    render(<SubagentWorkspace {...host} />)
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), {
      target: { value: 'preserve this intent' },
    })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    await waitFor(() =>
      expect(screen.getByTestId('subagent-workspace-commands')).toHaveTextContent(
        'local_intent_unavailable'
      )
    )
    expect(host.onSteer).not.toHaveBeenCalled()
    expect(screen.getByTestId('subagent-workspace-input')).toHaveValue('preserve this intent')
  })

  test('live child actions guide or interrupt the selected local row and can interrupt a draft', async () => {
    const host = props()
    host.onQueueFollowup = vi.fn(() => true)
    host.onGuideQueuedFollowup = vi.fn()
    host.onInterruptQueuedFollowup = vi.fn()
    host.onInterruptAndSend = vi.fn(async (agentId, _body, clientMessageId) => ({
      agentId, clientMessageId, messageId: 'immediate', accepted: true, queued: true, status: 'queued_live',
    }))
    render(<SubagentWorkspace {...host} conversationMessages={[]} conversationActive
      queuedFollowups={[{ id: 'selected', content: 'steer this worker', status: 'queued', createdAt: '' }]} />)
    fireEvent.click(await screen.findByTestId('queue-guidance-button-selected'))
    expect(host.onGuideQueuedFollowup).toHaveBeenCalledWith('selected')
    fireEvent.click(screen.getByTestId('queue-interrupt-button-selected'))
    expect(host.onInterruptQueuedFollowup).toHaveBeenCalledWith('selected')
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), { target: { value: 'answer now' } })
    fireEvent.click(screen.getByTestId('send-mode-menu-button'))
    fireEvent.click(screen.getByTestId('interrupt-and-send-option'))
    await waitFor(() => expect(host.onInterruptAndSend).toHaveBeenCalledWith(
      'agent-1', 'answer now', expect.stringMatching(/^cmd:0:/)
    ))
    expect(host.onQueueFollowup).not.toHaveBeenCalled()
    expect(host.onSteer).not.toHaveBeenCalled()
  })

  test('default busy input queues and explicit guidance keeps the original running owner', async () => {
    const host = props()
    host.onQueueFollowup = vi.fn(() => true)
    host.onSteer = vi.fn(async (agentId, _message, clientMessageId) => ({
      agentId,
      clientMessageId,
      messageId: 'guide',
      accepted: true,
      queued: true,
      status: 'queued_live',
    }))
    const view = render(<SubagentWorkspace {...host} conversationMessages={[]} conversationActive />)
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), {
      target: { value: 'next response' },
    })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    expect(host.onQueueFollowup).toHaveBeenCalledWith('next response')
    expect(host.onSteer).not.toHaveBeenCalled()
    expect(screen.getByTestId('subagent-workspace-input')).toHaveValue('')

    view.rerender(<SubagentWorkspace
      {...host}
      conversationMessages={[]}
      conversationActive
      queuedFollowups={[{
        id: 'local-followup',
        content: 'next response',
        status: 'queued',
        createdAt: '',
      }]}
      onCancelQueuedFollowup={vi.fn()}
    />)
    expect(await screen.findByTestId('conversation-queue-row-local-followup')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), {
      target: { value: 'guide this run' },
    })
    fireEvent.click(screen.getByTestId('send-mode-menu-button'))
    expect(screen.queryByTestId('interrupt-and-send-option')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('guide-current-turn-option'))
    await waitFor(() => expect(host.onSteer).toHaveBeenCalledWith(
      'agent-1', 'guide this run', expect.stringMatching(/^cmd:0:/)
    ))
    const guidanceId = vi.mocked(host.onSteer).mock.calls[0][2]
    expect(await screen.findByTestId(`conversation-queue-row-${guidanceId}`)).toBeInTheDocument()
    expect(screen.queryByTestId(`queue-cancel-button-${guidanceId}`)).not.toBeInTheDocument()
  })

  test('ordinary send during initial streaming load uses the authoritative running state', () => {
    const host = props()
    host.onQueueFollowup = vi.fn(() => true)
    render(<SubagentWorkspace {...host} conversationMessages={[]} conversationActive={false} conversationLoading />)
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), {
      target: { value: 'wait for this reply' },
    })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    expect(host.onQueueFollowup).toHaveBeenCalledWith('wait for this reply')
    expect(host.onSteer).not.toHaveBeenCalled()
  })

  test('keeps the draft and retires the unsent intent when ownership changes during preparation', async () => {
    const host = props()
    let finishPreparation = () => {}
    host.onCommandIntent = vi.fn(() => new Promise<void>(resolve => { finishPreparation = resolve }))
    host.onCommandUpdate = vi.fn()
    const view = render(<SubagentWorkspace {...host} conversationMessages={[]} conversationRunId="first" />)
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), {
      target: { value: 'preserve until submission' },
    })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    expect(screen.getByTestId('subagent-workspace-input')).toHaveValue('preserve until submission')
    view.rerender(<SubagentWorkspace {...host} conversationMessages={[]} conversationRunId="changed" />)
    await act(async () => { finishPreparation() })
    expect(host.onSteer).not.toHaveBeenCalled()
    expect(host.onCommandUpdate).toHaveBeenCalledWith(expect.objectContaining({
      status: 'rejected', message: 'preserve until submission',
    }))
    expect(screen.getByTestId('subagent-workspace-input')).toHaveValue('preserve until submission')
  })

  test('confirmed refusal restores only the untouched draft and retries only on a new submit', async () => {
    const host = props()
    host.onSteer = vi.fn(async (agentId, _message, clientMessageId) => ({
      agentId,
      clientMessageId,
      accepted: false,
      queued: false,
      status: 'rejected',
      reasonCode: 'stale_client_message_epoch',
    }))
    render(<SubagentWorkspace {...host} conversationMessages={[]} />)
    const field = screen.getByTestId('subagent-workspace-input')
    fireEvent.change(field, { target: { value: 'follow up' } })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    await waitFor(() => expect(field).toHaveValue('follow up'))
    expect(host.onSteer).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('chat-input-error')).toHaveTextContent('subagent_command_rejected')

    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    await waitFor(() => expect(host.onSteer).toHaveBeenCalledTimes(2))
    const firstId = vi.mocked(host.onSteer).mock.calls[0][2]
    expect(vi.mocked(host.onSteer).mock.calls[1][2]).not.toBe(firstId)
  })

  test('typed rejection before dispatch restores the draft and settles its recovery handle', async () => {
    const host = props()
    host.onSteer = vi.fn().mockRejectedValue(new RuntimeInputRejectedError('owner changed before send'))
    host.onCommandUpdate = vi.fn()
    render(<SubagentWorkspace {...host} conversationMessages={[]} />)
    const field = screen.getByTestId('subagent-workspace-input')
    fireEvent.change(field, { target: { value: 'follow up' } })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    await waitFor(() => expect(host.onCommandUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'rejected', message: 'follow up' })
    ))
    expect(field).toHaveValue('follow up')
    expect(screen.getByTestId('chat-input-error')).toHaveTextContent('owner changed before send')
    expect(host.onSteer).toHaveBeenCalledTimes(1)
  })

  test('one unresolved queued identity has one display row and only the lookup action', async () => {
    const host = props()
    const clientMessageId = 'cmd:0:local'
    host.queuedFollowups = [{
      id: clientMessageId,
      content: 'check the original submission',
      status: 'unknown',
      createdAt: '',
    }]
    host.commandHistory = [{
      clientMessageId,
      message: 'check the original submission',
      status: 'unknown',
    }]
    host.onLookupCommand = vi.fn().mockResolvedValue(null)
    host.onCancelQueuedFollowup = vi.fn()
    render(<SubagentWorkspace {...host} conversationMessages={[]} />)
    await waitFor(() => expect(
      screen.getAllByTestId(`conversation-queue-row-${clientMessageId}`)
    ).toHaveLength(1))
    expect(screen.queryByTestId(`queue-cancel-button-${clientMessageId}`)).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId(`queue-check-button-${clientMessageId}`))
    expect(host.onLookupCommand).toHaveBeenCalledWith('agent-1', clientMessageId)
    expect(host.onSteer).not.toHaveBeenCalled()
  })

  test('uses the submitted transport identity when checking a local queued entry', async () => {
    const host = props()
    host.queuedFollowups = [{
      id: 'local-only', subagentClientMessageId: 'cmd:2:submitted',
      content: 'check the original submission', status: 'unknown', createdAt: '',
    }]
    host.commandHistory = [{
      clientMessageId: 'cmd:2:submitted', message: 'check the original submission', status: 'unknown',
    }]
    host.onLookupCommand = vi.fn().mockResolvedValue(null)
    render(<SubagentWorkspace {...host} conversationMessages={[]} />)
    fireEvent.click(await screen.findByTestId('queue-check-button-local-only'))
    expect(host.onLookupCommand).toHaveBeenCalledWith('agent-1', 'cmd:2:submitted')
    expect(screen.queryByTestId('conversation-queue-row-cmd:2:submitted')).not.toBeInTheDocument()
  })

  test('a pending direct send leaves new draft text alone when it is refused', async () => {
    const host = props()
    let reject: (receipt: Awaited<ReturnType<typeof host.onSteer>>) => void = () => {}
    host.onSteer = vi.fn(() => new Promise(resolve => { reject = resolve }))
    render(<SubagentWorkspace {...host} conversationMessages={[]} />)
    const field = screen.getByTestId('subagent-workspace-input')
    fireEvent.change(field, { target: { value: 'old input' } })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    await waitFor(() => expect(host.onSteer).toHaveBeenCalledTimes(1))
    fireEvent.change(field, { target: { value: 'new draft' } })
    const clientMessageId = vi.mocked(host.onSteer).mock.calls[0][2]
    await act(async () => reject({
      agentId: 'agent-1',
      clientMessageId,
      accepted: false,
      queued: false,
      status: 'rejected',
    }))
    expect(field).toHaveValue('new draft')
  })

  test('a proven refusal after the detail closes restores the original owned draft', async () => {
    const host = props()
    let reject: (receipt: Awaited<ReturnType<typeof host.onSteer>>) => void = () => {}
    host.onSteer = vi.fn(() => new Promise(resolve => { reject = resolve }))
    host.onRestoreUnsentDraft = vi.fn()
    const view = render(<SubagentWorkspace {...host} conversationMessages={[]} />)
    fireEvent.change(screen.getByTestId('subagent-workspace-input'), { target: { value: 'original draft' } })
    fireEvent.click(screen.getByTestId('subagent-workspace-send'))
    await waitFor(() => expect(host.onSteer).toHaveBeenCalledTimes(1))
    const clientMessageId = vi.mocked(host.onSteer).mock.calls[0][2]
    view.unmount()
    await act(async () => reject({
      agentId: 'agent-1', clientMessageId, accepted: false, queued: false, status: 'rejected',
    }))
    expect(host.onRestoreUnsentDraft).toHaveBeenCalledExactlyOnceWith('original draft')
  })
})
