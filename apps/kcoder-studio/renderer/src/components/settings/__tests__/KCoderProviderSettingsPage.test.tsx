import { navigateTo } from '@/lib/navigation'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { initialWorkbenchState } from '@/features/workbench/workbenchReducer'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { KCoderProviderSettingsPage } from '../KCoderProviderSettingsPage'
import { fetchGatewayServers } from '@/kcoder/gatewayRpc'
import {
  applyProviderSettings,
  discoverProviderSettingsModels,
  probeProviderSettings,
  clearProviderUserOverride,
  deleteProviderSettings,
  readProviderSettings,
  readProviderTemplates,
  saveProviderSettings,
} from '@/kcoder/providerSettings'
import '@/i18n'

vi.mock('@/kcoder/gatewayRpc', () => ({ fetchGatewayServers: vi.fn() }))
// The independent policy workspace has its own Gateway/native/browser consumer suites.
vi.mock('@/features/model-policies/NativeModelPolicyWorkspace', () => ({
  NativeModelPolicyWorkspace: () => null,
}))
vi.mock('@/kcoder/configTemplates', () => ({
  listSettingsTemplates: vi.fn(async () => ({ templates: [], defaultId: undefined })),
  readSettingsTemplate: vi.fn(),
  saveSettingsTemplate: vi.fn(),
  deleteSettingsTemplate: vi.fn(),
  setDefaultSettingsTemplate: vi.fn(),
}))
vi.mock('@/kcoder/providerSettings', () => ({
  probeProviderSettings: vi.fn(),
  discoverProviderSettingsModels: vi.fn(),
  clearProviderUserOverride: vi.fn(),
  readProviderTemplates: vi.fn(),
  applyProviderSettings: vi.fn(),
  deleteProviderSettings: vi.fn(),
  readProviderSettings: vi.fn(),
  saveProviderSettings: vi.fn(),
}))

// Remote-target cases explicitly choose their fixture target; the UI now defaults locally.
async function renderProviderSettings() {
  const result = render(<KCoderProviderSettingsPage />)
  const response = vi.mocked(fetchGatewayServers).mock.results.at(-1)?.value
  const servers = await Promise.resolve(response).catch(() => [])
  if (servers?.length) {
    await waitFor(() =>
      expect(
        screen.getByTestId('provider-target').querySelector(`option[value="${servers[0].id}"]`)
      ).not.toBeNull()
    )
    fireEvent.change(screen.getByTestId('provider-target'), { target: { value: servers[0].id } })
  }
  return result
}

const profile = {
  id: 'custom',
  apiFormat: 'openai_chat_completions',
  endpoint: 'https://example.invalid/v1',
  model: 'user-model',
  contextWindowTokens: 32000,
  maxOutputTokens: 4096,
  apiKeyConfigured: true,
  isDefault: true,
}

test('restores the target connection observation without testing on page entry', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({ profiles: [{ ...profile, connectionCheck: {
    provider: profile.id, model: profile.model, revision: 'saved', configurationRevision: 'effective',
    success: true, checkedAtMs: 1795250000000, latencyMs: 42,
  } }], restartRequired: false })
  await renderProviderSettings()
  const status = await screen.findByTestId('provider-connection-status')
  expect(status).toHaveAttribute('data-status', 'connected')
  expect(status.title).toContain('42 ms')
  expect(probeProviderSettings).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.getByTestId('provider-refresh')).toBeEnabled())
})

test('explicit refresh uses connectivity-only checks and rereads persistent results', async () => {
  const sibling = { ...profile, model: 'second-model', isDefault: false }
  const snapshot = { profiles: [profile, sibling], restartRequired: false,
    supportsMultipleModels: true, supportsIndependentProbe: true, supportsConnectivityProbe: true, revision: 'saved' }
  vi.mocked(readProviderSettings).mockResolvedValue(snapshot)
  let finishFirst!: (value: Awaited<ReturnType<typeof probeProviderSettings>>) => void
  vi.mocked(probeProviderSettings).mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve }))
    .mockResolvedValueOnce({ provider: sibling.id, model: sibling.model, revision: 'saved',
      configurationRevision: 'effective', success: true })
  await renderProviderSettings()
  expect(probeProviderSettings).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.getByTestId('provider-refresh')).toBeEnabled())
  await act(async () => { fireEvent.click(screen.getByTestId('provider-refresh')) })
  await waitFor(() => expect(probeProviderSettings).toHaveBeenCalledTimes(1))
  expect(probeProviderSettings).toHaveBeenNthCalledWith(1, 'remote', profile, 'saved', undefined, { connectivityOnly: true })
  await waitFor(() => expect(screen.getAllByTestId('provider-connection-status')[0]).toHaveAttribute('data-status', 'checking'))
  const failed = { provider: profile.id, model: profile.model, revision: 'saved',
    configurationRevision: 'effective', success: false, errorType: 'authentication', checkedAtMs: 1795250000000, connectivityOnly: true }
  vi.mocked(readProviderSettings).mockResolvedValue({ ...snapshot, profiles: [
    { ...profile, connectionCheck: failed }, { ...sibling, connectionCheck: { ...failed, model: sibling.model, success: true } },
  ] })
  await act(async () => finishFirst(failed))
  await waitFor(() => expect(probeProviderSettings).toHaveBeenCalledTimes(2))
  expect(probeProviderSettings).toHaveBeenNthCalledWith(2, 'remote', sibling, 'saved', undefined, { connectivityOnly: true })
  await waitFor(() => expect(screen.getByTestId('provider-refresh')).toBeEnabled())
  expect(screen.getAllByTestId('provider-connection-status').map(element => element.dataset.status))
    .toEqual(['failed', 'connected'])
  expect(screen.getAllByTestId('provider-connection-status')[0].title).toContain('仅检查服务连通性')
})

test('refresh on an older target only reloads the settings', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({ profiles: [profile], restartRequired: false,
    supportsIndependentProbe: true, revision: 'saved' })
  await renderProviderSettings()
  await waitFor(() => expect(screen.getByTestId('provider-refresh')).toBeEnabled())
  const reads = vi.mocked(readProviderSettings).mock.calls.length
  fireEvent.click(screen.getByTestId('provider-refresh'))
  await waitFor(() => expect(readProviderSettings).toHaveBeenCalledTimes(reads + 1))
  expect(probeProviderSettings).not.toHaveBeenCalled()
})

test('a refresh configuration error displays the translated message', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({ profiles: [profile], restartRequired: false,
    supportsIndependentProbe: true, supportsConnectivityProbe: true, revision: 'saved' })
  vi.mocked(probeProviderSettings).mockRejectedValueOnce(new Error('[provider_probe_configuration] Configuration unavailable'))
  await renderProviderSettings()
  await waitFor(() => expect(screen.getByTestId('provider-refresh')).toBeEnabled())
  fireEvent.click(screen.getByTestId('provider-refresh'))
  expect(await screen.findByText('当前模型配置或凭据不可用于连接检查。')).toBeVisible()
})

test('a legacy provider with missing limits can be completed by entering its model alone', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({ profiles: [{ ...profile, model: '', contextWindowTokens: null,
    maxOutputTokens: null, executionReady: false, configurationError: 'model_limits_missing' }], restartRequired: false });
  await renderProviderSettings();
  fireEvent.click(await screen.findByTestId('provider-edit-custom'));
  expect(screen.getByTestId('provider-model')).toHaveValue('');
  expect(screen.getByTestId('provider-contextWindowTokens')).toHaveProperty('value', '');
  expect(screen.getByTestId('provider-maxOutputTokens')).toHaveProperty('value', '');
  expect(screen.getByText('配置未完成')).toBeInTheDocument();
  expect(saveProviderSettings).not.toHaveBeenCalled();
  expect(probeProviderSettings).not.toHaveBeenCalled();
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'legacy-model' } });
  fireEvent.submit(screen.getByTestId('provider-form'));
  await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledWith('remote', expect.objectContaining({
    model: 'legacy-model', contextWindowTokens: 262_144, maxOutputTokens: 32_768,
  })));
});

async function findProviderAction(id: string) {
  if (screen.queryByTestId(id)) return screen.getByTestId(id)
  const triggers = await screen.findAllByTestId(/^provider-actions-/)
  for (const trigger of triggers.filter(element => !element.dataset.testid?.endsWith('-menu'))) {
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
    if (screen.queryByTestId(id)) return screen.getByTestId(id)
    fireEvent.click(trigger)
  }
  return screen.findByTestId(id)
}

test('model list distinguishes the target default from each API default and credential configuration status', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsMultipleModels: true,
    profiles: [
      { ...profile, isProviderDefault: true },
      { ...profile, id: 'peer-api', model: 'peer-model', isDefault: false, isProviderDefault: true },
      { ...profile, model: 'sibling-model', isDefault: false, isProviderDefault: false },
    ],
    restartRequired: false,
  })
  await renderProviderSettings()
  const selected = await screen.findByTestId('provider-edit-custom::user-model')
  const peer = screen.getByTestId('provider-edit-peer-api::peer-model')
  const sibling = screen.getByRole('button', { name: /sibling-model/ })
  expect(within(sibling).queryByText('目标默认')).not.toBeInTheDocument()
  expect(within(sibling).queryByText('API 默认模型')).not.toBeInTheDocument()
  expect(within(selected).getByText('目标默认')).toBeInTheDocument()
  expect(within(peer).queryByText('目标默认')).not.toBeInTheDocument()
  for (const row of [selected, peer]) {
    expect(within(row).getByText('API 默认模型')).toBeInTheDocument()
    expect(within(row).getByTitle('凭据配置存在，不代表已通过连接验证。')).toHaveTextContent('已配置密钥')
  }
  expect(probeProviderSettings).not.toHaveBeenCalled()
})

test('a new API draft starts selected as the default for an empty target', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({ profiles: [], restartRequired: false })
  await renderProviderSettings()
  const add = await screen.findByTestId('provider-new')
  await waitFor(() => expect(add).toBeEnabled())
  fireEvent.click(add)
  expect(screen.getByTestId('provider-default')).toBeChecked()
})

