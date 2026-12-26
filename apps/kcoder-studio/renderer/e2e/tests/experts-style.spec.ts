import { expect, test, type Locator, type Page } from '@playwright/test'

const fixtureSoul = '先核对用户目标，再交付有依据的结果。'

async function fillRequiredSoul(page: Page, create: Locator) {
  await create.click()
  const soulDialog = page.getByRole('dialog', { name: 'SOUL.md', exact: true })
  const soul = soulDialog.getByTestId('expert-soul-input')
  await expect(soul).toHaveAccessibleName('灵魂设定')
  await expect(soul).toBeFocused()
  await expect(soul).toHaveAttribute('aria-invalid', 'true')
  await expect(soulDialog.getByText('请填写灵魂设定。', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([])
  await soul.fill(fixtureSoul)
  await soulDialog.getByRole('button', { name: /^确\s*定$/ }).click()
  await expect(soulDialog).toBeHidden()
  expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([])
}

test('the shared team member picker saves and rereads both expert IDs (model-independent)', async ({ page }) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html?createVersion=1')
  const preview = page.getByTestId('expert-style-preview')
  await preview.getByRole('tab', { name: '我的团队', exact: true }).click()
  await preview.getByRole('button', { name: '创建团队', exact: true }).first().click()
  const drawer = preview.getByRole('dialog')
  const members = drawer.getByTestId('expert-team-members')
  const menu = page.locator('[data-settings-select-popup][aria-multiselectable="true"]')
  const contract = menu.getByRole('option', { name: '合同起草专家', exact: true })
  const review = menu.getByRole('option', { name: '代码审查专家', exact: true })
  await drawer.getByRole('textbox', { name: '名称', exact: true }).fill('验收团队')
  await drawer.getByLabel('自定义 ID（可选）').fill('owned-team-picker')
  await expect(members).toHaveValues([])

  await members.scrollIntoViewIfNeeded()
  await members.click()
  await expect(menu).toBeVisible()
  await expect(menu).toHaveRole('listbox')
  await expect(contract).toBeFocused()
  await contract.press('Enter')
  await expect(contract).toHaveAttribute('aria-selected', 'true')
  await review.click()
  await expect(review).toHaveAttribute('aria-selected', 'true')
  await expect(members).toHaveValues(['personal.contract', 'personal.review'])
  await contract.click()
  await expect(contract).toHaveAttribute('aria-selected', 'false')
  await expect(members).toHaveValues(['personal.review'])
  await contract.click()
  await expect(members).toHaveValues(['personal.contract', 'personal.review'])

  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(drawer).toBeVisible()
  await expect(members).toBeFocused()
  const create = drawer.getByRole('button', { name: '创建', exact: true })
  await fillRequiredSoul(page, create)
  await create.click()
  await expect(drawer.getByTestId('expert-save-status').locator('[data-stable-current]')).toHaveText('已保存')
  expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([
    { method: 'integrations/assistant/saveDraft', id: 'personal.owned-team-picker' },
  ])
  expect(await page.evaluate(() => window.__expertCatalogFixture.draftText())).toEqual({
    description: expect.stringMatching(/\S/), instructions: fixtureSoul,
  })

  await drawer.getByRole('button', { name: '取消', exact: true }).click()
  const savedTeam = preview.getByTestId('expert-card').filter({ has: page.getByRole('heading', { name: '验收团队', exact: true }) })
  await savedTeam.getByRole('button', { name: '编辑', exact: true }).click()
  await expect(drawer.getByTestId('expert-team-members')).toHaveValues(['personal.contract', 'personal.review'])
})

test('reconciles the committed first team draft inside the editor without replaying it (model-independent)', async ({ page }) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html?createVersion=1&loseDraftReceipt=1')
  const preview = page.getByTestId('expert-style-preview')
  await preview.getByRole('tab', { name: '我的团队', exact: true }).click()
  await preview.getByRole('button', { name: '创建团队', exact: true }).first().click()
  const drawer = preview.getByRole('dialog')
  const teamName = drawer.getByRole('textbox', { name: '名称', exact: true })
  const members = drawer.getByTestId('expert-team-members')
  const memberIds = ['personal.contract', 'personal.review']
  const definitionId = 'personal.owned-recovered-team'
  const firstWrite = { method: 'integrations/assistant/saveDraft', id: definitionId }

  await teamName.fill('回执验收团队')
  await drawer.getByLabel('自定义 ID（可选）').fill('owned-recovered-team')
  await members.click()
  const menu = page.locator('[data-settings-select-popup][aria-multiselectable="true"]')
  await menu.getByRole('option', { name: '合同起草专家', exact: true }).click()
  await menu.getByRole('option', { name: '代码审查专家', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(members).toHaveValues(memberIds)
  const create = drawer.getByRole('button', { name: '创建', exact: true })
  await fillRequiredSoul(page, create)
  await create.click()

  const reconcile = drawer.getByTestId('expert-editor-reconcile')
  await expect(reconcile).toBeVisible()
  await expect(reconcile).toBeEnabled()
  await expect(create).toBeDisabled()
  const original = await page.evaluate(() => window.__expertCatalogFixture.lostDraftOperation())
  expect(original).toBeTruthy()
  expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([firstWrite])
  await reconcile.click()

  const save = drawer.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeEnabled()
  await expect(reconcile).toHaveCount(0)
  await expect(drawer.getByRole('textbox', { name: '专家 ID', exact: true })).toHaveValue(definitionId)
  await expect(teamName).toHaveValue('回执验收团队')
  await expect(members).toHaveValues(memberIds)
  await expect(drawer.getByTestId('expert-save-status').locator('[data-stable-current]')).toHaveText('原操作已核对')
  expect(await page.evaluate(() => window.__expertCatalogFixture.operationReads())).toEqual([original])
  expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([firstWrite])

  await teamName.fill('回执验收团队 · 已更新')
  await save.click()
  await expect(drawer.getByTestId('expert-save-status').locator('[data-stable-current]')).toHaveText('已保存')
  expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([
    firstWrite, { ...firstWrite, revision: '1' },
  ])
  await drawer.getByRole('button', { name: '取消', exact: true }).click()
  const teamCard = preview.getByTestId('expert-card')
  await expect(teamCard).toHaveCount(1)
  await expect(teamCard).toContainText('回执验收团队 · 已更新')
  await teamCard.getByRole('button', { name: '编辑', exact: true }).click()
  await expect(members).toHaveValues(memberIds)
})

for (const loseReceipt of [false, true]) {
  test(`expert creation requires a first version and ${loseReceipt ? 'reconciles a lost version reply' : 'confirms the saved version'} (model-independent)`, async ({ page }, testInfo) => {
    if (loseReceipt) await page.setViewportSize({ width: 400, height: 740 })
    await page.goto('/e2e/fixtures/expert-style-preview.html?createVersion=1' + (loseReceipt ? '&loseVersionReceipt=1' : ''))
    if (loseReceipt) await page.getByTestId('expert-preview-theme').click()
    const preview = page.getByTestId('expert-style-preview')
    await preview.getByRole('button', { name: '新建专家', exact: true }).first().click()
    const drawer = preview.getByRole('dialog')
    const version = drawer.getByRole('combobox', { name: '首个版本号', exact: true })
    const custom = drawer.getByRole('textbox', { name: '自定义版本号', exact: true })
    const create = drawer.getByRole('button', { name: '创建', exact: true })
    const status = drawer.getByTestId('expert-save-status').locator('[data-stable-current]')
    const avatar = drawer.getByTestId('expert-editor-avatar').locator('img')
    const color = loseReceipt ? '#0d9488' : '#e85d75'
    const swatch = drawer.getByRole('button', { name: `配色 ${color}`, exact: true })
    const coloredArtwork = new RegExp(encodeURIComponent(color))
    await expect(avatar).not.toHaveAttribute('src', coloredArtwork)
    await swatch.click()
    await expect(swatch).toHaveAttribute('aria-pressed', 'true')
    await expect(avatar).toHaveAttribute('src', coloredArtwork)
    await expect.poll(() => avatar.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    await expect(version).toHaveValue('')
    await create.click()
    await expect(version).toBeFocused()
    await expect(version).toHaveAttribute('aria-invalid', 'true')
    await expect(drawer.getByText(/请选择或填写有效的版本号/)).toBeVisible()
    await expect(page.getByTestId('expert-soul-input')).toBeHidden()
    expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([])

    const menu = page.getByRole('listbox', { name: '首个版本号', exact: true })
    await version.press('ArrowDown')
    await expect(menu).toHaveAttribute('data-settings-select-popup', 'true')
    await expect(menu.getByRole('option')).toHaveCount(2)
    await expect(menu.getByRole('option', { name: '1.0.0', exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(version).toBeFocused()

    await version.click()
    await expect(menu).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('expert-first-version-menu.png'), animations: 'disabled' })
    const versionName = loseReceipt ? '2.1.0-beta.1' : '1.0.0'
    if (loseReceipt) {
      await menu.getByRole('option', { name: '自定义版本号', exact: true }).click()
      await custom.fill('x'.repeat(257))
      await create.click()
      await expect(custom).toBeFocused()
      await expect(custom).toHaveAttribute('aria-invalid', 'true')
      expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([])
      await custom.fill(versionName)
      await version.click()
      await menu.getByRole('option', { name: '自定义版本号', exact: true }).click()
    } else {
      await menu.getByRole('option', { name: versionName, exact: true }).click()
    }
    await drawer.getByLabel('自定义 ID（可选）').fill('owned-first-version')
    await expect(version).toHaveValue(loseReceipt ? 'custom' : versionName)
    if (loseReceipt) await expect(custom).toHaveValue(versionName)
    await fillRequiredSoul(page, create)
    await create.click()
    if (loseReceipt) {
      await expect(status).not.toContainText('专家版本已创建')
      await expect(version).toBeDisabled()
      await expect(custom).toBeDisabled()
      await drawer.getByTestId('expert-editor-reconcile').click()
    }
    await expect(status).toHaveText('专家版本已创建')
    await expect(version).toHaveCount(0)
    const dispatched = await page.evaluate(() => window.__expertCatalogFixture.writes())
    expect(dispatched).toEqual([
      { method: 'integrations/assistant/saveDraft', id: 'personal.owned-first-version' },
      { method: 'integrations/assistant/saveVersion', id: dispatched[0].id, version: versionName, revision: '1' },
    ])
    expect(await page.evaluate(() => window.__expertCatalogFixture.draftText())).toEqual({
      description: expect.stringMatching(/\S/), instructions: fixtureSoul,
    })
    await drawer.getByRole('button', { name: '取消', exact: true }).click()
    const saved = preview.getByTestId('expert-card').filter({ hasText: '通用专家' })
    await expect(saved).toHaveCount(1)
    await expect(saved.getByTestId('expert-card-avatar').locator('img')).toHaveAttribute('src', coloredArtwork)
    await saved.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(avatar).toHaveAttribute('src', coloredArtwork)
    await expect(swatch).toHaveAttribute('aria-pressed', 'true')
  })
}

test('a late binding response from a retired account is rejected before fresh recovery (model-independent)', async ({ page }) => {
  await page.goto('/e2e/fixtures/expert-task-binding.html?hold=1')
  await expect.poll(() => page.evaluate(() => window.__expertBindingFixture.reads().length)).toBe(1)
  await page.evaluate(() => {
    window.__expertBindingFixture.changeAccount()
    window.__expertBindingFixture.release()
  })
  await expect(page.getByTestId('binding-revision')).toBeEmpty()
  await expect(page.getByTestId('binding-error')).toContainText('AGENT_ORIGINAL_TASK_CHANGED')
  await page.getByRole('button', { name: 'Read again', exact: true }).click()
  await expect(page.getByTestId('binding-revision')).toHaveText('2')
  await expect(page.getByTestId('binding-error')).toBeEmpty()
  expect(await page.evaluate(() => window.__expertBindingFixture.reads().length)).toBe(2)
})

test('two task views share a pending expert RPC and cancel only their own waits (model-independent)', async ({ page }, testInfo) => {
  await page.goto('/e2e/fixtures/expert-task-binding.html?readers=2&hold=1')
  const first = page.getByTestId('binding-first')
  const second = page.getByTestId('binding-second')
  await expect(first).toBeVisible()
  await expect(second).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.__expertBindingFixture.reads().length)).toBe(1)
  await page.getByRole('button', { name: 'Close second view', exact: true }).click()
  await expect(second).toHaveCount(0)
  expect(await page.evaluate(() => window.__expertBindingFixture.cancellations())).toBe(0)
  await page.evaluate(() => window.__expertBindingFixture.release())
  await expect(first.getByTestId('binding-revision')).toHaveText('1')
  await expect(first.getByTestId('binding-error')).toBeEmpty()
  await page.evaluate(() => {
    window.__expertBindingFixture.holdNextRead()
    window.dispatchEvent(new Event('focus'))
  })
  await expect.poll(() => page.evaluate(() => window.__expertBindingFixture.reads().length)).toBe(2)
  await page.getByRole('button', { name: 'Close all views', exact: true }).click()
  await expect(first).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => window.__expertBindingFixture.cancellations())).toBe(1)
  await testInfo.attach('shared-binding-counts', {
    body: JSON.stringify(await page.evaluate(() => ({
      reads: window.__expertBindingFixture.reads(), cancellations: window.__expertBindingFixture.cancellations(),
    }))), contentType: 'application/json',
  })
})

