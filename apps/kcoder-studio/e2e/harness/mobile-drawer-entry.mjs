import assert from 'node:assert/strict';

/** Exercise the actual drawer layout and deploy-mounted Web entrypoint.
 * V3 uses a separate conversation selection page instead of the drawer. */
export async function connectDrawerLayout(page, gateway) {
  await page.addInitScript(() => {
    const key = 'kcoder-studio:mobile-app-preferences:v1';
    if (!localStorage.getItem(key)) {
      localStorage.setItem(key, JSON.stringify({
        language: 'zh-CN', theme: 'light', interfaceVersion: 'modern',
      }));
    }
  });
  const response = await page.goto(gateway.baseUrl + '/mobile/', { waitUntil: 'domcontentloaded' });
  assert.equal(response?.status(), 200);
  await page.getByTestId('welcome-direct-connection').click();
  await page.getByTestId('gateway-endpoint').fill(gateway.baseUrl);
  await page.getByTestId('gateway-token').fill(gateway.authToken);
  await page.getByTestId('gateway-connect').click();
  await page.getByTestId('new-task-draft').waitFor({ state: 'visible', timeout: 30_000 });
  const match = new URL(page.url()).pathname.match(/^\/mobile\/h\/([^/]+)\/new\/?$/);
  assert.ok(match, 'the connected Gateway opens its own draft');
  return decodeURIComponent(match[1]);
}

export async function sendDrawerDraft(page, prompt) {
  const draft = page.getByTestId('new-task-draft').filter({ visible: true });
  await draft.waitFor({ state: 'visible' });
  await draft.getByTestId('message-input').fill(prompt);
  await draft.getByTestId('send-message').click({ timeout: 30_000 });
  await page.getByTestId('message-user').filter({ hasText: prompt, visible: true }).waitFor({ timeout: 60_000 });
  await page.getByTestId('message-assistant').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
}
