import { expect, test, type Page, type TestInfo } from '@playwright/test'

async function revealConnections(page: Page) {
  for (const group of await page.getByTestId('channel-platform-group').all()) {
    await group.locator(':scope > summary').click()
    for (const row of await group.getByTestId('channel-connection-instance').all()) await row.locator(':scope > summary').click()
  }
}


test('UI-only fixture: a legacy workspace binding is visible and rebinds only the selected chat after review', async ({ page }, testInfo) => {
  await page.goto('/e2e/fixtures/channel-actions.html?chats=1&legacyBinding=1')
  await revealConnections(page)
  await page.getByTestId('channel-connection-instance').first().getByRole('button', { name: /聊天与绑定/ }).click()
  const row = page.getByTestId('channel-chat-row').filter({ hasText: '开发联调群' })
  await expect(row).toContainText('绑定工作区不匹配')
  await expect(row).toContainText('可能是旧工作区留下的绑定')
  await expect(row).toContainText('/Users/Admin/Projects/Alpha')
  await expect(row.getByRole('button', { name: '打开会话' })).toBeDisabled()
  await page.screenshot({ path: testInfo.outputPath('legacy-workspace-binding.png'), fullPage: true })
  await row.getByRole('button', { name: '重新绑定', exact: true }).click()
  const choose = page.getByTestId('channel-rebind-dialog')
  await choose.getByRole('combobox', { name: '新的绑定会话' }).selectOption(JSON.stringify(['macmini', '/Users/Admin/Projects/Current', 'replacement-session']))
  await choose.getByRole('button', { name: '核对绑定' }).click()
  const review = page.getByTestId('task-channel-binding-dialog')
  await expect(review).toContainText('当前工作区会话')
  await expect(review.getByRole('radio')).toBeChecked()
  await page.screenshot({ path: testInfo.outputPath('review-replacement-task.png'), fullPage: true })
  await review.getByRole('button', { name: '绑定通道', exact: true }).click()
  expect(await page.evaluate(() => window.__channelActions.calls().filter(row => row.action === 'bind'))).toHaveLength(0)
  await review.getByRole('button', { name: '确认', exact: true }).click()
  await expect(review).toHaveCount(0)
  await expect(row).toContainText('当前工作区会话')
  await expect(row).not.toContainText('绑定工作区不匹配')
  const inventory = await page.evaluate(async () => (await fetch('/api/channels')).json())
  expect(inventory.chats.find((chat: { id: string }) => chat.id === 'chat-1').binding.target).toEqual({ serverId: 'macmini', workspacePath: '/Users/Admin/Projects/Current', threadId: 'replacement-session' })
  expect(inventory.chats.find((chat: { id: string }) => chat.id === 'chat-0').binding).toBeNull()
  expect(await page.evaluate(() => window.__channelActions.calls().filter(row => row.action === 'bind'))).toHaveLength(1)
})

test('UI-only fixture: chats expose incoming messages and the exact bound conversation location', async ({ page }, testInfo) => {
  await page.goto('/e2e/fixtures/channel-actions.html?chats=1')
  await revealConnections(page)
  const connection = page.locator('[data-connection-id="feishu-1"]')
  await expect(connection).toContainText('待绑定 1')
  await expect(connection).toContainText('已绑定 1')
  await connection.getByRole('button', { name: /聊天与绑定/ }).click()
  const list = connection.getByTestId('channel-external-chats')
  await expect(list.getByTestId('channel-chat-row')).toHaveCount(2)
  await expect(list.getByTestId('channel-chat-row').first()).toContainText('帮我看看这个项目怎么启动')
  await expect(list).toContainText('修复登录问题')
  await expect(list).toContainText('Mac mini › Alpha')
  await list.getByRole('button', { name: '打开会话' }).click()
  expect(await page.evaluate(() => window.__channelActions.opened())).toEqual([{ deviceId: 'macmini', taskId: 'kcoder:macmini:original-session', threadId: 'original-session', workspacePath: '/Users/Admin/Projects/Alpha', runtimeHandle: { threadId: 'original-session' } }])
  await page.screenshot({ path: testInfo.outputPath('channel-chat-identification.png'), fullPage: true })
  await list.getByText('待绑定', { exact: true }).first().click()
  await expect(list.getByTestId('channel-chat-row')).toHaveCount(1)
  await list.getByRole('button', { name: '查看来信' }).click()
  await expect(list).toContainText('此消息收到时尚未绑定，未提交给任务')
  expect(await page.evaluate(() => window.__channelActions.calls().filter(row => ['bind', 'send', 'connect', 'disconnect'].includes(row.action)))).toEqual([])
})

