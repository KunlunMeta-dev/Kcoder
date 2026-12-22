import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareGatewayReleaseResources } from './gateway-release-preflight.mjs';
import { studioRendererMode } from './studio-vite-renderer.js';
import { createMobileWebStatic } from './mobile-web-static.js';

test('release entry refuses development servers and unbuilt or development artifacts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-release-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const webRoot = join(root, 'web'), mobileRoot = join(root, 'mobile');
  await Promise.all([mkdir(webRoot), mkdir(mobileRoot)]);
  const env = { KCODER_STUDIO_DEPLOYMENT_MODE: 'release' };
  for (const patch of [{ KCODER_STUDIO_RENDERER_MODE: 'vite' }, { KCODER_STUDIO_MOBILE_DEV_PORT: '14175' }])
    assert.throws(() => studioRendererMode({ ...env, ...patch }), /Release Gateway/);
  const verify = overrides => prepareGatewayReleaseResources({ env, webRoot, mobileRoot, ...overrides }).gatewayReady;
  await assert.rejects(verify(), /missing/);
  await Promise.all([writeFile(join(webRoot, 'index.html'), '<script src="/src/startup.ts"></script>'),
    writeFile(join(mobileRoot, 'index.html'), '<html>Static mobile</html>'), writeFile(join(mobileRoot, 'kcoder-mobile-web.json'), '{}')]);
  await assert.rejects(verify({ prepareMobile: async () => {} }), /Development/);
  await writeFile(join(webRoot, 'index.html'), '<script src="/assets/app-12345678.js"></script>');
  await assert.rejects(verify(), /inventory/);
  await verify({ prepareMobile: async () => {} });
  await verify({ env: {}, webRoot: '/not-required', mobileRoot: '/not-required' });
});

test('a Desktop Gateway can open Studio while Mobile checks its inventory and refuses a failed Mobile request', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-desktop-release-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const webRoot = join(root, 'web'), mobileRoot = join(root, 'mobile');
  await Promise.all([mkdir(webRoot), mkdir(mobileRoot)]);
  await Promise.all([writeFile(join(webRoot, 'index.html'), '<html>Studio</html>'),
    writeFile(join(mobileRoot, 'index.html'), '<html>Mobile</html>')]);
  let startMobile, failMobile;
  const started = new Promise(resolve => { startMobile = resolve; });
  const resources = prepareGatewayReleaseResources({
    env: { KCODER_STUDIO_DEPLOYMENT_MODE: 'release', KCODER_STUDIO_DESKTOP_HOST: '1' }, webRoot, mobileRoot,
    prepareMobile: () => new Promise((_resolve, reject) => { failMobile = reject; startMobile(); }),
  });
  const failed = assert.rejects(resources.mobileReady, /Release Mobile inventory/);
  await started;
  await resources.gatewayReady;

  const serveMobile = createMobileWebStatic({ root: mobileRoot, publicOrigins: [], directPort: () => 9000,
    getReleaseReadiness: () => resources.mobileReady });
  const request = { method: 'GET', url: '/mobile/', headers: { host: '127.0.0.1:9000' }, socket: {} };
  let status;
  const served = serveMobile(request, { writeHead(code) { status = code; }, end() {} }, '/mobile/');
  await Promise.resolve();
  assert.equal(status, undefined);
  failMobile(new Error('Mobile resource hash mismatch'));
  await failed;
  assert.equal(await served, true);
  assert.equal(status, 503);
});
