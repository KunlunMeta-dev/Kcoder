import { expect, test } from '@playwright/test'

// Exercise the actual generated sandbox resource without granting any desktop capability.
test('the HTML preview runtime renders a 32 MiB document including its final script', async ({ page }) => {
  await page.goto('/e2e/fixtures/question-block-recovery.html')
  await page.evaluate(async () => {
    const frame = document.createElement('iframe')
    frame.name = 'kcoder-html-preview-size'
    frame.sandbox.add('allow-scripts')
    frame.src = '/widget-sandbox/workspace-preview-v1.html'
    const loaded = new Promise<void>(resolve => { frame.onload = () => resolve() })
    document.body.replaceChildren(frame)
    await loaded
    const token = crypto.randomUUID()
    const tail = '<script>document.body.textContent="Complete interactive report"</script>'
    const html = '<!--' + 'x'.repeat(32 * 1024 * 1024 - 7 - tail.length) + '-->' + tail
    frame.contentWindow!.postMessage({
      protocol: 'kcoder-workspace-html-preview', type: 'init', previewId: 'size', token, html,
    }, '*')
  })
  await expect(page.frameLocator('iframe').locator('body')).toHaveText('Complete interactive report')
})
