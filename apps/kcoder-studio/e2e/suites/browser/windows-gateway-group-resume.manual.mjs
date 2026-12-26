import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startChromium } from '../../harness/chromium.mjs';
import { exerciseGroupPauseContinuity, groupContinuityCapabilities } from '../../harness/group-pause-continuity.mjs';
import { closeRpcAndWait, initializeRpc, openPageGatewayRpc, openRpc } from '../../harness/rpc.mjs';
import { runE2E, waitFor } from '../../harness/run-context.mjs';

assert.equal(process.platform, 'linux');
assert.equal(process.env.KCODER_E2E_WINDOWS_GATEWAY_GROUP_RESUME, '1');
let handoff;
try {
  handoff = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  throw new Error('Expected a private Windows Gateway handoff on stdin');
}
const { port, loginToken, workspace } = handoff;
assert.ok(Number.isSafeInteger(port) && port > 1024 && port <= 65535);
assert.ok(typeof loginToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(loginToken));
assert.ok(typeof workspace === 'string' && /^D:\\kcoder-installer-[a-f0-9-]{36}\\fixture\\state\\workspace$/i.test(workspace));
const baseUrl = `http://127.0.0.1:${port}`;
const gateway = { baseUrl, wsUrl: `ws://127.0.0.1:${port}` };

const normalizeWorkspace = input => input.replace(/^\\\\\?\\/, '').replaceAll('/', '\\').toLowerCase();

await runE2E(import.meta.url, {
  testId: 'windows-gateway-group-resume-manual',
  tier: 'diagnostic',
  modelPolicy: 'Linux Chromium, authenticated Windows Gateway and Native, and owned deterministic provider on Windows loopback.',
}, async context => {
  context.registerSecret(loginToken);
  context.registerSecret(workspace);
  const browser = await startChromium(context, { label: 'linux-group-browser' });
  let page;
  const started = performance.now();
  const authenticate = async () => {
    page = await browser.newPage({ locale: 'en', viewport: { width: 1280, height: 900 } });
    const response = await page.request.get(baseUrl, { maxRedirects: 0 });
    assert.equal(response.status(), 401);
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const login = page.locator('#gateway-login');
    await login.locator('input[name="token"]').fill(loginToken);
    await Promise.all([
      page.waitForURL(`${baseUrl}/`),
      login.locator('button[type="submit"]').click(),
    ]);
  };
  const connect = async label => {
    const rpc = await openPageGatewayRpc(context, page, gateway, label, {
      open: (url, options) => {
        const selected = new URL(url);
        selected.searchParams.set('workspace', workspace);
        return openRpc(selected.href, options);
      },
    });
    const initial = await initializeRpc(rpc, label, groupContinuityCapabilities);
    assert.equal(initial.serverInfo.name, 'kcoder-app-server');
    for (const capability of Object.keys(groupContinuityCapabilities)) {
      assert.equal(initial.capabilities.experimental[capability], true, capability);
    }
    const listing = await rpc.request('group/list', {});
    assert.equal(listing.unavailable, 0);
    assert.equal(normalizeWorkspace(listing.workspacePath), normalizeWorkspace(workspace));
    return { rpc, close: () => closeRpcAndWait(rpc, label) };
  };
  await authenticate();
  const proof = await exerciseGroupPauseContinuity({
    connect,
    waitFor,
    replaceConnection: async () => {
      await page.close();
      await authenticate();
    },
    checkpoint: (label, data) => context.writeArtifactJson(label + '.json', data),
  });
  await context.writeArtifactJson('cross-host-group-proof.json', proof);
  return { authenticatedLinuxChromium: true, ownedWindowsWorkspace: true,
    ...proof, elapsedMs: Math.round(performance.now() - started) };
});
