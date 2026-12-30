import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureWindowsRunState } from './windows-state-directory.mjs';

// Keep managed histories and Chromium caches well below legacy Win32 path limits.
export async function windowsShortProfile(context) {
  if (process.platform !== 'win32') throw new Error('Windows profile requires Windows');
  const root = await mkdtemp(join(tmpdir(), 'kcf-'));
  context.addCleanup('retire isolated Windows profile', async () => {
    await rm(root, { recursive: true, force: false, maxRetries: 5, retryDelay: 150 });
  });
  const state = join(root, 'state');
  await mkdir(state);
  await secureWindowsRunState(state, root);
  context.temporaryDirectories.push(root);
  return state;
}