test('task binding focus and manual recovery replace old refresh deadlines (model-independent)', async ({ page }, testInfo) => {
  await page.clock.install({ time: new Date('2026-11-22T12:00:00Z') })
  await page.clock.pauseAt(new Date('2026-11-22T12:00:01Z'))
  await page.goto('/e2e/fixtures/expert-task-binding.html')
  const revision = page.getByTestId('binding-revision')
  const error = page.getByTestId('binding-error')
  await expect(revision).toHaveText('1')
  await page.clock.runFor(29_900)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(revision).toHaveText('2')
  await page.clock.runFor(100)
  expect(await page.evaluate(() => window.__expertBindingFixture.reads().length)).toBe(2)
  await page.clock.runFor(29_900)
  await expect(revision).toHaveText('3')

  await page.evaluate(() => {
    window.__expertBindingFixture.failNextRead()
    window.dispatchEvent(new Event('focus'))
  })
  await expect(error).toContainText('Fixture binding read failed')
  await page.clock.runFor(9_900)
  await page.getByRole('button', { name: 'Read again', exact: true }).click()
  await expect(revision).toHaveText('5')
  await expect(error).toBeEmpty()
  await page.clock.runFor(100)
  expect(await page.evaluate(() => window.__expertBindingFixture.reads().length)).toBe(5)
  await page.clock.runFor(29_900)
  await expect(revision).toHaveText('6')
  await testInfo.attach('binding-read-times', {
    body: JSON.stringify(await page.evaluate(() => window.__expertBindingFixture.reads())),
    contentType: 'application/json',
  })
})

