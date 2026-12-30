import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runWindowsOwnedTuiClipboard } from '../../../apps/kcoder-studio/e2e/harness/windows-owned-tui-clipboard.mjs';

test('the native clipboard witness fails closed before accessing a window station', async () => {
  const code = await readFile(new URL('./windows-owned-clipboard.c', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /SendInput|keybd_event|SetThreadDesktop|OpenInputDesktop|SwitchDesktop/);
  assert.match(code, /session != 0/);
  assert.match(code, /IsProcessInJob\(GetCurrentProcess\(\)/);
  assert.match(code, /flags\.dwFlags & WSF_VISIBLE/);
  assert.match(code, /wcscmp\(actual, station_name\)/);
  assert.match(code, /!same_ordinary_sid\(sid\)/);
  const entry = code.slice(code.indexOf('int wmain('));
  assert.ok(entry.indexOf('!owns_clipboard_scope') < entry.indexOf('OpenClipboard(owner)'));
  assert.match(code, /GlobalSize\(memory\)/);
  assert.doesNotMatch(code, /wprintf|putws/);
});

test('the isolated Windows terminal actor is not callable from Linux', { skip: process.platform === 'win32' }, async () => {
  await assert.rejects(runWindowsOwnedTuiClipboard('D:\\kcoder-installer-00000000-0000-0000-0000-000000000000\\fixture'),
    /win32/);
});