test('UI-only fixture: running connection names and chat aliases can be changed without stopping transport', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 400, height: 860 })
  await page.goto('/e2e/fixtures/channel-actions.html?chats=1')
  await revealConnections(page)
  const connection = page.locator('[data-connection-id="feishu-1"]')
  await connection.getByRole('button', { name: '重命名通道' }).click()
  await connection.getByRole('textbox', { name: '重命名通道' }).fill('开发测试机器人')
  await connection.getByRole('button', { name: '保 存', exact: true }).click()
  await expect(connection.getByRole('heading', { name: '开发测试机器人' })).toBeVisible()
  await connection.getByRole('button', { name: /聊天与绑定/ }).click()
  const list = connection.getByTestId('channel-external-chats')
  const chat = list.getByTestId('channel-chat-row').first()
  await chat.getByRole('button', { name: '聊天备注' }).click()
  await chat.getByRole('textbox', { name: '聊天备注' }).fill('我的测试手机')
  await chat.getByRole('button', { name: '保 存', exact: true }).click()
  await expect(chat).toContainText('我的测试手机')
  await list.getByRole('textbox', { name: '搜索聊天、备注或最近来信' }).fill('我的测试手机')
  await expect(list.getByTestId('channel-chat-row')).toHaveCount(1)
  await expect(connection.getByRole('button', { name: '停 用' })).toBeEnabled()
  expect(await page.evaluate(() => window.__channelActions.calls().map(row => row.action))).toEqual(['rename_connection', 'rename_chat'])
  const bounds = await list.boundingBox(); expect(bounds!.width).toBeLessThanOrEqual(400)
  await page.screenshot({ path: testInfo.outputPath('channel-identification-narrow.png') })
})

test('UI-only fixture: the shared client-sync switch defaults off and changes both directions', async ({ page }) => {
  await page.goto('/e2e/fixtures/channel-actions.html')
  await revealConnections(page)
  const toggle = page.getByRole('switch', { name: '同步客户端对话到连接器' })
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  expect(await page.evaluate(() => window.__channelActions.calls().filter(row => row.action === 'settings'))).toHaveLength(2)
})

async function recordRemovalFailure(page: Page, info: TestInfo, documentLoads: number, error: unknown) {
  const location = error instanceof Error ? /channel-actions\.spec\.ts:(\d+):(\d+)/.exec(error.stack ?? '') : null
  let timer: ReturnType<typeof setTimeout> | undefined
  const snapshot = await Promise.race([
    page.evaluate(() => {
      const fixture = window.__channelActions
      const calls = fixture?.calls() ?? []
      const pending = fixture?.pending() ?? []
      const inspectButton = (button: HTMLButtonElement | null) => {
        if (!button) return null
        const style = getComputedStyle(button)
        return { visible: button.getClientRects().length > 0 && style.visibility === 'visible' && Number(style.opacity) > 0,
          enabled: !button.disabled && button.getAttribute('aria-disabled') !== 'true',
          pointerEventsEnabled: style.pointerEvents !== 'none' }
      }
      const confirmation = [...document.querySelectorAll<HTMLButtonElement>('[role="tooltip"] button')]
        .filter(button => button.textContent?.replace(/\s/g, '') === '移除')
      const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
      return {
        navigationType: navigation?.type, visibility: document.visibilityState, focused: document.hasFocus(),
        fixtureAvailable: Boolean(fixture), inventoryReads: fixture?.reads(),
        removeRequests: calls.filter(call => call.action === 'remove').length,
        disconnectRequests: calls.filter(call => call.action === 'disconnect').length,
        authorizationRequests: calls.filter(call => call.action.startsWith('authorization_')).length,
        pendingCount: pending.length, expectedTargetPending: pending.includes('feishu-2'),
        trigger: inspectButton(document.querySelector('[data-testid="channel-remove-feishu-2"]')),
        confirmationCount: confirmation.length, confirmation: inspectButton(confirmation[0] ?? null),
      }
    }).catch(() => null),
    new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1000) }),
  ]).finally(() => clearTimeout(timer))
  if (error instanceof Error) {
    const count = (value: unknown) =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? Math.min(999, value) : '?'
    const fixture = snapshot?.fixtureAvailable === true ? snapshot : null
    const visibility = snapshot?.visibility === 'visible' ? 'visible' : snapshot?.visibility === 'hidden' ? 'hidden' : '?'
    const navigation = snapshot?.navigationType
    const load = navigation === 'navigate' || navigation === 'reload' || navigation === 'back_forward' || navigation === 'prerender'
      ? navigation : '?'
    const matching = fixture ? Number(fixture.expectedTargetPending === true) : '?'
    const popup = !snapshot ? '?' : !snapshot.confirmationCount ? 'missing'
      : snapshot.confirmation?.visible !== true ? 'hidden' : snapshot.confirmation.enabled === true ? 'enabled' : 'disabled'
    // The CI summary keeps only the first line of the original failure.
    const prefix = `[channel-remove docs=${count(documentLoads)} nav=${load} visibility=${visibility} pending=${count(fixture?.pendingCount)} matching=${matching} remove=${count(fixture?.removeRequests)} auth=${count(fixture?.authorizationRequests)} popup=${popup}]`
    error.message = `${prefix} ${error.message}`
  }
  const evidence = JSON.stringify({
    file: 'e2e/tests/channel-actions.spec.ts', line: location ? Number(location[1]) : info.line,
    documentLoads, traceFile: 'trace.zip', snapshot,
  })
  console.error('OWNED_CHANNEL_REMOVE_FAILURE', evidence)
  await info.attach('channel-remove-failure', { body: evidence, contentType: 'application/json' })
}