test('a missing original receipt still refreshes saved experts without clearing uncertainty', async ({ page }) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html?missingReceipt=1&emptyCatalogs=personal')
  const preview = page.getByTestId('expert-style-preview')
  await expect(preview.getByText(/列表为空不代表原操作未执行/)).toBeVisible()
  await page.evaluate(() => window.__expertCatalogFixture.populate('personal'))
  await preview.getByRole('button', { name: '核对原操作', exact: true }).click()
  await expect(preview.getByText(/暂未找到原操作的完成回执/)).toBeVisible()
  await expect(preview.getByTestId('expert-card')).toHaveCount(2)
  await expect(preview.getByTestId('expert-card').first().getByRole('button', { name: '编辑', exact: true })).toBeDisabled()
  expect(await page.evaluate(() => Object.values(sessionStorage).includes('visual-original-operation'))).toBe(true)
})

test('a legacy missing receipt can be reviewed inside the open team editor without replay', async ({ page }) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html?createVersion=1&missingReceipt=1')
  const preview = page.getByTestId('expert-style-preview')
  const original = 'visual-original-operation'
  const pendingKey = `kcoder.expert.pending:${JSON.stringify(['visual-fixture', 'local', '/visual-fixture'])}`
  const peerPendingKey = `kcoder.expert.pending:${JSON.stringify(['other-fixture', 'local', '/visual-fixture'])}`
  await preview.getByRole('tab', { name: '我的团队', exact: true }).click()
  await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), { key: peerPendingKey, value: original })
  const pendingLocators = () => page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), [pendingKey, peerPendingKey])
  expect(await pendingLocators()).toEqual([original, original])

  await preview.getByRole('button', { name: '创建团队', exact: true }).first().click()
  const drawer = preview.getByRole('dialog', { name: '编辑团队', exact: true })
  const name = drawer.getByRole('textbox', { name: '名称', exact: true })
  const description = drawer.getByRole('textbox', { name: '描述', exact: true })
  const create = drawer.getByRole('button', { name: '创建', exact: true })
  await name.fill('尚未提交的团队草稿')
  await description.fill('继续编辑时要保留这段描述。')
  await expect(create).toBeDisabled()

  await drawer.getByRole('button', { name: '核对原操作', exact: true }).click()
  await expect(drawer.getByText(/暂未找到原操作的完成回执/)).toBeVisible()
  expect(await page.evaluate(() => window.__expertCatalogFixture.operationReads())).toEqual([original])
  expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([])
  expect(await pendingLocators()).toEqual([original, original])

  const beginNew = drawer.getByRole('button', { name: '核对后开始新操作', exact: true })
  const review = drawer.getByTestId('expert-pending-review')
  await beginNew.click()
  await expect(review).toHaveRole('alert')
  await expect(review).toContainText('原操作的结果仍未知')
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await review.getByRole('button', { name: '取消', exact: true }).click()
  await expect(review).toHaveCount(0)
  expect(await pendingLocators()).toEqual([original, original])
  await expect(create).toBeDisabled()

  await beginNew.click()
  await review.getByRole('button', { name: '已核对，开始新操作', exact: true }).click()
  await expect(review).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect(create).toBeEnabled()
  await expect(name).toHaveValue('尚未提交的团队草稿')
  await expect(description).toHaveValue('继续编辑时要保留这段描述。')
  expect(await pendingLocators()).toEqual([null, original])
  expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([])
})

