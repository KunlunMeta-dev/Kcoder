import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve, sep } from 'node:path';
import { tuiRunFromOwnedLog } from './owned-tui-lab.mjs';
test('only an owned TUI artifact path can be read as the nested run', () => {
  const root = resolve('owned');
  const artifacts = resolve(root, 'target/tui-lab');
  const run = resolve(artifacts, 'date/run');
  assert.equal(tuiRunFromOwnedLog(`unrelated\n${run}\n`, root), run);
  assert.equal(tuiRunFromOwnedLog(resolve('elsewhere/target/tui-lab/run'), root), null);
  assert.throws(() => tuiRunFromOwnedLog(`${artifacts}${sep}..${sep}..${sep}private\n`, root), /inside its artifact root/);
});
