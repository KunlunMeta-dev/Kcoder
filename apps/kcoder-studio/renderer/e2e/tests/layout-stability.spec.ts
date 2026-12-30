import { expect, test } from '@playwright/test'

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--disable-features=OverlayScrollbar'] } })

test('shared actions stay in place on press and release', async ({ page }) => {
  await page.goto('/e2e/fixtures/layout-stability.html')
  const control = page.getByTestId('shared-control')
  await control.hover()
  const initial = await control.boundingBox()
  await page.mouse.down()
  await control.evaluate(async element => {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    await Promise.allSettled(element.getAnimations().map(animation => animation.finished))
  })
  const pressed = await control.boundingBox()
  await page.mouse.up()
  expect(pressed).toEqual(initial)
  expect(await control.boundingBox()).toEqual(initial)
})

for (const [width, locale] of [[420, 'en'], [632, 'zh-CN'], [1080, 'en']] as const) {
  test('member status preserves row positions at ' + width, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 640 })
    await page.goto('/e2e/fixtures/layout-stability.html?locale=' + locale)
    const rows = page.locator('[data-member-state]')
    await expect(rows).toHaveCount(5)
    const sample = () => page.evaluate(() => {
      const members = [...document.querySelectorAll('[data-member-state]')]
      const controls = members.map(row => row.querySelector('button')!)
      return [...members, ...controls, document.querySelector('[data-testid=next-section]')!].map(el => {
        const { x, y, height } = el.getBoundingClientRect()
        return [x, y, height]
      })
    })
    const checking = await sample()
    const update = async (state: string) => {
      await page.evaluate(next => (window as unknown as {showMemberState: (next: string) => void}).showMemberState(next), state)
      await expect(rows.first()).toHaveAttribute('data-member-state', state)
    }
    await update('ready')
    const ready = await sample()
    const launch = page.getByRole('button', { name: /^在工作区执行$|^Run in workspace$/ })
    await launch.click()
    const dialog = page.getByTestId('team-execution-confirm')
    await expect(dialog).toBeVisible()
    const confirming = await sample()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(launch).toBeFocused()
    expect(await sample()).toEqual(ready)
    await launch.click()
    await page.getByRole('button', { name: /^确认执行$|^Confirm execution$/ }).click()
    await update('running')
    const running = await sample()
    await page.waitForFunction(() => document.querySelector('[data-member-state="running"]'))
    await page.evaluate(() => (window as unknown as { showMemberState: (s: string) => void }).showMemberState('completed'))
    await expect(rows.last()).toHaveAttribute('data-member-state', 'completed')
    const completed = await sample()
    await info.attach('member-geometry', { body: JSON.stringify({ checking, ready, confirming, running, completed }), contentType: 'application/json' })
    for (const observed of [ready, confirming, running, completed]) expect(observed).toEqual(checking)
  })
}

test('tab labels, overflowing results and wrapped group phases keep their geometry', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 600 })
  await page.goto('/e2e/fixtures/layout-stability.html?panels&locale=en')
  const search = page.getByTestId('library-lookup')
  await search.waitFor()
  await page.addStyleTag({
    content: '[data-testid="results"]::-webkit-scrollbar { width: 16px; }',
  })
  const sample = () => page.locator('[role=tab], [data-testid=result-line], [data-testid=group-chat-phase] li')
    .evaluateAll(nodes => nodes.map(node => {
      const { x, y, width, height } = node.getBoundingClientRect()
      return [x, y, width, height]
    }))
  const overflow = () => page.getByTestId('results').evaluate(el => el.scrollHeight > el.clientHeight)
  const initial = await sample()
  expect(initial.length).toBeGreaterThan(5)
  expect(await overflow()).toBe(false)
  await search.click()
  await page.getByRole('button', { name: 'Next phase' }).click()
  expect(await overflow()).toBe(true)
  expect(await sample()).toEqual(initial)
})
