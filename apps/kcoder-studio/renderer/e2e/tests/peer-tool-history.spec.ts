import { expect, test } from '@playwright/test'

for (const display of ['two-level-v1', 'three-level-v1']) {
  test('upward scroll preserves peer and guidance positions in ' + display, async ({ page }, info) => {
    await page.setViewportSize({ width: 1040, height: 360 })
    await page.goto('/e2e/fixtures/reference-panels.html?panel=peer-tool-history&display=' + display)
    const viewport = page.getByTestId('peer-tool-scroll')
    const card = viewport.getByTestId('peer-agent-message')
    await expect(card).toHaveCount(1)
    await expect(card.locator('xpath=ancestor::*[@data-index]')).toHaveCount(1)
    await viewport.hover()
    const walk = async () => viewport.evaluate(async el => {
      const samples = []
      const seen = new Set<string>()
      el.scrollTop = el.scrollHeight
      for (let i = 0; i < 160; i++) {
        for (let frame = 0; frame < 4; frame++) await new Promise<void>(done => requestAnimationFrame(() => done()))
        const bounds = el.getBoundingClientRect()
        const visible = [...el.querySelectorAll<HTMLElement>('[data-message-id]')].filter(node => {
          const rect = node.getBoundingClientRect()
          return rect.top < bounds.bottom && rect.bottom > bounds.top
        }).map(node => node.dataset.messageId!)
        visible.forEach(id => seen.add(id))
        samples.push({ top: el.scrollTop, height: el.scrollHeight, visible,
          peers: el.querySelectorAll('[data-testid="peer-agent-message"]').length })
        if (el.scrollTop === 0) break
        el.scrollTop -= Math.floor(el.clientHeight / 3)
      }
      return { samples, seen: [...seen] }
    })
    const result = await walk()
    await info.attach('scroll-positions', { body: JSON.stringify(result), contentType: 'application/json' })
    expect(result.samples.at(-1)?.top).toBe(0)
    expect(result.samples.every(s => s.peers === 1 && s.visible.length > 0)).toBe(true)
    expect(result.seen).toEqual(expect.arrayContaining(Array.from({length: 8}, (_, i) => 'history-' + i * 2)))
    const heights = result.samples.map(s => s.height)
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(80)
  })
}