for (const emptyCatalog of [true, false]) {
  test(`an absent original receipt retains uncertainty and permits reviewed recovery with ${emptyCatalog ? 'an empty catalog' : 'existing experts'} (model-independent)`, async ({ page }, testInfo) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('/e2e/fixtures/expert-style-preview.html?missingReceipt=1' + (emptyCatalog ? '&emptyCatalogs=personal' : ''))
    const preview = page.getByTestId('expert-style-preview')
    const cards = preview.getByTestId('expert-card')
    if (emptyCatalog) {
      await expect(preview.getByText(/列表为空不代表原操作未执行/)).toBeVisible()
    } else {
      await expect(cards).toHaveCount(2)
      await expect(cards.first().getByRole('button', { name: '编辑', exact: true })).toBeDisabled()
      await expect(cards.first().getByRole('button', { name: '对话', exact: true })).toBeDisabled()
    }
    await preview.getByRole('button', { name: '核对原操作', exact: true }).click()
    await expect(preview.getByText(/暂未找到原操作的完成回执/)).toBeVisible()
    await expect(preview.getByRole('button', { name: '核对原操作', exact: true })).toBeEnabled()
    await expect(preview).not.toContainText('OFFICE_ACTION_NOT_FOUND')
    expect(await page.evaluate(() => Object.values(sessionStorage).includes('visual-original-operation'))).toBe(true)
    expect(errors).toEqual([])
    await preview.screenshot({ path: testInfo.outputPath('expert-original-receipt-missing.png') })
    await preview.getByTestId('expert-pending-review-open').click()
    const review = page.getByTestId('expert-pending-review')
    await expect(review).toContainText('原操作的结果仍未知')
    await review.getByRole('button', { name: '取消', exact: true }).last().click()
    expect(await page.evaluate(() => Object.values(sessionStorage).includes('visual-original-operation'))).toBe(true)
    await preview.getByTestId('expert-pending-review-open').click()
    await review.getByTestId('expert-pending-review-confirm').click()
    await expect(review).toHaveCount(0)
    expect(await page.evaluate(() => Object.values(sessionStorage).includes('visual-original-operation'))).toBe(false)
    await expect(preview.getByTestId('expert-pending-review-open')).toHaveCount(0)
    await expect(preview).not.toContainText('OFFICE_ACTION_NOT_FOUND')
    if (!emptyCatalog) {
      await expect(cards).toHaveCount(2)
      await expect(cards.first().getByRole('button', { name: '编辑', exact: true })).toBeEnabled()
      await expect(cards.first().getByRole('button', { name: '对话', exact: true })).toBeEnabled()
      await expect(cards.first()).toContainText('合同起草专家')
    }
    expect(errors).toEqual([])
  })
}

