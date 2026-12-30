// A real loopback browser session or a real source Electron with its own
// Gateway. All listeners are installed by the suite before open() reconnects.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startOwnedDisplay } from './ai-verify-gateway.mjs';
import { startChromium } from './chromium.mjs';
import { startGateway } from './gateway.mjs';
import { startSourceDesktop } from './source-desktop.mjs';
import { createStorageNativeInput, waitForStorageNativeWindow } from './desktop-storage-operation.mjs';
import { repoRoot, requireExecutable } from './run-context.mjs';

export async function startTaskStudioClient(
  context,
  { binary, workspace, serversFile, profile, hostEnv, viewport, sourceDesktop, label }
) {
  const env = {};
  if (process.platform === 'linux') {
    const escape = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    env.FONTCONFIG_FILE = context.pathInState('fontconfig.xml');
    const fonts = escape(resolve(repoRoot, 'apps/kcoder-studio/shared/assets/fonts/noto-sans-sc'));
    await writeFile(
      env.FONTCONFIG_FILE,
      '<fontconfig><include ignore_missing="yes">/etc/fonts/fonts.conf</include><dir>' +
        fonts +
        '</dir><cachedir>' +
        escape(context.pathInState('font-cache')) +
        '</cachedir></fontconfig>',
      { flag: 'wx', mode: 0o600 }
    );
  }
  let page, desktop, desktopOptions, gateway, origin, ownedDisplay, downloads;
  if (sourceDesktop) {
    if (process.platform !== 'linux')
      throw Error('UNMET_PREREQUISITE: the source desktop needs Linux and an owned X display');
    const temp = await context.createOwnedScratchDirectory('studio-ui', { baseDirectory: '/tmp' });
    ownedDisplay = await startOwnedDisplay(context, { xvfbBin: process.env.KCODER_E2E_XVFB_BIN });
    downloads = context.pathInState('home', 'Downloads');
    const config = context.pathInState('home', '.config');
    await mkdir(downloads, { mode: 0o700 });
    await mkdir(config, { recursive: true, mode: 0o700 });
    await writeFile(resolve(config, 'user-dirs.dirs'), 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n', {
      flag: 'wx',
      mode: 0o600,
    });
    desktopOptions = {
      label,
      ownedDisplay,
      workspace,
      profile,
      servers: serversFile,
      kcoderBin: binary,
      env: { ...hostEnv, ...env, TMPDIR: temp.path, XDG_CONFIG_HOME: config, LANG: 'zh_CN.UTF-8' },
    };
    desktop = await startSourceDesktop(context, desktopOptions);
    page = desktop.page;
    await page.waitForLoadState('domcontentloaded');
    origin = new URL(page.url()).origin;
    assert.equal(new URL(origin).hostname, '127.0.0.1');
    context.registerPort(label + '-gateway', Number(new URL(origin).port));
    await page.setViewportSize(viewport);
  } else {
    gateway = await startGateway(context, {
      workspace,
      serversFile,
      kcoderBin: binary,
      auth: true,
      env: { ...hostEnv, KCODER_CONFIG_DIR: profile },
    });
    origin = new URL(gateway.baseUrl).origin;
    const browser = await startChromium(context, { env });
    page = await browser.newPage({ viewport, locale: 'zh-CN' });
  }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  return {
    page,
    origin,
    gateway,
    host: sourceDesktop ? 'source-electron' : 'browser',
    ...(desktop ? { desktop, desktopOptions } : {}),
    async downloadReviewFile(click) {
      const filename = 'kcoder-review-approve.txt';
      if (!desktop) {
        const [file] = await Promise.all([page.waitForEvent('download', { timeout: 6000 }), click()]);
        assert.equal(file.suggestedFilename(), filename);
        const payload = await readFile(await file.path());
        await file.delete();
        return payload;
      }
      // Only drive the native chooser belonging to this exact Electron and
      // this run's authenticated X server. Never interact with another display.
      const xdotool = await requireExecutable(
        process.env.KCODER_E2E_XDOTOOL_BIN || '/usr/bin/xdotool',
        'owned save dialog'
      );
      const input = createStorageNativeInput(context, {
        display: ownedDisplay,
        xdotool,
        label: 'review-file',
      });
      const title =
        '^(Save( As| File)?|另存为|保存|保存文件|blob:http://127[.]0[.]0[.]1:' +
        new URL(origin).port +
        '/[a-f0-9-]+)$';
      await page.evaluate(() => {
        window.addEventListener('kcoder:download-result', (event) => {
          document.documentElement.dataset.reviewDownload = JSON.stringify(event.detail);
        });
      });
      for (const status of ['cancelled', 'completed']) {
        assert.deepEqual(await readdir(downloads), []);
        await page.evaluate(() => {
          delete document.documentElement.dataset.reviewDownload;
        });
        await click();
        const chooser = await waitForStorageNativeWindow(input, title, context.abortSignal);
        assert.match(chooser, /^\d+$/);
        assert.equal(Number(await input(['getwindowpid', chooser])), desktop.child.pid);
        await input(['windowfocus', '--sync', chooser]);
        const geometry = await input(['getwindowgeometry', '--shell', chooser]);
        const width = Number(geometry.match(/^WIDTH=(\d+)$/m)?.[1]);
        const height = Number(geometry.match(/^HEIGHT=(\d+)$/m)?.[1]);
        assert.ok(width >= 600 && width <= 1280 && height >= 420 && height <= 900);
        assert.equal(await input(['getwindowfocus']), chooser);
        assert.match(await input(['getwindowname', chooser]), new RegExp(title));
        assert.ok(desktop.child.exitCode === null && ownedDisplay.child.exitCode === null);
        if (status === 'cancelled') await input(['key', 'Escape']);
        else
          await input([
            'mousemove',
            '--window',
            chooser,
            String(width - 50),
            String(height - 23),
            'click',
            '--clearmodifiers',
            '1',
          ]);
        await page.waitForFunction(() => document.documentElement.dataset.reviewDownload, undefined, {
          timeout: 12000,
        });
        const receipt = await page.evaluate(() =>
          JSON.parse(document.documentElement.dataset.reviewDownload)
        );
        assert.deepEqual(receipt, { status, filename });
        const notice = page.getByTestId('desktop-download-status');
        const message =
          status === 'cancelled' ? /下载已取消|Download cancelled/ : /下载完成|Download completed/;
        await notice.getByText(message).waitFor({ timeout: 5000 });
        await notice.getByRole('button').click();
        await notice.waitFor({ state: 'hidden' });
      }
      assert.deepEqual(await readdir(downloads), [filename]);
      const bytes = await readFile(resolve(downloads, filename));
      await context.writeArtifactJson('review-download.json', {
        cancelledBeforeSaving: true,
        filename,
        savedBytes: bytes.length,
      });
      return bytes;
    },
    async open() {
      if (desktop) {
        await page.reload({ waitUntil: 'domcontentloaded' });
        assert.equal(new URL(page.url()).origin, origin);
        assert.match(await page.evaluate(() => navigator.userAgent), /Electron\/[0-9]+/);
        return;
      }
      await page.goto(gateway.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.locator('input[name="token"]').fill(gateway.authToken);
      await Promise.all([
        page.waitForURL((u) => !u.pathname.startsWith('/login')),
        page.locator('button[type="submit"]').click(),
      ]);
    },
    async close() {
      if (desktop) await desktop.stop();
      else await page.close();
    },
  };
}