test('model overview shows the list first and opens the private editor only on an explicit action', async () => {
  await renderProviderSettings()
  await screen.findByTestId('provider-edit-custom')
  expect(screen.getByTestId('provider-configured-models')).toHaveAttribute('open')
  for (const id of [
    'provider-identity',
    'provider-effective-details',
    'provider-configuration-details',
  ]) {
    expect(screen.getByTestId(id)).not.toHaveAttribute('open')
  }
  expect(screen.queryByTestId('provider-migration-open')).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-form')).not.toBeVisible()
  fireEvent.click(screen.getByTestId('provider-edit-custom'))
  expect(screen.getByTestId('provider-form')).toBeVisible()
  fireEvent.change(screen.getByTestId('provider-apiKey'), {
    target: { value: 'private-unsaved-draft' },
  })
  fireEvent.click(screen.getByTestId('provider-editor-close'))
  expect(screen.getByTestId('provider-form')).not.toBeVisible()
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(saveProviderSettings).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('provider-new'))
  expect(screen.getByTestId('provider-form')).toBeVisible()
  expect(screen.getByTestId('provider-model')).toHaveValue('')
})

test('both edit entries preserve the saved Tailscale endpoint without applying a local template', async () => {
  const endpoint = 'http://100.64.0.64:8085/v1'
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, endpoint }],
    restartRequired: false,
  })
  vi.mocked(readProviderTemplates).mockResolvedValue({
    templates: [{ ...template, id: 'local-openai', endpoint: 'http://127.0.0.1:8085/v1' }],
    supportsAuthenticationPolicy: true,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.getByTestId('provider-endpoint')).toHaveValue(endpoint)
  fireEvent.click(screen.getByTestId('provider-editor-close'))
  screen.getByTestId('provider-form').scrollIntoView = vi.fn()
  fireEvent.click(screen.getByTestId('provider-edit-configuration-effectiveProfile'))
  await act(async () => {
    await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()))
  })
  expect(screen.getByTestId('provider-endpoint')).toHaveValue(endpoint)
  expect(saveProviderSettings).not.toHaveBeenCalled()
  expect(probeProviderSettings).not.toHaveBeenCalled()
  expect(applyProviderSettings).not.toHaveBeenCalled()
})

test('lost save response requires reading and explicitly reviewing the target before another save', async () => {
  vi.mocked(saveProviderSettings).mockRejectedValueOnce(
    Object.assign(new Error('fixture-secret'), { reason: 'connection' })
  )
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-apiKey'), {
    target: { value: 'draft-fixture-secret' },
  })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(await screen.findByTestId('provider-save-recovery')).toHaveTextContent('尚不能确认')
  expect(screen.getByTestId('provider-save')).toBeDisabled()
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('draft-fixture-secret')
  fireEvent.submit(screen.getByTestId('provider-form'))
  fireEvent.click(screen.getByTestId('provider-edit-custom'))
  expect(saveProviderSettings).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('provider-save')).toBeDisabled()
  vi.mocked(readProviderSettings).mockRejectedValueOnce(new Error('fixture-secret'))
  fireEvent.click(screen.getByTestId('provider-refresh'))
  await screen.findByRole('alert')
  expect(screen.getByTestId('provider-save')).toBeDisabled()
  fireEvent.click(screen.getByTestId('provider-refresh'))
  await waitFor(() =>
    expect(screen.getByTestId('provider-save-recovery')).toHaveTextContent('已读取')
  )
  expect(screen.getByTestId('provider-save')).toBeDisabled()
  fireEvent.click(screen.getByTestId('provider-edit-custom'))
  expect(screen.queryByTestId('provider-save-recovery')).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-save')).toBeEnabled()
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(document.body).not.toHaveTextContent('fixture-secret')
})

test('probe timeout remains a pre-commit failure and permits correcting the draft', async () => {
  vi.mocked(saveProviderSettings).mockRejectedValueOnce(
    new Error('[provider_probe_timeout] fixture-secret')
  )
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(await screen.findByRole('alert')).toHaveTextContent('超时')
  expect(screen.queryByTestId('provider-save-recovery')).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-save')).toBeEnabled()
  expect(document.body).not.toHaveTextContent('fixture-secret')
})

test('switching targets discards uncertain-save recovery and does not carry the old key', async () => {
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    { id: 'remote', label: 'Remote', transport: 'ssh', workspacePath: '/work' },
    { id: 'local', label: 'Local', transport: 'local', workspacePath: '/local' },
  ])
  vi.mocked(saveProviderSettings).mockRejectedValueOnce(
    Object.assign(new Error('fixture-secret'), { reason: 'connection' })
  )
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-apiKey'), {
    target: { value: 'old-target-secret' },
  })
  fireEvent.submit(screen.getByTestId('provider-form'))
  await screen.findByTestId('provider-save-recovery')
  fireEvent.change(screen.getByTestId('provider-target'), { target: { value: 'local' } })
  await waitFor(() => expect(readProviderSettings).toHaveBeenLastCalledWith('local'))
  await waitFor(() => expect(screen.getByTestId('provider-save')).toBeEnabled())
  expect(screen.queryByTestId('provider-save-recovery')).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(saveProviderSettings).toHaveBeenCalledTimes(1)
})

test('account replacement on the same server invalidates the previous model draft', async () => {
  const server = {
    id: 'remote',
    label: 'Remote',
    transport: 'ssh' as const,
    workspacePath: '/work',
  }
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    {
      ...server,
      authorityId: 'authority',
      accountIdentity: { principalId: 'first', username: 'first', role: 'user' },
    },
  ])
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.getByTestId('provider-identity')).toHaveTextContent('first')
  fireEvent.change(screen.getByTestId('provider-apiKey'), {
    target: { value: 'first-account-draft-key' },
  })
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    {
      ...server,
      authorityId: 'authority',
      accountIdentity: { principalId: 'second', username: 'second', role: 'user' },
    },
  ])
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, id: 'second-account-api' }],
    restartRequired: false,
  })
  act(() => window.dispatchEvent(new Event('kcoder:servers-changed')))
  await screen.findByTestId('provider-edit-second-account-api')
  expect(screen.getByTestId('provider-identity')).toHaveTextContent('second')
  expect(screen.getByTestId('provider-identity')).not.toHaveTextContent('first')
  expect(screen.queryByTestId('provider-edit-custom')).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(saveProviderSettings).not.toHaveBeenCalled()
})

test('unrelated server refresh preserves the draft only after confirming the same scope', async () => {
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'same-scope-draft' } })
  act(() => window.dispatchEvent(new Event('kcoder:servers-changed')))
  await waitFor(() => expect(fetchGatewayServers).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(screen.getByTestId('provider-apiKey')).toHaveValue('same-scope-draft'))
  expect(saveProviderSettings).not.toHaveBeenCalled()
})

test('failed identity refresh cannot expose or save the previous account draft', async () => {
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'old-scope-draft' } })
  vi.mocked(fetchGatewayServers).mockRejectedValueOnce(new Error('unavailable'))
  act(() => window.dispatchEvent(new Event('kcoder:servers-changed')))
  await screen.findByRole('alert')
  expect(screen.getByTestId('provider-identity')).toHaveTextContent('尚未确认身份')
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(screen.getByTestId('provider-save')).toBeDisabled()
  expect(saveProviderSettings).not.toHaveBeenCalled()
})

test.each(['success', 'failure'] as const)(
  'late %s from the previous account cannot restore its draft or status',
  async outcome => {
    const server = {
      id: 'remote',
      label: 'Remote',
      transport: 'ssh' as const,
      workspacePath: '/work',
    }
    vi.mocked(fetchGatewayServers).mockResolvedValue([
      {
        ...server,
        authorityId: 'authority',
        accountIdentity: { principalId: 'first', username: 'first', role: 'user' },
      },
    ])
    let resolveSave!: (value: Awaited<ReturnType<typeof saveProviderSettings>>) => void
    let rejectSave!: (error: Error) => void
    vi.mocked(saveProviderSettings).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          resolveSave = resolve
          rejectSave = reject
        })
    )
    await renderProviderSettings()
    fireEvent.click(await screen.findByTestId('provider-edit-custom'))
    fireEvent.change(screen.getByTestId('provider-apiKey'), {
      target: { value: 'old-account-key' },
    })
    fireEvent.submit(screen.getByTestId('provider-form'))
    await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledTimes(1))
    vi.mocked(fetchGatewayServers).mockResolvedValue([
      {
        ...server,
        authorityId: 'authority',
        accountIdentity: { principalId: 'second', username: 'second', role: 'user' },
      },
    ])
    vi.mocked(readProviderSettings).mockResolvedValue({
      profiles: [{ ...profile, id: 'second-api' }],
      restartRequired: false,
    })
    act(() => window.dispatchEvent(new Event('kcoder:servers-changed')))
    await screen.findByTestId('provider-edit-second-api')
    await act(async () => {
      if (outcome === 'success') resolveSave({ profiles: [profile], restartRequired: true })
      else rejectSave(Object.assign(new Error('old-account-secret'), { reason: 'connection' }))
    })
    expect(screen.queryByTestId('provider-edit-custom')).not.toBeInTheDocument()
    expect(screen.getByTestId('provider-edit-second-api')).toBeVisible()
    expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
    expect(screen.queryByTestId('provider-save-recovery')).not.toBeInTheDocument()
    expect(screen.queryByTestId('provider-pending-apply')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(saveProviderSettings).toHaveBeenCalledTimes(1)
  }
)