test('experts use the live workbench theme and font scale in the real browser', async ({
  page,
}, testInfo) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html')
  const preview = page.getByTestId('expert-style-preview')
  const cards = preview.getByTestId('expert-card')
  await expect(cards).toHaveCount(2)
  await expect(preview.getByTestId('workspace-page-header')).toBeVisible()
  const title = cards.first().locator('h2')
  await expect(title).toHaveCSS('font-size', '14px')
  await expect(cards.first()).not.toContainText('personal.contract')
  for (const mode of ['light', 'dark']) {
    if (mode === 'dark') await page.getByTestId('expert-preview-theme').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', mode)
    const primary = cards.first().getByRole('button', { name: '对话', exact: true })
    const foreground = await page.locator('main').evaluate(node => getComputedStyle(node).color)
    const background = await page
      .locator('main')
      .evaluate(node => getComputedStyle(node).backgroundColor)
    await expect(primary).toHaveCSS('background-color', foreground)
    await expect(primary).toHaveCSS('color', background)
    await cards.first().hover()
    await expect(cards.first()).toHaveCSS('transform', 'none')
    await page.mouse.move(0, 0)
    await preview.screenshot({
      path: testInfo.outputPath('experts-' + mode + '.png'),
      animations: 'disabled',
    })
  }
  await page.getByTestId('expert-preview-font').click()
  await expect(title).toHaveCSS('font-size', '16px')
  await expect(preview.getByRole('searchbox', { name: '搜索专家' })).toHaveCSS('font-size', '16px')
})

