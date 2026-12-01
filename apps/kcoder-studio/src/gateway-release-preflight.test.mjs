import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareGatewayReleaseResources } from './gateway-release-preflight.mjs';
import { studioRendererMode } from './studio-vite-renderer.js';

test('release entry refuses development servers and unbuilt or development artifacts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-release-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const webRoot = join(root, 'web');
  await mkdir(webRoot);
  const env = { KCODER_STUDIO_DEPLOYMENT_MODE: 'release' };
  for (const patch of [{ KCODER_STUDIO_RENDERER_MODE: 'vite' }, { KCODER_STUDIO_MOBILE_DEV_PORT: '14175' }])
    assert.throws(() => studioRendererMode({ ...env, ...patch }), /Release Gateway/);
  const verify = overrides => prepareGatewayReleaseResources({ env, webRoot, ...overrides }).gatewayReady;
  await assert.rejects(verify(), /missing/);
  await writeFile(join(webRoot, 'index.html'), '<script src="/src/startup.ts"></script>');
  await assert.rejects(verify(), /Development/);
  await writeFile(join(webRoot, 'index.html'), '<script src="/assets/app-12345678.js"></script>');
  await verify();
  await verify({ env: {}, webRoot: '/not-required' });
});

test('the public Gateway starts from its Studio release without Mobile Web assets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-desktop-release-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'index.html'), '<html>Studio</html>');
  const resources = prepareGatewayReleaseResources({
    env: { KCODER_STUDIO_DEPLOYMENT_MODE: 'release' },
    webRoot: root,
  });
  await resources.gatewayReady;
  assert.equal(resources.mobileReady, undefined);
});
