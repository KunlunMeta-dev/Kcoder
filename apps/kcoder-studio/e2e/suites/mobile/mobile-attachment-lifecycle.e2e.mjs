import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startChromium } from '../../harness/chromium.mjs';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { reuseMobileWebExport } from '../../harness/mobile-web-export-reuse.mjs';
import { exportMobileWeb } from '../../harness/mobile-web-export.mjs';
import { captureMobileExportSourceSnapshot } from '../../harness/mobile-export-source-snapshot.mjs';
import { materializeOwnedDependencies } from '../../harness/owned-dependencies.mjs';
import { startMobileDevelopmentServer } from '../../harness/mobile-development-server.mjs';
import { setExpoWebDocumentPickerFiles } from '../../harness/mobile-document-picker.mjs';
import { fixturePdf } from '../../harness/pdf-fixture.mjs';
import { buildGatewayMobileWebManifest, writeGatewayMobileWebManifest } from '../../../mobile/scripts/gateway-mobile-web-manifest.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';

process.umask(0o077);

// Real picker, Gateway, app-server and bytes; delayed receipts are controlled transport faults.
await runE2E(import.meta.url, {
  testId: 'mobile-attachment-lifecycle', tier: 'full-integration', retainSuccessEvidence: true, retainSuccessLogs: true,
  modelPolicy: 'Model-independent attachment bytes, ownership, cancellation, preview and UI through an owned Gateway/app-server; bounded loopback Provider fixture, no paid model or native-device claim',
}, async run => {
  // Validate browser prerequisites before the expensive isolated export.
  const browser = await startChromium(run, {label: 'attachment-browser'});
  let web, metro;
  const development = process.env.KCODER_E2E_ATTACHMENT_DEVELOPMENT === '1';
  const initialOnly = process.env.KCODER_E2E_ATTACHMENT_INITIAL_ONLY === '1';
  const reuseManifest = process.env.KCODER_E2E_ATTACHMENT_EXPORT_MANIFEST;
  assert.ok(!(development && reuseManifest), 'Development acceptance must use current source');
  if (reuseManifest) {
    const manifest = JSON.parse(await readFile(reuseManifest, 'utf8'));
    web = await reuseMobileWebExport(run, {manifestPath: resolve(reuseManifest),
      bundleRoot: resolve(reuseManifest, '../../', manifest.directory),
      expectedSourceTreeSha256: process.env.KCODER_E2E_ATTACHMENT_SOURCE_SHA256,
      expectedBundleFileCount: manifest.bundleFileCount, label: 'attachment-web', outputName: 'mobile-web-export'});
  } else {
  const frozen = run.pathInState('frozen-source');
  await run.writeArtifactJson('frozen-source.json', await captureMobileExportSourceSnapshot({ snapshotRoot: frozen,
    layout: 'preflight-source-root', freezeFiles: !development, sourceRoots: [
      {name: 'mobile', path: resolve(repoRoot, 'apps/kcoder-studio/mobile'), destination: 'apps/kcoder-studio/mobile'},
      {name: 'studio-shared', path: resolve(repoRoot, 'apps/kcoder-studio/shared'), destination: 'apps/kcoder-studio/shared'},
    ] }));
  const dependencies = await materializeOwnedDependencies(run, {sourceRoot: resolve(repoRoot, 'apps/kcoder-studio/mobile/node_modules'),
    destination: development ? resolve(frozen, 'apps/kcoder-studio/mobile/node_modules') : run.pathInState('frozen-dependencies'), label: 'attachment-dependencies'});
  if (development) {
    metro = await startMobileDevelopmentServer(run, {mobileRoot: resolve(frozen, 'apps/kcoder-studio/mobile')});
  } else {
  web = await exportMobileWeb(run, {mobileRoot: resolve(frozen, 'apps/kcoder-studio/mobile'), dependencyRoot: dependencies.root,
    label: 'attachment-web', deployMount: true, onProgress: progress => { if (progress.state === 'started') console.log(`[attachment] ${progress.phase}`); }});
  // Retain verified public bytes so a browser-only retry can use the existing pinned reuse harness.
  const publicRoot = run.pathInArtifacts('public-mobile-web');
  await cp(web.path, publicRoot, {recursive: true, force: false, errorOnExist: true});
  await run.writeArtifactJson('retained-export.json', {schemaVersion: 1, purpose: 'attachment lifecycle public export',
    sourceCommit: null, sourceTreeSha256: web.sourceTreeSha256, bundleSha256: web.bundleSha256,
    bundleFileCount: web.bundleFileCount, indexHtmlSha256: web.indexHtmlSha256,
    directory: 'artifacts/public-mobile-web', files: web.bundleFiles});
  }
  }
  if (web) await writeGatewayMobileWebManifest(web.path, await buildGatewayMobileWebManifest(web.path, {expectedFiles: web.bundleFiles}));
  const workspace = run.pathInState('workspace'); await mkdir(workspace);
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const provider = await startApprovalModelFixture(run, {textOnly: true, textOnlyResponse: () => 'ATTACHMENT_FIXTURE_REPLY'});
  const config = run.pathInState('config'); await mkdir(config);
  await run.writeStateJson('config/settings.json', {});
  const settingsFile = await run.writeStateJson('settings.json', {active_provider: 'attachment-fixture', providers: {
    'attachment-fixture': {api_format: 'openai_chat_completions', authentication: {mode: 'none'}, endpoint: provider.baseUrl,
      default_model: 'attachment-model', context_window_tokens: 128000, max_output_tokens: 64, output_headroom_tokens: 4096,
      request_timeout_secs: 30, no_proxy: true, extra_body: {}},
  }});
  const serversFile = await run.writeStateJson('servers.json', [{id: 'local', label: 'Local', transport: 'local', command: binary, workspace, settingsFile}]);
  const gateway = await startGateway(run, {auth: true, workspace, serversFile, label: 'attachment-gateway', kcoderBin: binary,
    env: {KCODER_CONFIG_DIR: config, ...(metro ? {KCODER_STUDIO_MOBILE_WEB_ORIGINS: metro.baseUrl} : {KCODER_STUDIO_MOBILE_WEB_ROOT: web.path})}});
  const mobileUrl = metro ? `${metro.baseUrl}/` : `${gateway.baseUrl}/mobile/`;
  let page;
  let taskUrl;
  const requests = [], reads = [], deletions = [], deletionReceipts = [], acceptedTurns = [], screenshots = [], historyRows = [], cancelledUploadPathsAbsent = [];
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  let pickerLabel = '选择文件';
  let stage = 'pair', hold = false, release = null, heldPath = null;
  const diagnostics = [];
  const observe = async page => {
  page.on('pageerror', error => diagnostics.push(error.message));
  await page.routeWebSocket('**/rpc*', socket => {
    const upstream = socket.connectToServer(); const methods = new Map(), deletePaths = new Map();
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (frame.method) {
        methods.set(frame.id, frame.method);
        requests.push({method: frame.method, filename: frame.params?.filename, index: frame.params?.index,
          ...(frame.params?.content_base64 ? {bytes: Buffer.from(frame.params.content_base64, 'base64').length,
            hash: hash(Buffer.from(frame.params.content_base64, 'base64'))} : {})});
        if (frame.method === 'attachment/delete') { deletions.push(frame.params.path); deletePaths.set(frame.id, frame.params.path); }
        if (frame.method.startsWith('attachment/read')) reads.push(frame.method);
      }
      upstream.send(raw);
    });
    upstream.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (methods.get(frame.id)?.startsWith('thread/read') && Array.isArray(frame.result?.messages)) {
        historyRows.push(...frame.result.messages.map(row => ({id: row.id, turnId: row.turnId,
          clientMessageId: row.clientMessageId, content: row.content, blocks: row.blocks})));
      }
      if (methods.get(frame.id) === 'turn/start' && !frame.error && frame.result !== undefined) acceptedTurns.push(frame.id);
      if (deletePaths.has(frame.id) && !frame.error) deletionReceipts.push(deletePaths.get(frame.id));
      if (hold && methods.get(frame.id) === 'attachment/save' && frame.result?.path) {
        hold = false; heldPath = frame.result.path; release = () => socket.send(raw); return;
      }
      socket.send(raw);
    });
  });
  };
  const ui = id => page.locator(`[data-testid="${id}"]:visible`);
  try {
    const {PNG} = createRequire(resolve(repoRoot, 'apps/kcoder-studio/mobile/package.json'))('pngjs');
    const pixels = new PNG({width: 512, height: 256});
    let seed = 12345;
    for (let i = 0; i < pixels.data.length; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; pixels.data[i] = seed & 255; }
    const png = PNG.sync.write(pixels); assert.ok(png.length > 256 * 1024);
    const pdf = Buffer.from(fixturePdf('Attachment lifecycle PDF'));
    if (!initialOnly) {
    for (const interfaceVersion of ['classic', 'v3']) for (const width of [320, 390]) for (const language of ['zh-CN', 'en']) for (const theme of ['light', 'dark']) {
      if (page) await page.close();
      stage = `open-${interfaceVersion}-${width}-${language}-${theme}`;
      pickerLabel = language === 'zh-CN' ? '选择文件' : 'Choose file';
      page = await browser.newPage({locale: language, viewport: {width, height: 844}});
      await observe(page);
      await page.addInitScript(preferences => localStorage.setItem('kcoder-studio:mobile-app-preferences:v1',
        JSON.stringify(preferences)), {language, theme, interfaceVersion});
      page.setDefaultNavigationTimeout(development ? 180_000 : 30_000);
      await page.goto(mobileUrl, {waitUntil: 'domcontentloaded'});
      await ui('welcome-direct-connection').click();
      await ui('gateway-endpoint').fill(gateway.baseUrl); await ui('gateway-token').fill(gateway.authToken);
      await ui('gateway-connect').click();
      if (interfaceVersion === 'v3') {
        // V3's selector opens existing conversations; use only this run's own prior tasks.
        await ui('home-interface-v3').waitFor({timeout: 30_000});
        await page.getByText('MOBILE_ATTACHMENT_LIFECYCLE', {exact: true}).first().click();
      } else {
        await ui('new-workspace').click();
        await ui('message-input').fill('MOBILE_ATTACHMENT_LIFECYCLE'); await ui('send-message').click();
      }
      await ui('message-user').filter({hasText: 'MOBILE_ATTACHMENT_LIFECYCLE'}).waitFor({timeout: 45_000});
      await ui('send-message').waitFor({timeout: 30_000});
      taskUrl = page.url();
      stage = `cancel-late-ack-${interfaceVersion}-${width}-${language}-${theme}`;
      hold = true; release = null; heldPath = null;
      await ui('composer-attachment').click();
      await setExpoWebDocumentPickerFiles(page, {name: 'held.txt', mimeType: 'text/plain', buffer: Buffer.from('owned delayed upload')}, {label: pickerLabel});
      await waitFor(() => release, 30_000, 'real upload receipt held after target write');
      await ui('attachment-transfers').waitFor();
      await page.getByText(language === 'zh-CN' ? '添加附件' : 'Add attachment', {exact: true}).waitFor({state: 'hidden'});
      assert.match(await ui('attachment-transfers').innerText(), language === 'zh-CN' ? /正在上传/ : /Uploading/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      const path = run.pathInArtifacts(`transfer-${interfaceVersion}-${width}-${language}-${theme}.png`);
      await page.screenshot({path}); screenshots.push(path);
      await page.locator('[data-testid^="cancel-attachment-transfer-"]:visible').click();
      await ui('attachment-transfers').waitFor({state: 'hidden'}); release();
      await waitFor(async () => {
        try { await readFile(heldPath); return false; }
        catch (error) { if (error.code !== 'ENOENT') throw error; return true; }
      }, 30_000, 'cancelled finite connection releases its original upload bytes');
      cancelledUploadPathsAbsent.push(heldPath);
      assert.equal(await page.getByTestId('composer-file-attachment-held.txt').count(), 0);
    }
    stage = 'navigation-preserves-original-upload';
    hold = true; release = null; heldPath = null;
    await ui('composer-attachment').click();
    await setExpoWebDocumentPickerFiles(page, {name: 'navigation.txt', mimeType: 'text/plain', buffer: Buffer.from('original task owns this upload')}, {label: pickerLabel});
    await waitFor(() => release, 30_000, 'navigation upload held after actual target write');
    await page.goBack();
    assert.notEqual(page.url(), taskUrl, 'leave the original task while its upload is still pending');
    assert.equal(await page.getByTestId('composer-file-attachment-navigation.txt').count(), 0, 'another view does not show A attachment');
    release();
    await page.goForward();
    await ui('composer-file-attachment-navigation.txt').waitFor({timeout: 45_000});
    assert.equal(page.url(), taskUrl);
    assert.equal(await ui('attachment-transfers').count(), 0);
    stage = 'original-image-and-pdf';
    await ui('composer-attachment').click();
    const before = requests.length;
    await setExpoWebDocumentPickerFiles(page, {name: 'original.png', mimeType: 'image/png', buffer: png}, {label: pickerLabel});
    await ui('composer-image-attachment-original.png').waitFor({timeout: 30_000});
    const chunks = requests.slice(before).filter(row => row.method === 'attachment/upload/chunk');
    assert.equal(chunks.reduce((n, row) => n + row.bytes, 0), png.length, 'selected PNG bytes must not be JPEG-reencoded');
    // For this fixture, two chunks cover the source; compare each actual wire chunk.
    chunks.forEach((row, index) => assert.equal(row.hash, hash(png.subarray(index * 512 * 1024, (index + 1) * 512 * 1024))));
    await ui('composer-attachment').click();
    await setExpoWebDocumentPickerFiles(page, {name: 'document.pdf', mimeType: 'application/pdf', buffer: pdf}, {label: pickerLabel});
    await ui('composer-file-attachment-document.pdf').waitFor({timeout: 30_000});
    assert.ok(requests.some(row => row.filename === 'document.pdf' && row.hash === hash(pdf)));
    stage = 'foreground-refresh-preserves-uploaded-draft';
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/servers') && response.request().method() === 'GET');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await refreshed;
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await ui('composer-file-attachment-document.pdf').waitFor();
    await ui('composer-image-attachment-original.png').waitFor();
    stage = 'reload-restores-unsent-upload-references';
    await page.reload({waitUntil: 'domcontentloaded'});
    await ui('composer-file-attachment-document.pdf').waitFor({timeout: 45_000});
    await ui('composer-image-attachment-original.png').waitFor({timeout: 30_000});
    assert.equal(await ui('retry-draft-attachments').count(), 0);
    const turnsBefore = acceptedTurns.length;
    await ui('message-input').fill('MOBILE_ATTACHMENT_ORIGINAL_BYTES'); await ui('send-message').click();
    await ui('message-user').filter({hasText: 'MOBILE_ATTACHMENT_ORIGINAL_BYTES'}).waitFor({timeout: 45_000});
    await waitFor(() => acceptedTurns.length > turnsBefore, 30_000, 'authoritative attachment turn acknowledgement');
    await ui('send-message').waitFor({timeout: 30_000});
    stage = 'historical-large-preview'; await page.goto(taskUrl, {waitUntil: 'domcontentloaded'});
    const historical = ui('message-image-attachment-original.png'); await historical.waitFor({timeout: 45_000});
    await waitFor(() => reads.includes('attachment/read/chunk'), 30_000, 'historical image preview chunk read');
    await historical.locator('img').waitFor();
    await waitFor(() => historical.locator('img').evaluate(image => image.complete && image.naturalWidth === 512), 30_000, 'decoded historical image');
    const path = run.pathInArtifacts('historical-image-and-document.png'); await page.screenshot({path}); screenshots.push(path);
    }
    // The first turn uses the local draft store and its own upload/retain path.
    stage = 'initial-draft-image-and-pdf';
    await page?.close();
    page = await browser.newPage({locale: 'en', viewport: {width: 390, height: 844}});
    page.setDefaultNavigationTimeout(development ? 180_000 : 30_000);
    await observe(page);
    await page.addInitScript(() => localStorage.setItem('kcoder-studio:mobile-app-preferences:v1',
      JSON.stringify({language: 'en', theme: 'light', interfaceVersion: 'classic'})));
    pickerLabel = 'Choose file';
    await page.goto(mobileUrl, {waitUntil: 'domcontentloaded'});
    await ui('welcome-direct-connection').click();
    await ui('gateway-endpoint').fill(gateway.baseUrl); await ui('gateway-token').fill(gateway.authToken);
    await ui('gateway-connect').click();
    await ui('new-workspace').click();
    await ui('composer-attachment').click();
    await setExpoWebDocumentPickerFiles(page, [
      {name: 'draft.png', mimeType: 'image/png', buffer: png},
      {name: 'draft.pdf', mimeType: 'application/pdf', buffer: pdf},
    ], {label: pickerLabel});
    await ui('composer-remove-attachment-draft.pdf').waitFor({timeout: 30_000});
    await ui('composer-image-attachment-draft.png').waitFor();
    await ui('message-input').fill('MOBILE_ATTACHMENT_FIRST_TURN');
    const initialTurnsBefore = acceptedTurns.length;
    await ui('send-message').click();
    await waitFor(() => acceptedTurns.length > initialTurnsBefore, 45_000, 'initial attachment turn acknowledged');
    await ui('message-user').filter({hasText: 'MOBILE_ATTACHMENT_FIRST_TURN'}).waitFor({timeout: 45_000});
    await ui('message-image-attachment-draft.png').waitFor({timeout: 30_000});
    await ui('message-attachment-draft.pdf').waitFor();
    assert.deepEqual(diagnostics, []);
    await run.writeArtifactJson('attachment-acceptance.json', {requests, reads, cancellationCleanupObserved: !initialOnly,
      confirmedCleanupReceipts: deletionReceipts.length, cancelledUploadPathsAbsent, originalPngSize: png.length, originalPngHash: hash(png), pdfHash: hash(pdf),
      initialAttachmentTurnAccepted: true, development, initialOnly, screenshots, nativeDeviceTested: false});
  } catch (error) {
    await run.writeArtifactJson('failure.json', {stage, message: error.message, requests, reads, diagnostics, historyRows,
      body: page ? (await page.locator('body').innerText().catch(() => '')).slice(0, 10_000) : ''});
    if (page) await page.screenshot({path: run.pathInArtifacts('failure.png')}).catch(() => {});
    throw error;
  } finally { await page?.close(); }
});