test('saving an existing expert color changes its pictured card and survives a catalog refresh (model-independent)', async ({ page }) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html?createVersion=1')
  const preview = page.getByTestId('expert-style-preview')
  await preview.getByRole('tab', { name: '我的专家', exact: true }).click()
  const cards = preview.getByTestId('expert-card')
  const card = preview.locator('[data-testid="expert-card"][data-expert-id="personal.contract"]')
  await expect(card.locator('img')).toBeVisible()
  const appearance = () => card.evaluate(async element => {
    await Promise.allSettled(element.getAnimations().map(animation => animation.finished))
    const avatar = element.querySelector('img')!.parentElement!
    const cardStyle = getComputedStyle(element)
    const avatarStyle = getComputedStyle(avatar)
    return {
      accent: cardStyle.getPropertyValue('--expert-accent').trim(),
      cardBackground: cardStyle.backgroundColor,
      avatarBorder: avatarStyle.borderTopColor,
    }
  })
  const before = await appearance()
  await card.getByRole('button', { name: '编辑', exact: true }).click()
  const editor = page.getByRole('dialog')
  await expect(editor.getByRole('textbox', { name: '专家 ID', exact: true })).toHaveValue('personal.contract')
  const color = '#e85d75'
  const swatch = editor.getByRole('button', { name: `配色 ${color}`, exact: true })
  await swatch.click()
  await expect(swatch).toHaveAttribute('aria-pressed', 'true')
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expect(editor.getByTestId('expert-save-status').locator('[data-stable-current]')).toHaveText('已保存')
  await editor.getByRole('button', { name: '取消', exact: true }).click()
  await expect(editor).toBeHidden()
  await page.mouse.move(0, 0)
  await expect.poll(async () => (await appearance()).accent).toBe(color)
  const saved = await appearance()
  expect(saved.cardBackground).not.toBe(before.cardBackground)
  expect(saved.avatarBorder).not.toBe(before.avatarBorder)

  const reads = () => page.evaluate(() => window.__expertCatalogFixture.calls().filter(call => call.resource === 'personal').length)
  const previousReads = await reads()
  await preview.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(reads).toBe(previousReads + 1)
  await expect(preview.getByTestId('expert-catalog-content')).toHaveAttribute('aria-busy', 'false')
  await expect(cards).toHaveCount(2)
  await expect(card.getByRole('heading', { name: '合同起草专家', exact: true })).toBeVisible()
  expect(await appearance()).toEqual(saved)
  expect(await page.evaluate(() => window.__expertCatalogFixture.writes())).toEqual([
    { method: 'integrations/assistant/saveDraft', id: 'personal.contract', revision: '1' },
  ])
})

test('expert menus, details, categories and narrow layouts retain their original actions', async ({
  page,
}, testInfo) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html')
  const preview = page.getByTestId('expert-style-preview')
  const cards = preview.getByTestId('expert-card')
  await expect(cards).toHaveCount(2)
  await cards.first().getByRole('button', { name: '更多操作' }).click()
  await expect(page.getByTestId('expert-files-personal.contract')).toBeVisible()
  await expect(page.getByTestId('expert-copy-personal.contract')).toBeVisible()
  await page.getByTestId('expert-delete-personal.contract').click()
  const confirm = page.getByTestId('expert-delete-confirm')
  await expect(confirm).toContainText('已有任务无法再使用这些版本执行')
  await expect(confirm).toContainText('历史仍保留')
  await confirm.getByRole('button', { name: '取消', exact: true }).last().click()
  await expect(confirm).toHaveCount(0)
  await expect(cards).toHaveCount(2)
  await cards.first().getByRole('button', { name: '编辑', exact: true }).click()
  const id = page.getByRole('textbox', { name: '专家 ID', exact: true })
  await expect(id).toHaveValue('personal.contract')
  await expect(id).toHaveAttribute('readonly', '')
  await page.getByRole('textbox', { name: '名称', exact: true }).fill('未保存的专家草稿')
  await page
    .getByRole('dialog')
    .screenshot({ path: testInfo.outputPath('expert-editor.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(id).toHaveCount(0)
  const search = preview.getByRole('searchbox', { name: '搜索专家' })
  await search.fill('合同')
  await expect(cards).toHaveCount(1)
  await search.fill('')
  await expect(cards).toHaveCount(2)
  await preview.getByRole('tab', { name: '内置专家', exact: true }).click()
  await expect(preview.getByText('合同专家模板', { exact: true })).toBeVisible()
  await preview.getByRole('tab', { name: '我的专家', exact: true }).click()
  await expect(cards).toHaveCount(2)
  await page.setViewportSize({ width: 390, height: 850 })
  await expect(cards.first()).toBeVisible()
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    viewport: innerWidth,
  }))
  expect(widths.page).toBeLessThanOrEqual(widths.viewport)
  await preview.screenshot({
    path: testInfo.outputPath('experts-narrow.png'),
    animations: 'disabled',
  })
  await cards.first().getByRole('button', { name: '编辑', exact: true }).click()
  await expect(page.getByRole('textbox', { name: '专家 ID', exact: true })).toBeVisible()
  const drawer = await page.getByRole('dialog').boundingBox()
  // Transformed dialogs can acquire subpixel rounding without visible overflow.
  expect(drawer!.width).toBeLessThanOrEqual(390 + 0.5)
})

