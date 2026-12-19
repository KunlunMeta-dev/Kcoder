import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export function windowsToolWaitCases(workspace) {
  const read = (name = 'source.txt', witness = 'OWNED_SOURCE_TEXT') => ({ tool: 'read', args: { file_path: join(workspace, name) }, witness });
  const ps = (command, timeout = 12_000) => ({
    tool: 'powershell', args: { command, timeout, description: 'Owned Windows tool timing fixture' },
  });
  return [
    { id: 'read-and-glob', calls: [read(), { tool: 'glob', args: { pattern: '*.txt', path: workspace }, witness: 'source.txt' }] },
    { id: 'mixed-decline', decision: 'decline',
      calls: [read('source-decline.txt', 'OWNED_DECLINE_SOURCE'), ps("Set-Content -LiteralPath 'deny.txt' -Value 'OWNED_DECLINED' -Encoding Ascii")],
      absent: ['deny.txt'] },
    { id: 'mixed-accept', decision: 'accept',
      calls: [read('source-allow.txt', 'OWNED_ALLOW_SOURCE'), ps("Set-Content -LiteralPath 'allow.txt' -Value 'OWNED_ACCEPTED' -Encoding Ascii")],
      written: { 'allow.txt': 'OWNED_ACCEPTED' } },
    { id: 'natural-timeout', decision: 'accept',
      calls: [ps("Start-Sleep -Seconds 4; Set-Content -LiteralPath 'timeout-late.txt' -Value 'OWNED_TIMEOUT_LATE'", 1200)],
      expectedToolError: 'timed out', absent: ['timeout-late.txt'] },
    { id: 'interrupt-in-flight', decision: 'accept', interruptOn: 'interrupt-early.txt',
      calls: [ps("Set-Content -LiteralPath 'interrupt-early.txt' -Value 'OWNED_PRE_STOP' -Encoding Ascii; Start-Sleep -Seconds 6; Set-Content -LiteralPath 'interrupt-late.txt' -Value 'OWNED_STOP_LATE'")],
      written: { 'interrupt-early.txt': 'OWNED_PRE_STOP' }, absent: ['interrupt-late.txt'] },
    { id: 'read-after-stop', calls: [read('interrupt-early.txt', 'OWNED_PRE_STOP')] },
  ];
}

export async function verifyWindowsToolWaitEffects(workspace, cases) {
  let unchanged = 0;
  let present = 0;
  for (const sample of cases) {
    for (const [name, contents] of Object.entries(sample.written ?? {})) {
      assert.equal((await readFile(join(workspace, name), 'utf8')).trim(), contents);
      present++;
    }
    for (const name of sample.absent ?? []) {
      await assert.rejects(access(join(workspace, name)), error => error.code === 'ENOENT');
      unchanged++;
    }
  }
  assert.equal(await readFile(join(workspace,'source.txt'),'utf8'), 'OWNED_SOURCE_TEXT\n');
  return { sourceUnchanged: true, expectedWrites: present, missingForbiddenOrLateWrites: unchanged };
}