test('UI-only fixture: an inactive credentialed connection can be removed after confirmation', async ({ page }, testInfo) => {
  let documentLoads = 0
  const observeDocument = () => { documentLoads++ }
  page.on('domcontentloaded', observeDocument)
  try {
    await page.goto('/e2e/fixtures/channel-actions.html?controlled=1')
    await revealConnections(page)
    const rows = page.getByTestId('channel-connection-instance')
    await expect(rows).toHaveCount(2)
    await page.getByTestId('channel-remove-feishu-2').click()
    expect(await page.evaluate(() => window.__channelActions.calls())).toEqual([])
    await page.getByRole('tooltip').getByRole('button', { name: '移 除' }).click()
    await expect.poll(() => page.evaluate(() => window.__channelActions.pending())).toEqual(['feishu-2'])
    await expect(rows.first().getByRole('button', { name: '配 置' })).toBeEnabled()
    await page.evaluate(() => window.__channelActions.finish('feishu-2', true))
    await expect(rows).toHaveCount(1)
    expect(await page.evaluate(() => window.__channelActions.calls())).toEqual([{ action: 'remove', id: 'feishu-2', revision: 20 }])
  } catch (error) {
    await recordRemovalFailure(page, testInfo, documentLoads, error).catch(() => {})
    throw error
  } finally {
    page.off('domcontentloaded', observeDocument)
  }
})

