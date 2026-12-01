import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startRelay } from '../../../../kcoder-relay/src/server.mjs';
import { hashAdminPassword } from '../../../../kcoder-relay/src/admin-auth.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startHttpsGatewayProxy } from '../../harness/https-gateway-proxy.mjs';
import { runE2E } from '../../harness/run-context.mjs';

await runE2E(import.meta.url, {
  testId: 'relay-administrator-one-use-activation', tier: 'smoke',
  modelPolicy: 'model-independent Relay HTTP and browser UI through owned HTTPS; no public deployment or phone acceptance',
}, async context => {
  const password = randomBytes(24).toString('base64url'); context.registerSecret(password);
  const accountPassword = randomBytes(24).toString('base64url'); context.registerSecret(accountPassword);
  const publicProxy = await startHttpsGatewayProxy(context, { hostname: 'relay.kcoder.localhost' });
  const relay = await startRelay({ gateways: [], sharedHosts: [new URL(publicProxy.origin).host],
    registrationStoreFile: context.pathInState('registration.json'), adminPasswordHash: await hashAdminPassword(password),
    proxyPort: 0, controlPort: 0 });
  context.registerPort('relay-control', relay.controlPort); context.registerPort('relay-proxy', relay.proxyPort);
  publicProxy.setTarget(`http://127.0.0.1:${relay.controlPort}`);
  let browser;
  try {
    browser = await startChromium(context, { label: 'relay-administration-browser' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const adminUrl = `http://127.0.0.1:${relay.controlPort}/_relay/admin/`;
    assert.equal((await page.goto(`${publicProxy.origin}/_relay/admin/`)).status(), 404);
    await page.goto(adminUrl);
    await page.getByLabel('账号', { exact: true }).fill('admin');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('heading', { name: '签发账号注册或密码重置邀请' }).waitFor();
    const createInvite = async label => {
      await page.getByLabel('设备备注').fill(label);
      await page.getByRole('button', { name: '生成邀请链接' }).click();
      await page.locator('.row').filter({ hasText: label }).waitFor();
      return page.getByLabel('一次性账号邀请链接').inputValue();
    };
    const activationLink = await createInvite('Browser acceptance computer');
    const code = new URLSearchParams(new URL(activationLink).hash.slice(1)).get('code');
    context.registerSecret(code); assert.equal(code.length, 43);
    await page.locator('.row').filter({ hasText: 'Browser acceptance computer' }).waitFor();
    for (const [width, colorScheme] of [[1280, 'light'], [390, 'light'], [320, 'dark']]) {
      await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ colorScheme });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'dashboard must fit its viewport');
      await page.screenshot({ path: context.pathInArtifacts(`relay-admin-${width}-${colorScheme}.png`), fullPage: true, mask: [page.getByLabel('一次性账号邀请链接')] });
    }
    const openInvite = async () => {
      await page.goto(activationLink);
      await page.getByRole('heading', { name: '注册 KCoder 账号或重置密码' }).waitFor();
      await page.waitForFunction(() => location.hash === '' && document.querySelector('input[name="code"]')?.value.length === 43);
    };
    await openInvite();
    await page.screenshot({ path: context.pathInArtifacts('relay-activation-320-dark.png'), fullPage: true,
      mask: [page.getByLabel('邀请码或邀请链接')] });
    const register = async username => {
      await page.getByLabel('账号', { exact: true }).fill(username);
      await page.getByLabel('密码', { exact: true }).fill(accountPassword);
      await page.getByRole('button', { name: '保存账号和密码' }).click();
    };
    await register('relay-browser-fixture');
    await page.getByText('已登录 relay-browser-fixture').waitFor();
    await openInvite();
    await register('relay-browser-duplicate');
    await page.getByRole('alert').filter({ hasText: '注册未完成' }).waitFor();
    await page.goto(adminUrl);
    const unused = await createInvite('Unused browser invitation');
    context.registerSecret(new URLSearchParams(new URL(unused).hash.slice(1)).get('code'));
    const unusedRow = page.locator('.row').filter({ hasText: 'Unused browser invitation' });
    page.once('dialog', dialog => dialog.accept());
    await unusedRow.getByRole('button', { name: '撤销', exact: true }).click();
    await unusedRow.getByText(/已撤销/).waitFor();
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.getByRole('heading', { name: '管理员登录' }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
    return { login: true, loopbackOnly: true, registeredWithInvite: true, repeatRejected: true, revokeCode: true, logout: true,
      layoutWidths: [1280, 390, 320], themes: ['light', 'dark'], publicTlsAndPhone: 'not tested' };
  } finally { await browser?.close(); await relay.close(); }
});
