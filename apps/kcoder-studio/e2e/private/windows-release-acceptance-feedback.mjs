import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { waitFor } from '../harness/run-context.mjs';

// Exercise the installed renderer, real native dialogs and actual exported ZIP bytes.
export async function runInstalledFeedbackFlows({ context, page, fixture, record, ps, root, nativeDialog, exec, target }) {
  const input = page.getByTestId('chat-message-input');
  const marker = 'QA_PRIVATE_TRANSCRIPT_EXCLUSION_MARKER';
  await input.click(); await page.keyboard.insertText(marker);
  await page.getByTestId('send-message-button').click();
  await page.getByTestId('desktop-chat-scroll-content').getByText('QA_EXTENDED_DONE_1', { exact: true }).waitFor({ timeout: 60000 });
  await record('feedback-owned-conversation-created');
  await input.click(); await page.keyboard.insertText('QA_DRAFT_PICKER_CANCEL');
  await page.getByTestId('add-context-button').click();
  const opening = page.getByTestId('attach-files-button').click();
  await nativeDialog('cancel', 'open-file-cancel');
  await opening;
  assert.equal(await page.getByTestId('attachment-badge').count(), 0);
  assert.equal(await page.getByTestId('uploading-attachment-badge').count(), 0);
  assert.ok((await input.innerText()).includes('QA_DRAFT_PICKER_CANCEL'));
  assert.equal(await page.getByTestId('add-context-menu').count(), 0);
  await input.press('Control+A'); await input.press('Backspace');
  await record('native-open-file-cancel-preserves-draft-and-clears-menu');

  const { default: JSZip } = await import('../../renderer/node_modules/jszip/lib/index.js');
  const exportSelection = async (label, selected) => {
    await page.getByTestId('task-feedback-button').click();
    for (const part of ['runtimeLogs', 'taskInfo', 'screenshot', 'systemInfo']) {
      const checkbox = page.getByTestId(`task-feedback-${part}-checkbox`);
      if (selected.includes(part)) await checkbox.check(); else await checkbox.uncheck();
    }
    await page.getByTestId('task-feedback-note').fill('QA_SAFE_NOTE\napi_key=qa-export-sensitive-value\nAuthorization: Bearer qa-export-bearer-value\nCookie: session=qa-export-cookie-value');
    await page.getByTestId('task-feedback-export-button').click();
    await nativeDialog('save', label);
    const name = page.getByTestId('task-feedback-dialog-overlay').getByText(/^kcoder-feedback-KC-[a-f0-9-]{36}\.zip$/);
    await name.waitFor({ timeout: 30000 });
    const filename = (await name.textContent()).trim();
    assert.match(filename, /^kcoder-feedback-KC-[a-f0-9-]{36}\.zip$/);
    await ps(`$file=Join-Path $env:USERPROFILE 'Downloads\\${filename}';if(!(Test-Path -LiteralPath $file)){throw 'Completed export file missing'};if(Test-Path '${root}\\${label}.zip'){throw 'Export destination exists'};Move-Item -LiteralPath $file -Destination '${root}\\${label}.zip'`);
    const destination = context.pathInArtifacts(label + '.zip');
    await exec('scp', ['-q', '-o', 'BatchMode=yes', `${target}:${root.replaceAll('\\', '/')}/${label}.zip`, destination]);
    const zip = await JSZip.loadAsync(await readFile(destination));
    const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
    assert.equal(manifest.reportId, filename.slice('kcoder-feedback-'.length, -4));
    assert.deepEqual([...manifest.included].sort(), [...selected].sort());
    const report = await zip.file('report.md').async('string');
    assert.ok(report.includes('QA_SAFE_NOTE'));
    for (const secret of ['qa-export-sensitive-value', 'qa-export-bearer-value', 'qa-export-cookie-value']) assert.ok(!report.includes(secret));
    for (const entry of Object.values(zip.files).filter(entry => !entry.dir)) {
      assert.ok(!(await entry.async('string')).includes(marker), 'Unselected task context leaked into exported bytes');
    }
    assert.equal(zip.file('context/task.json'), null);
    assert.equal(zip.file('screenshot.png'), null);
    assert.equal(Boolean(zip.file('environment.json')), selected.includes('systemInfo'));
    assert.equal(Boolean(zip.file('logs/runtime.log')), selected.includes('runtimeLogs'));
    if (selected.includes('runtimeLogs')) assert.ok((await zip.file('logs/runtime.log').async('uint8array')).length <= 1024 * 1024);
    await page.getByTestId('task-feedback-cancel-button').click();
    await record(label, { selected, entries: Object.keys(zip.files), notePatternsRemoved: true, excludedTranscriptMarkerAbsent: true });
  };
  await page.getByTestId('task-feedback-button').click();
  for (const part of ['runtimeLogs', 'taskInfo', 'screenshot', 'systemInfo']) await page.getByTestId(`task-feedback-${part}-checkbox`).uncheck();
  assert.equal(await page.getByTestId('task-feedback-export-button').isDisabled(), true);
  await page.getByTestId('task-feedback-cancel-button').click();
  await record('feedback-all-unchecked-disables-export');
  await exportSelection('feedback-system-only-zip', ['systemInfo']);
  await exportSelection('feedback-logs-only-zip', ['runtimeLogs']);
  assert.equal(fixture.requests.length, 1, 'Export must not execute model turns');
  await page.getByTestId('task-feedback-button').click();
  await page.getByTestId('task-feedback-taskInfo-checkbox').check();
  await page.getByTestId('task-feedback-screenshot-checkbox').check();
  await waitFor(async () => await page.getByTestId('task-feedback-export-button').isEnabled(), 10000, 'feedback remains usable after consecutive exports');
  await page.getByTestId('task-feedback-cancel-button').click();
  await record('feedback-reopens-after-consecutive-native-exports');
}
