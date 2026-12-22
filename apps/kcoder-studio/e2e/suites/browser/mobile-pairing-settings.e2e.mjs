import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { networkInterfaces } from 'node:os';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { runE2E } from '../../harness/run-context.mjs';

await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'gateway-access-links-and-weekly-mobile-credential-rotation',
  tier: 'smoke',
  modelPolicy: 'model-independent real Gateway authentication, mobile pairing, QR UI, and device revocation',
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  await context.writeStateJson('kcoder-home/settings.json', { providers: {} });
  const address = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal)?.address;
  assert.ok(address, 'UNMET_PREREQUISITE: owned non-loopback IPv4 route for the pairing proof');
  let gatewayPort;
  let proofReplies = 0;
  const proofFront = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url, 'http://fixture.invalid');
    if (incoming.socket.remoteAddress !== address || incoming.method !== 'GET' ||
        url.pathname !== '/api/mobile/connection-proof' || !gatewayPort) {
      outgoing.writeHead(404).end();
      return;
    }
    const upstream = request({ hostname: '127.0.0.1', port: gatewayPort,
      path: url.pathname + url.search, headers: { host: incoming.headers.host }, method: 'GET', agent: false }, response => {
      if (response.statusCode === 200) proofReplies++;
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on('error', () => outgoing.destroy());
    outgoing.once('close', () => upstream.destroy());
    upstream.end();
  });
  proofFront.listen(0, address);
  await once(proofFront, 'listening');
  context.registerPort('owned-public-pairing-proof', proofFront.address().port);
  context.addCleanup('close owned public pairing proof route', async () => {
    proofFront.closeAllConnections();
    await new Promise((resolveClose, reject) => proofFront.close(error => error ? reject(error) : resolveClose()));
  });
  const advertisedUrl = `http://${address}:${proofFront.address().port}`;
  const gateway = await startGateway(context, { workspace, auth: true, label: 'mobile-pairing-settings-gateway',
    // Pairing/Relay management uses Gateway auth; an unavailable Native component remains denied.
    env: { KCODER_STUDIO_PUBLIC_ACCESS_URL: advertisedUrl, KCODER_STUDIO_PUBLIC_ORIGINS: advertisedUrl,
      KCODER_NATIVE_CONNECTIVITY_BINDING_V1: Buffer.from('{}').toString('base64url') } });
  gatewayPort = gateway.port;
  const browser = await startChromium(context, { label: 'mobile-pairing-settings-browser' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const diagnostics = [];
  page.on('pageerror', error => diagnostics.push(error.message));
  page.on('console', message => {
    if (
      message.type() === 'error' &&
      !/40[13] \((Unauthorized|Forbidden)\)/.test(message.text())
    ) diagnostics.push(message.text());
  });
  try {
    await page.goto(gateway.baseUrl);
    await page.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([
      page.waitForURL(url => !url.pathname.startsWith('/login')),
      page.locator('button[type="submit"]').click(),
    ]);
    await page.getByTestId('desktop-sidebar').waitFor({ state: 'visible' });
    await page.goto(`${gateway.baseUrl}/settings/access-links`);
    await page.getByTestId('gateway-relay-configured').waitFor({ state: 'visible' });
    const appDetails = page.getByTestId('access-mobile-app-details');
    const webDetails = page.getByTestId('access-mobile-web-details');
    const devicesDetails = page.getByTestId('access-paired-devices-details');
    assert.equal(await page.getByTestId('mobile-pairing-qr').isVisible(), false);
    await page.screenshot({ path: context.pathInArtifacts('access-links.png') });
    await appDetails.focus();
    await appDetails.press('Enter');
    await page.getByTestId('mobile-pairing-qr').waitFor({ state: 'visible' });
    const relay = await page.evaluate(async () => (await fetch('/api/relay', { cache: 'no-store' })).json());
    assert.equal(relay.configured, false);
    assert.equal(relay.externallyManaged, true, 'an advertised HTTPS URL alone is not Relay registration evidence');
    assert.equal(relay.publicBaseUrl, advertisedUrl);
    await webDetails.click();
    await page.getByTestId('mobile-web-address').fill('https://mobile-web.example');
    await page.getByTestId('mobile-web-pairing-qr').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('settings-nav-access-links').getAttribute('aria-current'), 'page');
    assert.equal(await page.getByTestId('mobile-gateway-address').inputValue(), advertisedUrl);

    const initial = await page.evaluate(async () => (await fetch('/api/mobile/pairing', { cache: 'no-store' })).json());
    context.registerSecret(initial.token);
    assert.match(initial.token, /^[a-f0-9]{64}$/);
    assert.equal(initial.publicReadiness, 'ready');
    assert.ok(proofReplies > 0);
    assert.notEqual(initial.token, gateway.authToken);
    assert.equal(initial.expiresAt % (7 * 24 * 60 * 60_000), 0);
    assert.equal(await page.locator('[data-testid="mobile-pairing-qr"] svg').count(), 1);
    assert.equal(await page.locator('[data-testid="mobile-web-pairing-qr"] svg').count(), 1);
    assert.equal(new URL(page.url()).searchParams.has('token'), false, 'pairing secret must not enter browser history');

    const legacy = await page.evaluate(async token => fetch('/api/mobile/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
    }).then(response => response.status), initial.token);
    assert.equal(legacy, 401, 'the QR credential only creates durable device grants');
    const paired = await page.evaluate(async token => {
      const response = await fetch('/api/mobile/session', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, durableDeviceAuthorization: true, deviceLabel: 'E2E phone' }),
      });
      return { status: response.status, grant: await response.json() };
    }, initial.token);
    context.registerSecret(paired.grant.accessToken);
    context.registerSecret(paired.grant.refreshToken);
    assert.equal(paired.status, 200);
    await page.reload();
    await devicesDetails.click();
    await page.getByText('E2E phone', { exact: true }).waitFor({ state: 'visible' });
    await appDetails.click();
    await webDetails.click();

    const adminOnly = await page.evaluate(async accessToken => fetch('/api/mobile/pairing', {
      headers: { authorization: `Bearer ${accessToken}` }, cache: 'no-store',
    }).then(response => response.status), paired.grant.accessToken);
    assert.equal(adminOnly, 403, 'paired phones cannot retrieve a code that authorizes other phones');
    const relayAdminOnly = await page.evaluate(async accessToken => fetch('/api/relay', {
      headers: { authorization: `Bearer ${accessToken}` }, cache: 'no-store',
    }).then(response => response.status), paired.grant.accessToken);
    assert.equal(relayAdminOnly, 403, 'paired phones cannot manage the Gateway Relay');

    const [rotateResponse] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/mobile/pairing' && response.request().method() === 'POST'),
      page.getByTestId('mobile-pairing-rotate').click(),
    ]);
    assert.ok(rotateResponse.ok());
    const rotated = await page.evaluate(async () => (await fetch('/api/mobile/pairing', { cache: 'no-store' })).json());
    context.registerSecret(rotated.token);
    assert.notEqual(rotated.token, initial.token);
    const oldCodeStatus = await page.evaluate(async token => fetch('/api/mobile/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, durableDeviceAuthorization: true }),
    }).then(response => response.status), initial.token);
    assert.equal(oldCodeStatus, 401, 'rotating the QR immediately rejects the old code');
    assert.equal(await page.getByText('E2E phone', { exact: true }).count(), 1, 'code rotation preserves paired devices');

    page.once('dialog', dialog => dialog.accept());
    await page.getByTestId(`mobile-paired-device-revoke-${paired.grant.deviceId}`).click();
    await page.getByText('还没有配对手机。').waitFor({ state: 'visible' });
    const revokedRefresh = await page.evaluate(async grant => fetch('/api/mobile/session/refresh', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: grant.refreshToken, rotationId: 'e2e-revocation-check-01' }),
    }).then(response => response.status), paired.grant);
    assert.equal(revokedRefresh, 401, 'revoked device refresh credentials stop working');

    const gatewayAddress = page.getByTestId('mobile-gateway-address');
    await page.setViewportSize({ width: 760, height: 900 });
    const content = page.getByTestId('browser-access-settings-page');
    assert.ok(await content.evaluate(node => node.scrollWidth <= node.clientWidth + 1),
      'The access settings and expanded link forms fit a narrow viewport');
    await gatewayAddress.fill('javascript:alert(1)');
    await page.getByText('请输入有效的 Gateway 地址以生成二维码。').first().waitFor({ state: 'visible' });
    assert.equal(await page.getByText('请输入有效的 Gateway 地址以生成二维码。').count(), 2);
    assert.equal(await page.getByTestId('mobile-pairing-qr').count(), 0);
    assert.deepEqual(diagnostics, []);
    return { settingsRoute: true, sharedGatewayRelayUi: true, relayManagementDeniedForPhone: true, mobileAppAndWebQrShown: true, codeRotation: true, pairedDeviceSurvivedRotation: true, revokeRejectedRefresh: true, invalidAddressBlocked: true };
  } finally {
    await page.close();
    await browser.close();
  }
});
