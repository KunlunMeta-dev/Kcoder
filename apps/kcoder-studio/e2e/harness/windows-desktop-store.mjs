import assert from 'node:assert/strict';
import { lstat, mkdir, rename, rmdir } from 'node:fs/promises';
import { win32 } from 'node:path';
import { createHash } from 'node:crypto';
import { observeWindowsStoreLock } from './windows-store-lock-observation.mjs';
import { secureWindowsRunState } from './windows-state-directory.mjs';

/** Allocate fresh fixture state without changing the product's old-version mutex. */
export async function prepareWindowsDesktopStore(context, directory, {
  inspect = lstat, create = mkdir, probe = observeWindowsStoreLock,
  secure = secureWindowsRunState, move = rename, remove = rmdir,
} = {}) {
  const state = win32.resolve(context.stateDir);
  const base = win32.resolve(directory);
  const artifact = `windows-desktop-store-${createHash('sha256').update(base.toLowerCase()).digest('hex').slice(0, 12)}.json`;
  assert.ok(base.startsWith(state + '\\') || base.toLowerCase().startsWith(state.toLowerCase() + '\\'),
    'Desktop store must remain inside its run state');
  const safe = async path => {
    let current = path;
    while (current.length >= state.length) {
      const info = await inspect(current);
      assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'Unsafe fixture desktop store path');
      if (current.toLowerCase() === state.toLowerCase()) break;
      current = win32.dirname(current);
    }
  };
  await safe(win32.dirname(base));
  const attempts = [];
  for (let index = 0; index < 16; index++) {
    const candidate = index === 0 ? base : `${base}.store-${index}`;
    try { await create(candidate, { recursive: false, mode: 0o700 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await safe(candidate);
      if (index !== 0) continue;
      // A restart keeps its exact state; never select around existing data or locks.
      return base;
    }
    await safe(candidate);
    const child = win32.join(candidate, 'mobile-device-auth');
    // Elevated tokens may default new directories to Administrators ownership.
    // Reuse the existing empty-state guard before publishing this fresh store.
    const preparation = win32.join(candidate, 'store-preparation');
    const fresh = win32.join(preparation, 'state');
    await create(preparation, { recursive: false, mode: 0o700 });
    await create(fresh, { recursive: false, mode: 0o700 });
    await safe(fresh);
    const ownership = await secure(fresh, preparation);
    assert.equal(ownership.ownerSid, ownership.currentSid, 'Fixture store owner must be the current user');
    assert.equal(ownership.protected, true, 'Fixture store DACL must be protected');
    await safe(fresh);
    await move(fresh, child);
    await remove(preparation);
    await safe(child);
    const observed = await probe(context, candidate);
    attempts.push({ candidate, currentUserOwned: true, ...observed });
    if (observed.bindAvailable) {
      context.registerPort('desktop-store-preflight', observed.predictedLockPort);
      await context.writeArtifactJson(artifact, { selected: candidate, attempts });
      return candidate;
    }
    if (!['EACCES', 'EADDRINUSE'].includes(observed.bindError))
      throw new Error('UNMET_PREREQUISITE: Windows fixture store mutex cannot be probed');
  }
  await context.writeArtifactJson(artifact, { selected: null, attempts });
  throw new Error('UNMET_PREREQUISITE: no fresh fixture store has an available compatibility mutex');
}
