import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runE2E, waitFor } from './run-context.mjs';
import { startLocalRelay } from './local-relay.mjs';
import { startChromium } from './chromium.mjs';
import { createMobileTranscriptGestureHelpers, readCompleteTranscriptInputEventsSince } from './mobile-transcript-gesture-helpers.mjs';
import { armTrustedTranscriptWheelObservation, readTrustedTranscriptWheelObservation, disarmTrustedTranscriptWheelObservation } from './mobile-session-cache-transcript-scroll-host.mjs';
import { createPrivateScrollV1Helpers } from './private-candidate-modules/scroll-v1/helpers.mjs';

await runE2E(import.meta.url, {
  testId: 'isolated-relay-browser-a', tier: 'full-integration',
  modelPolicy: 'owned loopback Relay and actual Chromium DNS/origin/Service Worker; no Native, Electron or model claim',
}, async context => {
  await context.writeStateJson('.owner.json', { owner: 'isolated-relay-browser-a' });
  const ready = context.pathInState('gateway-ready.json');
  const child = context.spawnOwned('owned-relay-browser-gateway', process.execPath,
    [fileURLToPath(new URL('./fixtures/high-risk-a-relay-gateway.cjs', import.meta.url)), ready]);
  const state = await waitFor(async () => {
    try { return JSON.parse(await readFile(ready, 'utf8')); } catch { return null; }
  }, 5000, 'owned Relay browser Gateway readiness', 20, context.abortSignal);
  context.registerPort('owned-relay-browser-gateway', state.port);
  const token = randomBytes(32).toString('base64url');
  context.registerSecret(token);
  const relay = await startLocalRelay(context);
  const mounted = await relay.connectGateway({
    child, host: '127.0.0.1', port: state.port, baseUrl: `http://127.0.0.1:${state.port}`, authToken: token,
  });
  const chromium = await startChromium(context, {
    executablePath: process.env.KCODER_E2E_CHROMIUM_BIN || '/usr/bin/google-chrome',
    noSandbox: process.env.KCODER_E2E_CHROMIUM_NO_SANDBOX === '1',
    ownedLoopbackHosts: [new URL(mounted.origin).hostname],
  });
  const page = await chromium.newPage();
  await page.goto(mounted.mobileUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  const observed = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.register('./worker.js');
    await navigator.serviceWorker.ready;
    return { origin: location.origin, secure: isSecureContext, scope: registration.scope };
  });
  assert.equal(observed.origin, mounted.origin);
  assert.equal(observed.secure, true);
  assert.equal(observed.scope, mounted.mobileUrl);
  const markup = '<div data-testid="message-list" style="height:100px;width:240px;overflow-y:auto"><div id="message-owned" style="height:1000px"><div data-testid="message-assistant">Owned trace fixture</div></div></div>';
  await page.setContent(markup);
  const gestures = createMobileTranscriptGestureHelpers({});
  await gestures.installTranscriptFollowGestureInputTrace(page, 256);
  const trace = await page.evaluate(() => {
    const list = document.querySelector('[data-testid="message-list"]');
    for (let index = 0; index < 300; index++) list.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 1 }));
    return window.__phoneFollowGestureInputTrace.snapshot();
  });
  assert.equal(trace.events.length, 256); assert.equal(trace.latestOrdinal, 300);
  assert.equal(trace.firstRetainedOrdinal, 45);
  assert.equal(trace.events.every(event => event.isTrusted === false), true);
  assert.throws(() => readCompleteTranscriptInputEventsSince(trace, 0), /UNVERIFIED_INPUT_TRACE_WINDOW/);
  assert.equal(readCompleteTranscriptInputEventsSince(trace, 44).length, 256);
  await page.evaluate(() => window.__phoneFollowGestureInputTrace.dispose());
  await armTrustedTranscriptWheelObservation(page, { rowDomId: 'message-owned', rowTestId: 'message-assistant' });
  await page.mouse.move(40, 40); await page.mouse.wheel(0, 10);
  await page.waitForFunction(() => window.__sessionCacheWheelAudit.events.at(-1)?.hostScrollTopAfterFrame !== null &&
    window.__sessionCacheWheelAudit.events.length > 0, undefined, { timeout: 5000 });
  assert.equal((await readTrustedTranscriptWheelObservation(page)).events.at(-1).isTrusted, true);
  await page.evaluate(() => {
    const replacement = document.createElement('div'); replacement.dataset.testid = 'message-list';
    document.querySelector('[data-testid="message-list"]').replaceWith(replacement);
  });
  await assert.rejects(readTrustedTranscriptWheelObservation(page), /UNVERIFIED_WHEEL_AUDIT/);
  await page.setContent(markup);
  await armTrustedTranscriptWheelObservation(page, { rowDomId: 'message-owned', rowTestId: 'message-assistant' });
  assert.equal(await disarmTrustedTranscriptWheelObservation(page), true);
  assert.deepEqual(await readTrustedTranscriptWheelObservation(page), { events: [], scrollSamples: [] });
  const instrumentation = createPrivateScrollV1Helpers({}).installPerformanceInstrumentation;
  await page.evaluate(() => { window.__ownedNativeDispatch = EventTarget.prototype.dispatchEvent; });
  await page.evaluate(instrumentation);
  await page.evaluate(() => { window.__ownedFirstDispatch = EventTarget.prototype.dispatchEvent; });
  await page.evaluate(instrumentation);
  assert.equal(await page.evaluate(() => EventTarget.prototype.dispatchEvent === window.__ownedFirstDispatch), true);
  assert.equal(await page.evaluate(() => window.__phoneRenderPerformanceInstrumentation.restoreDispatchEvent()), true);
  assert.equal(await page.evaluate(() => EventTarget.prototype.dispatchEvent === window.__ownedNativeDispatch), true);
  await assert.rejects(page.evaluate(instrumentation), /UNVERIFIED_PERFORMANCE_INSTRUMENTATION/);
  await context.writeArtifactJson('isolated-relay-browser.json', {
    actualChromium: true, exactOwnedDnsMapping: true, isolatedOrigin: true,
    secureContext: observed.secure, serviceWorkerScope: observed.scope,
    boundedGestureTraceFailsClosed: true, staleWheelHostFailsClosed: true, trustedWheelObserved: true, explicitWheelDisarm: true,
    instrumentationInstallIdempotent: true, ownedDispatchRestored: true,
    boundary: 'Linux Chromium and owned synthetic HTTP/DOM fixture; not Windows/Electron/real Mobile content acceptance',
  });
});
