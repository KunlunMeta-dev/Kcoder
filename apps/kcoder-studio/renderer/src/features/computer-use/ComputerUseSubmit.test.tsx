import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { ComputerUseSubmit } from './ComputerUseSubmit'
import { captureLocalExecutorReadSource, requestLocalExecutor } from '@/host/localExecutor'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/host/localExecutor', () => ({
  captureLocalExecutorReadSource: vi.fn(),
  requestLocalExecutor: vi.fn(),
}))
beforeEach(() => {
  vi.mocked(captureLocalExecutorReadSource).mockReset().mockReturnValue(() => true)
  vi.mocked(requestLocalExecutor).mockReset()
})
test('pending checks can be cancelled and late results cannot approve a reopened dialog', async () => {
  let resolveFirst!: (value: { canControl: boolean }) => void
  let resolveSecond!: (value: { canControl: boolean }) => void
  const first = new Promise<{ canControl: boolean }>(resolve => {
    resolveFirst = resolve
  })
  const second = new Promise<{ canControl: boolean }>(resolve => {
    resolveSecond = resolve
  })
  vi.mocked(requestLocalExecutor).mockReturnValueOnce(first).mockReturnValueOnce(second)
  const confirm = vi.fn()
  render(<ComputerUseSubmit serverId="local" prompt="test" disabled={false} onConfirm={confirm} />)
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  const firstSignal = vi.mocked(requestLocalExecutor).mock.calls[0][2]?.signal
  expect(screen.getByTestId('computer-use-cancel')).toBeEnabled()
  fireEvent.click(screen.getByTestId('computer-use-cancel'))
  expect(firstSignal?.aborted).toBe(true)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  await act(async () => resolveFirst({ canControl: true }))
  expect(screen.getByTestId('computer-use-confirm')).toBeDisabled()
  expect(screen.getByText('computerUse.checking')).toBeInTheDocument()
  await act(async () => resolveSecond({ canControl: false }))
  expect(screen.getByText('computerUse.unavailable')).toBeInTheDocument()
  expect(screen.getByTestId('computer-use-confirm')).toBeDisabled()
  expect(confirm).not.toHaveBeenCalled()
})
test('checks the selected task connection and confirms only this prompt', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue({ canControl: true })
  const confirm = vi.fn()
  render(
    <ComputerUseSubmit
      serverId="local"
      taskId="desktop-task"
      prompt="test task"
      disabled={false}
      onConfirm={confirm}
    />
  )
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  const approve = screen.getByTestId('computer-use-confirm')
  await waitFor(() => expect(approve).toBeEnabled())
  expect(requestLocalExecutor).toHaveBeenCalledWith(
    'runtime.computerUse.status',
    { serverId: 'local', taskId: 'desktop-task' },
    { signal: expect.any(AbortSignal) }
  )
  act(() => {
    fireEvent.click(approve)
    fireEvent.click(approve)
  })
  expect(confirm).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
test.each([
  { serverId: 'new-target', taskId: 'original-task' },
  { serverId: 'original-target', taskId: 'new-task' },
])('switching to $serverId/$taskId releases the original preflight', async next => {
  let finish!: (value: { canControl: boolean }) => void
  vi.mocked(requestLocalExecutor).mockReturnValue(new Promise(resolve => { finish = resolve }))
  const confirm = vi.fn()
  const props = { prompt: 'task', disabled: false, onConfirm: confirm }
  const { rerender } = render(
    <ComputerUseSubmit serverId="original-target" taskId="original-task" {...props} />
  )
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  const signal = vi.mocked(requestLocalExecutor).mock.calls[0][2]?.signal
  rerender(<ComputerUseSubmit {...next} {...props} />)
  expect(signal?.aborted).toBe(true)
  await act(async () => finish({ canControl: true }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(confirm).not.toHaveBeenCalled()
})

test('changing the selected account closes an in-flight approval', async () => {
  let finish!: (value: { canControl: boolean }) => void
  vi.mocked(requestLocalExecutor).mockReturnValue(new Promise(resolve => { finish = resolve }))
  render(<ComputerUseSubmit serverId="account-target" prompt="task" disabled={false} onConfirm={vi.fn()} />)
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  const signal = vi.mocked(requestLocalExecutor).mock.calls[0][2]?.signal
  act(() => notifyAccountContextChange('unrelated-target'))
  expect(screen.getByTestId('computer-use-checking')).toBeInTheDocument()
  act(() => notifyAccountContextChange('account-target'))
  expect(signal?.aborted).toBe(true)
  await act(async () => finish({ canControl: true }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

test('a changed executor cannot submit from a previously checked dialog', async () => {
  let sourceCurrent = true
  vi.mocked(captureLocalExecutorReadSource).mockReturnValue(() => sourceCurrent)
  vi.mocked(requestLocalExecutor).mockResolvedValue({ canControl: true })
  const confirm = vi.fn()
  render(<ComputerUseSubmit serverId="source-target" prompt="task" disabled={false} onConfirm={confirm} />)
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  const button = screen.getByTestId('computer-use-confirm')
  await waitFor(() => expect(button).toBeEnabled())
  sourceCurrent = false
  fireEvent.click(button)
  expect(confirm).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
test('unavailable desktop cannot be approved and cancelling does not submit', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue({ canControl: false })
  const confirm = vi.fn()
  render(<ComputerUseSubmit serverId="local" prompt="test" disabled={false} onConfirm={confirm} />)
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  await screen.findByText('computerUse.unavailable')
  expect(screen.getByTestId('computer-use-confirm')).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'computerUse.cancel' }))
  expect(confirm).not.toHaveBeenCalled()
})
test('editing the task invalidates the open approval snapshot', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue({ canControl: true })
  const props = { serverId: 'local', disabled: false, onConfirm: vi.fn() }
  const { rerender } = render(<ComputerUseSubmit {...props} prompt="first" />)
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  await waitFor(() => expect(screen.getByTestId('computer-use-confirm')).toBeEnabled())
  rerender(<ComputerUseSubmit {...props} prompt="changed" />)
  expect(screen.getByTestId('computer-use-confirm')).toBeDisabled()
})

test('opening or cancelling approval never submits the surrounding composer form', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue({ canControl: false })
  const submit = vi.fn((event: React.FormEvent) => event.preventDefault())
  render(
    <form onSubmit={submit}>
      <ComputerUseSubmit serverId="local" prompt="test" disabled={false} onConfirm={vi.fn()} />
    </form>
  )
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  await screen.findByText('computerUse.unavailable')
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'computerUse.cancel' }))
  expect(submit).not.toHaveBeenCalled()
})

