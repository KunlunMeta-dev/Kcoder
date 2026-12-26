import { expect, test } from '@playwright/test'

test.use({
  navigationTimeout: 240_000,
  launchOptions: {
    executablePath: process.env.KCODER_STUDIO_E2E_BROWSER_EXECUTABLE || undefined,
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: ['--disable-features=OverlayScrollbar'],
  },
})

for (const [width, height, locale] of [[1280, 820, 'zh-CN'], [1000, 390, 'en'], [390, 720, 'zh-CN']] as const) {
  test('knowledge console keeps navigation still across loading and scrolling at ' + width, async ({ page }, testInfo) => {
    test.setTimeout(270_000)
    await page.setViewportSize({ width, height })
    await page.goto('/e2e/fixtures/knowledge-hub-console.html?locale=' + locale)
    await page.getByTestId('knowledge-hub-console-open').click()
    const dialog = page.getByTestId('knowledge-hub-console')
    const users = dialog.getByTestId('knowledge-console-users')
    const account = dialog.getByTestId('knowledge-console-account')
    const panel = dialog.locator('nav + section')
    await expect(dialog.getByTestId('knowledge-hub-account')).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    const measure = () => dialog.evaluate(root => {
      const box = (element: Element) => {
        const { x, y, width, height } = element.getBoundingClientRect()
        return { x, y, width, height }
      }
      return {
        dialog: box(root),
        nav: box(root.querySelector('nav')!),
        profile: box(root.querySelector('[data-testid="knowledge-console-account"]')!),
        contentWidth: root.querySelector('nav + section')!.clientWidth,
        scrollTop: root.scrollTop,
      }
    })
    const initial = await measure()
    await users.click()
    await expect(panel.getByRole('status')).toBeVisible()
    const loading = await measure()
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-users')))
    await expect(panel.getByRole('listitem')).toHaveCount(24)
    const populated = await measure()
    await page.screenshot({ path: testInfo.outputPath('knowledge-console-users.png') })
    await panel.evaluate(node => { node.scrollTop = node.scrollHeight })
    const scrolled = await measure()
    await testInfo.attach('panel-geometry', {
      body: JSON.stringify({ initial, loading, populated, scrolled }), contentType: 'application/json',
    })
    expect(loading).toEqual(initial)
    expect(populated).toEqual(initial)
    expect(scrolled).toEqual(initial)
    expect(await panel.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
    await users.click()
    await expect(panel.getByRole('listitem')).toHaveCount(24)
    expect(await panel.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
    await account.click()
    await expect(dialog.getByTestId('knowledge-hub-account')).toBeVisible()
    expect(await panel.evaluate(node => node.scrollTop)).toBe(0)
    expect(await measure()).toEqual(initial)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  })
}
