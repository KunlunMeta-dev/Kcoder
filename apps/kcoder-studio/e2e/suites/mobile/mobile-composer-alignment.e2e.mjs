import assert from 'node:assert/strict';
import { runE2E } from '../../harness/run-context.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { buildRecoveryFixture } from '../../fixtures/mobile-send-recovery/build.mjs';
import { startRecoveryFixture } from '../../fixtures/mobile-send-recovery/server.mjs';

const matrix = [
  { width: 390, language: 'zh-CN', theme: 'light' }, { width: 320, language: 'zh-CN', theme: 'dark' },
  { width: 390, language: 'en', theme: 'dark' }, { width: 320, language: 'en', theme: 'light' },
];
const viewports = [...matrix, ...matrix.map(scenario => ({ ...scenario, height: 420 }))];
const modes = ['draft', 'draft-selected', 'draft-busy', 'draft-offline', 'draft-connecting', 'draft-loading', 'draft-confirm',
  'draft-offline-locked', 'draft-expert-load-error', 'draft-expert-selection-error', 'draft-expert-retry', 'draft-expert-selection', 'cached', 'history', 'idle', 'focused', 'multiline',
  'attachments', 'uploading', 'upload-failed', 'running', 'queued', 'sending', 'stopping', 'failed', 'unknown', 'accepted', 'offline',
  'subagent', 'subagent-running', 'subagent-stopping', 'permissions', 'permissions-readonly', 'permissions-unsupported', 'draft-permissions'];
const requestedModes = process.argv.find(arg => arg.startsWith('--mode='))?.slice(7).split(',');
assert.ok(!requestedModes || requestedModes.every(mode => modes.includes(mode)), 'Unknown Composer fixture mode');

async function inspect(page) {
  return page.evaluate(() => {
    const bounds = node => {
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return r.width && r.height ? { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height, cy: r.y + r.height / 2 } : null;
    };
    const find = selector => bounds(document.querySelector(selector));
    const controls = [...document.querySelectorAll('[data-testid="composer-toolbar"] button, [data-testid="conversation-model-selector"]')]
      .map(node => ({ id: node.dataset.testid, ...bounds(node) })).filter(node => node.width);
    return {
      composer: find('[data-testid="message-input-root"]'), toolbar: find('[data-testid="composer-toolbar"]'),
      input: find('textarea'), area: find('[data-testid="message-input-area"]'),
      model: find('[data-testid="conversation-model-selector"], [data-testid="draft-model-selector"], [data-testid="cached-session-model-selector"]'),
      preview: find('[data-testid="draft-local-attachment-preview"], [data-testid="attachment-transfers"]'),
      send: find('[data-testid="send-message"], [data-testid="queue-message"], [data-testid="mobile-subagent-send"]'),
      caption: find('[data-testid="composer-send-caption"]'),
      sendGlyph: find('[data-testid="send-message"] svg, [data-testid="queue-message"] svg, [data-testid="mobile-subagent-send"] svg'),
      stop: find('[data-testid="stop-turn"]'), stopGlyph: find('[data-testid="stop-turn"] svg, [data-testid="stop-turn"] [role="progressbar"]'),
      controls, scrollWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth, viewportHeight: innerHeight,
    };
  });
}

function issues(g) {
  const errors = [];
  if (!g.composer || !g.send) return ['Composer/send is missing'];
  if (g.scrollWidth > g.viewportWidth + 1) errors.push('Page horizontally overflows');
  if (g.composer.bottom > g.viewportHeight + 1 || g.composer.y < 0) errors.push('Composer leaves the viewport');
  for (const control of g.controls) {
    if (Math.abs(control.cy - g.send.cy) > 1) errors.push(`${control.id} has a different centerline`);
    if (control.x < g.composer.x - 1 || control.right > g.composer.right + 1) errors.push(`${control.id} leaves the composer`);
  }
  for (let i = 0; i < g.controls.length; i++) for (const other of g.controls.slice(i + 1)) {
    const control = g.controls[i];
    if (Math.min(control.right, other.right) - Math.max(control.x, other.x) > 1 &&
        Math.min(control.bottom, other.bottom) - Math.max(control.y, other.y) > 1) errors.push(`${control.id} overlaps ${other.id}`);
  }
  if (g.model && g.model.width < 40) errors.push('Model control is squeezed below 40px');
  if (g.caption && Math.abs(g.caption.cy - g.send.cy) > 1) errors.push('Send caption is not vertically centered');
  if (g.sendGlyph && Math.abs(g.sendGlyph.cy - g.send.cy) > 1) errors.push('Send/loading glyph is not vertically centered');
  if (g.stopGlyph && Math.abs(g.stopGlyph.cy - g.stop.cy) > 1) errors.push('Stop/loading glyph is not vertically centered');
  if (g.input && (g.input.x < g.composer.x || g.input.right > g.composer.right + 1 || g.input.bottom > g.area.bottom + 1)) errors.push('Input leaves its content area');
  if (g.preview && g.preview.bottom > g.area.y + 1) errors.push('Attachments overlap the input');
  return errors;
}

