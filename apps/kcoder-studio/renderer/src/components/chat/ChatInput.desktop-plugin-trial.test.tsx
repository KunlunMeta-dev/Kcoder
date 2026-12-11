import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, test, vi } from 'vitest'
import { ChatInput } from './ChatInput'
import { projectChatControls, projectWorkControls } from './composer/ChatInput.test-support'
import '@/i18n'

const executor = vi.hoisted(() => ({ status: vi.fn() }))
vi.mock('@/host/localExecutor', async importOriginal => ({
  ...await importOriginal<typeof import('@/host/localExecutor')>(),
  captureLocalExecutorReadSource: () => () => true,
  requestLocalExecutor: executor.status,
}))

const trial = '[$KCoder Windows Computer Use](plugin://kcoder-windows-computer-use@kcoder-bundled) 请只读列出窗口标题。'

beforeEach(() => {
  executor.status.mockReset()
})

test('a desktop plugin trial hands the existing draft to the approval dialog before sending', async () => {
  executor.status.mockResolvedValue({ canControl: true })
  const onSubmit = vi.fn()
  render(<ChatInput value={trial} onChange={vi.fn()} onSubmit={onSubmit} disabled={false}
    variant="desktop" projectChat={projectChatControls({})}
    projectWork={projectWorkControls({ currentRuntimeDeviceId: 'local-windows' })} />)

  await userEvent.click(screen.getByTestId('send-message-button'))
  const confirm = await screen.findByTestId('computer-use-confirm')
  expect(executor.status).toHaveBeenCalledWith('runtime.computerUse.status',
    { serverId: 'local-windows' }, expect.anything())
  expect(onSubmit).not.toHaveBeenCalled()
  expect(screen.getByTestId('computer-use-approval')).toHaveTextContent('请只读列出窗口标题。')

  await userEvent.click(confirm)
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(trial, {
    computerUse: { approved: true, target: 'local_windows_desktop' },
  })
})

test('an unavailable desktop cannot send the trial as an ordinary prompt', async () => {
  executor.status.mockResolvedValue({ canControl: false, reason: 'interactive_desktop_required' })
  const onSubmit = vi.fn()
  render(<ChatInput value={trial} onChange={vi.fn()} onSubmit={onSubmit} disabled={false}
    variant="desktop" projectChat={projectChatControls({})}
    projectWork={projectWorkControls({ currentRuntimeDeviceId: 'local-windows' })} />)

  await userEvent.click(screen.getByTestId('send-message-button'))
  const confirm = await screen.findByTestId('computer-use-confirm')
  expect(confirm).toBeDisabled()
  expect(onSubmit).not.toHaveBeenCalled()
})
