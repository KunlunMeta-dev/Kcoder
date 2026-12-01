import { join } from 'node:path';
import { readResource } from './integrations/office/resource-verifier.mjs';

async function checkReleaseIndex(root) {
  let html;
  try { html = (await readResource(join(root, 'index.html'), 2 * 1024 * 1024)).toString('utf8'); }
  catch { throw new Error('Release web resources are missing or unreadable; build Studio before starting the Gateway'); }
  if (/__vite_hmr|\/@vite\/client|Bundling in progress|\bdev=true|<script\b[^>]*\bsrc=["'][^"']*\/src\/[^"']*\.[tj]sx?(?:[?"'])/i.test(html))
    throw new Error('Development web resources cannot be served by a release Gateway');
}

async function checkMobileRelease(mobileRoot, prepareMobile) {
  await checkReleaseIndex(mobileRoot);
  try {
    if (typeof prepareMobile !== 'function') throw new Error('Mobile verifier is required');
    await prepareMobile();
  }
  catch { throw new Error('Release Mobile inventory is unavailable; build the verified static Mobile package before startup'); }
}

/** Desktop and Mobile routes share a single startup verification for each resource set. */
export function prepareGatewayReleaseResources({ env = process.env, webRoot, mobileRoot, prepareMobile }) {
  if (env.NODE_ENV !== 'production' && env.KCODER_STUDIO_DEPLOYMENT_MODE !== 'release')
    return { gatewayReady: Promise.resolve(), mobileReady: undefined };
  const studioReady = checkReleaseIndex(webRoot);
  if (!mobileRoot) return { gatewayReady: studioReady, mobileReady: undefined };
  const mobileReady = checkMobileRelease(mobileRoot, prepareMobile);
  // A desktop Gateway can open its Studio entry while the Mobile route stays gated.
  const gatewayReady = env.KCODER_STUDIO_DESKTOP_HOST === '1' ? studioReady
    : Promise.all([studioReady, mobileReady]).then(() => undefined);
  return { gatewayReady, mobileReady };
}