test('adds a sibling model without replacing the API default or shared connection', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsMultipleModels: true,
    supportsModelCapabilities: true,
    profiles: [{ ...profile, isProviderDefault: true, canDelete: true, capabilities: {
      text: true, tools: false, vision: false, reasoning: false, structured_output: false,
    } }],
    restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-add-model-custom'))
  expect(screen.getByTestId('provider-contextWindowTokens')).toHaveValue(262_144)
  expect(screen.getByTestId('provider-maxOutputTokens')).toHaveValue(32_768)
  for (const capability of ['text', 'tools', 'vision', 'reasoning', 'structured_output']) {
    expect(screen.getByTestId(`provider-capability-${capability}`)).toBeChecked()
  }
  fireEvent.click(screen.getByTestId('provider-capability-vision'))
  expect(screen.getByTestId('provider-default')).not.toBeChecked()
  expect(screen.getByTestId('provider-id')).toBeDisabled()
  expect(screen.getByTestId('provider-endpoint')).toBeDisabled()
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'sibling-model' } })
  fireEvent.change(screen.getByTestId('provider-contextWindowTokens'), {
    target: { value: '64000' },
  })
  fireEvent.change(screen.getByTestId('provider-maxOutputTokens'), { target: { value: '8192' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenCalledWith(
      'remote',
      expect.objectContaining({
        id: 'custom',
        model: 'sibling-model',
        contextWindowTokens: 64_000,
        maxOutputTokens: 8_192,
        capabilities: { text: true, tools: true, vision: false, reasoning: true, structured_output: true },
        makeDefault: false,
        endpoint: profile.endpoint,
      })
    )
  )
  expect(vi.mocked(saveProviderSettings).mock.calls[0][1]).not.toHaveProperty('originalModel')
})

test('multi-model edits carry the exact original model and use distinct row identities', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsMultipleModels: true,
    profiles: [profile, { ...profile, model: 'second/model', isDefault: false }],
    restartRequired: false,
  })
  await renderProviderSettings()
  expect(await screen.findByTestId('provider-edit-custom::user-model')).toBeVisible()
  fireEvent.click(screen.getByTestId('provider-edit-custom::second%2Fmodel'))
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'renamed-model' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenCalledWith(
      'remote',
      expect.objectContaining({
        id: 'custom',
        model: 'renamed-model',
        originalModel: 'second/model',
        makeDefault: false,
      })
    )
  )
})

test('legacy servers refuse new drafts with an existing API id rather than overwriting it', async () => {
  await renderProviderSettings()
  await screen.findByTestId('provider-edit-custom')
  fireEvent.click(screen.getByTestId('provider-new'))
  fireEvent.change(screen.getByTestId('provider-id'), { target: { value: 'custom' } })
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'another' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(saveProviderSettings).not.toHaveBeenCalled()
  expect(screen.getByRole('alert')).toHaveTextContent('升级')
})

test('adding an existing model or renaming onto a sibling cannot overwrite its settings', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsMultipleModels: true,
    profiles: [profile, { ...profile, model: 'second', isDefault: false }],
    restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-add-model-custom'))
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'second' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(saveProviderSettings).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('provider-edit-custom::user-model'))
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'second' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(saveProviderSettings).not.toHaveBeenCalled()
  expect(screen.getByRole('alert')).toHaveTextContent('已存在')
})

test('deleting an API default model automatically selects a sibling and preserves credentials', async () => {
  const rows = [
    { ...profile, isDefault: false, isProviderDefault: true, canDelete: true },
    { ...profile, model: 'second', isDefault: false, isProviderDefault: false, canDelete: true },
  ]
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsMultipleModels: true,
    profiles: rows,
    restartRequired: false,
  })
  vi.mocked(deleteProviderSettings).mockResolvedValue({
    supportsMultipleModels: true,
    profiles: [rows[1]],
    restartRequired: true,
  })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-delete-model-custom::user-model'))
  expect(screen.getByTestId('provider-delete-dialog-confirm')).toBeEnabled()
  expect(screen.queryByTestId('provider-delete-credentials')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('provider-delete-dialog-confirm'))
  await waitFor(() =>
    expect(deleteProviderSettings).toHaveBeenCalledWith('remote', 'custom', {
      model: 'user-model',
      removeCredentials: false,
    })
  )
  expect(await findProviderAction('provider-delete-model-custom::second')).toBeDisabled()
})

test('whole API deletion checks every model for default and deduplicates replacement providers', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsMultipleModels: true,
    profiles: [
      { ...profile, canDelete: true },
      { ...profile, model: 'second', isDefault: false, canDelete: true },
      { ...profile, id: 'backup', isDefault: false, canDelete: true },
      { ...profile, id: 'backup', model: 'second', isDefault: false, canDelete: true },
    ],
    restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-delete-custom'))
  expect(screen.getByTestId('provider-delete-dialog-confirm')).toBeEnabled()
  expect(
    screen.getByTestId('provider-delete-replacement').querySelectorAll('option[value="backup"]')
  ).toHaveLength(1)
})

test('lets users edit explicit model capabilities without changing a running model', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [
      {
        ...profile,
        capabilities: {
          text: true,
          tools: true,
          vision: false,
          reasoning: false,
          structured_output: true,
        },
      },
    ],
    restartRequired: false,
    supportsModelCapabilities: true,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.click(screen.getByTestId('provider-capability-tools'))
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenCalledWith(
      'remote',
      expect.objectContaining({
        capabilities: {
          text: true,
          tools: false,
          vision: false,
          reasoning: false,
          structured_output: true,
        },
      })
    )
  )
  expect(applyProviderSettings).not.toHaveBeenCalled()
})

const template = {
  id: 'fixture-template',
  displayName: 'Fixture service',
  apiFormat: 'openai_chat_completions',
  endpoint: 'https://template.invalid/v1',
  documentationUrl: 'https://template.invalid/docs',
}

test('template selection only pre-fills a draft and clears the previously selected model', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [profile], supportsModelCapabilities: true, restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'fixture-secret' } })
  fireEvent.change(await screen.findByTestId('provider-template'), {
    target: { value: 'fixture-template' },
  })
  expect(screen.getByTestId('provider-endpoint')).toHaveValue('https://template.invalid/v1')
  expect(screen.getByTestId('provider-model')).toHaveValue('')
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('fixture-secret')
  expect(screen.getByTestId('provider-contextWindowTokens')).toHaveValue(
    profile.contextWindowTokens
  )
  expect(screen.getByTestId('provider-maxOutputTokens')).toHaveValue(profile.maxOutputTokens)
  expect(saveProviderSettings).not.toHaveBeenCalled()
  expect(applyProviderSettings).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('provider-new'))
  fireEvent.click(screen.getByTestId('provider-capability-reasoning'))
  fireEvent.change(screen.getByTestId('provider-template'), {
    target: { value: 'fixture-template' },
  })
  expect(screen.getByTestId('provider-contextWindowTokens')).toHaveValue(262_144)
  expect(screen.getByTestId('provider-maxOutputTokens')).toHaveValue(32_768)
  expect(screen.getByTestId('provider-capability-reasoning')).not.toBeChecked()
  fireEvent.change(screen.getByTestId('provider-model'), {
    target: { value: 'template-model' },
  })
  for (const field of ['contextWindowTokens', 'maxOutputTokens']) {
    expect(screen.getByTestId(`provider-${field}`)).not.toBeRequired()
    fireEvent.change(screen.getByTestId(`provider-${field}`), { target: { value: '' } })
  }
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledWith('remote', expect.objectContaining({
    model: 'template-model', contextWindowTokens: 262_144, maxOutputTokens: 32_768,
    capabilities: { text: true, tools: true, vision: true, reasoning: false, structured_output: true },
  })))
})
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readProviderTemplates).mockResolvedValue({
    templates: [template],
    supportsAuthenticationPolicy: true,
  })
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    { id: 'remote', label: 'Remote', transport: 'ssh', workspacePath: '/work' },
  ])
  vi.mocked(readProviderSettings).mockResolvedValue({ profiles: [profile], restartRequired: false })
  vi.mocked(saveProviderSettings).mockResolvedValue({ profiles: [profile], restartRequired: true })
})

test('new API lists models from only URL and key and fills the selected ID without saving', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsModelDiscovery: true,
    profiles: [],
    restartRequired: false,
  })
  vi.mocked(discoverProviderSettingsModels).mockResolvedValue({
    models: ['Model-Exact-Case', 'Other-Model'],
  })
  await renderProviderSettings()
  await waitFor(() => expect(screen.getByTestId('provider-endpoint')).toBeEnabled())
  fireEvent.change(screen.getByTestId('provider-endpoint'), {
    target: { value: 'https://custom.invalid/v1' },
  })
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'owned-draft-key' } })
  expect(screen.getByTestId('provider-model')).toHaveValue('')
  expect(screen.getByTestId('provider-id')).toHaveValue('')
  const picker = await screen.findByTestId('provider-discovered-model')
  expect(discoverProviderSettingsModels).toHaveBeenCalledWith(
    'remote',
    expect.objectContaining({
      endpoint: 'https://custom.invalid/v1',
      apiKey: 'owned-draft-key',
      model: '',
      id: '',
    }),
    { signal: expect.any(AbortSignal) }
  )
  expect(screen.getByTestId('provider-model')).toHaveValue('')
  fireEvent.change(picker, { target: { value: 'Model-Exact-Case' } })
  expect(screen.getByTestId('provider-model')).toHaveValue('Model-Exact-Case')
  expect(saveProviderSettings).not.toHaveBeenCalled()
  expect(screen.getByTestId('provider-id')).not.toBeRequired()
})

test('reselecting the current target keeps provider rows and the unsaved model draft', async () => {
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-model'), {
    target: { value: 'unsaved-model-draft' },
  })

  fireEvent.mouseDown(screen.getByTestId('provider-target'))
  const targetList = await screen.findByRole('listbox')
  const selectedTarget = within(targetList).getByRole('option', { selected: true })
  expect(selectedTarget).toHaveTextContent('Remote')
  fireEvent.click(selectedTarget)

  expect(screen.getByTestId('provider-edit-custom')).toBeInTheDocument()
  expect(screen.getByTestId('provider-model')).toHaveValue('unsaved-model-draft')
  expect(saveProviderSettings).not.toHaveBeenCalled()
})