test('existing MCP choice is explained without granting or submitting control', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue({
    canControl: false,
    reason: 'existing_windows_mcp_requires_choice',
  })
  const confirm = vi.fn()
  render(
    <ComputerUseSubmit
      serverId="local"
      prompt="keep this task"
      disabled={false}
      onConfirm={confirm}
    />
  )
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  await screen.findByText('computerUse.existingMcp')
  expect(screen.getByTestId('computer-use-confirm')).toBeDisabled()
  expect(screen.getByText('keep this task')).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('computer-use-cancel'))
  expect(confirm).not.toHaveBeenCalled()
})

test('approved session can revoke while busy without running another availability check', async () => {
  const { computerUseConsent } = await import('@/kcoder/computerUseConsent')
  computerUseConsent.grant('local-revoke', 'task', {}, {})
  const revoke = vi.fn()
  render(
    <ComputerUseSubmit
      serverId="local-revoke"
      taskId="task"
      prompt=""
      disabled
      onRevoke={revoke}
      onConfirm={vi.fn()}
    />
  )
  expect(screen.getByTestId('computer-use-submit')).toBeEnabled()
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  expect(computerUseConsent.has('local-revoke', 'task')).toBe(false)
  expect(revoke).toHaveBeenCalledOnce()
  expect(requestLocalExecutor).not.toHaveBeenCalled()
})

test('an unresponsive preflight releases its read and can be retried in the dialog', async () => {
  vi.useFakeTimers()
  try {
    vi.mocked(requestLocalExecutor)
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce({ canControl: true })
    render(
      <ComputerUseSubmit serverId="timeout" prompt="task" disabled={false} onConfirm={vi.fn()} />
    )
    fireEvent.click(screen.getByTestId('computer-use-submit'))
    const signal = vi.mocked(requestLocalExecutor).mock.calls[0][2]?.signal
    await act(() => vi.advanceTimersByTimeAsync(10000))
    expect(signal?.aborted).toBe(true)
    expect(screen.getByRole('alert')).toHaveTextContent('computerUse.checkFailed')
    expect(screen.queryByTestId('computer-use-checking')).not.toBeInTheDocument()
    expect(screen.getByTestId('computer-use-confirm')).toBeDisabled()
    await act(async () => fireEvent.click(screen.getByTestId('computer-use-retry-check')))
    expect(screen.getByTestId('computer-use-confirm')).toBeEnabled()
    fireEvent.click(screen.getByTestId('computer-use-cancel'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  } finally {
    vi.useRealTimers()
  }
})

test('text-only models keep desktop authorization with an accessibility limitation', async () => {
  vi.mocked(requestLocalExecutor).mockResolvedValue({ canControl: true })
  render(
    <ComputerUseSubmit
      serverId="local"
      prompt="observe"
      disabled={false}
      modelSupportsImages={false}
      onConfirm={vi.fn()}
    />
  )
  fireEvent.click(screen.getByTestId('computer-use-submit'))
  await waitFor(() => expect(screen.getByTestId('computer-use-confirm')).toBeEnabled())
  expect(screen.getByTestId('computer-use-accessibility-only')).toHaveTextContent(
    'computerUse.accessibilityOnly'
  )
})
