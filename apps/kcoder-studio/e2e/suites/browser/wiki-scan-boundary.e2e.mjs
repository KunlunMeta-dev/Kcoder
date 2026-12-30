import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { login } from '../../harness/http.mjs';
import { fixturePdfWithScanPages } from '../../harness/pdf-fixture.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../harness/rpc.mjs';
import { requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

const execute = promisify(execFile);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const noText = /没有可提取的文字|no extractable text/i;
const noOcr = /扫描内容未执行 OCR|scanned content was not OCRed/i;
const emptyPage = /部分页无可提取文本|some pages contain no extractable text/i;
const firstText = 'MIXED_TEXT_FIRST_PAGE_51';
const lastText = 'MIXED_TEXT_THIRD_PAGE_61';
const restoredText = 'TEXT_LAYER_RECOVERED_SCAN_481';
const organizedTitle = 'Recovered scan text';

await runE2E(import.meta.url, {
  testId: 'wiki-scan-import-boundary-recovery', tier: 'manual-live',
  modelPolicy: 'Owned Linux Gateway, Native, real Poppler and Chromium. Only a corrected text layer triggers a controlled loopback answer.',
}, async context => {
  assert.equal(process.platform, 'linux');
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'frozen Native');
  const pdfText = await requireExecutable(process.env.KCODER_E2E_WIKI_TEST_PDFTOTEXT, 'real Poppler pdftotext');
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'wiki-scan' });
  const profile = context.pathInState('profile');
  const pdfs = {
    scan: { name: '扫描材料.pdf', bytes: fixturePdfWithScanPages([null, null]) },
    mixed: { name: '混合页面.pdf', bytes: fixturePdfWithScanPages([firstText, null, lastText]) },
    corrected: { name: '扫描材料.pdf', bytes: fixturePdfWithScanPages([restoredText, null]) },
  };
  const popplerEnv = context.isolatedEnvironment({ PATH: `${dirname(pdfText)}:/usr/bin:/bin` });
  async function textLayers(label, bytes) {
    const sample = context.pathInState(`${label}.pdf`);
    await writeFile(sample, bytes, { flag: 'wx' });
    const { stdout } = await execute(pdfText, ['-layout', sample, '-'], { env: popplerEnv, timeout: 10_000, maxBuffer: 65536 });
    return stdout.split('\f').slice(0, -1).map(text => text.trim());
  }
  assert.deepEqual(await textLayers('scan', pdfs.scan.bytes), ['', '']);
  assert.deepEqual(await textLayers('mixed', pdfs.mixed.bytes), [firstText, '', lastText]);
  assert.deepEqual(await textLayers('corrected', pdfs.corrected.bytes), [restoredText, '']);

  const model = await startApprovalModelFixture(context, { responseSteps: ({ body }) => {
    const prompt = JSON.stringify(body.messages);
    assert.ok(prompt.includes(restoredText));
    assert.ok(!prompt.includes('SCAN 73') && !prompt.includes(firstText));
    return [{ delta: { role: 'assistant', content: `# ${organizedTitle}\n\n${restoredText}` }, finishReason: 'stop' }];
  } });
  const settingsFile = await context.writeStateJson('profile/settings.json', {
    knowledge: { enabled: true, organization_enabled: true, retrieval_enabled: true, organization_mode: 'fast' },
    active_provider: 'fixture', credential_store: 'file', max_retries: 0,
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl,
      default_model: 'wiki-fixture', context_window_tokens: 32768, max_output_tokens: 8192, output_headroom_tokens: 8192, discover_models: false, no_proxy: true } },
  });
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Owned Wiki target', transport: 'local',
    command: binary, workspace, settingsFile }]);
  const gateway = await startGateway(context, { workspace, serversFile, kcoderBin: binary, auth: true,
    env: { KCODER_CONFIG_DIR: profile, PATH: popplerEnv.PATH } });
  const cookie = await login(gateway.baseUrl, gateway.authToken);
  context.registerSecret(cookie);
  const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', 'cookie-auth'), { headers: { Cookie: cookie, Origin: gateway.baseUrl } });
  context.addCleanup('close owned Wiki readback', () => closeRpcAndWait(rpc));
  await initializeRpc(rpc, 'owned-wiki-scan');
  const browser = await startChromium(context, { label: 'wiki-scan-chromium' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 970 }, acceptDownloads: true });
  let finished = false;
  context.addCleanup('capture scan failure', async () => {
    if (!finished) await page.screenshot({ path: context.pathInArtifacts('wiki-scan-failure.png') }).catch(() => {});
  });
  const knowledge = page.getByTestId('knowledge-button');
  await page.goto(gateway.baseUrl);
  await page.locator('input[name="token"]').fill(gateway.authToken);
  await Promise.all([page.waitForURL(url => !url.pathname.startsWith('/login')), page.locator('button[type="submit"]').click()]);
  await knowledge.click();
  await page.getByTestId('knowledge-create').click();
  await page.getByTestId('wiki-create-input').fill('扫描件独立验证');
  await page.getByTestId('wiki-create-confirm').click();
  const importCard = page.getByTestId('knowledge-import-card');
  const organize = importCard.getByRole('checkbox', { name: /入库后整理|organize after saving/i });
  await organize.waitFor();
  const { items: [library] } = await rpc.request('knowledge/list', {});
  const scope = { libraryId: library.id };
  const sources = async () => (await rpc.request('knowledge/source/list', scope)).items;
  const jobs = async () => (await rpc.request('knowledge/job/overview', scope)).items;
  const file = pdf => ({ name: pdf.name, mimeType: 'application/pdf', buffer: pdf.bytes });
  const input = page.getByTestId('wiki-import-files');
  const upload = (...items) => input.setInputFiles(items.map(file));
  const batch = page.locator('details').filter({ has: page.getByTestId('wiki-batch-retry') });
  const summary = page.getByText(/(?:已保存来源|sources saved).*0\s*\/\s*1/i);

  await organize.check();
  await upload(pdfs.scan);
  await summary.waitFor();
  const retry = page.getByTestId('wiki-batch-retry');
  await retry.waitFor({ state: 'attached' });
  const failedCount = page.getByTestId('wiki-batch-failures');
  await failedCount.waitFor();
  assert.match(await failedCount.innerText(), /(?:失败|failed)\s*1/i);
  assert.equal(await batch.evaluate(element => element.open), false, 'the failure count is visible while details are folded');
  await page.screenshot({ path: context.pathInArtifacts('wiki-pure-scan-folded.png') });
  if (!(await batch.evaluate(element => element.open))) await summary.click();
  const explanation = batch.getByRole('alert').locator('p').filter({ hasText: noText });
  await explanation.waitFor();
  const scanFailure = await explanation.innerText();
  assert.match(scanFailure, /OCR/i);
  assert.deepEqual(await sources(), []);
  assert.deepEqual(await jobs(), []);
  assert.equal(model.requests.length, 0);
  await page.screenshot({ path: context.pathInArtifacts('wiki-pure-scan-rejection.png') });

  await organize.uncheck();
  await upload(pdfs.scan, pdfs.mixed);
  await page.getByText(/(?:已保存来源|sources saved).*1\s*\/\s*2/i).waitFor();
  await waitFor(async () => !await input.isDisabled(), 10_000, 'the mixed batch settles');
  assert.match(await failedCount.innerText(), /(?:失败|failed)\s*1/i);
  const [mixedSource] = await sources();
  assert.equal(mixedSource.title, pdfs.mixed.name);
  assert.deepEqual(mixedSource.extraction.warnings.toSorted(), ['pdf_empty_pages', 'pdf_text_only']);
  assert.equal(mixedSource.extraction.extractedUnits, 2);
  assert.equal(mixedSource.extraction.totalUnits, 3);
  assert.deepEqual(await jobs(), []);
  assert.equal(model.requests.length, 0);

  const originals = page.getByTestId('knowledge-tab-sources');
  const sourceRow = page.getByTestId(`wiki-source-row-${mixedSource.sourceId}`);
  async function verifyMixedDownload() {
    await originals.click();
    await sourceRow.click();
    const reader = page.getByTestId('wiki-original-reader');
    await reader.getByText(firstText, { exact: true }).waitFor();
    await reader.getByText(lastText, { exact: true }).waitFor();
    await reader.getByText(noOcr).waitFor();
    await reader.getByText(emptyPage).waitFor();
    assert.equal(await reader.getByText('SCAN 73', { exact: true }).count(), 0);
    const chunks = await reader.locator('section p').allTextContents();
    assert.ok(chunks.some(value => /第\s*1\s*页|page\s*1/i.test(value)));
    assert.ok(chunks.some(value => /第\s*3\s*页|page\s*3/i.test(value)));
    assert.ok(!chunks.some(value => /第\s*2\s*页|page\s*2/i.test(value)));
    const [download] = await Promise.all([page.waitForEvent('download'), reader.getByTestId('wiki-original-download').click()]);
    assert.equal(download.suggestedFilename(), pdfs.mixed.name);
    assert.equal(sha(await readFile(await download.path())), sha(pdfs.mixed.bytes));
    await page.screenshot({ path: context.pathInArtifacts('wiki-mixed-original.png') });
    await page.keyboard.press('Escape');
    await reader.waitFor({ state: 'detached' });
  }
  await verifyMixedDownload();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await knowledge.waitFor();
  if (!(await originals.isVisible())) await knowledge.click();
  await verifyMixedDownload();
  assert.deepEqual((await sources()).map(source => source.sourceId), [mixedSource.sourceId]);
  assert.equal(model.requests.length, 0);

  await organize.check();
  await upload(pdfs.corrected);
  await page.getByTestId('knowledge-tab-pages').click();
  await page.locator(`[data-testid^="wiki-page-row-"][aria-label="${organizedTitle}"]`).waitFor({ timeout: 60_000 });
  assert.equal(await failedCount.count(), 0);
  const completed = await waitFor(async () => {
    const rows = await jobs();
    assert.ok(rows.length <= 1);
    return rows[0]?.status === 'completed' ? rows[0] : null;
  }, 60_000, 'the corrected scan is the only completed Wiki job');
  assert.equal(model.requests.length, 1);
  const final = await sources();
  assert.deepEqual(final.map(source => source.title).sort(), [pdfs.corrected.name, pdfs.mixed.name].sort());
  await context.writeArtifactJson('wiki-scan-ui-receipt.json', { pureScansRejectedWithoutPublication: true,
    scanFailure, mixedSourceId: mixedSource.sourceId, mixedOriginalSha256: sha(pdfs.mixed.bytes), mixedDownloadCount: 2,
    mixedPhysicalTextPages: [1, 3], mixedEmptyPage: 2, mixedWarnings: mixedSource.extraction.warnings,
    correctedSameFilenameCompleted: true, correctedJobId: completed.id, foldedFailureCountVisible: true,
    nativeOcr: false, modelRequests: model.requests.length });
  finished = true;
});
