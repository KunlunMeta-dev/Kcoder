import { expect, test } from '@playwright/test'

for (const supportsExperience of [false, true]) {
  test(`login initialization coalesces StrictMode reads and negotiates optional API (${supportsExperience}, model-independent)`, async ({ page }) => {
    let reads = 0
    let probes = 0
    let release!: () => void
    const response = new Promise<void>(resolve => { release = resolve })
    const failures: string[] = []
    page.on('pageerror', error => failures.push(error.message))
    page.on('requestfailed', request => {
      if (/\/api\/(kcoder-account|experience\/conversations)$/.test(request.url()))
        failures.push(request.failure()?.errorText ?? 'request failed')
    })
    await page.route('**/g/startup/api/kcoder-account', async route => {
      reads++
      await response
      await route.fulfill({ json: { available: true, account: { id: 'fixture', username: 'fixture-user' } } })
    })
    await page.route('**/g/startup/api/experience/conversations', async route => {
      probes++
      await route.fulfill({ json: { configured: false } })
    })
    await page.goto(`/e2e/fixtures/web-login-startup.html${supportsExperience ? '?experience=1' : ''}`)
    await expect.poll(() => reads).toBe(1)
    release()
    await expect(page.getByTestId('sidebar-account')).toHaveText('fixture-user')
    await expect(page.getByTestId('settings-account')).toHaveText('fixture-user')
    await expect(page.locator('body')).toHaveAttribute('data-experience-ready', 'true')
    expect(reads).toBe(1)
    expect(probes).toBe(supportsExperience ? 1 : 0)
    expect(failures).toEqual([])
  })
}
