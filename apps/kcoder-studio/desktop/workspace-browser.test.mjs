import assert from 'node:assert/strict';
import test from 'node:test';
import { localExportOptions, webUrl } from './workspace-browser.mjs';

const documentUrl = 'https://document.invalid/';
const blobUrl = 'blob:' + documentUrl + '34794ebb-082d-4e51-954f-fcc99879d18e';
const item = {
  getURL: () => blobUrl,
  getURLChain: () => [blobUrl],
  getTotalBytes: () => 24,
  getMimeType: () => 'application/json',
  getFilename: () => '报告.json',
  hasUserGesture: () => true,
};

test('local exports are typed, user-initiated and proposed to the save dialog', () => {
  for (const [name, type] of [['表格.csv', 'text/csv;charset=utf-8'], ['记录.json', 'application/json'], ['图像.png', 'image/png']]) {
    const options = localExportOptions({ ...item, getFilename: () => name, getMimeType: () => type }, documentUrl);
    assert.equal(options.defaultPath, name);
    assert.deepEqual(options.filters[0].extensions, [name.split('.')[1]]);
    assert.ok(options.properties.includes('showOverwriteConfirmation'));
  }
});

test('local exports refuse foreign, redirected, automatic, oversized or dangerous downloads', () => {
  for (const change of [
    { hasUserGesture: () => false }, { hasUserGesture: undefined },
    { getURL: () => 'data:application/json,{}' }, { getURLChain: () => ['https://example.invalid/', blobUrl] },
    { getMimeType: () => 'text/html' }, { getTotalBytes: () => 0 }, { getTotalBytes: () => 32 * 1024 * 1024 + 1 },
    ...['app.exe', 'app.js', 'app.html', 'run.cmd.json', 'C:\\file.json', 'file.json:script', '../file.json',
      'a/b.json', '.private.json', 'CON.json', 'COM1.json', 'document\u202e.json', 'bad.json\n', 'a.png']
      .map(name => ({ getFilename: () => name })),
  ]) assert.equal(localExportOptions({ ...item, ...change }, documentUrl), null);
  assert.equal(localExportOptions(item, 'https://other.invalid/'), null);
  assert.equal(webUrl(blobUrl, 'https://gateway.invalid'), null);
});
