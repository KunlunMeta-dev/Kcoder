import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readRegularNoSymlink } from './matched-mobile-static-dist.mjs';
import { RunContext } from './run-context.mjs';

async function ownedCase(name, action) {
  const context = await RunContext.create(import.meta.url, { name, modelIndependent: true });
  let failure, cleanupError;
  try { await action(context); } catch (error) { failure = error; }
  try { await context.finish(failure ? 'failed' : 'passed', { name }, failure); } catch (error) { cleanupError = error; }
  if (failure && cleanupError && cleanupError !== failure) throw new AggregateError([failure, cleanupError], 'owned reader case and cleanup failed');
  if (failure || cleanupError) throw failure ?? cleanupError;
}

for (const replace of [false, true]) test('matched input rejects changes during a bounded held read: ' + replace, async t => {
  await ownedCase('held-read-' + replace, async context => {
    const path = context.pathInState('input.bin'); await fs.writeFile(path, 'original');
    const originalOpen = fs.open; let changed = false, bytesRead = 0;
    const mocked = t.mock.method(fs, 'open', async (name, ...options) => {
      const handle = await originalOpen(name, ...options);
      if (name === path) {
        const read = handle.read.bind(handle);
        handle.read = async (...args) => {
          if (!changed) {
            changed = true;
            if (replace) { await fs.rename(path, path + '.held'); await fs.writeFile(path, 'replaced'); }
            else await fs.appendFile(path, 'far beyond the owned eight-byte budget');
          }
          const result = await read(...args); bytesRead += result.bytesRead; return result;
        };
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(readRegularNoSymlink(path, 8, 'owned matched fixture'), /changed|size bound/);
      assert.equal(changed, true);
      assert.ok(bytesRead <= 9, 'a growing source must not allocate or read past max + 1');
    } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  });
});

test('a named input replaced by a FIFO cannot block its load owner', { skip: process.platform !== 'linux', timeout: 10000 }, async t => {
  await ownedCase('named-fifo', async context => {
    const path = context.pathInState('input.bin'); await fs.writeFile(path, 'original');
    const fifo = context.pathInState('replacement.fifo');
    execFileSync('/usr/bin/mkfifo', [fifo], { timeout: 5000 });
    const originalOpen = fs.open; let replaced = false;
    const mocked = t.mock.method(fs, 'open', async (name, ...options) => {
      if (name === path && !replaced) {
        replaced = true; await fs.rename(path, path + '.held'); await fs.rename(fifo, path);
      }
      return originalOpen(name, ...options);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(readRegularNoSymlink(path, 8, 'owned FIFO fixture'), /changed before reading/);
      assert.equal(replaced, true);
    } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  });
});