test.each(['local', 'ssh'] as const)(
  'new provider drafts receive default limits on %s targets and preserve explicit saved limits',
  async transport => {
    vi.mocked(fetchGatewayServers).mockResolvedValue([
      { id: 'target', label: 'Target', transport, workspacePath: '/work' },
    ])
    vi.mocked(readProviderSettings).mockResolvedValue({
      supportsModelExtraBody: true,
      profiles: [{ ...profile, maxOutputTokens: 8192, extraBody: { max_tokens: 8192 } }],
      restartRequired: false,
    })
    vi.mocked(saveProviderSettings).mockResolvedValue({
      supportsModelExtraBody: true,
      profiles: [profile],
      restartRequired: false,
    })
    await renderProviderSettings()
    await screen.findByTestId('provider-edit-custom')
    expect(screen.getByTestId('provider-maxOutputTokens')).toHaveValue(32_768)
    expect(screen.getByTestId('provider-contextWindowTokens')).toHaveValue(262_144)

    fireEvent.click(screen.getByTestId('provider-edit-custom'))
    expect(screen.getByTestId('provider-maxOutputTokens')).toHaveValue(8192)
    fireEvent.submit(screen.getByTestId('provider-form'))
    await waitFor(() =>
      expect(saveProviderSettings).toHaveBeenCalledWith(
        'target',
        expect.objectContaining({ maxOutputTokens: 8192, extraBody: { max_tokens: 8192 } })
      )
    )

    await waitFor(() => expect(screen.getByTestId('provider-save')).toBeEnabled())
    fireEvent.click(screen.getByTestId('provider-new'))
    expect(screen.getByTestId('provider-maxOutputTokens')).toHaveValue(32_768)
    expect(screen.getByTestId('provider-contextWindowTokens')).toHaveValue(262_144)
    expect(screen.getByTestId('provider-extra-body')).toHaveValue('')
  }
)

test.each([
  ['contextWindowTokens', '', '4096', 262_144, 4096],
  ['maxOutputTokens', '131072', '', 131_072, 32_768],
] as const)('uses the default only for the cleared %s field', async (_field, context, output, savedContext, savedOutput) => {
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-contextWindowTokens'), { target: { value: context } })
  fireEvent.change(screen.getByTestId('provider-maxOutputTokens'), { target: { value: output } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledWith('remote', expect.objectContaining({
    contextWindowTokens: savedContext, maxOutputTokens: savedOutput,
  })))
})

test.each([
  ['contextWindowTokens', '0'],
  ['contextWindowTokens', '32000.5'],
  ['maxOutputTokens', '-1'],
  ['maxOutputTokens', '262144'],
])('refuses an explicitly invalid %s value %s', async (field, value) => {
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-new'))
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'fixture-model' } })
  fireEvent.change(screen.getByTestId(`provider-${field}`), { target: { value } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(screen.getByRole('alert')).toHaveTextContent('额度须为整数')
  expect(saveProviderSettings).not.toHaveBeenCalled()
})

test('explicit no-auth clears the draft key, disables entry and saves without a fake key', async () => {
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'fixture-secret' } })
  fireEvent.change(await screen.findByTestId('provider-authentication'), {
    target: { value: 'none' },
  })
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(screen.getByTestId('provider-apiKey')).toBeDisabled()
  expect(saveProviderSettings).not.toHaveBeenCalled()
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenCalledWith(
      'remote',
      expect.objectContaining({
        authentication: { mode: 'none' },
        apiKey: '',
      })
    )
  )
  expect(applyProviderSettings).not.toHaveBeenCalled()
})

test('local template applies no-auth, clears model and key, and changing format restores API-key mode', async () => {
  vi.mocked(readProviderTemplates).mockResolvedValue({
    supportsAuthenticationPolicy: true,
    templates: [
      {
        ...template,
        id: 'local-openai',
        endpoint: 'http://127.0.0.1:8000/v1',
        authentication: { mode: 'none' },
      },
    ],
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'fixture-secret' } })
  fireEvent.change(await screen.findByTestId('provider-template'), {
    target: { value: 'local-openai' },
  })
  expect(screen.getByTestId('provider-endpoint')).toHaveValue('http://127.0.0.1:8000/v1')
  expect(screen.getByTestId('provider-model')).toHaveValue('')
  expect(screen.getByTestId('provider-authentication')).toHaveValue('none')
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  fireEvent.change(screen.getByTestId('provider-format'), {
    target: { value: 'anthropic_messages' },
  })
  expect(screen.getByTestId('provider-authentication')).toHaveValue('api_key')
  expect(screen.getByTestId('provider-apiKey')).toBeEnabled()
  expect(screen.getByRole('option', { name: '无需认证' })).toBeDisabled()
  expect(saveProviderSettings).not.toHaveBeenCalled()
})

test('rejects an empty model before issuing save RPC even on direct form submission', async () => {
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: '  ' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(saveProviderSettings).not.toHaveBeenCalled()
  expect(screen.getByRole('alert')).toHaveTextContent('模型')
  expect(screen.getByTestId('provider-model')).toHaveFocus()
})

test('old servers hide authentication controls and retain manual API-key editing', async () => {
  vi.mocked(readProviderTemplates).mockResolvedValue({ templates: [] })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.queryByTestId('provider-template')).not.toBeInTheDocument()
  expect(screen.queryByTestId('provider-authentication')).not.toBeInTheDocument()
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'edited-model' } })
  expect(saveProviderSettings).not.toHaveBeenCalled()
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenCalledWith(
      'remote',
      expect.objectContaining({ model: 'edited-model' })
    )
  )
})

test('template load failure permits manual editing and refresh retries without discarding the draft', async () => {
  vi.mocked(readProviderTemplates).mockRejectedValueOnce(new Error('fixture-secret'))
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(await screen.findByText(/模板加载失败/)).toBeVisible()
  expect(document.body.textContent).not.toContain('fixture-secret')
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'manual-model' } })
  fireEvent.click(screen.getByTestId('provider-refresh'))
  await screen.findByTestId('provider-template')
  expect(screen.getByTestId('provider-model')).toHaveValue('manual-model')
  expect(screen.queryByText(/模板加载失败/)).not.toBeInTheDocument()
  expect(saveProviderSettings).not.toHaveBeenCalled()
})

test('a late template result from a previous target cannot replace the selected target catalog', async () => {
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    { id: 'remote', label: 'Remote', transport: 'ssh', workspacePath: '/work' },
    { id: 'local', label: 'Local', transport: 'local', workspacePath: '/local' },
  ])
  let resolveRemote!: (value: {
    templates: (typeof template)[]
    supportsAuthenticationPolicy: boolean
  }) => void
  vi.mocked(readProviderTemplates).mockImplementation(serverId =>
    serverId === 'remote'
      ? new Promise(resolve => {
          resolveRemote = resolve
        })
      : Promise.resolve({
          templates: [{ ...template, id: 'local-template', displayName: 'Local template' }],
          supportsAuthenticationPolicy: false,
        })
  )
  await renderProviderSettings()
  await screen.findByTestId('provider-edit-custom')
  fireEvent.change(screen.getByTestId('provider-target'), { target: { value: 'local' } })
  await waitFor(() => expect(screen.getByTestId('provider-new')).not.toBeDisabled())
  fireEvent.click(screen.getByTestId('provider-new'))
  await screen.findByRole('option', { name: 'Local template' })
  await act(async () =>
    resolveRemote({ templates: [template], supportsAuthenticationPolicy: true })
  )
  expect(screen.queryByRole('option', { name: 'Fixture service' })).not.toBeInTheDocument()
  expect(screen.queryByTestId('provider-authentication')).not.toBeInTheDocument()
  expect(saveProviderSettings).not.toHaveBeenCalled()
})

test('edits the selected target without reading back secrets and requires explicit apply', async () => {
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'fixture-secret' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenCalledWith(
      'remote',
      expect.objectContaining({ apiKey: 'fixture-secret', id: 'custom' })
    )
  )
  expect(await screen.findByTestId('provider-apply')).toBeVisible()
  expect(screen.getByTestId('provider-pending-apply')).toHaveTextContent('旧配置或旧密钥')
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(applyProviderSettings).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toContain('fixture-secret')
})

test('uses an in-app plaintext confirmation and releases focus after cancel and save', async () => {
  const nativeConfirm = vi.spyOn(window, 'confirm')
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-endpoint'), {
    target: { value: 'http://10.31.6.8/v1' },
  })
  screen.getByTestId('provider-save').focus()
  fireEvent.submit(screen.getByTestId('provider-form'))
  await screen.findByTestId('provider-plaintext-dialog')
  expect(saveProviderSettings).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('provider-plaintext-dialog-close'))
  expect(screen.queryByTestId('provider-plaintext-dialog')).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-save')).toHaveFocus()
  fireEvent.submit(screen.getByTestId('provider-form'))
  fireEvent.click(await screen.findByTestId('provider-plaintext-dialog-confirm'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenCalledWith(
      'remote',
      expect.objectContaining({ endpoint: 'http://10.31.6.8/v1' })
    )
  )
  await waitFor(() => expect(screen.getByTestId('provider-model')).toBeEnabled())
  screen.getByTestId('provider-model').focus()
  expect(screen.getByTestId('provider-model')).toHaveFocus()
  expect(nativeConfirm).not.toHaveBeenCalled()
  nativeConfirm.mockRestore()
})

test('settings load failure blocks saves, hides unsafe details and recovers on refresh', async () => {
  vi.mocked(readProviderSettings).mockRejectedValueOnce(new Error('fixture-secret'))
  await renderProviderSettings()
  expect(await screen.findByRole('alert')).not.toHaveTextContent('fixture-secret')
  expect(screen.getByTestId('provider-save')).toBeDisabled()
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(saveProviderSettings).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('provider-refresh'))
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-model')).toHaveValue('user-model')
  expect(screen.getByTestId('provider-save')).toBeEnabled()
})

