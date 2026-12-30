import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseFileOpenRequests } from './file-open-controller.mjs';
import { encodeOpenArguments, readOpenArguments } from './open-arguments.mjs';

const file = 'C:\\外部 文件\\演示 文档.md';
const cwd = 'D:\\用户 目录';

test('secondary launches retain the original Chinese filename, argument order and working directory', () => {
  const argv = ['studio.exe', '--open-file', file, '--open-workspace', '.', '--workspace-label', '  目录  '];
  const data = encodeOpenArguments(argv, cwd);
  assert.match(data.openCommandV1, /^[A-Za-z0-9_-]+$/);
  const recovered = readOpenArguments(['studio.exe', '--open-file', '--open-workspace', file], 'C:\\', data);
  assert.deepEqual(recovered, { argv, cwd });
  assert.deepEqual(parseFileOpenRequests(recovered.argv, 'win32'), [{ path: file }]);
});

test('secondary launches preserve a bare Windows Shell file and accept legacy data', () => {
  const argv = ['studio.exe', file];
  const recovered = readOpenArguments(['studio.exe', '--appended'], cwd, encodeOpenArguments(argv, cwd));
  assert.deepEqual(parseFileOpenRequests(recovered.argv, 'win32', { allowBare: true }), [{ path: file }]);
  assert.deepEqual(readOpenArguments(['studio.exe'], 'C:\\', { argv, cwd }), { argv, cwd });
});

test('malformed, oversized and NUL-containing data fall back to the native event arguments', () => {
  const argv = ['studio.exe', file];
  const fallbacks = [
    { openCommandV1: 'not base64' },
    { openCommandV1: 'a'.repeat(2_000_000) },
    { openCommandV1: Buffer.from(JSON.stringify({ argv: ['studio.exe', 'a\0b'], cwd })).toString('base64url') },
    { argv, cwd: 1 },
  ];
  for (const data of fallbacks) assert.deepEqual(readOpenArguments(argv, cwd, data), { argv, cwd });
  assert.deepEqual(encodeOpenArguments(['studio.exe', 'a'.repeat(1024 * 1024)], cwd), {});
});

test('the full package includes the original argument transport used by its main process', async () => {
  const readJson = async name => JSON.parse(await readFile(new URL(`../${name}`, import.meta.url), 'utf8'));
  const full = await readJson('package.json');
  const remote = await readJson('electron-builder.remote.json');
  assert.ok(full.build.files.includes('desktop/open-arguments.mjs'));
  assert.equal(remote.files.includes('desktop/open-arguments.mjs'), false);
});
