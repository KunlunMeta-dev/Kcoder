import assert from 'node:assert/strict';
import { constants, copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function longUnicodePath(root) {
  let path = join(root, '中文 空格😀');
  while (path.length <= 260) path = join(path, '中文 空格😀');
  return path;
}

// These stopped-store fixtures contain only regular files, including SQLite sidecars.
export function copySqliteFixtureDirectory(source, target) {
  mkdirSync(target, { mode: 0o700 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    assert.ok(entry.isFile(), `Unexpected entry in SQLite fixture: ${entry.name}`);
    copyFileSync(join(source, entry.name), join(target, entry.name), constants.COPYFILE_EXCL);
  }
}