test('a failed validation retains the key for retry and successful retry clears only the key', async () => {
  vi.mocked(saveProviderSettings).mockRejectedValueOnce(
    new Error('[provider_probe_network] fixture-secret')
  )
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'retry-model' } })
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'fixture-secret' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(await screen.findByRole('alert')).not.toHaveTextContent('fixture-secret')
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('fixture-secret')
  expect(screen.queryByTestId('provider-apply')).not.toBeInTheDocument()
  fireEvent.submit(screen.getByTestId('provider-form'))
  await screen.findByTestId('provider-apply')
  expect(saveProviderSettings).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(screen.getByTestId('provider-model')).toHaveValue('retry-model')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(applyProviderSettings).not.toHaveBeenCalled()
})

test('pending validation prevents duplicate saves and preserves fields until success', async () => {
  let finish!: (value: { profiles: (typeof profile)[]; restartRequired: boolean }) => void
  vi.mocked(saveProviderSettings).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'fixture-secret' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(screen.getByTestId('provider-save')).toBeDisabled()
  expect(screen.getByTestId('provider-save')).toHaveTextContent('验证')
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('fixture-secret')
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(saveProviderSettings).toHaveBeenCalledTimes(1)
  await act(async () => finish({ profiles: [profile], restartRequired: true }))
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(screen.getByTestId('provider-apply')).toBeVisible()
})

test('editing a stored no-auth profile does not reinterpret its retained key as active authentication', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, authentication: { mode: 'none' } }],
    restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.getByTestId('provider-edit-custom')).toHaveTextContent('无需认证')
  expect(await screen.findByTestId('provider-authentication')).toHaveValue('none')
  expect(screen.getByTestId('provider-apiKey')).toBeDisabled()
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
})

test('keeps edits on failure and never renders a potentially secret-bearing save error', async () => {
  vi.mocked(saveProviderSettings).mockRejectedValue(new Error('fixture-secret'))
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'changed-model' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(await screen.findByRole('alert')).not.toHaveTextContent('fixture-secret')
  expect(screen.getByTestId('provider-model')).toHaveValue('changed-model')
  expect(applyProviderSettings).not.toHaveBeenCalled()
})

test('shows a safe authentication failure without saving or clearing the edited fields', async () => {
  vi.mocked(saveProviderSettings).mockRejectedValue(
    new Error('[provider_probe_authentication] fixture-secret')
  )
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'GLM-5.3' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(await screen.findByRole('alert')).toHaveTextContent('认证失败')
  expect(screen.getByRole('alert')).not.toHaveTextContent('fixture-secret')
  expect(screen.getByTestId('provider-model')).toHaveValue('GLM-5.3')
  expect(screen.queryByTestId('provider-pending-apply')).not.toBeInTheDocument()
  expect(applyProviderSettings).not.toHaveBeenCalled()
})

test('does not claim applied when an active target refuses restart', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({ profiles: [profile], restartRequired: true })
  vi.mocked(applyProviderSettings).mockResolvedValue({
    restarted: false,
    requiresConfirmation: true,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-apply'))
  expect(await screen.findByRole('alert')).toHaveTextContent('未能应用配置')
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  expect(applyProviderSettings).toHaveBeenCalledWith('remote')
})

test('does not claim applied when higher-priority settings still override the saved profile', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({ profiles: [profile], restartRequired: true })
  vi.mocked(applyProviderSettings).mockResolvedValue({
    restarted: true,
    requiresConfirmation: false,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-apply'))
  expect(await screen.findByRole('alert')).toHaveTextContent('配置与生效配置仍不一致')
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

test('supports an optional explicit replacement and keeps secrets unless explicitly selected', async () => {
  const backup = { ...profile, id: 'backup', isDefault: false, canDelete: true }
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, canDelete: true }, backup],
    restartRequired: false,
  })
  vi.mocked(deleteProviderSettings).mockResolvedValue({
    profiles: [{ ...backup, isDefault: true }],
    restartRequired: true,
  })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-delete-custom'))
  expect(screen.getByTestId('provider-delete-dialog-confirm')).toBeEnabled()
  expect(deleteProviderSettings).not.toHaveBeenCalled()
  fireEvent.change(screen.getByTestId('provider-delete-replacement'), {
    target: { value: 'backup' },
  })
  fireEvent.click(screen.getByTestId('provider-delete-dialog-confirm'))
  await waitFor(() =>
    expect(deleteProviderSettings).toHaveBeenCalledWith('remote', 'custom', {
      replacementProvider: 'backup',
      removeCredentials: false,
    })
  )
  await waitFor(() => expect(screen.queryByTestId('provider-edit-custom')).not.toBeInTheDocument())
  expect(screen.getByTestId('provider-apply')).toBeVisible()
  expect(applyProviderSettings).not.toHaveBeenCalled()
})

test('deletes the last API without a replacement and leaves a usable empty settings page', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, canDelete: true }],
    restartRequired: false,
  })
  vi.mocked(deleteProviderSettings).mockResolvedValue({ profiles: [], restartRequired: true })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-delete-custom'))
  expect(screen.getByTestId('provider-delete-dialog-confirm')).toBeEnabled()
  fireEvent.click(screen.getByTestId('provider-delete-dialog-confirm'))
  await waitFor(() =>
    expect(deleteProviderSettings).toHaveBeenCalledWith('remote', 'custom', {
      removeCredentials: false,
    })
  )
  expect(await screen.findByTestId('provider-new')).toBeEnabled()
  expect(screen.queryByTestId('provider-delete-custom')).not.toBeInTheDocument()
})

test('cancel is non-mutating and credential removal is opt-in for a non-default API', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, canDelete: true, isDefault: false }],
    restartRequired: false,
  })
  vi.mocked(deleteProviderSettings).mockResolvedValue({ profiles: [], restartRequired: true })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-delete-custom'))
  fireEvent.click(screen.getByTestId('provider-delete-dialog-close'))
  expect(deleteProviderSettings).not.toHaveBeenCalled()
  fireEvent.click(await findProviderAction('provider-delete-custom'))
  fireEvent.click(screen.getByTestId('provider-delete-credentials'))
  fireEvent.click(screen.getByTestId('provider-delete-dialog-confirm'))
  await waitFor(() =>
    expect(deleteProviderSettings).toHaveBeenCalledWith('remote', 'custom', {
      removeCredentials: true,
    })
  )
})

test('never offers deletion for inherited profiles', async () => {
  await renderProviderSettings()
  await screen.findByTestId('provider-edit-custom')
  expect(screen.queryByTestId('provider-delete-custom')).not.toBeInTheDocument()
})

test('allows deleting the last default without first creating another API', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, canDelete: true }],
    restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-delete-custom'))
  expect(screen.getByRole('dialog')).toHaveTextContent('将不再有 API 配置')
  expect(screen.getByTestId('provider-delete-dialog-confirm')).toBeEnabled()
  vi.mocked(deleteProviderSettings).mockResolvedValue({ profiles: [], restartRequired: true })
  fireEvent.click(screen.getByTestId('provider-delete-dialog-confirm'))
  await waitFor(() =>
    expect(deleteProviderSettings).toHaveBeenCalledWith('remote', 'custom', {
      removeCredentials: false,
    })
  )
  await waitFor(() => expect(screen.queryByTestId('provider-edit-custom')).not.toBeInTheDocument())
})

test('preserves the row on failure and does not expose secret-bearing errors', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, canDelete: true, isDefault: false }],
    restartRequired: false,
  })
  vi.mocked(deleteProviderSettings).mockRejectedValue(new Error('fixture-secret'))
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-delete-custom'))
  fireEvent.click(screen.getByTestId('provider-delete-dialog-confirm'))
  expect(await screen.findByRole('alert')).toHaveTextContent('删除失败')
  expect(screen.getByTestId('provider-edit-custom')).toBeVisible()
  expect(document.body.textContent).not.toContain('fixture-secret')
})

test('reports partial credential cleanup without pretending that configuration deletion failed', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, canDelete: true, isDefault: false }],
    restartRequired: false,
  })
  vi.mocked(deleteProviderSettings).mockResolvedValue({
    profiles: [],
    restartRequired: true,
    warning: 'fixture warning',
  })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-delete-custom'))
  fireEvent.click(screen.getByTestId('provider-delete-dialog-confirm'))
  expect(await screen.findByRole('status')).toHaveTextContent('密钥清理失败')
  expect(screen.queryByTestId('provider-edit-custom')).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-apply')).toBeVisible()
})

test('opens the explicitly rejected target instead of silently editing the local provider', async () => {
  const route = `${window.location.pathname}${window.location.search}`
  window.history.replaceState({}, '', '/settings/model-settings?target=remote')
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    { id: 'local', label: 'Windows', runtime: 'kcoder', transport: 'local' },
    { id: 'remote', label: 'SSH', runtime: 'kcoder', transport: 'ssh' },
  ])
  try {
    render(<KCoderProviderSettingsPage />)
    await waitFor(() => expect(readProviderSettings).toHaveBeenCalledWith('remote'))
    expect(readProviderSettings).not.toHaveBeenCalledWith('local')
    expect(screen.getByTestId('provider-target')).toHaveValue('remote')
  } finally { window.history.replaceState({}, '', route) }
})

test('a retained model settings page follows a later explicit recovery target', async () => {
  const route = `${window.location.pathname}${window.location.search}`
  window.history.replaceState({}, '', '/settings/model-settings')
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    { id: 'local', label: 'Windows', runtime: 'kcoder', transport: 'local' },
    { id: 'remote', label: 'SSH', runtime: 'kcoder', transport: 'ssh' },
  ])
  try {
    render(<KCoderProviderSettingsPage />)
    await waitFor(() => expect(screen.getByTestId('provider-target')).toHaveValue('local'))
    await act(async () => navigateTo('/settings/model-settings?target=remote'))
    await waitFor(() => expect(screen.getByTestId('provider-target')).toHaveValue('remote'))
    expect(readProviderSettings).toHaveBeenLastCalledWith('remote')
    await act(async () => fireEvent.change(screen.getByTestId('provider-target'), { target: { value: 'local' } }))
    expect(new URLSearchParams(window.location.search).get('target')).toBe('local')
    await waitFor(() => expect(readProviderSettings).toHaveBeenLastCalledWith('local'))
  } finally { window.history.replaceState({}, '', route) }
})