test('UI-only fixture: an unknown removal is not retried and the connection remains observable', async ({ page }) => {
  await page.goto('/e2e/fixtures/channel-actions.html?controlled=1')
  await revealConnections(page)
  await page.getByTestId('channel-remove-feishu-2').click()
  await page.getByRole('tooltip').getByRole('button', { name: '移 除' }).click()
  await expect.poll(() => page.evaluate(() => window.__channelActions.pending())).toEqual(['feishu-2'])
  await page.evaluate(() => window.__channelActions.finish('feishu-2', false))
  await expect(page.getByRole('alert')).toContainText('操作结果尚未确认')
  await expect(page.getByTestId('channel-connection-instance')).toHaveCount(2)
  await page.getByRole('button', { name: /刷\s*新/ }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(await page.evaluate(() => window.__channelActions.calls().filter(row => row.action === 'remove'))).toHaveLength(1)
})

test('UI-only fixture: a late saved configuration cannot close or overwrite a peer editor', async ({ page }) => {
  await page.goto('/e2e/fixtures/channel-actions.html?controlled=1&editable=1')
  await revealConnections(page)
  const rows = page.getByTestId('channel-connection-instance')
  await rows.first().getByRole('button', { name: '配 置' }).click()
  await page.getByRole('textbox', { name: '名称' }).fill('已提交配置')
  await page.getByRole('dialog').getByRole('button', { name: '保 存', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__channelActions.pending())).toEqual(['feishu-1'])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await rows.last().getByRole('button', { name: '配 置' }).click()
  await page.getByRole('textbox', { name: '名称' }).fill('另一个未保存草稿')
  await page.evaluate(() => window.__channelActions.finish('feishu-1', true))
  await expect(page.getByRole('textbox', { name: '名称' })).toHaveValue('另一个未保存草稿')
  await expect(page.getByRole('dialog')).toBeVisible()
})

for (const platform of ['feishu', 'weixin', 'wecom', 'dingtalk', 'qq'] as const) test(`UI-only fixture: ${platform} saves automatically after scan confirmation without starting transport`, async ({ page }, testInfo) => {
  if (platform === 'qq') await page.setViewportSize({ width: 400, height: 860 })
  await page.goto('/e2e/fixtures/channel-actions.html')
  await revealConnections(page)
  await page.getByTestId('channel-add-connection').click()
  await page.getByTestId(`channel-add-connection-${platform}`).click()
  await expect(page.getByTestId('channel-initial-authentication').getByRole('status')).toContainText('等待扫码')
  if (platform === 'weixin') {
    const image = page.getByTestId('channel-initial-authentication').getByRole('img', { name: /用微信扫描二维码/ });
    await expect(image).toHaveAttribute('src', /^data:image\/png;base64,/);
    await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(192);
  }
  const features = page.getByTestId('channel-feature-settings')
  await expect(features).not.toHaveAttribute('open')
  await features.locator(':scope > summary').click()
  await expect(features).toContainText('仅最终回复')
  await expect(features).not.toContainText('实时过程')
  await features.getByText('保留原文（平台默认）', { exact: true }).click()
  await page.getByText('纯文本（移除 Markdown 标记）', { exact: true }).last().click()
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth', await page.evaluate(() => document.body.clientWidth))
  await page.screenshot({ path: testInfo.outputPath(`${platform}-feature-settings.png`) })
  expect(await page.evaluate(() => window.__channelActions.calls().some(row => row.action === 'save' || row.action === 'authorization_commit'))).toBe(false)
  await expect(page.getByRole('dialog').getByRole('button', { name: '保 存', exact: true })).toHaveCount(0)
  await page.evaluate(kind => window.__channelActions.scan(kind), platform)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('channel-connection-instance')).toHaveCount(3)
  await page.screenshot({ path: testInfo.outputPath(`${platform}-saved-after-scan.png`) })
  expect(await page.evaluate(() => window.__channelActions.calls().filter(row => row.action === 'authorization_commit'))).toHaveLength(1)
  expect(await page.evaluate(() => window.__channelActions.calls().some(row => row.action === 'connect'))).toBe(false)
  const inventory = await page.evaluate(async () => (await fetch('/api/channels')).json())
  expect(inventory.connections.at(-1).configuration.features).toMatchObject({ messageFormat: 'plain', responseMode: 'final', meta: { config_version: 1 } })
})

