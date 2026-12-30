import assert from 'node:assert/strict'
import { isAbsolute } from 'node:path'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { runE2E } from '../../harness/run-context.mjs'
import { openStudioGroup } from './group-chat-studio-fixture.mjs'

// Run this once before functional suites, against the newly built Native binary.
// The shared fixture retains group-startup-entry.json and its unchanged 90 s limit.
await runE2E(import.meta.url, {
  testId: 'group-chat-studio-startup',
  tier: 'full-integration',
  modelPolicy: 'Model-independent cold startup of actual Electron and Native; no inference',
}, async context => {
  const model = await startApprovalModelFixture(context, { httpErrorPrompt: 'startup-must-not-infer' })
  const releaseWithUnavailableMobile = process.env.KCODER_E2E_VARIANT_ID === 'desktop-release-mobile-unavailable'
  const releaseWithMobile = process.env.KCODER_E2E_VARIANT_ID === 'desktop-release-mobile'
  const mobileRoot = releaseWithUnavailableMobile ? context.pathInState('unavailable-mobile-build')
    : releaseWithMobile ? process.env.KCODER_E2E_MOBILE_WEB_ROOT : undefined
  if (releaseWithMobile) assert.ok(mobileRoot && isAbsolute(mobileRoot), 'Set the frozen Mobile Web build root')
  const { binarySha256, page } = await openStudioGroup(context, model, {}, mobileRoot ? {
    desktopEnv: { KCODER_STUDIO_DEPLOYMENT_MODE: 'release',
      KCODER_STUDIO_MOBILE_WEB_ROOT: mobileRoot },
  } : undefined)
  if (releaseWithUnavailableMobile) {
    const status = await page.evaluate(async () => (await fetch('/mobile-entry', { cache: 'no-store' })).status)
    assert.equal(status, 503, 'release Desktop startup succeeds while an unverified Mobile route stays unavailable')
  }
  if (releaseWithMobile) {
    const response = await page.goto(new URL('/mobile/', page.url()).href)
    assert.equal(response?.status(), 200)
    await page.getByTestId('welcome-direct-connection').waitFor({ state: 'visible', timeout: 30_000 })
  }
  assert.equal(model.requests.length, 0, 'startup calls no model')
  return { binarySha256, actualElectron: true, groupEntryVisible: true,
    startupOnly: true, roomsCreated: 0, modelCalls: 0,
    ...(releaseWithUnavailableMobile ? { unverifiedMobileRefused: true } : {}),
    ...(releaseWithMobile ? { verifiedMobileOpened: true } : {}) }
})
