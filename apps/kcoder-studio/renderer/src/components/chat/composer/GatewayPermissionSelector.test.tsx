import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { GatewayPermissionSelector } from './GatewayPermissionSelector'
import { readExecutionDefaults } from '@/features/execution-settings/executionSettingsApi'
import { turnPermissionParams } from '@/kcoder/gatewayTurnPermissions'

vi.mock('@/features/execution-settings/executionSettingsApi', () => ({ readExecutionDefaults: vi.fn() }))

afterEach(() => {
  document.head.innerHTML = ''
  vi.mocked(readExecutionDefaults).mockReset()
})

test('fresh Studio conversations show Ask with only the three Studio choices in order', () => {
  document.head.innerHTML = '<meta name="kcoder-rpc-token" content="test">'
  const onChange = vi.fn()
  render(<GatewayPermissionSelector freshConversation onChange={onChange} />)
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('composer-permission-selector'))
  expect(screen.getAllByRole('menuitemradio').map(item => item.dataset.testid)).toEqual([
    'permission-mode-ask', 'permission-mode-yolo', 'permission-mode-auto',
  ])
  expect(screen.getByTestId('permission-mode-ask')).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(screen.getByTestId('permission-mode-yolo'))
  expect(onChange).toHaveBeenCalledWith('yolo')
  expect(screen.queryByRole('menu')).not.toBeInTheDocument()
})

test('a legacy session selection stays current without becoming selectable', () => {
  document.head.innerHTML = '<meta name="kcoder-rpc-token" content="test">'
  const onChange = vi.fn()
  render(<GatewayPermissionSelector value="bypass" onChange={onChange} />)
  const trigger = screen.getByTestId('composer-permission-selector')
  expect(trigger.getAttribute('aria-label')).toMatch(/Bypass approvals|绕过审批|permission_mode_bypass/)
  fireEvent.click(trigger)
  expect(screen.queryByTestId('permission-mode-bypass')).not.toBeInTheDocument()
  expect(screen.queryByRole('menuitemradio', { checked: true })).not.toBeInTheDocument()
  expect(onChange).not.toHaveBeenCalled()
})

test.each(['ask', 'yolo'] as const)('opening a fresh composer reads the target override %s without editing it', async mode => {
  document.head.innerHTML = '<meta name="kcoder-rpc-token" content="test">'
  const onChange = vi.fn()
  vi.mocked(readExecutionDefaults).mockResolvedValue({
    persistedPermissionMode: mode, effectivePermissionMode: mode, cliPermissionModeOverride: null,
  })
  render(<GatewayPermissionSelector freshConversation onChange={onChange}
    permissionTarget={{ serverId: 'configured-target', ownerKey: 'target-owner', isCurrent: () => true }} />)
  expect(readExecutionDefaults).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('composer-permission-selector'))
  await waitFor(() => expect(screen.getByTestId(`permission-mode-${mode}`)).toHaveAttribute('aria-checked', 'true'))
  expect(readExecutionDefaults).toHaveBeenCalledExactlyOnceWith('configured-target')
  expect(onChange).not.toHaveBeenCalled()
})

test('permission override requires a supporting server and rejects unknown modes', () => {
  expect(turnPermissionParams({}, {})).toEqual({})
  expect(() => turnPermissionParams({ model_config: { permission_mode: 'yolo' } }, {})).toThrow(
    'does not support'
  )
  expect(() =>
    turnPermissionParams(
      { model_config: { permission_mode: 'unsafe-unknown' } },
      { supportsExperimental: () => true }
    )
  ).toThrow('Unsupported')
  expect(
    turnPermissionParams(
      { model_config: { permission_mode: 'ask' } },
      { supportsExperimental: () => true }
    )
  ).toEqual({ permissionMode: 'ask' })
})
