import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { startChromium } from '../../harness/chromium.mjs'
import { startGateway } from '../../harness/gateway.mjs'
import { repoRoot } from '../../harness/run-context.mjs'
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs'
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs'
import { prepareIsolatedRealModelConfig, realModelPreflight } from '../../harness/real-model.mjs'

const globalContextWindow = 1_048_576
const fixtureContextWindow = 1_000_000
const smallerContextWindow = 32_000
const smallerModel = 'context-usage-short'
const localModel = 'qwen3.5-4b-q4_k_m'
const localContextWindow = 262_144

export async function verifyContextUsage(context, { realModel }) {
  if (realModel && !process.env.KCODER_E2E_MODEL_PROFILE) {
    throw new Error('Select an approved KCODER_E2E_MODEL_PROFILE')
  }

  // The run-owned Native profile must satisfy the cold metadata reader's privacy contract.
  const previousUmask = process.umask(0o077)
  context.addCleanup('restore context-usage test umask', () => { process.umask(previousUmask) })

  const { path: workspace } = await materializeWorkspace(context, 'minimal', {
    instanceId: 'live-context-usage',
  })
  const approved = realModel ? await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE) : null
  const isolated = approved ? await prepareIsolatedRealModelConfig(context, {
    ...approved,
    providerConfig: { ...approved.providerConfig, max_output_tokens: 1024, max_retries: 0, request_timeout_secs: 120 },
  }) : null
  const configDir = isolated?.configDir ?? context.pathInState('kcoder-config')
  if (!isolated) {
    await mkdir(configDir, { recursive: true, mode: 0o700 })
    await context.writeStateJson('kcoder-config/credentials.json', {
      'context-usage-fixture': { type: 'api', key: 'context-usage-fixture-key' },
    })
  }

  let releaseFollowUp = false
  const providerFixture = approved ? null : await startApprovalModelFixture(context, {
    responseSteps: ({ body }) => [
      { delta: { role: 'assistant', content: 'CONTEXT_USAGE_RESPONSE' } },
      {
        finishReason: 'stop',
        ready: () => releaseFollowUp || !JSON.stringify(body.messages).includes('CONTEXT_USAGE_FOLLOW_UP'),
      },
    ],
    usage: {
      prompt_tokens: 10_000,
      completion_tokens: 2_000,
      total_tokens: 12_000,
      prompt_tokens_details: { cached_tokens: 8_000 },
    },
  })
  if (providerFixture) await context.writeStateJson('kcoder-config/settings.json', {
    active_provider: 'context-usage-fixture',
    context_window_tokens: globalContextWindow,
    credential_store: 'file',
    tools: { profile: 'nano' },
    max_retries: 0,
    providers: {
      'context-usage-fixture': {
        api_format: 'openai_chat_completions',
        endpoint: providerFixture.baseUrl,
        default_model: 'context-usage-fixture-model',
        context_window_tokens: fixtureContextWindow,
        output_headroom_tokens: 8_192,
        max_output_tokens: 4_096,
        models: Object.fromEntries([
          ['context-usage-fixture-model', fixtureContextWindow],
          [smallerModel, smallerContextWindow],
        ].map(([model, window]) => [model, {
          context_window_tokens: window,
          output_headroom_tokens: 8_192,
          max_output_tokens: 4_096,
        }])),
        request_timeout_secs: 30,
        no_proxy: true,
        extra_body: {},
      },
      'kcoder-local': {
        api_format: 'openai_chat_completions',
        authentication: { mode: 'none' },
        endpoint: providerFixture.baseUrl,
        default_model: localModel,
        context_window_tokens: localContextWindow,
        output_headroom_tokens: 8_192,
        max_output_tokens: 8_192,
        request_timeout_secs: 30,
        no_proxy: true,
      },
    },
  })
  const serversFile = await context.writeStateJson('servers.json', [{
    id: 'local',
    label: 'Context Usage E2E',
    runtime: 'kcoder',
    transport: 'local',
    command: approved?.kcoderBin ?? process.env.KCODER_E2E_KCODER_BIN ?? resolve(repoRoot, 'target/debug/kcoder'),
    workspace,
    ...(isolated ? { settingsFile: isolated.settingsFile } : {}),
    ...(approved ? { profile: approved.profile } : {}),
  }])
  await assertRendererBuildFresh()
  const gateway = await startGateway(context, {
    workspace,
    serversFile,
    auth: true,
    startTimeoutMs: 120_000,
    env: {
      KCODER_CONFIG_DIR: configDir,
      ...(approved ? {
        KCODER_TRAINING_MODE: 'true',
        KCODER_MAX_TOKENS: '1024', KCODER_MAX_RETRIES: '0', KCODER_MAX_DURATION_SECS: '120',
        ...Object.fromEntries(approved.credentialEnv.filter(name => process.env[name])
          .map(name => [name, process.env[name]])),
      } : {}),
    },
  })
  const chromium = await startChromium(context, { label: 'context-usage-browser' })
  const page = await chromium.newPage({ viewport: { width: 1280, height: 800 } })
  let verified = false
  const failureScreenshot = context.pathInArtifacts('context-usage-failed.png')
  context.addCleanup('capture context-usage browser failure', async () => {
    if (!verified && !page.isClosed()) await page.screenshot({ path: failureScreenshot })
  })
  const diagnostics = []
  const reportedUsage = []
  const completedTurns = []
  const catalog = []
  context.addCleanup('retain configured and effective context observations', () =>
    context.writeArtifactJsonInternal('context-window-catalog.json', catalog))
  page.on('websocket', socket => {
    const requests = new Map()
    socket.on('framesent', frame => {
      let message
      try { message = JSON.parse(String(frame.payload)) } catch { return }
      if (['runtime.models.list', 'runtime.providers.upsert'].includes(message.method)) {
        requests.set(message.id, message.method)
      }
    })
    socket.on('framereceived', frame => {
      let message
      try { message = JSON.parse(String(frame.payload)) } catch { return }
      const event = message.params?.event
      if (message.method === 'item/event' && event?.type === 'context_usage_updated') {
        reportedUsage.push(event.contextUsage)
      }
      if (message.method === 'turn/completed') completedTurns.push(message.params?.turn?.status)
      const method = requests.get(message.id)
      if (!method) return
      requests.delete(message.id)
      const result = message.result
      catalog.push({ method, errorCode: message.error?.code ?? null,
        smallerWindow: result?.data?.find(model => model.model === smallerModel)?.configuration?.contextWindowTokens,
        activeWindow: result?.activeConfiguration?.contextWindowTokens,
        supportsNewSessionReload: result?.supportsNewSessionReload,
      })
    })
  })
  page.on('pageerror', error => diagnostics.push(`pageerror: ${error.message}`))
  page.on('console', message => {
    if (message.type() === 'error') diagnostics.push(`console: ${message.text()}`)
  })

  await login(page, gateway.baseUrl, gateway.authToken)
  await page.goto(gateway.baseUrl, { waitUntil: 'domcontentloaded' })
  const project = page.getByTestId('project-item').filter({ hasText: 'Context Usage E2E' }).first()
  await project.waitFor({ state: 'visible', timeout: 60_000 })
  await project.hover()
  await project.getByTestId('project-new-conversation-button').click()
  const composer = page.getByTestId('chat-message-input')
  await composer.waitFor({ state: 'visible', timeout: 30_000 })
  await expect(page.getByTestId('context-usage-indicator')).toHaveCount(0)
  await composer.click()
  await page.keyboard.insertText(approved
    ? '请用一句简短中文打招呼，不要调用工具。' : 'CONTEXT_USAGE_E2E')
  await page.getByTestId('send-message-button').click()

  if (providerFixture) {
    await expect(page.getByTestId('message-assistant').filter({ hasText: 'CONTEXT_USAGE_RESPONSE' }))
      .toBeVisible({ timeout: 60_000 })
  } else {
    await expect(page.getByTestId('message-assistant').first()).toBeVisible({ timeout: 120_000 })
  }
  if (providerFixture) assert.ok(providerFixture.requests.length >= 1, 'the browser turn must reach the loopback SSE provider')
  await expect.poll(() => completedTurns.at(-1), { timeout: 120_000 }).toBe('completed')
  await expect.poll(() => reportedUsage.length).toBeGreaterThan(0)

  const usageIndicator = page.getByTestId('context-usage-indicator')
  await expect(usageIndicator).toBeVisible({ timeout: 30_000 })
  const percentage = page.getByTestId('context-usage-percent')
  const lastUsage = reportedUsage.at(-1)
  const usedTokens = lastUsage?.last?.totalTokens
  const contextWindow = lastUsage?.modelContextWindow
  if (providerFixture) {
    assert.equal(usedTokens, 12_000, 'the UI stream must carry the provider usage snapshot')
    assert.equal(contextWindow, fixtureContextWindow, 'the UI stream must carry the active model context window')
  }
  assert.ok(Number.isFinite(usedTokens) && usedTokens > 0, 'provider must report positive usage')
  assert.ok(Number.isFinite(contextWindow) && contextWindow > 0, 'effective context window must be known')
  const expectedPercent = `已用 ${Math.min(100, Math.round(usedTokens / contextWindow * 100))}%`
  await expect(page.getByTestId('context-usage-button')).toHaveText('')
  await expect(percentage).toBeHidden()
  await usageIndicator.hover()
  await expect(page.getByTestId('context-usage-tooltip')).toContainText('上下文用量')
  await expect(percentage).toContainText(expectedPercent, { timeout: 30_000 })
  const indicatorBounds = await usageIndicator.boundingBox()
  const modelSelectorBounds = await page.getByTestId('model-selector-button').boundingBox()
  assert.ok(indicatorBounds && modelSelectorBounds, 'context usage and model selector must be laid out')
  assert.ok(indicatorBounds.x < modelSelectorBounds.x, 'context usage must sit beside the model selector')
  await page.screenshot({ path: context.pathInArtifacts('context-usage-wide.png') })

  if (providerFixture) {
    const completedBeforeFollowUp = completedTurns.length
    await composer.click()
    await page.keyboard.insertText('CONTEXT_USAGE_FOLLOW_UP')
    await page.getByTestId('send-message-button').click()
    await expect(page.getByTestId('pause-response-button')).toBeVisible()
    await expect(usageIndicator).toBeVisible()
    await usageIndicator.hover()
    await expect(percentage).toContainText(expectedPercent)
    await page.screenshot({ path: context.pathInArtifacts('context-usage-running.png') })
    releaseFollowUp = true
    await expect.poll(() => completedTurns.length, { timeout: 60_000 })
      .toBeGreaterThan(completedBeforeFollowUp)
    await expect(usageIndicator).toBeVisible()
    await expect(percentage).toContainText(expectedPercent)
  }

  const requestsBeforeReload = providerFixture?.requests.length
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(usageIndicator).toBeVisible({ timeout: 60_000 })
  await usageIndicator.hover()
  await expect(percentage).toContainText(expectedPercent)
  if (providerFixture) assert.equal(providerFixture.requests.length, requestsBeforeReload,
    'restoring context usage must not invoke the provider')
  await page.screenshot({ path: context.pathInArtifacts('context-usage-restored.png') })

  await page.setViewportSize({ width: 960, height: 800 })
  await expect(usageIndicator).toBeVisible()
  await page.mouse.move(0, 0)
  await expect(percentage).toBeHidden()
  await expect(page.getByTestId('context-usage-button')).toHaveText('')
  await usageIndicator.hover()
  await expect(percentage).toBeVisible()
  await expect(percentage).toContainText(expectedPercent)
  const compactIndicatorBounds = await usageIndicator.boundingBox()
  assert.ok(compactIndicatorBounds && compactIndicatorBounds.width >= 20)
  assert.deepEqual(diagnostics, [])

  await context.writeArtifactJson('context-usage-live.json', {
    model: approved?.model ?? 'context-usage-fixture-model',
    providerProfile: approved?.profile ?? 'context-usage-fixture',
    providerRequests: providerFixture?.requests.length ?? null,
    usage: lastUsage?.last ?? { inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 },
    modelContextWindow: contextWindow ?? fixtureContextWindow,
    expectedPercent,
    completedTurns,
    wideLayout: { indicatorVisible: true, inlinePercentageVisible: false, tooltipPercentageVisible: true, adjacentToModel: true },
    narrowLayout: { indicatorVisible: true, inlinePercentageVisible: false, tooltipPercentageVisible: true },
    diagnostics,
  })
  await page.screenshot({ path: context.pathInArtifacts('context-usage-live.png') })

  if (providerFixture) {
    await page.setViewportSize({ width: 1280, height: 800 })
    const requestsBeforeSwitch = providerFixture.requests.length
    await page.getByTestId('model-selector-button').click()
    await page.getByTestId('model-control-menu-model').click()
    await page.getByTestId(`model-option-context-usage-fixture::${smallerModel}`).click()
    const confirmation = page.getByTestId('model-switch-warning-confirm-button')
    if (await confirmation.isVisible()) await confirmation.click()
    await page.getByTestId('model-selector-button').click()
    await expect(page.getByTestId('model-selector-current')).toContainText(smallerModel)
    await page.getByTestId('model-selector-button').click()
    await usageIndicator.hover()
    const smallerPercent = `已用 ${Math.round(usedTokens / smallerContextWindow * 100)}%`
    await expect(percentage).toContainText(smallerPercent)
    await expect(page.getByTestId('context-usage-tooltip')).toContainText('32k')
    assert.equal(providerFixture.requests.length, requestsBeforeSwitch, 'model selection must not send a request')

    const turnsBeforeSend = completedTurns.length
    await composer.click()
    await page.keyboard.insertText('CONTEXT_USAGE_SWITCH_MODEL')
    await page.getByTestId('send-message-button').click()
    await expect.poll(() => completedTurns.length, { timeout: 60_000 }).toBeGreaterThan(turnsBeforeSend)
    assert.equal(completedTurns.at(-1), 'completed')
    assert.equal(providerFixture.requests.at(-1)?.model, smallerModel)
    const latestProviderWindow = reportedUsage.at(-1)?.modelContextWindow
    assert.equal(latestProviderWindow, smallerContextWindow)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(usageIndicator).toBeVisible({ timeout: 60_000 })
    await usageIndicator.hover()
    await expect(percentage).toContainText(smallerPercent)

    const requestsBeforeEdit = providerFixture.requests.length
    await page.getByTestId('settings-button').click()
    await page.getByTestId('settings-menu-button').click()
    await page.getByTestId('settings-nav-model-settings').click()
    await page.getByTestId(`provider-edit-context-usage-fixture::${smallerModel}`).click()
    const contextField = page.getByTestId('provider-contextWindowTokens')
    if (!await contextField.isVisible()) {
      await page.getByTestId('provider-advanced-settings').locator('summary').click()
    }
    await expect(contextField).toHaveValue(String(smallerContextWindow))
    await contextField.fill('64000')
    await page.getByTestId('provider-save').click()
    await expect.poll(async () => {
      const saved = JSON.parse(await readFile(context.pathInState('kcoder-config/settings.json'), 'utf8'))
      return saved.providers['context-usage-fixture'].models[smallerModel].context_window_tokens
    }).toBe(64_000)
    await page.getByTestId('settings-nav-general').click()
    await page.getByTestId('settings-back-button').click()
    await expect(usageIndicator).toBeVisible({ timeout: 60_000 })
    await usageIndicator.hover()
    await expect(percentage).toContainText(`已用 ${Math.round(usedTokens / 64_000 * 100)}%`)
    await expect(page.getByTestId('context-usage-tooltip')).toContainText('64k')
    assert.equal(providerFixture.requests.length, requestsBeforeEdit, 'saving a configured window must not call the provider')

    await page.getByTestId('model-selector-button').click()
    await page.getByTestId('model-control-menu-model').click()
    await page.getByTestId(`model-option-kcoder-local::${localModel}`).click()
    if (await confirmation.isVisible()) await confirmation.click()
    await usageIndicator.hover()
    await expect(page.getByTestId('context-usage-tooltip')).toContainText('262.1k')

    const turnsBeforeLocal = completedTurns.length
    await composer.click()
    await page.keyboard.insertText('CONTEXT_USAGE_SWITCH_TO_LOCAL_MODEL')
    await page.getByTestId('send-message-button').click()
    await expect.poll(() => completedTurns.length, { timeout: 60_000 }).toBeGreaterThan(turnsBeforeLocal)
    assert.equal(completedTurns.at(-1), 'completed')
    assert.equal(providerFixture.requests.at(-1)?.model, localModel)
    assert.equal(reportedUsage.at(-1)?.modelContextWindow, localContextWindow)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(usageIndicator).toBeVisible({ timeout: 60_000 })
    await usageIndicator.hover()
    await expect(page.getByTestId('context-usage-tooltip')).toContainText('262.1k')

    const localSessionUrl = new URL(page.url())
    const requestsBeforeColdOpen = providerFixture.requests.length
    await context.stopOwned('gateway')
    const restoredGateway = await startGateway(context, {
      label: 'context-usage-restored-gateway',
      workspace,
      serversFile,
      auth: true,
      env: { KCODER_CONFIG_DIR: configDir },
    })
    await login(page, restoredGateway.baseUrl, restoredGateway.authToken)
    await page.goto(new URL(localSessionUrl.pathname + localSessionUrl.search + localSessionUrl.hash,
      restoredGateway.baseUrl).href, { waitUntil: 'domcontentloaded' })
    await expect(usageIndicator).toBeVisible({ timeout: 60_000 })
    await usageIndicator.hover()
    await expect(page.getByTestId('context-usage-tooltip')).toContainText('262.1k')
    assert.equal(providerFixture.requests.length, requestsBeforeColdOpen,
      'reopening the local model session must not call the provider')

    await context.writeArtifactJson('context-usage-model-switch.json', {
      globalContextWindow,
      originalContextWindow: fixtureContextWindow,
      selectedContextWindow: smallerContextWindow,
      displayedUsage: smallerPercent,
      latestProviderWindow,
      editedContextWindow: 64_000,
      localContextWindow: reportedUsage.at(-1)?.modelContextWindow,
      localContextRestoredAfterGatewayRestart: true,
    })
  }

  verified = true
  return {
    providerToEngineToGatewayToComposer: true,
    realModel,
    model: approved?.model ?? 'context-usage-fixture-model',
    providerRequests: providerFixture?.requests.length ?? null,
    displayedUsage: expectedPercent,
    iconOnlyAtAllWidths: true,
    contextUsageSurvivesPageReload: true,
    contextUsageVisibleWhileRunning: providerFixture ? true : null,
    contextUsageFollowsSelectedModel: providerFixture ? true : null,
  }
}

async function login(page, baseUrl, token) {
  const response = await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  assert.equal(response?.status(), 200)
  await page.locator('input[name="token"]').fill(token)
  await Promise.all([
    page.waitForURL(url => !url.pathname.startsWith('/login'), { waitUntil: 'domcontentloaded', timeout: 60_000 }),
    page.locator('button[type="submit"]').click(),
  ])
  await page.getByTestId('desktop-sidebar').waitFor({ state: 'visible', timeout: 90_000 })
}