test('does not fall back locally when the rejected target was removed', async () => {
  const route = `${window.location.pathname}${window.location.search}`
  window.history.replaceState({}, '', '/settings/model-settings?target=removed')
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    { id: 'local', label: 'Windows', runtime: 'kcoder', transport: 'local' },
  ])
  try {
    render(<KCoderProviderSettingsPage />)
    await waitFor(() => expect(screen.getByTestId('provider-target').querySelector('option[value="local"]')).not.toBeNull())
    expect(screen.getByTestId('provider-target')).toHaveValue('')
    expect(readProviderSettings).not.toHaveBeenCalled()
  } finally { window.history.replaceState({}, '', route) }
})

test('defaults provider settings locally without changing the active remote conversation', async () => {
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    { id: 'local', label: 'Windows', runtime: 'kcoder', transport: 'local' },
    { id: 'remote', label: 'SSH', runtime: 'kcoder', transport: 'ssh' },
  ])
  const value = {
    state: {
      ...initialWorkbenchState,
      currentRuntimeTask: {
        deviceId: 'remote',
        taskId: 'remote-task',
        workspacePath: '/remote/project',
      },
    },
  } as WorkbenchContextValue
  render(
    <WorkbenchContext.Provider value={value}>
      <KCoderProviderSettingsPage />
    </WorkbenchContext.Provider>
  )
  await waitFor(() => expect(readProviderSettings).toHaveBeenCalledWith('local'))
  expect(screen.getByTestId('provider-target')).toHaveValue('local')
  expect(value.state.currentRuntimeTask?.deviceId).toBe('remote')
})

test('saving reload-capable targets confirms the change without a restart action', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [profile],
    supportsNewSessionReload: true,
    restartRequired: false,
  })
  vi.mocked(saveProviderSettings).mockResolvedValue({
    profiles: [profile],
    supportsNewSessionReload: true,
    restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('新会话'))
  expect(screen.queryByTestId('provider-apply')).not.toBeInTheDocument()
  expect(applyProviderSettings).not.toHaveBeenCalled()
})

test('extra body rejects non-object JSON, preserves nested parameters and allows clearing', async () => {
  vi.mocked(saveProviderSettings).mockResolvedValue({
    supportsModelExtraBody: true,
    profiles: [profile],
    restartRequired: false,
  })
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsModelExtraBody: true,
    profiles: [{ ...profile, extraBody: { thinking: { type: 'adaptive' } } }],
    restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  const editor = screen.getByTestId('provider-extra-body')
  expect(JSON.parse((editor as HTMLTextAreaElement).value)).toEqual({
    thinking: { type: 'adaptive' },
  })
  for (const value of ['[]', 'null', '{invalid']) {
    fireEvent.change(editor, { target: { value } })
    fireEvent.submit(screen.getByTestId('provider-form'))
    expect(saveProviderSettings).not.toHaveBeenCalled()
  }
  fireEvent.change(editor, {
    target: { value: '{"thinking":{"type":"adaptive"},"reasoning_split":true}' },
  })
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenCalledWith(
      'remote',
      expect.objectContaining({
        extraBody: { thinking: { type: 'adaptive' }, reasoning_split: true },
      })
    )
  )
  await waitFor(() => expect(screen.getByTestId('provider-save')).toBeEnabled())
  fireEvent.change(editor, { target: { value: '' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenLastCalledWith(
      'remote',
      expect.objectContaining({ extraBody: {} })
    )
  )
})

test('deleting the edited API clears its model body from the new form', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsModelExtraBody: true,
    profiles: [{ ...profile, canDelete: true, extraBody: { thinking: { type: 'adaptive' } } }],
    restartRequired: false,
  })
  vi.mocked(deleteProviderSettings).mockResolvedValue({
    supportsModelExtraBody: true,
    profiles: [],
    restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.click(await findProviderAction('provider-delete-custom'))
  fireEvent.click(screen.getByTestId('provider-delete-dialog-confirm'))
  await waitFor(() => expect(screen.queryByTestId('provider-edit-custom')).not.toBeInTheDocument())
  expect(screen.getByTestId('provider-extra-body')).toHaveValue('')
})

test('refresh preserves the draft revision until the model is explicitly reopened', async () => {
  const loaded = {
    supportsOptimisticConcurrency: true,
    revision: 'revision-1',
    profiles: [profile],
    restartRequired: false,
  }
  vi.mocked(readProviderSettings).mockResolvedValue(loaded)
  vi.mocked(saveProviderSettings).mockRejectedValue(
    new Error('[provider_probe_changed] stale draft')
  )
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'my-unsaved-model' } })
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() => expect(screen.getByText(/你的草稿已保留/)).toBeInTheDocument())
  expect(screen.getByTestId('provider-model')).toHaveValue('my-unsaved-model')
  expect(saveProviderSettings).toHaveBeenLastCalledWith(
    'remote',
    expect.objectContaining({ expectedRevision: 'revision-1' })
  )
  vi.mocked(readProviderSettings).mockResolvedValue({ ...loaded, revision: 'revision-2' })
  fireEvent.click(screen.getByTestId('provider-refresh'))
  await waitFor(() => expect(screen.getByTestId('provider-save')).toBeEnabled())
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledTimes(2))
  expect(saveProviderSettings).toHaveBeenLastCalledWith(
    'remote',
    expect.objectContaining({ expectedRevision: 'revision-1', model: 'my-unsaved-model' })
  )
  await waitFor(() => expect(screen.getByTestId('provider-save')).toBeEnabled())
  fireEvent.click(screen.getByTestId('provider-edit-custom'))
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledTimes(3))
  expect(saveProviderSettings).toHaveBeenLastCalledWith(
    'remote',
    expect.objectContaining({ expectedRevision: 'revision-2', model: profile.model })
  )
})

test('a successful save binds its own receipt rather than a later list revision', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    supportsOptimisticConcurrency: true,
    revision: 'read-1',
    profiles: [profile],
    restartRequired: false,
  })
  vi.mocked(saveProviderSettings).mockResolvedValue({
    supportsOptimisticConcurrency: true,
    revision: 'another-writer-3',
    savedRevision: 'our-save-2',
    profiles: [profile],
    restartRequired: false,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(screen.getByTestId('provider-save')).toBeEnabled())
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() => expect(saveProviderSettings).toHaveBeenCalledTimes(2))
  expect(saveProviderSettings).toHaveBeenLastCalledWith(
    'remote',
    expect.objectContaining({ expectedRevision: 'our-save-2' })
  )
})

test('turn-refresh capability explains the current-turn snapshot and next-turn application', async () => {
  const settings = {
    supportsTurnModelReload: true,
    supportsNewSessionReload: true,
    profiles: [profile],
    restartRequired: false,
  }
  vi.mocked(readProviderSettings).mockResolvedValue(settings)
  vi.mocked(saveProviderSettings).mockResolvedValue(settings)
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.getByTestId('provider-session-reload')).toHaveTextContent('下一轮')
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(screen.getByRole('status')).toHaveTextContent('当前轮次的模型参数保持不变')
  )
})

test('account target without authenticated identity is not labeled shared', async () => {
  vi.mocked(fetchGatewayServers).mockResolvedValue([
    {
      id: 'remote',
      transport: 'ssh',
      security: { identity: { mode: 'kcoder-account', username: 'requested-name' } },
    },
  ])
  await renderProviderSettings()
  await waitFor(() =>
    expect(screen.getByTestId('provider-identity')).toHaveTextContent('尚未登录此目标')
  )
  expect(screen.getByTestId('provider-identity')).not.toHaveTextContent('requested-name')
  expect(screen.getByTestId('provider-identity')).not.toHaveTextContent('共享运行账号')
})

test('compatibility targets explicitly show shared runtime configuration scope', async () => {
  await renderProviderSettings()
  await waitFor(() =>
    expect(screen.getByTestId('provider-identity')).toHaveTextContent('共享运行账号')
  )
})

test('file overrides remain visible and saving does not claim the overridden value applied', async () => {
  const sourced = {
    ...profile,
    availableInCurrentConfig: true,
    fileSources: {
      extra_body: ['project'],
      endpoint: ['user'],
      'private-field': ['private-source'],
    },
  }
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [sourced],
    restartRequired: false,
    supportsTurnModelReload: true,
  })
  vi.mocked(saveProviderSettings).mockResolvedValue({
    profiles: [sourced],
    restartRequired: false,
    supportsTurnModelReload: true,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.getByTestId('provider-file-sources')).toHaveTextContent('项目配置')
  expect(screen.getByTestId('provider-file-sources')).not.toHaveTextContent('private')
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(screen.getByRole('status')).toHaveTextContent('部分字段仍由更高优先级配置覆盖')
  )
  expect(screen.getByRole('status')).not.toHaveTextContent('下一轮自动读取更新')
})

test('models removed by a higher configuration layer are not presented as ready after save', async () => {
  const sourced = { ...profile, availableInCurrentConfig: false }
  vi.mocked(readProviderSettings).mockResolvedValue({ profiles: [sourced], restartRequired: false })
  vi.mocked(saveProviderSettings).mockResolvedValue({
    profiles: [sourced],
    restartRequired: false,
    supportsTurnModelReload: true,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.getByTestId('provider-source-unavailable')).toHaveTextContent('不在当前合并配置中')
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('尚不能用于新轮次'))
})