test('market categories keep full labels and distinguish selection in both themes', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 850 })
  await page.goto('/e2e/fixtures/expert-style-preview.html?marketExpert')
  const preview = page.getByTestId('expert-style-preview')
  await page.getByTestId('expert-preview-font').click()
  await preview.getByRole('tab', { name: '专家市场', exact: true }).click()
  const categories = preview.getByRole('radiogroup')
  const label = categories.getByText('内容创作', { exact: true })
  await expect(categories.getByRole('radio', { name: '全部', exact: true })).toBeChecked()
  await expect.poll(() => label.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

  await label.click()
  await expect(categories.getByRole('radio', { name: '内容创作', exact: true })).toBeChecked()
  await expect(categories).toHaveAccessibleName('专家市场分类')
  await expect.poll(() => page.evaluate(() => window.__expertCatalogFixture.calls().at(-1)?.scene))
    .toBe('content-creation')
  for (const mode of ['light', 'dark']) {
    if (mode === 'dark') await page.getByTestId('expert-preview-theme').click()
    const accent = await page.locator('html').evaluate(node => {
      const channels = getComputedStyle(node).getPropertyValue('--color-accent-surface').trim().split(/\s+/)
      return `rgb(${channels.join(', ')})`
    })
    await expect(label.locator('..')).toHaveCSS('background-color', accent)
    await expect(label).toHaveCSS('font-weight', '600')
    await preview.screenshot({
      path: testInfo.outputPath(`expert-market-categories-${mode}.png`),
      animations: 'disabled',
    })
  }
})

test('creating from the market never shows the previously opened expert package', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html?marketExpert')
  const preview = page.getByTestId('expert-style-preview')
  const cards = preview.getByTestId('expert-card')
  await cards.nth(1).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.getByRole('dialog')
  await expect(drawer.getByText('skills/lint/SKILL.md', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)
  await preview.getByRole('tab', { name: '专家市场', exact: true }).click()
  await preview.getByRole('button', { name: '从市场创建', exact: true }).click()
  await expect(page.getByRole('textbox', { name: '名称', exact: true })).toHaveValue('接口文档专家')
  await expect(page.getByRole('dialog').getByText('skills/lint/SKILL.md', { exact: true })).toHaveCount(0)
})

test('catalog tabs share loaded empty data and empty-list refresh never replaces it with a spinner', async ({
  page,
}, testInfo) => {
  await page.goto(
    '/e2e/fixtures/expert-style-preview.html?holdCatalogs=personal,library&emptyCatalogs=personal'
  )
  const preview = page.getByTestId('expert-style-preview')
  const loading = preview.getByTestId('expert-catalog-loading')
  await expect(loading).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.__expertCatalogFixture.calls().length)).toBe(1)
  await preview.getByRole('tab', { name: '我的团队', exact: true }).click()
  await expect(loading).toBeVisible()
  await page.evaluate(() => window.__expertCatalogFixture.release('personal'))
  await expect(loading).toHaveCount(0)
  await preview.getByRole('tab', { name: '内置专家', exact: true }).click()
  await expect(loading).toBeVisible()
  await page.evaluate(() => window.__expertCatalogFixture.release('library'))
  await expect(preview.getByText('合同专家模板', { exact: true })).toBeVisible()
  for (const name of ['我的专家', '我的团队', '内置专家', '我的专家']) {
    await preview.getByRole('tab', { name, exact: true }).click()
    await expect(loading).toHaveCount(0)
  }
  await expect(preview.getByText('还没有专家', { exact: true })).toBeVisible()
  await expect(preview.locator('img')).toHaveCount(0)
  expect(await page.evaluate(() => window.__expertCatalogFixture.calls().length)).toBe(2)
  await page.evaluate(() => window.__expertCatalogFixture.holdNext('personal'))
  await preview.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(preview.getByTestId('expert-catalog-content')).toHaveAttribute('aria-busy', 'true')
  await expect(loading).toHaveCount(0)
  await page.evaluate(() => window.__expertCatalogFixture.fail('personal'))
  await expect(preview.getByRole('alert')).toBeVisible()
  await expect(loading).toHaveCount(0)
  await expect(preview.getByText('还没有专家', { exact: true })).toHaveCount(0)
  await expect(preview.getByText('共 0 个专家', { exact: true })).toHaveCount(0)
  await preview.getByRole('button', { name: '刷新', exact: true }).last().click()
  await expect(preview.getByRole('alert')).toHaveCount(0)
  await expect(preview.getByTestId('expert-catalog-content')).toHaveAttribute('aria-busy', 'false')
  await preview.screenshot({ path: testInfo.outputPath('loaded-empty-catalog.png') })
})

test('expert and team empty states explain workspace scope and distinguish search results (model-independent)', async ({ page }) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html?emptyCatalogs=personal&uninitialized=1')
  const preview = page.getByTestId('expert-style-preview')
  const workspaceStatus = preview.getByText('当前工作区尚未建立专家库。', { exact: false })
  await expect(workspaceStatus).toBeVisible()
  await expect(preview.getByText('还没有专家', { exact: true })).toBeVisible()
  await preview.getByRole('searchbox', { name: '搜索专家', exact: true }).fill('检索词')
  await expect(preview.getByText('没有符合搜索条件的专家。', { exact: true })).toBeVisible()
  await expect(workspaceStatus).toHaveCount(0)
  await preview.getByRole('tab', { name: '我的团队', exact: true }).click()
  await expect(workspaceStatus).toBeVisible()
  await expect(preview.getByText('还没有团队', { exact: true })).toBeVisible()
  await preview.getByRole('searchbox', { name: '搜索团队', exact: true }).fill('检索词')
  await expect(preview.getByText('没有符合搜索条件的团队。', { exact: true })).toBeVisible()
  await expect(preview.getByText('还没有团队', { exact: true })).toHaveCount(0)
})