test('UI-only fixture: QQ credentials and configuration remain a local form until explicit save', async ({ page }) => {
  await page.goto('/e2e/fixtures/channel-actions.html')
  await revealConnections(page)
  await page.getByTestId('channel-add-connection').click()
  await page.getByTestId('channel-add-connection-qq').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('手动填写', { exact: true }).click()
  await expect(dialog.getByRole('button', { name: '保 存', exact: true })).toBeDisabled()
  await dialog.getByRole('textbox', { name: 'App ID', exact: true }).fill('qq_fixture_app')
  await dialog.getByLabel('App Secret', { exact: true }).fill('SYNTHETIC_NOT_A_CREDENTIAL')
  await expect(page.getByTestId('channel-connection-instance')).toHaveCount(2)
  expect(await page.evaluate(() => window.__channelActions.calls().some(row => row.action === 'save'))).toBe(false)
  await dialog.getByRole('button', { name: '保 存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('channel-connection-instance')).toHaveCount(3)
})

test('UI-only fixture: a failed Weixin status read replaces the stale waiting label and recovers the same QR flow', async ({ page }) => {
  await page.goto('/e2e/fixtures/channel-actions.html?authNetworkFailure=1')
  await revealConnections(page)
  await page.getByTestId('channel-add-connection').click()
  await page.getByTestId('channel-add-connection-weixin').click()
  const authentication = page.getByTestId('channel-initial-authentication')
  const image = authentication.getByRole('img', { name: /用微信扫描二维码/ })
  await expect(authentication.getByRole('status')).toHaveText('暂时无法查询认证状态')
  await expect(authentication.getByRole('alert')).toContainText('连接微信服务失败')
  await expect(authentication.getByRole('alert')).toContainText('WEIXIN_QR_NETWORK_UNAVAILABLE')
  await expect(image).toBeVisible()
  await expect(page.getByRole('dialog').getByRole('button', { name: '保 存', exact: true })).toHaveCount(0)
  const calls = await page.evaluate(() => window.__channelActions.calls())
  const original = calls.find(row => row.action === 'authorization_poll')!.flowId!
  expect(calls.filter(row => row.action === 'authorization_poll')).toEqual([{ action: 'authorization_poll', id: original, flowId: original }])
  await page.evaluate(() => window.__channelActions.scan('weixin'))
  await authentication.getByRole('button', { name: '核对原操作' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('channel-connection-instance')).toHaveCount(3)
  const recovered = await page.evaluate(() => window.__channelActions.calls())
  // StrictMode may replay Begin; it must retain one flow, and recovery must not register another.
  expect(recovered.filter(row => row.action === 'authorization_begin')).toHaveLength(calls.filter(row => row.action === 'authorization_begin').length)
  expect(recovered.filter(row => row.action.startsWith('authorization_')).every(row => row.flowId === original)).toBe(true)
  expect(recovered.filter(row => row.action === 'authorization_commit')).toHaveLength(1)
})


test('UI-only fixture: restriction notice is read-only, collapsed and below the connection hierarchy', async ({ page }, testInfo) => {
  await page.goto('/e2e/fixtures/channel-actions.html')
  const panel = page.getByTestId('channel-tool-restrictions')
  await expect(panel).not.toHaveAttribute('open')
  await expect(panel.getByText('AskUserQuestion', { exact: true })).not.toBeVisible()
  await expect(panel.getByRole('switch')).toHaveCount(0)
  await expect(panel.getByRole('textbox')).toHaveCount(0)
  await expect(panel.getByRole('button')).toHaveCount(0)
  const toggle = panel.locator(':scope > summary')
  await toggle.click()
  const askGroup = panel.locator('details').filter({ has: page.getByText('AskUserQuestion', { exact: true }) })
  await expect(askGroup).not.toHaveAttribute('open')
  await askGroup.locator(':scope > summary').click()
  await expect(panel.getByText('AskUserQuestion', { exact: true })).toBeVisible()
  await expect(panel.getByText('AskUserQuestionAsync', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.__channelActions.calls())).toEqual([])
  await toggle.click()
  await expect(panel).not.toHaveAttribute('open')
  await page.screenshot({ path: testInfo.outputPath('compact-channel-hierarchy.png'), fullPage: true })
})

test('UI-only fixture: many connections stay behind platform and instance layers, and Add stays at the top', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.goto('/e2e/fixtures/channel-actions.html?many=1')
  const group = page.getByTestId('channel-platform-group')
  await expect(group).not.toHaveAttribute('open')
  await expect(page.getByTestId('channel-connection-instance')).toHaveCount(40)
  await expect(page.getByRole('searchbox')).toHaveCount(0)
  const add = page.getByTestId('channel-add-connection')
  await expect(add).toBeInViewport()
  await group.locator(':scope > summary').click()
  const rows = group.getByTestId('channel-connection-instance')
  await expect(rows.first()).not.toHaveAttribute('open')
  await rows.last().scrollIntoViewIfNeeded()
  await expect(add).toBeInViewport()
  await add.click()
  await expect(page.getByRole('dialog').getByTestId('channel-add-connection-qq')).toBeVisible()
  expect(await page.evaluate(() => window.__channelActions.calls())).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('many-channel-connections.png') })
})

test('UI-only fixture: channel changes refresh through invalidation and idle pages do not poll', async ({ page }) => {
  const reads = () => page.evaluate(() => window.__channelActions.reads())
  await page.goto('/e2e/fixtures/channel-actions.html')
  await revealConnections(page)
  const initialReads = await reads()
  expect(initialReads).toBeGreaterThan(0)
  await page.clock.install()
  await page.clock.fastForward(120000)
  expect(await reads()).toBe(initialReads)
  await page.evaluate(async () => {
    const response = await fetch('/api/channels', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'rename_connection', connectionId: 'feishu-2', label: 'Changed in peer client', expectedRevision: 20 }),
    })
    if (!response.ok) throw new Error('Synthetic peer update failed')
    const source = '/src/kcoder/channelBindingEvents.ts'
    const { invalidateChannelBindings } = await import(/* @vite-ignore */ source)
    invalidateChannelBindings('gateway-channels')
  })
  await expect(page.getByText('Changed in peer client')).toBeVisible()
  expect(await reads()).toBe(initialReads + 1)
  await page.clock.fastForward(120000)
  expect(await reads()).toBe(initialReads + 1)
})