test('initial read and failed retry cannot create a draft without its target revision', async () => {
  let rejectRead!: (error: Error) => void
  vi.mocked(readProviderSettings).mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectRead = reject
      })
  )
  await renderProviderSettings()
  await waitFor(() => expect(readProviderSettings).toHaveBeenCalled())
  expect(screen.getByRole('status')).toHaveTextContent('加载中')
  expect(screen.queryByText(/尚未添加模型/)).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-new')).toBeDisabled()
  expect(screen.getByTestId('provider-id')).toBeDisabled()
  expect(screen.getByTestId('provider-save')).toBeDisabled()
  await act(async () => rejectRead(new Error('fixture-read-failed')))
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByText(/尚未添加模型/)).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-new')).toBeDisabled()
  expect(screen.getByTestId('provider-id')).toBeDisabled()
  expect(saveProviderSettings).not.toHaveBeenCalled()
  vi.mocked(readProviderSettings).mockResolvedValueOnce({
    profiles: [],
    restartRequired: false,
    supportsOptimisticConcurrency: true,
    revision: 'loaded-revision',
  })
  fireEvent.click(screen.getByTestId('provider-refresh'))
  await waitFor(() => expect(screen.getByTestId('provider-new')).toBeEnabled())
  expect(screen.getByText(/尚未添加模型/)).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('provider-new'))
  fireEvent.change(screen.getByTestId('provider-id'), { target: { value: 'fresh' } })
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'fresh-model' } })
  fireEvent.change(screen.getByTestId('provider-endpoint'), {
    target: { value: 'https://example.invalid/v1' },
  })
  fireEvent.change(screen.getByTestId('provider-contextWindowTokens'), {
    target: { value: '32000' },
  })
  fireEvent.change(screen.getByTestId('provider-maxOutputTokens'), {
    target: { value: '4096' },
  })
  fireEvent.submit(screen.getByTestId('provider-form'))
  await waitFor(() =>
    expect(saveProviderSettings).toHaveBeenCalledWith(
      'remote',
      expect.objectContaining({ expectedRevision: 'loaded-revision', id: 'fresh' })
    )
  )
})

test('ordinary save automatically tests the saved model and retains its configuration after overload', async () => {
  const settings = {
    profiles: [profile],
    restartRequired: false,
    supportsIndependentProbe: true,
    supportsOptimisticConcurrency: true,
    revision: 'revision-before',
  }
  const saved = { ...settings, revision: 'revision-saved', savedRevision: 'revision-saved' }
  vi.mocked(readProviderSettings).mockResolvedValue(settings)
  vi.mocked(saveProviderSettings).mockResolvedValue(saved)
  vi.mocked(probeProviderSettings).mockResolvedValue({
    provider: profile.id,
    model: profile.model,
    revision: 'revision-saved',
    configurationRevision: 'effective-saved',
    success: false,
    errorType: 'overloaded',
    checkedAtMs: 1795250000000,
    latencyMs: 123,
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.change(screen.getByTestId('provider-apiKey'), { target: { value: 'draft-secret' } })
  await act(async () => { fireEvent.click(screen.getByTestId('provider-save')) })
  await screen.findByTestId('provider-probe-result')
  expect(saveProviderSettings).toHaveBeenCalledWith(
    'remote',
    expect.objectContaining({
      validateConnection: false,
      expectedRevision: 'revision-before',
      apiKey: 'draft-secret',
    })
  )
  expect(screen.getByTestId('provider-save-feedback')).toHaveAttribute('role', 'alert')
  expect(screen.getByTestId('provider-save-feedback')).toHaveTextContent('user-model 已保存，但连接测试失败。')
  expect(screen.getByTestId('provider-save-feedback')).toHaveTextContent('529')
  expect(probeProviderSettings).toHaveBeenCalledWith('remote', profile, 'revision-saved')
  expect(screen.getByTestId('provider-apiKey')).toHaveValue('')
  expect(screen.getByTestId('provider-connection-status')).toHaveAttribute('data-status', 'failed')
  expect(screen.getByTestId('provider-connection-status')).toHaveAttribute('title', expect.stringContaining('检测时间'))
  expect(screen.getByTestId('provider-save')).toBeEnabled()
  expect(screen.queryByTestId('provider-save-recovery')).not.toBeInTheDocument()
  expect(document.body).not.toHaveTextContent('draft-secret')
  fireEvent.change(screen.getByTestId('provider-model'), { target: { value: 'changed' } })
  expect(screen.queryByTestId('provider-probe-result')).not.toBeInTheDocument()
})

test('independent test rejects a result bound to a different model revision', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [profile],
    restartRequired: false,
    supportsIndependentProbe: true,
    revision: 'expected',
  })
  vi.mocked(probeProviderSettings).mockResolvedValue({
    provider: profile.id,
    model: 'different-model',
    revision: 'expected',
    configurationRevision: 'effective',
    success: true,
  })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-test-custom'))
  await screen.findByRole('alert')
  expect(screen.queryByTestId('provider-probe-result')).not.toBeInTheDocument()
})

test.each([
  ['server capability is missing', false, true, 'openai_chat_completions'],
  ['independent probe is unsupported', true, false, 'openai_chat_completions'],
  ['profile uses another API format', true, true, 'anthropic_messages'],
])('Ollama context check stays hidden when %s', async (_case, capability, independentProbe, apiFormat) => {
  vi.mocked(readProviderTemplates).mockResolvedValue({
    templates: [template],
    supportsAuthenticationPolicy: true,
    supportsOllamaContextProbe: capability,
  })
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [{ ...profile, apiFormat }],
    restartRequired: false,
    supportsIndependentProbe: independentProbe,
    revision: 'revision',
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-actions-custom'))
  await waitFor(() => expect(screen.getByRole('menu')).toBeVisible())
  expect(screen.queryByTestId('provider-ollama-context-custom')).not.toBeInTheDocument()
})

test('Ollama context check uses the selected saved profile scope and reports a nonblocking window mismatch', async () => {
  const settings = {
    profiles: [profile],
    restartRequired: false,
    supportsIndependentProbe: true,
    supportsRuntimeScope: true,
    revision: 'saved-revision',
  }
  vi.mocked(readProviderTemplates).mockResolvedValue({
    templates: [template],
    supportsOllamaContextProbe: true,
  })
  vi.mocked(readProviderSettings).mockResolvedValue(settings)
  vi.mocked(probeProviderSettings).mockResolvedValue({
    provider: profile.id,
    model: profile.model,
    revision: 'saved-revision',
    configurationRevision: 'effective',
    success: true,
    ollamaContextWindow: { configuredTokens: 32000, observedTokens: 8192 },
  })
  const value = {
    state: {
      ...initialWorkbenchState,
      currentRuntimeTask: {
        deviceId: 'remote',
        taskId: 'selected-task',
        threadId: 'selected-thread',
      },
    },
  } as WorkbenchContextValue
  render(
    <WorkbenchContext.Provider value={value}>
      <KCoderProviderSettingsPage />
    </WorkbenchContext.Provider>
  )
  await waitFor(() =>
    expect(screen.getByTestId('provider-target').querySelector('option[value="remote"]')).not.toBeNull()
  )
  fireEvent.change(screen.getByTestId('provider-target'), { target: { value: 'remote' } })
  fireEvent.click(await findProviderAction('provider-ollama-context-custom'))
  await screen.findByTestId('provider-ollama-context-warning')

  expect(probeProviderSettings).toHaveBeenCalledWith(
    'remote',
    profile,
    'saved-revision',
    'selected-task',
    { checkOllamaContextWindow: true }
  )
  expect(screen.getByTestId('provider-probe-result')).toHaveTextContent('Ollama 窗口校验')
  expect(screen.getByTestId('provider-ollama-context-snapshot')).toHaveTextContent('32000')
  expect(screen.getByTestId('provider-ollama-context-warning')).toHaveTextContent('8192')
  expect(screen.queryByText('连接测试通过')).not.toBeInTheDocument()
  expect(saveProviderSettings).not.toHaveBeenCalled()
  expect(applyProviderSettings).not.toHaveBeenCalled()

  fireEvent.click(screen.getByTestId('provider-edit-custom'))
  expect(screen.queryByTestId('provider-probe-result')).not.toBeInTheDocument()
})

test('Ollama context check with no observed window is unverified and not a connection failure', async () => {
  vi.mocked(readProviderTemplates).mockResolvedValue({
    templates: [template],
    supportsOllamaContextProbe: true,
  })
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [profile],
    restartRequired: false,
    supportsIndependentProbe: true,
    revision: 'saved-revision',
  })
  vi.mocked(probeProviderSettings).mockResolvedValue({
    provider: profile.id,
    model: profile.model,
    revision: 'saved-revision',
    configurationRevision: 'effective',
    success: false,
    ollamaContextWindow: { configuredTokens: 32000 },
  })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-ollama-context-custom'))

  await screen.findByTestId('provider-ollama-context-unverified')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.queryByText('鉴权失败；已保存配置仍保留')).not.toBeInTheDocument()
  expect(screen.queryByText('连接测试通过')).not.toBeInTheDocument()
  expect(saveProviderSettings).not.toHaveBeenCalled()
  expect(applyProviderSettings).not.toHaveBeenCalled()
})

test('window-only probe with a missing observation object never reports connection success', async () => {
  vi.mocked(readProviderTemplates).mockResolvedValue({
    templates: [template],
    supportsOllamaContextProbe: true,
  })
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [profile],
    restartRequired: false,
    supportsIndependentProbe: true,
    revision: 'saved-revision',
  })
  vi.mocked(probeProviderSettings).mockResolvedValue({
    provider: profile.id,
    model: profile.model,
    revision: 'saved-revision',
    configurationRevision: 'effective',
    success: true,
  })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-ollama-context-custom'))

  await screen.findByTestId('provider-ollama-context-unverified')
  expect(screen.getByTestId('provider-probe-result')).toHaveTextContent('Ollama 窗口校验')
  expect(screen.queryByText('连接测试通过')).not.toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