test('a plain navigation to experts selects My experts again', async ({ page }) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html')
  const preview = page.getByTestId('expert-style-preview')
  await expect(preview.getByTestId('expert-card')).toHaveCount(2)
  await preview.getByRole('tab', { name: '内置专家', exact: true }).click()
  await expect(preview.getByRole('tab', { name: '内置专家', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.evaluate(() => {
    window.history.pushState({}, '', '/experts')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await expect(preview.getByRole('tab', { name: '我的专家', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(preview.getByTestId('expert-card')).toHaveCount(2)
})

test('market tab retains its pending read, search and completed empty result across switches', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html?holdCatalogs=market')
  const preview = page.getByTestId('expert-style-preview')
  await expect(preview.getByTestId('expert-card')).toHaveCount(2)
  await preview.getByRole('tab', { name: '专家市场', exact: true }).click()
  await expect(preview.getByTestId('expert-catalog-loading')).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(
        () => window.__expertCatalogFixture.calls().filter(c => c.resource === 'market').length
      )
    )
    .toBe(1)
  await preview.getByRole('tab', { name: '我的专家', exact: true }).click()
  await expect(preview.getByTestId('expert-card')).toHaveCount(2)
  await preview.getByRole('tab', { name: '专家市场', exact: true }).click()
  await page.evaluate(() => window.__expertCatalogFixture.release('market'))
  await expect(preview.getByTestId('expert-catalog-loading')).toHaveCount(0)
  expect(
    await page.evaluate(
      () => window.__expertCatalogFixture.calls().filter(c => c.resource === 'market').length
    )
  ).toBe(1)
  await page.evaluate(() => window.__expertCatalogFixture.holdNext('market'))
  await preview.getByRole('searchbox', { name: '搜索专家市场' }).fill('合同')
  await expect
    .poll(() =>
      page.evaluate(
        () => window.__expertCatalogFixture.calls().filter(c => c.resource === 'market').length
      )
    )
    .toBe(2)
  await expect(preview.getByTestId('expert-catalog-loading')).toHaveCount(0)
  await preview.getByRole('tab', { name: '我的专家', exact: true }).click()
  await preview.getByRole('tab', { name: '专家市场', exact: true }).click()
  await expect(preview.getByRole('searchbox', { name: '搜索专家市场' })).toHaveValue('合同')
  await page.evaluate(() => window.__expertCatalogFixture.release('market'))
  await expect(preview.getByTestId('expert-catalog-content')).toHaveAttribute('aria-busy', 'false')
  expect(
    await page.evaluate(
      () => window.__expertCatalogFixture.calls().filter(c => c.resource === 'market').length
    )
  ).toBe(2)
})

test('refresh retains expert cards and local filtering never refetches their catalog', async ({
  page,
}, testInfo) => {
  await page.goto('/e2e/fixtures/expert-style-preview.html')
  const preview = page.getByTestId('expert-style-preview')
  const cards = preview.getByTestId('expert-card')
  await expect(cards).toHaveCount(2)
  await preview.getByRole('searchbox', { name: '搜索专家', exact: true }).fill('合同')
  await expect(cards).toHaveCount(1)
  expect(await page.evaluate(() => window.__expertCatalogFixture.calls().length)).toBe(1)
  await page.evaluate(() => window.__expertCatalogFixture.holdNext('personal'))
  await preview.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(preview.getByTestId('expert-catalog-content')).toHaveAttribute('aria-busy', 'true')
  await expect(cards).toHaveCount(1)
  await expect(cards.first().getByRole('button', { name: '编辑', exact: true })).toBeEnabled()
  await expect(preview.getByTestId('expert-catalog-loading')).toHaveCount(0)
  await preview.getByRole('tab', { name: '内置专家', exact: true }).click()
  await expect(preview.getByText('合同专家模板', { exact: true })).toBeVisible()
  await page.evaluate(() => window.__expertCatalogFixture.release('personal'))
  await preview.getByRole('tab', { name: '我的专家', exact: true }).click()
  await expect(preview.getByRole('searchbox', { name: '搜索专家', exact: true })).toHaveValue(
    '合同'
  )
  await expect(cards).toHaveCount(1)
  await page.getByTestId('expert-preview-theme').click()
  await preview.screenshot({ path: testInfo.outputPath('retained-catalog-dark.png') })
})