process.umask(0o077);
await runE2E(import.meta.url, {
  testId: 'mobile-composer-state-alignment', tier: 'full-integration', retainSuccessEvidence: true,
  modelPolicy: 'Actual Mobile components, synthetic state inputs and owned static export/Chromium only; no Gateway, backend, model, user state or native IME claim',
}, async run => {
  const built = await buildRecoveryFixture(run);
  const base = await startRecoveryFixture(run, built.output);
  const browser = await startChromium(run, { label: 'composer-alignment-browser', headless: true, noSandbox: true });
  const page = await browser.newPage();
  const pageErrors = [], network = [], results = [], failures = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => { if (/\/(api|rpc)(\/|$)/.test(new URL(request.url()).pathname)) network.push(new URL(request.url()).pathname); });
  for (const scenario of viewports) {
    const height = scenario.height ?? 844;
    if (requestedModes && height === 420) continue;
    await page.setViewportSize({ width: scenario.width, height });
    const selectedModes = requestedModes ?? (height === 420 ? ['focused', 'multiline', 'attachments', 'draft-selected'] : modes);
    for (const mode of selectedModes) {
      const label = `${scenario.width}-${scenario.language}-${scenario.theme}-${mode}${height === 420 ? '-short' : ''}`;
      await page.goto(base + '?' + new URLSearchParams({ ...scenario, layout: mode, count: mode === 'queued' ? '100' : '1' }), { waitUntil: 'networkidle' });
      await page.getByTestId('composer-layout-fixture').waitFor().catch(async error => {
        await run.writeArtifactJson('failure-stage.json', { scenario, mode, pageErrors }); throw error;
      });
      await page.evaluate(() => document.fonts.ready);
      if (mode.startsWith('permissions') || mode === 'draft-permissions') {
        const close = page.getByTestId('permission-mode-close');
        const open = async () => {
          await page.getByTestId('task-more').click();
          await page.getByTestId('v3-menu-permissions').click();
          await close.waitFor();
        };
        if (mode === 'permissions-readonly') {
          await page.getByTestId('task-more').click();
          assert.equal(await page.getByTestId('v3-menu-permissions').isDisabled(), true);
          assert.equal(await close.count(), 0);
          await page.screenshot({ path: run.pathInArtifacts(label + '-readonly.png') });
          await page.keyboard.press('Escape');
          await page.getByTestId('v3-menu-permissions').waitFor({ state: 'hidden' });
        } else if (mode === 'permissions-unsupported') {
          await open();
          await page.getByTestId('permission-mode-unavailable').waitFor();
          assert.equal(await page.getByTestId('permission-mode-yolo').count(), 0);
          await page.screenshot({ path: run.pathInArtifacts(label + '-unsupported.png') });
          await page.getByTestId('permission-mode-default').click();
          await close.waitFor({ state: 'hidden' });
          await open();
          assert.equal(await page.getByTestId('permission-mode-default').getAttribute('aria-checked'), 'true');
          await close.click();
        } else {
          await open();
          assert.equal(await page.getByTestId('permission-mode-default').getAttribute('aria-checked'), 'true');
          await page.getByTestId('permission-mode-ask').click();
          await close.waitFor({ state: 'hidden' });
          await open();
          assert.equal(await page.getByTestId('permission-mode-ask').getAttribute('aria-checked'), 'true');
          await page.screenshot({ path: run.pathInArtifacts(label + '-ask.png') });
          await page.keyboard.press('Escape');
          await close.waitFor({ state: 'hidden' });
          await open();
          await page.getByTestId('permission-mode-default').click();
          await close.waitFor({ state: 'hidden' });
          await open();
          assert.equal(await page.getByTestId('permission-mode-default').getAttribute('aria-checked'), 'true');
          await page.screenshot({ path: run.pathInArtifacts(label + '-default.png') });
          await close.click();
        }
      }
      if (mode === 'draft-expert-selection') {
        const trigger = page.getByTestId('composer-expert-selector');
        const listItem = page.getByTestId('composer-expert-item-0');
        const version = page.getByTestId('composer-expert-option-0');
        const none = page.getByTestId('composer-expert-none');
        await trigger.click();
        await listItem.click();
        await version.waitFor();
        await page.getByTestId('composer-expert-back').click();
        assert.equal(await listItem.count(), 1);
        await listItem.click();
        await version.waitFor();
        assert.equal(await version.getAttribute('aria-label'), 'Layout expert · 1');
        await page.getByTestId('composer-expert-back').click();
        await page.getByTestId('composer-expert-item-1').click();
        await version.waitFor();
        assert.equal(await version.getAttribute('aria-label'), 'Other expert · 1');
        await version.click();
        await page.getByTestId('composer-expert-close').waitFor({ state: 'hidden' });
        assert.ok((await trigger.getAttribute('aria-label')).includes('Other expert · 1'));
        await trigger.click();
        await page.getByTestId('composer-expert-search').fill('missing');
        await page.getByTestId('composer-expert-search-empty').waitFor();
        await page.getByTestId('composer-expert-search').fill('');
        await page.getByTestId('composer-expert-current-selection').waitFor();
        await page.screenshot({ path: run.pathInArtifacts(label + '-selected.png') });
        await none.click();
        await page.getByTestId('composer-expert-close').waitFor({ state: 'hidden' });
        await trigger.click();
        assert.equal(await none.getAttribute('aria-checked'), 'true');
        assert.equal(await page.getByTestId('composer-expert-current-selection').count(), 0);
        await page.screenshot({ path: run.pathInArtifacts(label + '-cleared.png') });
        await page.keyboard.press('Escape');
        await page.getByTestId('composer-expert-close').waitFor({ state: 'hidden' });
      }
      if (mode === 'draft-expert-retry') {
        const retry = page.getByTestId('composer-expert-retry-current');
        const complete = (index, outcome) => page.evaluate(detail => window.dispatchEvent(new CustomEvent('fixture-expert-retry-complete', { detail })), { index, outcome });
        await page.getByTestId('composer-expert-selector').click();
        await retry.click();
        assert.equal(await retry.isDisabled(), true);
        await page.screenshot({ path: run.pathInArtifacts(label + '-retry-pending.png') });
        await page.getByTestId('composer-expert-close').click();
        await page.getByTestId('composer-expert-selector').click();
        assert.equal(await retry.isEnabled(), true, 'Dismissed reads must not keep a reopened picker busy');
        await retry.click();
        await complete(0, 'reject');
        assert.equal(await retry.isDisabled(), true, 'The old receipt must not settle the new retry');
        assert.equal(await page.getByTestId('composer-expert-selection-error').count(), 0, 'The old failure must not enter the reopened picker');
        await page.screenshot({ path: run.pathInArtifacts(label + '-old-retry-ignored.png') });
        await complete(1, 'resolve');
        await page.waitForFunction(() => {
          const button = document.querySelector('[data-testid="composer-expert-none"]');
          return button && !button.disabled;
        });
        assert.equal(await page.getByTestId('composer-expert-current-error').count(), 0);
        assert.equal(await page.getByTestId('composer-expert-selection-error').count(), 0);
        await page.screenshot({ path: run.pathInArtifacts(label + '-retry-recovered.png') });
        await page.getByTestId('composer-expert-close').click();
      }
      if (mode === 'draft-expert-load-error' || mode === 'draft-expert-selection-error') {
        await page.getByTestId('composer-expert-selector').click();
        if (mode === 'draft-expert-load-error') {
          await page.getByTestId('composer-expert-load-error').waitFor();
          await page.getByTestId('composer-expert-search').fill('missing');
          assert.equal(await page.getByTestId('composer-expert-search-empty').count(), 0, 'A failed read is not an empty search result');
          await page.getByTestId('composer-expert-retry-list').click();
          await page.getByTestId('composer-expert-load-error').waitFor();
        } else {
          assert.ok((await page.getByTestId('composer-expert-current-selection').innerText()).includes('A long selected expert name'), 'The full current expert remains visible inside its picker');
          await page.getByTestId('composer-expert-none').click();
          const error = page.getByTestId('composer-expert-selection-error'); await error.waitFor();
          assert.equal(await error.innerText(), scenario.language === 'en' ? "Couldn't change the expert for the next turn." : '无法更改下一回合使用的专家。');
        }
        assert.equal((await page.locator('body').innerText()).includes('FIXTURE_INTERNAL_DIAGNOSTIC'), false);
        await page.screenshot({ path: run.pathInArtifacts(label + '-feedback.png') });
        await page.getByTestId('composer-expert-close').click();
      }
      if (mode.startsWith('draft')) {
        const expert = await page.getByTestId('composer-expert-selector').boundingBox();
        assert.equal(expert.width, 44, 'The compact expert control retains its touch target');
        assert.equal(await page.getByTestId('composer-expert-selector-label').isVisible(), false, 'Compact expert labels must not be squeezed into unreadable text');
        const status = await page.getByTestId('new-task-draft-workspace-status').innerText();
        if (mode.startsWith('draft-offline')) assert.ok((await page.getByTestId('new-task-draft-title').innerText()).includes(scenario.language === 'en' ? 'Unable to connect' : '暂时无法连接'), 'Gateway failure stays visible before the target list is available');
        if (mode === 'draft-connecting') assert.ok(status.includes(scenario.language === 'en' ? 'Connecting to the workspace' : '正在连接工作区'));
        if (mode === 'draft-loading') assert.equal(status, scenario.language === 'en' ? 'Loading project and model options…' : '正在读取项目和模型选项…');
        if (mode === 'draft-confirm') assert.equal(status, scenario.language === 'en' ? 'Choose an existing project below before sending.' : '请在下方重新选择已有项目后再发送。');
        if (mode === 'draft-offline-locked') {
          assert.equal(await page.locator('textarea').isEditable(), false);
          assert.equal(status, scenario.language === 'en' ? 'Reconnect to continue.' : '请恢复连接后再继续。');
        }
        assert.equal((await page.getByTestId('new-task-draft-title').innerText()).includes(scenario.language === 'en' ? 'Server offline' : '服务器离线'), false);
        if (['draft-connecting', 'draft-loading', 'draft-confirm', 'draft-offline-locked'].includes(mode))
          await page.screenshot({ path: run.pathInArtifacts(label + '-feedback.png') });
      }
      if (mode === 'focused' || mode === 'multiline') {
        await page.locator('textarea').focus();
        if (mode === 'focused') await page.locator('textarea').fill('Focused draft');
      }
      await page.waitForTimeout(120);
      const geometry = await inspect(page), errors = issues(geometry);
      results.push({ scenario, mode, geometry, errors });
      if (errors.length) failures.push({ label, errors });
      if (errors.length || ['focused', 'multiline', 'attachments', 'stopping', 'draft-selected', 'cached', 'sending'].includes(mode))
        await page.screenshot({ path: run.pathInArtifacts(label + '.png') });
      if (mode === 'focused') {
        const input = await page.locator('textarea').elementHandle();
        await page.locator('textarea').blur(); await page.waitForTimeout(150);
        const collapsed = await inspect(page);
        assert.equal(await page.locator('textarea').evaluate((node, original) => node === original, input), true, 'Focus transitions retain the input instance');
        for (const key of ['model', 'send']) if (geometry[key] && collapsed[key])
          assert.ok(Math.abs(geometry[key].x - collapsed[key].x) <= 1, `${key} stays horizontally aligned after blur`);
        const collapseErrors = issues(collapsed);
        if (collapseErrors.length) failures.push({ label: label + '-blur', errors: collapseErrors });
      }
    }
    console.log(`[composer-alignment] ${scenario.width}x${height}/${scenario.language}/${scenario.theme}: ${selectedModes.length} states checked`);
  }
  await run.writeArtifactJson('state-geometry.json', results);
  await run.writeArtifactJson('alignment-failures.json', failures);
  await browser.close();
  assert.deepEqual(pageErrors, [], 'Component rendering must not throw');
  assert.deepEqual(network, [], 'Frozen presentation must not call backend APIs');
  assert.deepEqual(failures, [], 'All Composer states must align without overlap or clipped controls');
  return { cases: results.length, noBackendRequests: true };
});