test('ordinary successful connection probe says the server window was not checked', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [profile],
    restartRequired: false,
    supportsIndependentProbe: true,
    revision: 'saved-revision',
  })
  vi.mocked(probeProviderSettings).mockResolvedValue({
    provider: profile.id,
    model: profile.model,
    revision: 'saved-revision',
    configurationRevision: 'effective',
    success: true,
  })
  await renderProviderSettings()
  fireEvent.click(await findProviderAction('provider-test-custom'))

  await screen.findByTestId('provider-probe-window-unchecked')
  expect(screen.getByTestId('provider-probe-result')).toHaveTextContent('连接测试通过')
  expect(screen.getByTestId('provider-probe-window-unchecked')).toHaveTextContent(
    '未校验服务端上下文窗口'
  )
})

test('clearing an actual user override uses target revision and leaves the draft intact', async () => {
  const settings = {
    profiles: [profile],
    restartRequired: false,
    supportsClearUserOverrides: true,
    supportsOptimisticConcurrency: true,
    revision: 'before',
    clearableUserOverrides: ['max_tokens'],
  }
  vi.mocked(readProviderSettings).mockResolvedValue(settings)
  vi.mocked(clearProviderUserOverride).mockResolvedValue({
    ...settings,
    revision: 'after',
    savedRevision: 'after',
    clearableUserOverrides: [],
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.click(screen.getByTestId('provider-clear-max_tokens'))
  await waitFor(() =>
    expect(screen.queryByTestId('provider-clear-max_tokens')).not.toBeInTheDocument()
  )
  expect(clearProviderUserOverride).toHaveBeenCalledWith('remote', 'max_tokens', 'before')
  expect(screen.getByTestId('provider-model')).toHaveValue(profile.model)
})

test('settings distinguish saved profile output, effective next turn and frozen session values', async () => {
  const summary = (limit: number, boundary: 'next_turn' | 'session_snapshot') => ({
    providerId: profile.id,
    modelId: profile.model,
    apiFormat: profile.apiFormat,
    chatProtocol: 'auto',
    contextWindowTokens: 100000,
    maxOutputTokens: limit,
    requestOutputLimits: { max_tokens: limit },
    outputHeadroomTokens: 65536,
    text: true,
    tools: false,
    vision: false,
    reasoning: false,
    structuredOutput: false,
    reasoningEffort: null,
    extraBodyConfigured: false,
    requestOverrideFields: [],
    revision: `effective-${limit}`,
    boundary,
    sources: { max_output_tokens: ['user'] },
  })
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [
      {
        ...profile,
        maxOutputTokens: 65536,
        profileConfiguration: summary(65536, 'next_turn'),
        nextTurnConfiguration: summary(8192, 'next_turn'),
      },
    ],
    restartRequired: false,
    currentTurnConfiguration: summary(4096, 'session_snapshot'),
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  expect(screen.getByTestId('provider-effectiveProfile')).toHaveTextContent('65,536')
  expect(screen.getByTestId('provider-effectiveNextTurn')).toHaveTextContent('8,192')
  expect(screen.getByTestId('provider-effectiveSnapshot')).toHaveTextContent('4,096')
  fireEvent.click(screen.getByTestId('provider-effective-details-toggle'))
  expect(screen.getByTestId('provider-effectiveSnapshot')).toBeVisible()
  expect(screen.getByTestId('provider-effectiveProfile')).not.toBeVisible()
  fireEvent.click(screen.getByTestId('provider-tab-effectiveProfile'))
  expect(screen.getByTestId('provider-effectiveProfile')).toBeVisible()
  fireEvent.keyDown(screen.getByTestId('provider-tab-effectiveProfile'), { key: 'ArrowRight' })
  expect(screen.getByTestId('provider-tab-effectiveNextTurn')).toHaveFocus()
  expect(screen.getByTestId('provider-effectiveNextTurn')).toBeVisible()
})

test('selected conversation scope binds save and independent probe to the same target task', async () => {
  const settings = {
    profiles: [profile],
    supportsRuntimeScope: true,
    supportsIndependentProbe: true,
    supportsOptimisticConcurrency: true,
    restartRequired: false,
    revision: 'before',
  }
  vi.mocked(readProviderSettings).mockResolvedValue(settings)
  vi.mocked(saveProviderSettings).mockResolvedValue({
    ...settings,
    revision: 'saved',
    savedRevision: 'saved',
  })
  vi.mocked(probeProviderSettings).mockResolvedValue({
    provider: profile.id,
    model: profile.model,
    revision: 'saved',
    configurationRevision: 'effective',
    success: true,
  })
  const value = {
    state: {
      ...initialWorkbenchState,
      currentRuntimeTask: {
        deviceId: 'remote',
        taskId: 'selected-task',
        threadId: 'selected-thread',
      },
    },
  } as WorkbenchContextValue
  render(
    <WorkbenchContext.Provider value={value}>
      <KCoderProviderSettingsPage />
    </WorkbenchContext.Provider>
  )
  await waitFor(() =>
    expect(
      screen.getByTestId('provider-target').querySelector('option[value="remote"]')
    ).not.toBeNull()
  )
  fireEvent.change(screen.getByTestId('provider-target'), { target: { value: 'remote' } })
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.click(screen.getByTestId('provider-save'))
  await screen.findByTestId('provider-probe-result')
  expect(readProviderSettings).toHaveBeenCalledWith('remote', 'selected-task')
  expect(saveProviderSettings).toHaveBeenCalledWith(
    'remote',
    expect.objectContaining({ runtimeTaskId: 'selected-task', validateConnection: false })
  )
  expect(probeProviderSettings).toHaveBeenCalledWith('remote', profile, 'saved', 'selected-task')
  expect(screen.getByTestId('provider-save-feedback')).toHaveAttribute('data-phase', 'passed')
  expect(screen.getByTestId('provider-save-feedback')).toHaveTextContent('user-model 已保存，连接测试通过（短文本请求）。')
  expect(within(screen.getByTestId('provider-form')).getByTestId('provider-save-feedback')).toBeVisible()
  fireEvent.click(screen.getByTestId('provider-editor-close'))
  expect(screen.getByTestId('provider-save-feedback')).toBeVisible()
  expect(screen.getByTestId('provider-connection-status')).toHaveAttribute('data-status', 'connected')
})

test('saving reports a concurrent revision instead of testing a newer writers model', async () => {
  vi.mocked(readProviderSettings).mockResolvedValue({
    profiles: [profile],
    restartRequired: false,
    supportsIndependentProbe: true,
    supportsOptimisticConcurrency: true,
    revision: 'before',
  })
  vi.mocked(saveProviderSettings).mockResolvedValue({
    profiles: [profile],
    restartRequired: false,
    supportsIndependentProbe: true,
    supportsOptimisticConcurrency: true,
    revision: 'newer',
    savedRevision: 'mine',
  })
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.click(screen.getByTestId('provider-save'))
  expect(await screen.findByRole('alert')).toHaveTextContent('已保存，连接状态尚未确认')
  expect(probeProviderSettings).not.toHaveBeenCalled()
  expect(screen.queryByTestId('provider-save-recovery')).not.toBeInTheDocument()
})


test('a connection error after a confirmed save gives a safe explanation without asking for a second save', async () => {
  const settings = { profiles: [profile], restartRequired: false, supportsIndependentProbe: true, revision: 'before' }
  vi.mocked(readProviderSettings).mockResolvedValue(settings)
  vi.mocked(saveProviderSettings).mockResolvedValue({ ...settings, revision: 'after', savedRevision: 'after' })
  vi.mocked(probeProviderSettings).mockRejectedValue(new Error('[provider_probe_network] fixture-secret'))
  await renderProviderSettings()
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.click(screen.getByTestId('provider-save'))
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('已保存')
  expect(alert).toHaveTextContent('网络不可用')
  expect(alert).not.toHaveTextContent('fixture-secret')
  expect(screen.queryByTestId('provider-save-recovery')).not.toBeInTheDocument()
  expect(saveProviderSettings).toHaveBeenCalledTimes(1)
  expect(probeProviderSettings).toHaveBeenCalledTimes(1)
})

test('pending automatic connectivity feedback stays with the saved model and ignores the previous task', async () => {
  const settings = { profiles: [profile], restartRequired: false, supportsRuntimeScope: true,
    supportsIndependentProbe: true, revision: 'before' }
  vi.mocked(readProviderSettings).mockResolvedValue(settings)
  vi.mocked(saveProviderSettings).mockResolvedValue({ ...settings, revision: 'after', savedRevision: 'after' })
  let finish!: (value: Awaited<ReturnType<typeof probeProviderSettings>>) => void
  vi.mocked(probeProviderSettings).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const page = (taskId: string) => (
    <WorkbenchContext.Provider value={{ state: { ...initialWorkbenchState,
      currentRuntimeTask: { deviceId: 'remote', taskId, threadId: taskId },
    } } as WorkbenchContextValue}>
      <KCoderProviderSettingsPage />
    </WorkbenchContext.Provider>
  )
  const view = render(page('first-task'))
  await waitFor(() => expect(screen.getByTestId('provider-target').querySelector('option[value="remote"]')).not.toBeNull())
  fireEvent.change(screen.getByTestId('provider-target'), { target: { value: 'remote' } })
  fireEvent.click(await screen.findByTestId('provider-edit-custom'))
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(await screen.findByTestId('provider-save-feedback')).toHaveTextContent('user-model 已保存，正在测试连接')
  expect(screen.getByTestId('provider-connection-status')).toHaveAttribute('data-status', 'checking')
  expect(screen.getByTestId('provider-save')).toBeDisabled()
  fireEvent.submit(screen.getByTestId('provider-form'))
  expect(saveProviderSettings).toHaveBeenCalledTimes(1)
  view.rerender(page('second-task'))
  await waitFor(() => expect(readProviderSettings).toHaveBeenCalledWith('remote', 'second-task'))
  await act(async () => finish({ provider: profile.id, model: profile.model, revision: 'after',
    configurationRevision: 'effective-first', success: true, checkedAtMs: 1795250000000 }))
  expect(screen.queryByTestId('provider-save-feedback')).not.toBeInTheDocument()
  expect(screen.getByTestId('provider-connection-status')).toHaveAttribute('data-status', 'untested')
  expect(probeProviderSettings).toHaveBeenCalledTimes(1)
})
