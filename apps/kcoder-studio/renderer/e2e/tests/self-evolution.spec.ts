import { expect, test } from '@playwright/test'

for (const [locale, theme, width] of [
  ['zh-CN', 'light', 1152],
  ['en', 'dark', 390],
] as const) {
  test(`self-evolution shows progress and preserves controls (${locale}, ${theme})`, async ({
    page,
  }, testInfo) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewportSize({ width, height: 900 })
    await page.route('**/api/servers', route =>
      route.fulfill({
        json: {
          servers: [
            {
              id: 'local',
              label: locale === 'en' ? 'This computer' : '当前计算机',
              transport: 'local',
              runtime: 'kcoder',
              workspacePath: '/owned',
            },
          ],
        },
      })
    )
    await page.goto(
      `/e2e/fixtures/reference-panels.html?panel=evolution&locale=${locale}&theme=${theme}`
    )
    await expect(page.getByTestId('evolution-daily-summary')).toBeVisible()
    await expect(page.getByTestId('evolution-progress')).toContainText('3/5')
    await page.screenshot({ path: testInfo.outputPath(`learning-overview-${locale}.png`) })
    await page.getByTestId('self-evolution-target-open-tool_usage').click()
    const list = page.getByTestId('evolution-target-list-tool_usage')
    await expect(list.getByTestId('evolution-target-row')).toHaveCount(3)
    await expect(list.getByRole('progressbar').first()).toHaveAttribute('aria-valuenow', '3')
    await list.evaluate(node => node.scrollIntoView({ block: 'center' }))
    const scroller = page.getByTestId('reference-settings-scroll')
    expect(await scroller.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await page.screenshot({ path: testInfo.outputPath(`learning-progress-${locale}.png`) })
    const first = list.getByTestId('evolution-target-row').first()
    await first.locator('summary').click()
    await expect(first.getByTestId('evolution-review-findings')).toBeVisible()
    await expect(first.getByTestId('evolution-overlay-save')).toHaveCount(0)
    await first.evaluate(async el => {
      await Promise.allSettled(
        el
          .getAnimations({ subtree: true })
          .filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
          .map(a => a.finished)
      )
    })
    await first.evaluate(node => node.scrollIntoView({ block: 'center' }))
    await page.screenshot({ path: testInfo.outputPath(`learning-detail-${locale}.png`) })
    await first.getByTestId('evolution-detail-distill').click()
    await expect(first.getByTestId('evolution-detail-notice')).toHaveAttribute(
      'data-kind',
      'distill.queued'
    )
    expect(errors).toEqual([])
  })
}
